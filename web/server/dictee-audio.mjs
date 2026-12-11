/**
 * 文章听写（Dictée）三段式音频合成与纯 JS 无损 MP3 拼接器（零第三方依赖）。
 * 对齐真人法语听写标准（如 S9-Dictée）：
 * - 开篇提示：「Dictée. Première écoute.」→ 第 1 段：全文正常语速（1.0x）朗读
 * - 过渡提示：「Deuxième écoute.」→ 第 2 段：按法语意群/节奏组（2–5 词一组，介词/冠词/代词粘连不孤立，0.9x -10% 语速）+ 独立标点播报（末句附 final），每分句朗读 2 遍
 * - 尾声提示：「Dernière écoute.」→ 第 3 段：复用第 1 段常速全文音频再次朗读全文
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DICTEE_AUDIO_CONFIG = {
  includeAnnouncements: true,
  announcementGapMs: 700,
  afterAnnouncementGapMs: 1100,
  part1SentenceGapMs: 850,
  partGapMs: 2400,
  groupGapMs: 200,
  wordGapMs: 320,
  beforePunctGapMs: 150,
  afterPunctGapMs: 420,
  unitRepeatGapMs: 2600,
  nextUnitGapMs: 3600,
  sentenceRepeatGapMs: 2600,
  nextSentenceGapMs: 3600,
  part2Tier: 'dictee',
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

export const FRENCH_FINAL_PUNCTUATION_SPEECH = {
  '.': 'point final',
  '?': "point d'interrogation final",
  '!': "point d'exclamation final",
};

export const DICTEE_ANNOUNCEMENTS = {
  title: 'Dictée.',
  part1: 'Première écoute.',
  part2: 'Deuxième écoute.',
  part3: 'Dernière écoute.',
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

// 必须向前附着实词中心语的功能词与常见前置修饰词，绝不在其后切断意群
const FORWARD_BINDERS = new Set([
  // 冠词与缩合冠词
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'au', 'aux',
  // 主有、指示、疑问、泛指限定词与常用数词
  'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses',
  'notre', 'nos', 'votre', 'vos', 'leur', 'leurs',
  'ce', 'cet', 'cette', 'ces', 'quel', 'quelle', 'quels', 'quelles',
  'chaque', 'quelque', 'quelques', 'plusieurs', 'tout', 'toute', 'tous', 'toutes',
  'autre', 'autres', 'même', 'mêmes',
  'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix',
  'premier', 'première', 'deuxième', 'troisième', 'dernier', 'dernière',
  // 前置常用形容词
  'joli', 'jolie', 'jolis', 'jolies', 'beau', 'bel', 'belle', 'beaux', 'belles',
  'bon', 'bonne', 'bons', 'bonnes', 'grand', 'grande', 'grands', 'grandes',
  'petit', 'petite', 'petits', 'petites', 'nouveau', 'nouvel', 'nouvelle',
  'vieux', 'vieil', 'vieille', 'jeune', 'jeunes', 'gros', 'grosse',
  // 介词
  'à', 'de', 'en', 'dans', 'sur', 'sous', 'pour', 'par', 'avec', 'sans',
  'chez', 'vers', 'entre', 'contre', 'devant', 'derrière', 'après', 'avant',
  'depuis', 'pendant', 'malgré', 'selon', 'parmi', 'envers', 'près', 'loin',
  // 连词与关系代词
  'et', 'ou', 'mais', 'donc', 'or', 'ni', 'car', 'si', 'comme', 'quand',
  'lorsque', 'puisque', 'parce', 'que', 'qui', 'où', 'dont', 'puis', 'alors',
  // 人称/自反/中性代词、否定词与程度副词（限定助动词在 FINITE_AUX 充当切分前导）
  'je', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'ça',
  'me', 'te', 'se', 'y', 'lui', 'ne',
  'très', 'trop', 'assez', 'bien', 'plus', 'moins', 'peu', 'beaucoup', 'pas',
]);

const ELIDED_FORWARD_BINDERS = new Set([
  "c'est", "n'est", "n'a", "n'ont", "j'ai", "j'aime", "s'est", "s'il", "s'ils",
  "m'a", "t'a", "qu'il", "qu'elle", "qu'on", "qu'ils", "qu'elles", "qu'un", "qu'une",
  "d'un", "d'une", "d'autres", "jusqu'à", "jusqu'au", "jusqu'aux", "lorsqu'il", "lorsqu'elle",
]);

const QUANTIFIER_BEFORE_DE = new Set([
  'pas', 'plus', 'moins', 'beaucoup', 'peu', 'assez', 'trop', 'jamais', 'rien', 'tant', 'plein', 'autant',
]);

const GROUP_STARTER_PREPS = new Set([
  'à', 'au', 'aux', 'de', 'du', 'des', 'en', 'dans', 'sur', 'sous', 'pour', 'par',
  'avec', 'sans', 'chez', 'vers', 'entre', 'contre', 'devant', 'derrière', 'après',
  'avant', 'depuis', 'pendant', 'malgré', 'près', 'loin',
]);

const GROUP_STARTER_DETS = new Set([
  'un', 'une', 'des', 'le', 'la', 'les', 'du', 'au', 'aux',
  'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses',
  'notre', 'nos', 'votre', 'vos', 'leur', 'leurs',
  'ce', 'cet', 'cette', 'ces', 'quelques', 'plusieurs',
  'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix',
]);

const FINITE_AUX = new Set([
  'est', 'sont', 'était', 'étaient', 'a', 'ont', 'va', 'vont',
  'peut', 'peuvent', 'veut', 'veulent', 'doit', 'doivent',
]);

const CLAUSE_SPLIT_CONJS = new Set([
  'et', 'mais', 'ou', 'donc', 'car', 'puis', 'alors',
  'quand', 'lorsque', 'puisque', 'parce', 'si', 'qui', 'que', 'où',
]);

function normWordToken(w) {
  return String(w || '').trim().toLowerCase().replace(/[\u2018\u2019\u201B\u02BC]/g, "'");
}

function isForwardBinder(w) {
  const n = normWordToken(w);
  return FORWARD_BINDERS.has(n) || ELIDED_FORWARD_BINDERS.has(n);
}

/**
 * 将听写单句拆分为基础词与标点序列：
 * - 省音粘连（l'homme / d'œuf / c'est / qu'il / j'ai）与连字符词（t-shirt / aujourd'hui）保留为一整词；
 * - 6 类核心法语标点拆为独立 punct token（在第 2 段独立读出，不与邻词连诵）。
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

/**
 * 将一个听写分句内的词列划分为 2–5 词的自然法语节奏群（groupes rythmiques），
 * 保证 à / en / de / un / le / sa / ses / et 等短功能词永远与其中心实词连读成组，不产生孤立单音节词。
 */
