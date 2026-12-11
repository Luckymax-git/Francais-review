#!/usr/bin/env python3
"""
常驻法语 TTS 合成 Worker（JSON-Lines over stdin/stdout）。
主引擎：Edge Neural TTS（强制单次短超时，绝不干等）。
备引擎：Piper 本地离线神经模型（fr_FR-siwis-medium.onnx，断网/超时自动无缝兜底）。
"""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shutil
import sys
import tempfile
import threading
import wave
from pathlib import Path

# 兼容 Windows 下含非 ASCII 路径（如 Française）的 venv：直接将同级 .tts-venv site-packages 置入 sys.path
_WEB_ROOT = Path(__file__).resolve().parent.parent
_VENV_SITE = _WEB_ROOT / ".tts-venv" / "Lib" / "site-packages"
if _VENV_SITE.is_dir() and str(_VENV_SITE) not in sys.path:
    sys.path.insert(0, str(_VENV_SITE))

# 强制 UTF-8 通信，避免 Windows 控制台代码页丢失重音字符
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

_PIPER_VOICES = {}
_ESPEAK_DATA_DIR = None


def _resolve_espeak_data_dir() -> str | None:
    global _ESPEAK_DATA_DIR
    if _ESPEAK_DATA_DIR is not None:
        return _ESPEAK_DATA_DIR or None
    try:
        import piper

        src = Path(piper.__file__).resolve().parent / "espeak-ng-data"
        if not src.is_dir():
            _ESPEAK_DATA_DIR = ""
            return None
        src_str = str(src)
        if src_str.isascii():
            _ESPEAK_DATA_DIR = src_str
            return _ESPEAK_DATA_DIR
        # Windows 下 espeak-ng C 扩展无法打开含非 ASCII 字符（如 Française）的路径，复制到系统临时 ASCII 目录
        dst = Path(tempfile.gettempdir()) / "francaise-piper-espeak-ng-data"
        if not (dst / "phontab").exists():
            tmp_dst = Path(tempfile.gettempdir()) / f"francaise-piper-espeak-ng-data.{os.getpid()}.tmp"
            if tmp_dst.exists():
                shutil.rmtree(tmp_dst, ignore_errors=True)
            shutil.copytree(src, tmp_dst)
            if dst.exists():
                shutil.rmtree(tmp_dst, ignore_errors=True)
            else:
                os.replace(tmp_dst, dst)
        _ESPEAK_DATA_DIR = str(dst)
        return _ESPEAK_DATA_DIR
    except Exception:
        _ESPEAK_DATA_DIR = ""
        return None


def get_piper_voice(model_path: str):
    if model_path in _PIPER_VOICES:
        return _PIPER_VOICES[model_path]
    from piper.voice import PiperVoice

    cfg = f"{model_path}.json"
    espeak_dir = _resolve_espeak_data_dir()
    kwargs = {"config_path": cfg if os.path.exists(cfg) else None}
    if espeak_dir:
        kwargs["espeak_data_dir"] = espeak_dir
    voice = PiperVoice.load(model_path, **kwargs)
    _PIPER_VOICES[model_path] = voice
    return voice


async def synth_edge(text: str, voice: str, tier: str, out_path: str, timeout_sec: float):
    import edge_tts

    rate = "-20%" if tier == "slow" else ("-10%" if tier == "dictee" else "+0%")
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_file = out_file.with_name(f"{out_file.name}.{threading.get_ident()}.tmp")
    comm = edge_tts.Communicate(text, voice=voice, rate=rate)
    await asyncio.wait_for(comm.save(str(tmp_file)), timeout=timeout_sec)
    if not tmp_file.exists() or tmp_file.stat().st_size == 0:
        raise RuntimeError("edge_empty_audio")
    os.replace(tmp_file, out_file)


