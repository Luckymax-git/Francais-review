/**
 * 文章听写（Dictée）三段式音频合成与纯 JS 无损 MP3 拼接器（零第三方依赖）。
 * - 第 1 段：全文正常语速（1.0x）朗读
 * - 第 2 段：逐词正常语速（1.0x，减少跨词连诵，保留省音粘连）+ 标点独立合成（前后夹静音绝不连读）+ 每句读 2 遍
 * - 第 3 段：复用第 1 段常速全文音频再次朗读全文
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DICTEE_AUDIO_CONFIG = {
  part1SentenceGapMs: 750,
  partGapMs: 2800,
  wordGapMs: 320,
  beforePunctGapMs: 360,
  afterPunctGapMs: 650,
  sentenceRepeatGapMs: 3200,
  nextSentenceGapMs: 3800,
  maxCachedFiles: 30,
};

export const FRENCH_PUNCTUATION_SPEECH = {
  ',': 'virgule',
  '.': 'point',
  '?': "point d'interrogation",
  '!': "point d'exclamation",
  ';': 'point-virgule',
  ':': 'deux-points',
};

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = {
  3: [44100, 48000, 32000], // MPEG-1
  2: [22050, 24000, 16000], // MPEG-2
  0: [11025, 12000, 8000],  // MPEG-2.5
};

const DEFAULT_FRAME_HEADER = [0xff, 0xf3, 0x64, 0xc4]; // MPEG-2 Layer III, 24kHz, 48kbps, Mono (144B = 24ms)
const DEFAULT_FRAME_BYTES = 144;
const DEFAULT_FRAME_MS = 24;

/**
 * 将听写单句拆分为第 2 段使用的独立词条与标点序列：
 * - 省音粘连（l'homme / d'œuf / c'est / qu'il / j'ai）与连字符词（t-shirt / aujourd'hui）保留为一整词；
 * - 6 类核心法语标点拆为独立 punct token（只在第 2 段读出并前后加静音隔离，杜绝与邻词连诵）。
 */
export function tokenizeDicteeSentence(sentence) {
  const cleaned = String(sentence || '')
    .replace(/[\u2018\u2019\u201B\u02BC]/g, "'")
    .replace(/\u2026|\.{3}/g, '.')
    .replace(/[«»"“”()[\]]/g, ' ')
    .trim();
  if (!cleaned) return [];

  const tokens = [];
  const re = /([\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*)|([,.?!;:])/gu;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    if (m[1]) {
      tokens.push({ kind: 'word', text: m[1], speech: m[1] });
    } else if (m[2] && FRENCH_PUNCTUATION_SPEECH[m[2]]) {
      tokens.push({ kind: 'punct', text: m[2], speech: FRENCH_PUNCTUATION_SPEECH[m[2]] });
    }
  }
  return tokens;
}

function parseMpegFrameHeader(buf, offset) {
  if (offset + 4 > buf.length) return null;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;

  if (versionBits === 1 || layerBits !== 1 || sampleIdx === 3) return null;
  const sampleRate = SAMPLE_RATES[versionBits]?.[sampleIdx];
  const bitrate = versionBits === 3
    ? MPEG1_L3_BITRATES[bitrateIdx]
    : MPEG2_L3_BITRATES[bitrateIdx];
  if (!sampleRate || !bitrate) return null;

  const samplesPerFrame = versionBits === 3 ? 1152 : 576;
  const coef = versionBits === 3 ? 144 : 72;
  const frameLen = Math.floor((coef * bitrate * 1000) / sampleRate) + padding;
  const unpaddedLen = Math.floor((coef * bitrate * 1000) / sampleRate);
  if (frameLen < 16 || offset + frameLen > buf.length) return null;

  return {
    versionBits,
    layerBits,
    sampleRate,
    bitrate,
    samplesPerFrame,
    frameLen,
    unpaddedLen,
    frameDurationMs: (samplesPerFrame / sampleRate) * 1000,
    silentHeader: [b0, b1 | 0x01, b2 & 0xfd, b3],
  };
}

/**
 * 纯 JS 从 MP3 Buffer 中剥离 ID3 标签并提取完整连续 MPEG 音频帧。
 */
export function extractMpegFrames(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || '');
  if (buf.length < 16) {
    return { buffer: Buffer.alloc(0), frameCount: 0, durationMs: 0, headerInfo: null };
  }

  let start = 0;
  if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const tagSize = ((buf[6] & 0x7f) << 21)
      | ((buf[7] & 0x7f) << 14)
      | ((buf[8] & 0x7f) << 7)
      | (buf[9] & 0x7f);
    const hasFooter = (buf[5] & 0x10) !== 0;
    start = Math.min(buf.length, 10 + tagSize + (hasFooter ? 10 : 0));
  }

  let end = buf.length;
  if (end - start >= 128 && buf[end - 128] === 0x54 && buf[end - 127] === 0x41 && buf[end - 126] === 0x47) {
    end -= 128;
  }

  const slices = [];
  let headerInfo = null;
  let totalDurationMs = 0;
  let offset = start;

  while (offset + 4 <= end) {
    const info = parseMpegFrameHeader(buf, offset);
    if (!info) {
      offset += 1;
      continue;
    }
    const frameBuf = buf.subarray(offset, offset + info.frameLen);
    // 跳过仅含 Xing / Info VBR 头的空信息帧
    if (!headerInfo && (frameBuf.includes('Xing') || frameBuf.includes('Info'))) {
      offset += info.frameLen;
      continue;
    }
    if (!headerInfo) headerInfo = info;
    slices.push(frameBuf);
    totalDurationMs += info.frameDurationMs;
    offset += info.frameLen;
  }

  return {
    buffer: slices.length ? Buffer.concat(slices) : Buffer.alloc(0),
    frameCount: slices.length,
    durationMs: Math.round(totalDurationMs),
    headerInfo,
  };
}