export function segmentWordsIntoRhythmicGroups(words) {
  const list = (words || []).map((w) => String(w || '').trim()).filter(Boolean);
  if (!list.length) return [];
  if (list.length <= 4) return [list];

  const groups = [];
  let cur = [];

  for (let i = 0; i < list.length; i += 1) {
    const word = list[i];
    const remaining = list.length - i;
    if (cur.length >= 2 && remaining >= 2) {
      const prev = cur[cur.length - 1];
      const prevNorm = normWordToken(prev);
      const wNorm = normWordToken(word);
      const isQuantDe = QUANTIFIER_BEFORE_DE.has(prevNorm) && (wNorm === 'de' || wNorm.startsWith("d'"));
      const canSplitAfterPrev = !isForwardBinder(prev) && !isQuantDe;

      if (canSplitAfterPrev) {
        const shouldSplit = GROUP_STARTER_PREPS.has(wNorm)
          || GROUP_STARTER_DETS.has(wNorm)
          || FINITE_AUX.has(wNorm)
          || wNorm === "d'un"
          || wNorm === "d'une"
          || cur.length >= 4;
        if (shouldSplit) {
          groups.push(cur);
          cur = [];
        }
      }
    }
    cur.push(word);
  }
  if (cur.length) groups.push(cur);

  // 兜底合并，确保绝不留下 1 词孤立意群
  const merged = [];
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    if (g.length === 1) {
      if (i + 1 < groups.length) {
        groups[i + 1] = [...g, ...groups[i + 1]];
      } else if (merged.length > 0) {
        merged[merged.length - 1] = [...merged[merged.length - 1], ...g];
      } else {
        merged.push(g);
      }
    } else {
      merged.push(g);
    }
  }
  return merged;
}

