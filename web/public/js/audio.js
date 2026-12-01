/**
 * 前端法语语音引擎控制器：
 * - 4 档混合变速：0.65x（基于 0.8x 原生慢音）/ 0.80x（原生慢音）/ 1.00x（原生常速）/ 1.15x（基于 1.0x 原音）
 * - 单实例播放防串音 + Alt+R / R 重播 + [ / ] 切速 + 后台预取未来题音频
 */
import { el, icon, toast } from './ui.js';
import { getAuthHeaders, getConnectionConfig, resolveApiUrl } from './api.js';

export const RATE_OPTIONS = [
  { value: 0.65, label: '0.65x', title: '0.65x 精听' },
  { value: 0.8, label: '0.80x', title: '0.80x 教学慢速（原生合成）' },
  { value: 1, label: '1.00x', title: '1.00x 标准常速' },
  { value: 1.15, label: '1.15x', title: '1.15x 进阶流利' },
];

const RATE_STORAGE_KEY = 'fr_tts_rate';
let activeAudio = null;
let activeObjectUrl = null;
let playSeq = 0;
let primaryHandler = null;
let keyBound = false;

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

export async function playFrench({ text, hAspire = false, voice = 'denise', rate = 1, scope = null, onState = null } = {}) {
  if (!text || typeof Audio === 'undefined') return;
  stopActiveAudio();
  const seqToken = playSeq;
  const rawUrl = audioUrlFor({ text, voice, rate, hAspire, scope });
  const conn = getConnectionConfig();
  const useFetchBlob = Boolean(conn.baseUrl || conn.token);
  let srcUrl = resolveApiUrl(rawUrl);

  onState?.('loading');

  if (useFetchBlob && typeof fetch === 'function') {
    try {
      const res = await fetch(srcUrl, { headers: getAuthHeaders() });
      if (!res.ok) throw new Error(`tts_http_${res.status}`);
      const blob = await res.blob();
      if (seqToken !== playSeq) return;
      activeObjectUrl = URL.createObjectURL(blob);
      srcUrl = activeObjectUrl;
    } catch {
      if (seqToken === playSeq) {
        onState?.('error');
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
      stopActiveAudio();
      onState?.('error');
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
