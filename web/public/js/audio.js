/**
 * 前端法语语音引擎控制器：
 * - 4 档混合变速：0.65x（基于 0.8x 原生慢音）/ 0.80x（原生慢音）/ 1.00x（原生常速）/ 1.15x（基于 1.0x 原音）
 * - 单实例播放防串音 + Alt+R / R 重播 + [ / ] 切速 + 后台预取未来题音频
 */
import { el, icon, toast } from './ui.js';
import { getAuthHeaders, getConnectionConfig, resolveApiUrl } from './api.js';
import { captureClientError } from './error-log.js';

export const RATE_OPTIONS = [
  { value: 0.65, label: '0.65x', title: '0.65x 精听' },
  { value: 0.8, label: '0.80x', title: '0.80x 教学慢速（原生合成）' },
  { value: 1, label: '1.00x', title: '1.00x 标准常速' },
  { value: 1.15, label: '1.15x', title: '1.15x 进阶流利' },
];

const RATE_STORAGE_KEY = 'fr_tts_rate';
const MAX_AUDIO_BLOB_CACHE = 120;
const RETRYABLE_TTS_STATUSES = new Set([500, 502, 503, 504]);
const audioBlobCache = new Map();
let activeAudio = null;
let activeObjectUrl = null;
let playSeq = 0;
let primaryHandler = null;
let keyBound = false;

function getCachedAudioBlob(cacheKey) {
  if (!audioBlobCache.has(cacheKey)) return null;
  const blob = audioBlobCache.get(cacheKey);
  audioBlobCache.delete(cacheKey);
  audioBlobCache.set(cacheKey, blob);
  return blob;
}

function setCachedAudioBlob(cacheKey, blob) {
  if (!blob) return;
  if (audioBlobCache.has(cacheKey)) audioBlobCache.delete(cacheKey);
  audioBlobCache.set(cacheKey, blob);
  while (audioBlobCache.size > MAX_AUDIO_BLOB_CACHE) {
    const oldest = audioBlobCache.keys().next().value;
    audioBlobCache.delete(oldest);
  }
}

export function normalizeRate(raw) {
  const n = Number(raw);
  return [0.65, 0.8, 1, 1.15].includes(n) ? n : 1;
}

export function getSavedRate(ctx = null) {
  const fromSettings = ctx?.state?.bootstrap?.settings?.tts_rate;
  if (fromSettings !== undefined && fromSettings !== null) return normalizeRate(fromSettings);
  try {
    const saved = localStorage.getItem(RATE_STORAGE_KEY);
    if (saved) return normalizeRate(saved);
  } catch { /* ignore */ }
  return 1;
}

export function getVoice(ctx = null) {
  return ctx?.state?.bootstrap?.settings?.tts_voice || 'denise';
}

export function isAutoplayEnabled(ctx = null) {
  const val = ctx?.state?.bootstrap?.settings?.audio_autoplay;
  return val === undefined ? true : Boolean(val);
}

export function tierForRate(rate) {
  return normalizeRate(rate) <= 0.85 ? 'slow' : 'normal';
}

export function playbackRateFor(rate) {
  const r = normalizeRate(rate);
  if (r === 0.65) return 0.65 / 0.8; // 0.8125 over native 0.8x audio
  if (r === 0.8) return 1.0;
  if (r === 1.15) return 1.15;
  return 1.0;
}

export function audioUrlFor({ text, voice = 'denise', rate = 1, hAspire = false, scope = null } = {}) {
  const tier = tierForRate(rate);
  const params = new URLSearchParams({
    text: String(text || ''),
    voice: String(voice || 'denise'),
    tier,
    h_aspire: hAspire ? '1' : '0',
  });
  if (scope === 'word' || scope === 'sentence') params.set('scope', scope);
  return `/api/tts/audio?${params.toString()}`;
}

export function stopActiveAudio() {
  playSeq += 1;
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  }
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.src = '';
    } catch { /* ignore */ }
    activeAudio = null;
  }
  if (activeObjectUrl) {
    try { URL.revokeObjectURL(activeObjectUrl); } catch { /* ignore */ }
    activeObjectUrl = null;
  }
}

export function clearPrimaryAudio() {
  primaryHandler = null;
}

function bindGlobalKeys() {
  if (keyBound || typeof document === 'undefined') return;
  keyBound = true;
  document.addEventListener('keydown', (event) => {
    if (!primaryHandler) return;
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (event.altKey && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      primaryHandler.play();
      return;
    }
    if (typing || event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key.toLowerCase() === 'r') {
      event.preventDefault();
      primaryHandler.play();
    } else if (event.key === '[') {
      event.preventDefault();
      primaryHandler.stepRate(-1);
    } else if (event.key === ']') {
      event.preventDefault();
      primaryHandler.stepRate(1);
    }
  });
}

