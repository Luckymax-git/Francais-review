/**
 * 后端法语 TTS 调度与本地永久缓存服务：
 * - Edge Neural 主引擎（单语法语声线：Denise / Henri / Éloïse，8 秒严格超时）
 * - Piper 本地离线神经模型兜底（fr_FR-siwis-medium.onnx）
 * - 支持 normal (1.0x) 与 slow (0.8x) 双档原生缓存、单飞去重与预取。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { normalizeFrenchForSpeech } from './french-speech.mjs';

// 必须全部使用严格单语法语声线（fr-FR-*Neural），禁止 *MultilingualNeural：
// 后者在 1–3 个词的短词卡上会误做跨语种识别且忽略 xml:lang='fr-FR'，导致如 la confiture 读出外语尾音。
export const TTS_VOICES = {
  denise: {
    id: 'denise',
    edgeVoice: 'fr-FR-DeniseNeural',
    lang: 'fr',
    label: 'Denise（标准法语女声 · 默认）',
  },
  henri: {
    id: 'henri',
    edgeVoice: 'fr-FR-HenriNeural',
    lang: 'fr',
    label: 'Henri（标准法语男声）',
  },
  eloise: {
    id: 'eloise',
    edgeVoice: 'fr-FR-EloiseNeural',
    lang: 'fr',
    label: 'Éloïse（轻柔法语女声）',
  },
  zh_xiaoxiao: {
    id: 'zh_xiaoxiao',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    lang: 'zh',
    label: '晓晓（标准中文女声）',
  },
};

export function normalizeChineseForSpeech(rawText) {
  return String(rawText || '')
    .replace(/[\u00AD\u200B\u200C\u200D\uFEFF\u2060]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const TTS_TIERS = ['normal', 'slow', 'dictee'];

export function resolveVoice(raw) {
  const key = String(raw || 'denise').trim().toLowerCase();
  return TTS_VOICES[key] || TTS_VOICES.denise;
}

export function resolveTier(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (k === 'slow') return 'slow';
  if (k === 'dictee') return 'dictee';
  return 'normal';
}

export function cacheKeyFor({ voiceId, tier, text }) {
  return crypto.createHash('sha256')
    .update(`${voiceId}|${tier}|${text}`)
    .digest('hex')
    .slice(0, 32);
}

function resolvePythonRuntime(webRoot, env) {
  const sitePackages = env.TTS_SITE_PACKAGES || path.join(webRoot, '.tts-venv', 'Lib', 'site-packages');
  if (env.TTS_PYTHON) {
    return { pythonBin: env.TTS_PYTHON, sitePackages: fs.existsSync(sitePackages) ? sitePackages : null };
  }
  if (process.platform === 'win32') {
    // Windows 下含非 ASCII 路径（Française）的 venvlauncher.exe 会导致 _ssl DLL 初始化失败；
    // 从 pyvenv.cfg 读取真实 base python.exe，并通过 PYTHONPATH 挂载项目隔离的 site-packages。
    const cfgPath = path.join(webRoot, '.tts-venv', 'pyvenv.cfg');
    if (fs.existsSync(cfgPath)) {
      try {
        const cfg = fs.readFileSync(cfgPath, 'utf8');
        const m = cfg.match(/^home\s*=\s*(.+)$/m);
        if (m) {
          const baseExe = path.join(m[1].trim(), 'python.exe');
          if (fs.existsSync(baseExe)) {
            return { pythonBin: baseExe, sitePackages: fs.existsSync(sitePackages) ? sitePackages : null };
          }
        }
      } catch { /* fall through */ }
    }
    const win = path.join(webRoot, '.tts-venv', 'Scripts', 'python.exe');
    if (fs.existsSync(win)) return { pythonBin: win, sitePackages: null };
  }
  const posix = path.join(webRoot, '.tts-venv', 'bin', 'python');
  if (fs.existsSync(posix)) return { pythonBin: posix, sitePackages: null };
  return { pythonBin: null, sitePackages: null };
}