/**
 * 构造指定毫秒数、参数严格一致的合法静音 MPEG 帧序列。
 */
export function makeSilentFrames(durationMs, headerInfo = null) {
  const ms = Math.max(0, Number(durationMs) || 0);
  if (ms === 0) return { buffer: Buffer.alloc(0), frameCount: 0, durationMs: 0 };

  const frameDurationMs = headerInfo?.frameDurationMs || DEFAULT_FRAME_MS;
  const frameBytes = headerInfo?.unpaddedLen || DEFAULT_FRAME_BYTES;
  const hdr = headerInfo?.silentHeader || DEFAULT_FRAME_HEADER;

  const count = Math.max(1, Math.round(ms / frameDurationMs));
  const unit = Buffer.alloc(frameBytes, 0);
  unit[0] = hdr[0];
  unit[1] = hdr[1];
  unit[2] = hdr[2];
  unit[3] = hdr[3];

  const out = Buffer.allocUnsafe(frameBytes * count);
  for (let i = 0; i < count; i += 1) {
    unit.copy(out, i * frameBytes);
  }
  return {
    buffer: out,
    frameCount: count,
    durationMs: Math.round(count * frameDurationMs),
  };
}

async function pruneDicteeCache(dicteeDir, maxFiles = DICTEE_AUDIO_CONFIG.maxCachedFiles) {
  let names;
  try {
    names = await fsp.readdir(dicteeDir);
  } catch {
    return 0;
  }
  const files = [];
  for (const name of names) {
    if (!name.endsWith('.mp3')) continue;
    const full = path.join(dicteeDir, name);
    try {
      const st = await fsp.stat(full);
      if (st.isFile()) files.push({ path: full, name, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  if (files.length <= maxFiles) return 0;
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  let removed = 0;
  for (const old of files.slice(maxFiles)) {
    await fsp.unlink(old.path).catch(() => {});
    removed += 1;
  }
  return removed;
}

/**
 * 一次性合成听写三段音频并拼接为单个 .mp3 文件。
 * 严格按需调用（绝不走预取队列）。
 */
export async function synthesizeDicteeAudio({
  sessionId,
  sentences = [],
  voice = 'denise',
  tts,
  dataDir,
  config = DICTEE_AUDIO_CONFIG,
  logger = null,
} = {}) {
  if (!tts) throw Object.assign(new Error('tts_unavailable'), { status: 503 });
  const cleanSentences = (sentences || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!cleanSentences.length) throw Object.assign(new Error('dictee_empty_sentences'), { status: 400 });

  const dicteeDir = path.join(dataDir, 'audio_cache', 'dictee');
  await fsp.mkdir(dicteeDir, { recursive: true });

  const clipCache = new Map();
  let detectedHeader = null;

  async function synthClip(text, scope = 'word') {
    const cacheKey = `${scope}|${text}`;
    if (clipCache.has(cacheKey)) return clipCache.get(cacheKey);
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        res = await tts.synthesize({
          text,
          voice,
          tier: 'normal',
          scope,
          prefer: 'edge',
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!res && lastErr) throw lastErr;
    if (!res?.file || (res.mime && res.mime !== 'audio/mpeg')) {
      throw Object.assign(new Error('dictee_requires_edge_mp3'), { status: 502 });
    }
    const raw = await fsp.readFile(res.file);
    const extracted = extractMpegFrames(raw);
    if (!extracted.frameCount) {
      throw Object.assign(new Error('dictee_invalid_mp3_frames'), { status: 502 });
    }
    if (!detectedHeader && extracted.headerInfo) {
      detectedHeader = extracted.headerInfo;
    }
    clipCache.set(cacheKey, extracted);
    return extracted;
  }

  // 先并行预热第 1 段各句 + 第 2 段唯一词与标点（温和并发 3 路）
  const sentenceTokenLists = cleanSentences.map((s) => tokenizeDicteeSentence(s));
  const synthQueue = cleanSentences.map((s) => ({ text: s, scope: 'sentence' }));
  const seenPart2 = new Set();
  for (const tokens of sentenceTokenLists) {
    for (const tok of tokens) {
      const k = `${tok.kind}|${tok.speech}`;
      if (seenPart2.has(k)) continue;
      seenPart2.add(k);
      synthQueue.push({ text: tok.speech, scope: 'word' });
    }
  }

  let cursor = 0;
  const workerCount = Math.min(4, synthQueue.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < synthQueue.length) {
      const item = synthQueue[cursor];
      cursor += 1;
      await synthClip(item.text, item.scope);
    }
  }));

  const parts = [];
  let totalDurationMs = 0;

  const pushSilence = (ms) => {
    if (!ms || ms <= 0) return;
    const sil = makeSilentFrames(ms, detectedHeader);
    if (sil.buffer.length) {
      parts.push(sil.buffer);
      totalDurationMs += sil.durationMs;
    }
  };

  const pushClip = (clip) => {
    if (!clip?.buffer?.length) return;
    parts.push(clip.buffer);
    totalDurationMs += clip.durationMs;
  };

  // 第 1 部分：正常语速全文
  const part1SentenceClips = cleanSentences.map((s) => clipCache.get(`sentence|${s}`));
  for (let i = 0; i < part1SentenceClips.length; i += 1) {
    if (i > 0) pushSilence(config.part1SentenceGapMs);
    pushClip(part1SentenceClips[i]);
  }

  // 第 1 段 → 第 2 段停顿
  pushSilence(config.partGapMs);

  // 第 2 部分：逐词 1.0x 消除连诵 + 标点独立前后夹静音 + 每句朗读 2 遍
  for (let sIdx = 0; sIdx < sentenceTokenLists.length; sIdx += 1) {
    if (sIdx > 0) pushSilence(config.nextSentenceGapMs);
    const tokens = sentenceTokenLists[sIdx];
    for (let rep = 0; rep < 2; rep += 1) {
      if (rep > 0) pushSilence(config.sentenceRepeatGapMs);
      for (let tIdx = 0; tIdx < tokens.length; tIdx += 1) {
        const tok = tokens[tIdx];
        const clip = clipCache.get(`word|${tok.speech}`);
        if (tok.kind === 'punct') {
          if (tIdx > 0) pushSilence(config.beforePunctGapMs);
          pushClip(clip);
          if (tIdx + 1 < tokens.length) pushSilence(config.afterPunctGapMs);
        } else {
          if (tIdx > 0 && tokens[tIdx - 1].kind !== 'punct') {
            pushSilence(config.wordGapMs);
          }
          pushClip(clip);
        }
      }
    }
  }

  // 第 2 段 → 第 3 段停顿
  pushSilence(config.partGapMs);

  // 第 3 部分：直接复用第 1 部分常速全文
  for (let i = 0; i < part1SentenceClips.length; i += 1) {
    if (i > 0) pushSilence(config.part1SentenceGapMs);
    pushClip(part1SentenceClips[i]);
  }

  const finalBuf = Buffer.concat(parts);
  const safeId = String(sessionId || 'dictee').replace(/[^A-Za-z0-9_-]/g, '');
  const fileName = `${safeId}.mp3`;
  const audioPath = path.join(dicteeDir, fileName);
  await fsp.writeFile(audioPath, finalBuf);
  await pruneDicteeCache(dicteeDir, config.maxCachedFiles);

  logger?.info('dictee.audio.ready', {
    module: 'dictee',
    data: {
      session_id: safeId,
      voice,
      sentence_count: cleanSentences.length,
      unique_clips: clipCache.size,
      duration_ms: totalDurationMs,
      bytes: finalBuf.length,
    },
  });

  return {
    audioFile: fileName,
    audioPath,
    durationMs: totalDurationMs,
    byteLength: finalBuf.length,
    uniqueClips: clipCache.size,
  };
}