export async function fetchAudioBlobWithRetry(
  srcUrl,
  {
    headers = {},
    fetchImpl = globalThis.fetch,
    maxAttempts = 3,
    retryDelaysMs = [700, 1800],
    shouldAbort = () => false,
  } = {},
) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (shouldAbort()) {
      throw Object.assign(new Error('tts_aborted'), { aborted: true, attempts: attempt - 1 });
    }
    try {
      const res = await fetchImpl(srcUrl, { headers });
      if (!res.ok) {
        const err = Object.assign(new Error(`tts_http_${res.status}`), {
          status: res.status,
          attempts: attempt,
        });
        if (!RETRYABLE_TTS_STATUSES.has(res.status) || attempt >= maxAttempts) {
          throw err;
        }
        lastError = err;
      } else {
        const blob = await res.blob();
        return blob;
      }
    } catch (error) {
      if (error?.aborted || error?.name === 'AbortError' || shouldAbort()) {
        throw Object.assign(error instanceof Error ? error : new Error('tts_aborted'), {
          aborted: true,
          attempts: attempt,
        });
      }
      if (error?.status && !RETRYABLE_TTS_STATUSES.has(error.status)) {
        error.attempts = attempt;
        throw error;
      }
      lastError = error instanceof Error ? error : new Error(String(error || 'tts_fetch_failed'));
      lastError.attempts = attempt;
      if (attempt >= maxAttempts) {
        throw lastError;
      }
    }

    const delay = retryDelaysMs[attempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 700;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (shouldAbort()) {
      throw Object.assign(new Error('tts_aborted'), { aborted: true, attempts: attempt });
    }
  }
  throw lastError || Object.assign(new Error('tts_fetch_failed'), { attempts: maxAttempts });
}

export async function playFrench({ text, hAspire = false, voice = 'denise', rate = 1, scope = null, onState = null } = {}) {
  if (!text || typeof Audio === 'undefined') return;
  stopActiveAudio();
  const seqToken = playSeq;
  const rawUrl = audioUrlFor({ text, voice, rate, hAspire, scope });
  const conn = getConnectionConfig();
  const useFetchBlob = Boolean(conn.baseUrl || conn.token);
  let srcUrl = resolveApiUrl(rawUrl);

  onState?.('loading');

  const cachedBlob = getCachedAudioBlob(rawUrl);
  if (cachedBlob) {
    activeObjectUrl = URL.createObjectURL(cachedBlob);
    srcUrl = activeObjectUrl;
  } else if (useFetchBlob && typeof fetch === 'function') {
    try {
      const blob = await fetchAudioBlobWithRetry(srcUrl, {
        headers: getAuthHeaders(),
        shouldAbort: () => seqToken !== playSeq,
      });
      if (seqToken !== playSeq) return;
      setCachedAudioBlob(rawUrl, blob);
      activeObjectUrl = URL.createObjectURL(blob);
      srcUrl = activeObjectUrl;
    } catch (err) {
      if (seqToken === playSeq && !err?.aborted) {
        onState?.('error');
        captureClientError('audio', err?.message || '语音加载失败', {
          stage: 'fetch_blob',
          status: err?.status ?? 0,
          error_name: err?.name || 'Error',
          error_message: err?.message || '',
          attempts: err?.attempts ?? 1,
          voice,
          tier: tierForRate(rate),
          scope: scope || 'auto',
          text_len: String(text || '').length,
          online: typeof navigator !== 'undefined' ? navigator.onLine : null,
        });
        toast('语音加载失败，请检查云端连接或访问口令', { type: 'err', timeout: 2500 });
      }
      return;
    }
  }

  if (seqToken !== playSeq) return;
  const audio = new Audio(srcUrl);
  audio.preservesPitch = true;
  audio.mozPreservesPitch = true;
  audio.webkitPreservesPitch = true;
  audio.playbackRate = playbackRateFor(rate);
  activeAudio = audio;

  audio.addEventListener('playing', () => {
    if (activeAudio === audio) onState?.('playing');
  });
  audio.addEventListener('ended', () => {
    if (activeAudio === audio) {
      stopActiveAudio();
      onState?.('idle');
    }
  });
  audio.addEventListener('error', () => {
    if (activeAudio === audio) {
      const mediaCode = audio.error?.code ?? null;
      stopActiveAudio();
      onState?.('error');
      captureClientError('audio', '音频元素解码或播放失败', {
        stage: 'element_error',
        media_code: mediaCode,
        voice,
        tier: tierForRate(rate),
        scope: scope || 'auto',
      });
      toast('语音加载失败，请检查服务或网络', { type: 'err', timeout: 2500 });
    }
  });

  try {
    await audio.play();
  } catch (error) {
    if (activeAudio === audio) {
      stopActiveAudio();
      onState?.('idle');
    }
    // 浏览器拦截无交互自动播放时不弹错误提示，由用户手动点击即可。
    if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') {
      onState?.('error');
    }
  }
}