export function createTtsService({
  dataDir,
  webRoot,
  logger = null,
  env = process.env,
  synthesizeImpl = null,
  timeoutSec = Number(env.TTS_TIMEOUT_SEC || 8),
  maxSentenceFiles = Number(env.TTS_MAX_SENTENCE_FILES || 300),
  maxSentenceBytes = Number(env.TTS_MAX_SENTENCE_BYTES || 25 * 1024 * 1024),
  maxSentenceAgeDays = Number(env.TTS_MAX_SENTENCE_AGE_DAYS || 30),
} = {}) {
  const cacheDir = path.join(dataDir, 'audio_cache');
  const sentenceCacheDir = path.join(cacheDir, 'sentences');
  const modelPath = path.join(dataDir, 'tts_models', 'fr_FR-siwis-medium.onnx');
  const workerScript = path.join(webRoot, 'scripts', 'tts_worker.py');
  const disabled = env.TTS_DISABLED === '1';
  const { pythonBin, sitePackages } = resolvePythonRuntime(webRoot, env);
  const workerExists = fs.existsSync(workerScript);
  const piperReady = fs.existsSync(modelPath);

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(sentenceCacheDir, { recursive: true });

  const inFlight = new Map();
  const pendingWorker = new Map();
  const WORKER_MAX_CONCURRENCY = 4;
  let workerActive = 0;
  const workerWaiters = [];
  let child = null;
  let rl = null;
  let seq = 0;
  let closed = false;

  function isAvailable() {
    if (typeof synthesizeImpl === 'function') return true;
    if (disabled) return false;
    return Boolean(pythonBin && workerExists);
  }

  function ensureWorker() {
    if (closed) throw new Error('tts_closed');
    if (child && !child.killed && child.exitCode === null) return child;
    if (!pythonBin || !workerExists) throw new Error('tts_runtime_unavailable');
    const spawnEnv = { ...process.env };
    if (sitePackages) {
      spawnEnv.PYTHONPATH = spawnEnv.PYTHONPATH
        ? `${sitePackages}${path.delimiter}${spawnEnv.PYTHONPATH}`
        : sitePackages;
    }
    child = spawn(pythonBin, [workerScript], {
      cwd: webRoot,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let resp;
      try { resp = JSON.parse(trimmed); } catch { return; }
      const entry = pendingWorker.get(resp.id);
      if (!entry) return;
      pendingWorker.delete(resp.id);
      clearTimeout(entry.timer);
      entry.resolve(resp);
    });
    child.stderr.on('data', (chunk) => {
      const msg = String(chunk || '').trim();
      if (msg) logger?.debug('tts.worker.stderr', { module: 'tts', data: { msg: msg.slice(0, 300) } });
    });
    child.on('exit', (code) => {
      for (const [id, entry] of pendingWorker) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`tts_worker_exited:${code}`));
      }
      pendingWorker.clear();
      rl?.close();
      rl = null;
      child = null;
    });
    return child;
  }

  function acquireWorkerSlot() {
    if (workerActive < WORKER_MAX_CONCURRENCY) {
      workerActive += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      workerWaiters.push(resolve);
    });
  }

  function releaseWorkerSlot() {
    const next = workerWaiters.shift();
    if (next) {
      next();
    } else {
      workerActive = Math.max(0, workerActive - 1);
    }
  }

  async function callWorker(payload) {
    await acquireWorkerSlot();
    try {
      return await new Promise((resolve, reject) => {
        const proc = ensureWorker();
        seq += 1;
        const id = `tts_${seq}`;
        const waitMs = Math.max(2000, (timeoutSec + 8) * 1000);
        const timer = setTimeout(() => {
          pendingWorker.delete(id);
          try { proc.kill(); } catch { /* ignore */ }
          reject(new Error('tts_worker_timeout'));
        }, waitMs);
        pendingWorker.set(id, { resolve, reject, timer });
        proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
      });
    } finally {
      releaseWorkerSlot();
    }
  }

  function resolveScope(rawScope, normalizedText) {
    if (rawScope === 'sentence') return 'sentence';
    if (rawScope === 'word') return 'word';
    // 自动兜底识别：仅当明显是整句（≥5 词且带句末标点）才进有界句子池；单词与冠词短语永进永久词池。
    const words = String(normalizedText || '').trim().split(/\s+/).filter(Boolean);
    if (words.length >= 5 && /[.!?]$/.test(String(normalizedText || '').trim())) return 'sentence';
    return 'word';
  }

  function pathsFor(key, scope = 'word') {
    const dir = scope === 'sentence' ? sentenceCacheDir : cacheDir;
    return {
      edgeFile: path.join(dir, `${key}.mp3`),
      piperFile: path.join(dir, `${key}.piper.wav`),
    };
  }

  async function pruneSentenceCache() {
    let entries;
    try {
      entries = await fsp.readdir(sentenceCacheDir);
    } catch {
      return { removed: 0 };
    }
    const items = [];
    const nowMs = Date.now();
    const maxAgeMs = Math.max(1, maxSentenceAgeDays) * 86400000;
    let removed = 0;

    for (const name of entries) {
      if (!name.endsWith('.mp3') && !name.endsWith('.wav')) continue;
      const fullPath = path.join(sentenceCacheDir, name);
      try {
        const st = await fsp.stat(fullPath);
        if (!st.isFile()) continue;
        if (nowMs - st.mtimeMs > maxAgeMs) {
          await fsp.unlink(fullPath).catch(() => {});
          removed += 1;
          continue;
        }
        items.push({ path: fullPath, name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }

    items.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    let totalBytes = items.reduce((sum, it) => sum + it.size, 0);
    let remaining = items.length;
    for (const item of items) {
      if (remaining <= maxSentenceFiles && totalBytes <= maxSentenceBytes) break;
      await fsp.unlink(item.path).catch(() => {});
      totalBytes -= item.size;
      remaining -= 1;
      removed += 1;
    }
    return { removed, remaining, totalBytes };
  }

  async function existingCache(key, scope = 'word') {
    const { edgeFile, piperFile } = pathsFor(key, scope);
    try {
      const st = await fsp.stat(edgeFile);
      if (st.size > 0) {
        if (scope === 'sentence') {
          const touch = new Date();
          await fsp.utimes(edgeFile, touch, touch).catch(() => {});
        }
        return { file: edgeFile, mime: 'audio/mpeg', provider: 'edge', cached: true };
      }
    } catch { /* miss */ }
    try {
      const st = await fsp.stat(piperFile);
      if (st.size > 44) {
        if (scope === 'sentence') {
          const touch = new Date();
          await fsp.utimes(piperFile, touch, touch).catch(() => {});
        }
        return { file: piperFile, mime: 'audio/wav', provider: 'piper', cached: true };
      }
    } catch { /* miss */ }
    return null;
  }

  /**
   * 合成或读取缓存音频。
   * @param {{text:string, voice?:string, tier?:string, scope?:'word'|'sentence', hAspire?:boolean, upgradeFallback?:boolean, prefer?:string}} opts
   */
  async function synthesize({
    text: rawText,
    voice: rawVoice = 'denise',
    tier: rawTier = 'normal',
    scope: rawScope = null,
    hAspire = false,
    upgradeFallback = false,
    prefer = env.TTS_PREFER || 'edge',
  }) {
    const voice = resolveVoice(rawVoice);
    const isZh = voice.lang === 'zh';
    const normalized = isZh
      ? normalizeChineseForSpeech(rawText)
      : normalizeFrenchForSpeech(rawText, { hAspire });
    if (!normalized) throw Object.assign(new Error('empty_tts_text'), { status: 400 });
    if (normalized.length > 300) throw Object.assign(new Error('tts_text_too_long'), { status: 400 });

    const scope = resolveScope(rawScope, normalized);
    const tier = resolveTier(rawTier);
    const key = cacheKeyFor({ voiceId: voice.id, tier, text: normalized });

    const hit = await existingCache(key, scope);
    if (hit && !(upgradeFallback && hit.provider === 'piper')) {
      return { ...hit, key, text: normalized, voice: voice.id, tier, scope };
    }

    if (!isAvailable()) {
      throw Object.assign(new Error('tts_unavailable'), { status: 503 });
    }

    const flightKey = `${scope}|${key}|${upgradeFallback ? 'up' : 'norm'}|${prefer}`;
    if (inFlight.has(flightKey)) return inFlight.get(flightKey);

    const promise = (async () => {
      const { edgeFile, piperFile } = pathsFor(key, scope);
      const allowPiper = !isZh && piperReady;
      if (typeof synthesizeImpl === 'function') {
        const res = await synthesizeImpl({
          text: normalized,
          voice,
          tier,
          scope,
          edgeFile,
          piperFile: isZh ? '' : piperFile,
          prefer,
          timeoutSec,
        });
        if (scope === 'sentence') await pruneSentenceCache();
        return { ...res, key, text: normalized, voice: voice.id, tier, scope, cached: false };
      }

      const resp = await callWorker({
        text: normalized,
        voice: voice.edgeVoice,
        tier,
        out_edge: edgeFile,
        out_piper: allowPiper ? piperFile : '',
        piper_model: allowPiper ? modelPath : '',
        timeout_sec: timeoutSec,
        prefer,
      });
      if (!resp.ok) {
        logger?.warn('tts.synth.failed', {
          module: 'tts',
          data: { text: normalized, voice: voice.id, tier, scope, error: resp.error },
        });
        throw Object.assign(new Error(resp.error || 'tts_synth_failed'), { status: 502 });
      }
      if (resp.provider === 'edge') {
        // 如之前有 Piper 兜底文件，升级后清理掉旧 wav
        fsp.unlink(piperFile).catch(() => {});
      }
      if (scope === 'sentence') await pruneSentenceCache();
      logger?.info('tts.synth.ok', {
        module: 'tts',
        data: {
          text: normalized, voice: voice.id, tier, scope, provider: resp.provider,
          edge_error: resp.edge_error || null,
        },
      });
      return {
        file: resp.file,
        mime: resp.mime,
        provider: resp.provider,
        cached: false,
        key,
        text: normalized,
        voice: voice.id,
        tier,
        scope,
      };
    })();

    inFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(flightKey);
    }
  }

  function prefetch(items = [], { voice = 'denise' } = {}) {
    if (!isAvailable() || !Array.isArray(items) || !items.length) return 0;
    const batch = items.slice(0, 36);
    let queued = 0;
    for (const item of batch) {
      const text = typeof item === 'string' ? item : item?.text;
      if (!text || !String(text).trim()) continue;
      // 严禁预取动态或整句音频，句子只在用户点播时按需合成进有界 LRU 池。
      const itemScope = typeof item === 'object' ? item.scope : null;
      if (resolveScope(itemScope, text) === 'sentence') continue;
      const itemVoice = (typeof item === 'object' && item.voice) ? item.voice : voice;
      const tier = typeof item === 'object' ? (item.tier || 'normal') : 'normal';
      const hAspire = typeof item === 'object' ? Boolean(item.h_aspire) : false;
      queued += 1;
      synthesize({ text, voice: itemVoice, tier, scope: 'word', hAspire }).catch(() => {});
    }
    return queued;
  }

  function dirStats(dir) {
    let cacheFiles = 0;
    let cacheBytes = 0;
    let edgeFiles = 0;
    let piperFiles = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.mp3') && !name.endsWith('.wav')) continue;
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) continue;
        cacheFiles += 1;
        cacheBytes += st.size;
        if (name.endsWith('.mp3')) edgeFiles += 1;
        else piperFiles += 1;
      }
    } catch { /* ignore */ }
    return { cacheFiles, cacheBytes, edgeFiles, piperFiles };
  }

  function status() {
    const wordStats = dirStats(cacheDir);
    const sentStats = dirStats(sentenceCacheDir);
    return {
      available: isAvailable(),
      default_voice: 'denise',
      voices: Object.values(TTS_VOICES).filter((v) => v.lang !== 'zh').map((v) => ({ id: v.id, label: v.label })),
      zh_voices: Object.values(TTS_VOICES).filter((v) => v.lang === 'zh').map((v) => ({ id: v.id, label: v.label })),
      tiers: TTS_TIERS,
      piper_ready: piperReady,
      cache_files: wordStats.cacheFiles,
      edge_cached: wordStats.edgeFiles,
      piper_cached: wordStats.piperFiles,
      cache_bytes: wordStats.cacheBytes,
      sentence_cache: {
        files: sentStats.cacheFiles,
        bytes: sentStats.cacheBytes,
        max_files: maxSentenceFiles,
        max_bytes: maxSentenceBytes,
        max_age_days: maxSentenceAgeDays,
      },
      timeout_sec: timeoutSec,
    };
  }

  function close() {
    closed = true;
    for (const entry of pendingWorker.values()) clearTimeout(entry.timer);
    pendingWorker.clear();
    rl?.close();
    rl = null;
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    child = null;
  }

  return {
    isAvailable,
    synthesize,
    prefetch,
    pruneSentenceCache,
    status,
    close,
    cacheDir,
    sentenceCacheDir,
  };
}