def synth_piper(text: str, tier: str, out_path: str, model_path: str):
    from piper.config import SynthesisConfig

    if not model_path or not os.path.exists(model_path):
        raise FileNotFoundError(f"piper_model_missing:{model_path}")
    with _PIPER_LOCK:
        voice = get_piper_voice(model_path)
        length_scale = 1.25 if tier == "slow" else (1.12 if tier == "dictee" else 1.0)
        out_file = Path(out_path)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        tmp_file = out_file.with_name(f"{out_file.name}.{threading.get_ident()}.wav.tmp")
        syn_cfg = SynthesisConfig(length_scale=length_scale)
        with wave.open(str(tmp_file), "wb") as wf:
            voice.synthesize_wav(text, wf, syn_config=syn_cfg)
        if not tmp_file.exists() or tmp_file.stat().st_size <= 44:
            raise RuntimeError("piper_empty_audio")
        os.replace(tmp_file, out_file)


def run_with_timeout(fn, timeout_sec: float):
    state = {}

    def _target():
        try:
            state["value"] = fn()
        except BaseException as exc:  # noqa: BLE001
            state["error"] = exc

    t = threading.Thread(target=_target, daemon=True)
    t.start()
    t.join(timeout=max(0.5, float(timeout_sec)))
    if t.is_alive():
        raise TimeoutError(f"timeout_after_{timeout_sec}s")
    if "error" in state:
        raise state["error"]
    return state.get("value")


def synth_edge_sync(text: str, voice: str, tier: str, out_path: str, timeout_sec: float):
    asyncio.run(synth_edge(text, voice, tier, out_path, timeout_sec))


def handle_request(req: dict) -> dict:
    req_id = req.get("id")
    text = str(req.get("text") or "").strip()
    voice = str(req.get("voice") or "fr-FR-DeniseNeural")
    raw_tier = str(req.get("tier") or "normal").strip().lower()
    tier = raw_tier if raw_tier in ("normal", "slow", "dictee") else "normal"
    out_edge = str(req.get("out_edge") or "")
    out_piper = str(req.get("out_piper") or "")
    piper_model = str(req.get("piper_model") or "")
    timeout_sec = float(req.get("timeout_sec") or 8.0)
    prefer = str(req.get("prefer") or "edge")

    if not text:
        return {"id": req_id, "ok": False, "error": "empty_text"}

    edge_error = None
    if prefer != "piper" and out_edge:
        try:
            run_with_timeout(
                lambda: synth_edge_sync(text, voice, tier, out_edge, timeout_sec),
                timeout_sec + 0.5,
            )
            return {"id": req_id, "ok": True, "provider": "edge", "file": out_edge, "mime": "audio/mpeg"}
        except Exception as err:
            edge_error = f"{type(err).__name__}: {err}"

    if out_piper and piper_model:
        try:
            run_with_timeout(
                lambda: synth_piper(text, tier, out_piper, piper_model),
                max(timeout_sec, 10.0),
            )
            return {
                "id": req_id,
                "ok": True,
                "provider": "piper",
                "file": out_piper,
                "mime": "audio/wav",
                "edge_error": edge_error,
            }
        except Exception as err:
            return {
                "id": req_id,
                "ok": False,
                "error": f"piper_failed: {type(err).__name__}: {err}; edge_error: {edge_error}",
            }

    return {"id": req_id, "ok": False, "error": edge_error or "no_tts_provider"}


_STDOUT_LOCK = threading.Lock()
_PIPER_LOCK = threading.Lock()


def _emit(resp: dict):
    line = json.dumps(resp, ensure_ascii=False) + "\n"
    with _STDOUT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def _process_line(line: str):
    try:
        req = json.loads(line)
        resp = handle_request(req)
    except Exception as err:
        resp = {"id": None, "ok": False, "error": f"worker_error: {err}"}
    _emit(resp)


def main():
    with ThreadPoolExecutor(max_workers=4) as pool:
        while True:
            line = sys.stdin.readline()
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            pool.submit(_process_line, line)


if __name__ == "__main__":
    main()