export function prefetchAudio(items = [], { ctx = null } = {}) {
  if (!Array.isArray(items) || !items.length || typeof fetch === 'undefined') return;
  const ttsOk = ctx?.state?.bootstrap?.tts?.available;
  if (ttsOk === false) return;
  const voice = getVoice(ctx);
  const rate = getSavedRate(ctx);
  const tier = tierForRate(rate);
  const payload = items.slice(0, 6)
    .filter((item) => item?.scope !== 'sentence')
    .map((item) => ({
      text: typeof item === 'string' ? item : item.text,
      h_aspire: Boolean(item?.h_aspire),
      scope: item?.scope || 'word',
      tier,
    }))
    .filter((item) => item.text);
  if (!payload.length) return;
  fetch(resolveApiUrl('/api/tts/prefetch'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify({ items: payload, voice }),
  }).catch(() => {});
}

export function renderAudioBar({
  text,
  hAspire = false,
  autoPlay = false,
  compact = false,
  primary = true,
  scope = null,
  label = '朗读',
  ctx = null,
  onRateChange = null,
} = {}) {
  bindGlobalKeys();
  if (!text) return null;
  if (ctx?.state?.bootstrap?.tts?.available === false) return null;

  let currentRate = getSavedRate(ctx);
  let state = 'idle';

  const statusText = el('span', { class: 'audio-status' }, label);
  const playBtn = el('button', {
    class: `audio-play-btn ${compact ? 'compact' : ''}`,
    type: 'button',
    'aria-label': `${label}（快捷键 Alt+R）`,
    title: '重播法语读音（Alt+R 或 R）',
  },
  el('span', { class: 'audio-icon', html: icon('volume', compact ? 16 : 18), 'aria-hidden': 'true' }),
  statusText,
  compact ? null : el('span', { class: 'kbd-chip', 'aria-hidden': 'true' }, 'R'));

  const setPlayState = (next) => {
    state = next;
    playBtn.classList.toggle('loading', next === 'loading');
    playBtn.classList.toggle('playing', next === 'playing');
    playBtn.classList.toggle('error', next === 'error');
    if (next === 'loading') statusText.textContent = '合成中…';
    else if (next === 'playing') statusText.textContent = '播放中';
    else if (next === 'error') statusText.textContent = '重试';
    else statusText.textContent = label;
  };

  const triggerPlay = () => {
    playFrench({
      text,
      hAspire,
      voice: getVoice(ctx),
      rate: currentRate,
      scope,
      onState: setPlayState,
    });
  };

  playBtn.addEventListener('click', (event) => {
    event.preventDefault();
    triggerPlay();
  });

  const speedWrap = el('div', { class: 'speed-pills', role: 'group', 'aria-label': '朗读语速' });
  const pillButtons = [];

  const applyRate = (nextRate, { replay = true } = {}) => {
    currentRate = normalizeRate(nextRate);
    try { localStorage.setItem(RATE_STORAGE_KEY, String(currentRate)); } catch { /* ignore */ }
    if (ctx?.state?.bootstrap?.settings) {
      ctx.state.bootstrap.settings.tts_rate = currentRate;
    }
    for (const b of pillButtons) {
      const active = Number(b.dataset.rate) === currentRate;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }
    onRateChange?.(currentRate);
    if (replay) triggerPlay();
  };

  for (const opt of RATE_OPTIONS) {
    const active = opt.value === currentRate;
    const btn = el('button', {
      class: `speed-pill ${active ? 'active' : ''}`,
      type: 'button',
      title: opt.title,
      'aria-pressed': String(active),
      dataset: { rate: String(opt.value) },
      onclick: (event) => {
        event.preventDefault();
        applyRate(opt.value, { replay: true });
      },
    }, opt.label);
    pillButtons.push(btn);
    speedWrap.append(btn);
  }

  if (primary) {
    primaryHandler = {
      play: triggerPlay,
      stepRate: (delta) => {
        const idx = RATE_OPTIONS.findIndex((o) => o.value === currentRate);
        const nextIdx = Math.max(0, Math.min(RATE_OPTIONS.length - 1, (idx === -1 ? 2 : idx) + delta));
        if (nextIdx !== idx) applyRate(RATE_OPTIONS[nextIdx].value, { replay: true });
      },
    };
  }

  const bar = el('div', { class: `audio-bar ${compact ? 'compact' : ''}` },
    playBtn,
    speedWrap,
  );

  if (autoPlay && isAutoplayEnabled(ctx)) {
    setTimeout(() => {
      if (bar.isConnected) triggerPlay();
    }, 30);
  }

  return bar;
}