function splitLongClauseWords(words) {
  if (words.length < 9) return [words];
  const mid = Math.floor(words.length / 2);
  let bestIdx = -1;
  let bestDist = Infinity;

  for (let i = 4; i <= words.length - 3; i += 1) {
    const wn = normWordToken(words[i]);
    if (CLAUSE_SPLIT_CONJS.has(wn)) {
      const dist = Math.abs(i - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }
  if (bestIdx === -1) return [words];
  return [
    ...splitLongClauseWords(words.slice(0, bestIdx)),
    ...splitLongClauseWords(words.slice(bestIdx)),
  ];
}

/**
 * 将一句法语听写拆分为第 2 段使用的分句单元（每单元朗读两遍），
 * 每个分句再细分为自然的法语节奏组并附带延续升调标点与尾标点播报词。
 */
export function splitDicteeSentenceIntoUnits(sentence, { isLastSentence = false } = {}) {
  const tokens = tokenizeDicteeSentence(sentence);
  if (!tokens.length) return [];

  const rawClauses = [];
  let curWords = [];
  for (const tok of tokens) {
    if (tok.kind === 'word') {
      curWords.push(tok.text);
    } else if (tok.kind === 'punct') {
      if (curWords.length || rawClauses.length === 0) {
        rawClauses.push({ words: curWords, endPunct: tok.text });
        curWords = [];
      } else if (rawClauses.length > 0) {
        rawClauses[rawClauses.length - 1].endPunct = tok.text;
      }
    }
  }
  if (curWords.length) {
    rawClauses.push({ words: curWords, endPunct: null });
  }

  const flatUnits = [];
  for (const clause of rawClauses) {
    const wordSlices = splitLongClauseWords(clause.words);
    for (let i = 0; i < wordSlices.length; i += 1) {
      if (!wordSlices[i].length) continue;
      flatUnits.push({
        words: wordSlices[i],
        endPunct: i === wordSlices.length - 1 ? clause.endPunct : null,
      });
    }
  }

  return flatUnits.map((u, idx) => {
    const isFinalUnitOfDictation = isLastSentence && idx === flatUnits.length - 1;
    const endPunctSpeech = u.endPunct
      ? (isFinalUnitOfDictation && FRENCH_FINAL_PUNCTUATION_SPEECH[u.endPunct]
        ? FRENCH_FINAL_PUNCTUATION_SPEECH[u.endPunct]
        : FRENCH_PUNCTUATION_SPEECH[u.endPunct] || null)
      : null;

    const groups = segmentWordsIntoRhythmicGroups(u.words);
    const groupSpeeches = groups.map((g, gIdx) => {
      const text = g.join(' ');
      const isLastGroup = gIdx === groups.length - 1;
      if (!isLastGroup || !u.endPunct || u.endPunct === ',' || u.endPunct === ';' || u.endPunct === ':') {
        return `${text},`;
      }
      if (u.endPunct === '?') return `${text} ?`;
      if (u.endPunct === '!') return `${text} !`;
      return `${text}.`;
    });

    return {
      words: u.words,
      groups,
      groupSpeeches,
      endPunct: u.endPunct,
      endPunctSpeech,
    };
  });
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

  async function synthClip(text, scope = 'word', tier = 'normal') {
    const cacheKey = `${scope}|${tier}|${text}`;
    if (clipCache.has(cacheKey)) return clipCache.get(cacheKey);
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        res = await tts.synthesize({
          text,
          voice,
          tier,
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

  const includeAnnouncements = config.includeAnnouncements !== false;
  const part2Tier = config.part2Tier || 'dictee';
  const sentenceUnits = cleanSentences.map((s, idx) =>
    splitDicteeSentenceIntoUnits(s, { isLastSentence: idx === cleanSentences.length - 1 }));

  const synthQueue = [];
  const seenQueueKeys = new Set();
  const enqueue = (text, scope, tier) => {
    const k = `${scope}|${tier}|${text}`;
    if (!text || seenQueueKeys.has(k)) return;
    seenQueueKeys.add(k);
    synthQueue.push({ text, scope, tier });
  };

  if (includeAnnouncements) {
    for (const label of Object.values(DICTEE_ANNOUNCEMENTS)) {
      enqueue(label, 'word', 'normal');
    }
  }
  for (const s of cleanSentences) {
    enqueue(s, 'sentence', 'normal');
  }
  for (const units of sentenceUnits) {
    for (const unit of units) {
      for (const gs of unit.groupSpeeches) {
        enqueue(gs, 'sentence', part2Tier);
      }
      if (unit.endPunctSpeech) {
        enqueue(unit.endPunctSpeech, 'word', 'normal');
      }
    }
  }

  let cursor = 0;
  const workerCount = Math.min(4, synthQueue.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < synthQueue.length) {
      const item = synthQueue[cursor];
      cursor += 1;
      await synthClip(item.text, item.scope, item.tier);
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

  const announcementGapMs = config.announcementGapMs ?? 700;
  const afterAnnouncementGapMs = config.afterAnnouncementGapMs ?? 1100;
  const part1SentenceGapMs = config.part1SentenceGapMs ?? 850;
  const partGapMs = config.partGapMs ?? 2400;
  const groupGapMs = config.groupGapMs ?? 200;
  const beforePunctGapMs = config.beforePunctGapMs ?? 150;
  const unitRepeatGapMs = config.unitRepeatGapMs ?? config.sentenceRepeatGapMs ?? 2600;
  const nextUnitGapMs = config.nextUnitGapMs ?? config.nextSentenceGapMs ?? 3600;

  // 开篇提示 + 第 1 部分：正常语速全文
  if (includeAnnouncements) {
    pushClip(clipCache.get(`word|normal|${DICTEE_ANNOUNCEMENTS.title}`));
    pushSilence(announcementGapMs);
    pushClip(clipCache.get(`word|normal|${DICTEE_ANNOUNCEMENTS.part1}`));
    pushSilence(afterAnnouncementGapMs);
  }
  const part1SentenceClips = cleanSentences.map((s) => clipCache.get(`sentence|normal|${s}`));
  for (let i = 0; i < part1SentenceClips.length; i += 1) {
    if (i > 0) pushSilence(part1SentenceGapMs);
    pushClip(part1SentenceClips[i]);
  }

  // 第 1 段 → 第 2 段停顿
  pushSilence(partGapMs);

  // 第 2 部分：法语节奏组（意群连读，0.9x）+ 标点独立播报，每分句朗读 2 遍
  if (includeAnnouncements) {
    pushClip(clipCache.get(`word|normal|${DICTEE_ANNOUNCEMENTS.part2}`));
    pushSilence(afterAnnouncementGapMs);
  }
  const allUnits = sentenceUnits.flat();
  for (let uIdx = 0; uIdx < allUnits.length; uIdx += 1) {
    if (uIdx > 0) pushSilence(nextUnitGapMs);
    const unit = allUnits[uIdx];
    for (let rep = 0; rep < 2; rep += 1) {
      if (rep > 0) pushSilence(unitRepeatGapMs);
      for (let gIdx = 0; gIdx < unit.groupSpeeches.length; gIdx += 1) {
        if (gIdx > 0) pushSilence(groupGapMs);
        pushClip(clipCache.get(`sentence|${part2Tier}|${unit.groupSpeeches[gIdx]}`));
      }
      if (unit.endPunctSpeech) {
        pushSilence(beforePunctGapMs);
        pushClip(clipCache.get(`word|normal|${unit.endPunctSpeech}`));
      }
    }
  }

  // 第 2 段 → 第 3 段停顿
  pushSilence(partGapMs);

  // 尾声提示 + 第 3 部分：直接复用第 1 部分常速全文
  if (includeAnnouncements) {
    pushClip(clipCache.get(`word|normal|${DICTEE_ANNOUNCEMENTS.part3}`));
    pushSilence(afterAnnouncementGapMs);
  }
  for (let i = 0; i < part1SentenceClips.length; i += 1) {
    if (i > 0) pushSilence(part1SentenceGapMs);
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
      unit_count: allUnits.length,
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