export async function preloadAudioBlob({
  text,
  voice = 'denise',
  rate = 1,
  hAspire = false,
  scope = 'word',
} = {}) {
  if (!text || typeof fetch !== 'function') return { ok: false, cached: false, error: 'unavailable' };
  const safeScope = scope === 'sentence' ? 'word' : (scope || 'word');
  const rawUrl = audioUrlFor({ text, voice, rate, hAspire, scope: safeScope });
  if (getCachedAudioBlob(rawUrl)) return { ok: true, cached: true };
  try {
    const blob = await fetchAudioBlobWithRetry(resolveApiUrl(rawUrl), {
      headers: getAuthHeaders(),
      maxAttempts: 2,
      retryDelaysMs: [500],
    });
    setCachedAudioBlob(rawUrl, blob);
    return { ok: true, cached: false };
  } catch (error) {
    return { ok: false, cached: false, error: error?.message || 'preload_failed' };
  }
}

export async function playBilingualAudio({
  text,
  lang = 'fr',
  voice = null,
  rate = 1,
  hAspire = false,
  scope = 'word',
  onState = null,
} = {}) {
  if (!text) return;
  const isZh = String(lang || 'fr').toLowerCase() === 'zh';
  const resolvedVoice = voice || (isZh ? 'zh_xiaoxiao' : 'denise');
  if (!isZh) {
    return playFrench({ text, hAspire, voice: resolvedVoice, rate, scope, onState });
  }
  stopActiveAudio();
  const seqToken = playSeq;
  const rawUrl = audioUrlFor({ text, voice: resolvedVoice, rate: 1, hAspire: false, scope: 'word' });
  onState?.('loading');
  let blob = getCachedAudioBlob(rawUrl);
  if (!blob && typeof fetch === 'function') {
    try {
      blob = await fetchAudioBlobWithRetry(resolveApiUrl(rawUrl), {
        headers: getAuthHeaders(),
        maxAttempts: 2,
        retryDelaysMs: [500],
        shouldAbort: () => seqToken !== playSeq,
      });
      if (seqToken !== playSeq) return;
      setCachedAudioBlob(rawUrl, blob);
    } catch {
      blob = null;
    }
  }
  if (seqToken !== playSeq) return;
  if (blob && typeof Audio !== 'undefined') {
    activeObjectUrl = URL.createObjectURL(blob);
    const audio = new Audio(activeObjectUrl);
    audio.playbackRate = playbackRateFor(rate);
    activeAudio = audio;
    audio.addEventListener('playing', () => { if (activeAudio === audio) onState?.('playing'); });
    audio.addEventListener('ended', () => {
      if (activeAudio === audio) {
        stopActiveAudio();
        onState?.('idle');
      }
    });
    audio.addEventListener('error', () => {
      if (activeAudio === audio) {
        stopActiveAudio();
        onState?.('error');
      }
    });
    try {
      await audio.play();
      return;
    } catch (error) {
      if (activeAudio === audio) {
        stopActiveAudio();
        onState?.('idle');
      }
      if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return;
    }
  }
  // 中文系统语音兜底（仅当服务端 Edge TTS 离线不可用时）
  if (typeof window !== 'undefined' && window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
    try {
      const utter = new SpeechSynthesisUtterance(String(text));
      utter.lang = 'zh-CN';
      utter.rate = Math.max(0.7, Math.min(1.3, Number(rate) || 1));
      utter.onstart = () => onState?.('playing');
      utter.onend = () => onState?.('idle');
      utter.onerror = () => onState?.('error');
      window.speechSynthesis.speak(utter);
      return;
    } catch { /* fall through */ }
  }
  onState?.('error');
  toast('中文语音加载失败', { type: 'err', timeout: 2200 });
}
