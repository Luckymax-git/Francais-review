/**
 * 类 Duolingo 渐进新词脚手架题型（纯离线规则驱动，100% 确定性，零额外音频存储）：
 * 1. match_pairs：多词法中快配板（点击法语直接复用已缓存的单词标准音频）
 * 2. tile_spell：音节/词块点选拼词（冠词+音节切分，混入反性冠词/形近干扰块，可切换键盘）
 */
import { nfc, normalizeKey, stripAccents } from './text.mjs';
import { shuffle } from './utils.mjs';
import { isNounAnswerEntry, nounAcceptedAnswers, nounArticleHint } from './nouns.mjs';
import { isPossessiveEntry } from './possessive.mjs';
import { canonicalWordSpeech } from './french-speech.mjs';
import { formatCompactWordDisplay } from './french-inflection.mjs';
import { redactGenderFromPosLabel } from './morphology-questions.mjs';

const VOWEL_RE = /[aeiouyàâäéèêëîïôöùûüÿœæ]/i;
const ELISION_PREFIX_RE = /^([cdjlmnst]|qu)['’](.+)$/i;

/** 将单个法语词按音节/2-4 字母片段切分为拼词词块，保持无损拼接。 */
function splitSingleFrenchWord(word) {
  const s = nfc(String(word || '')).trim();
  if (!s) return [];

  // 若词内部还有省音或连字符（如 petite-fille, aujourd'hui），先在边界切开再细分长段
  if (s.includes('-')) {
    const parts = s.split('-');
    const out = [];
    parts.forEach((p, idx) => {
      const piece = idx < parts.length - 1 ? `${p}-` : p;
      if (piece.length > 5 && idx < parts.length - 1) {
        const sub = splitSingleFrenchWord(p);
        sub[sub.length - 1] += '-';
        out.push(...sub);
      } else if (piece.length > 5) {
        out.push(...splitSingleFrenchWord(piece));
      } else {
        out.push(piece);
      }
    });
    return out.filter(Boolean);
  }

  const chunks = [];
  let i = 0;
  while (i < s.length) {
    // 尝试在元音+辅音后切分：保留自然音节感，每块尽量 2–4 字符
    let end = i + 2;
    if (s.length - i <= 4) {
      end = s.length;
    } else {
      // 从 i+1 找第一个元音块结尾，再多吞最多 1 个闭音节辅音
      let v = i;
      while (v < s.length && !VOWEL_RE.test(s[v])) v += 1;
      while (v < s.length && VOWEL_RE.test(s[v])) v += 1;
      end = v;
      // 若后续还有两个以上辅音，或者尾部只剩单个字母，则吸收 1 个辅音
      if (end < s.length) {
        const next1 = s[end];
        const next2 = s[end + 1];
        if (!VOWEL_RE.test(next1) && (!next2 || !VOWEL_RE.test(next2) || end - i < 2)) {
          end += 1;
        }
      }
      if (end <= i) end = Math.min(s.length, i + 3);
      if (end - i > 4) end = i + 3;
      if (s.length - end === 1) end = s.length;
    }
    chunks.push(s.slice(i, end));
    i = end;
  }

  // 短词（2–4 字符）若仅切出 1 块，拆成 2 块确保必须手动拼装
  if (chunks.length === 1 && s.length >= 2) {
    const mid = Math.ceil(s.length / 2);
    return [s.slice(0, mid), s.slice(mid)];
  }
  return chunks.filter(Boolean);
}

/**
 * 将法语目标词/短语拆分为无损音节/词块序列：
 * 每个词块 `{ text, label, article }` 满足 `tiles.map(t => t.text).join('') === target`。
 */
export function splitFrenchIntoTiles(targetRaw) {
  const target = nfc(String(targetRaw || '')).replace(/\s+/g, ' ').trim();
  if (!target) return [];

  const tokens = target.split(' ').filter(Boolean);
  // 3 词以上短语直接按词拆分（首/中间词带尾随空格），避免碎块过多
  if (tokens.length >= 3) {
    return tokens.map((tok, idx) => ({
      id: `t${idx}`,
      text: idx < tokens.length - 1 ? `${tok} ` : tok,
      label: tok,
      article: idx === 0,
    }));
  }

  const rawPieces = [];
  tokens.forEach((tok, tokIdx) => {
    const trailingSpace = tokIdx < tokens.length - 1;
    const isLastToken = tokIdx === tokens.length - 1;
    const elisionMatch = tok.match(ELISION_PREFIX_RE);
    if (elisionMatch) {
      const prefix = `${elisionMatch[1]}'`;
      const rest = elisionMatch[2];
      rawPieces.push({ text: prefix, label: prefix, article: true });
      const sub = splitSingleFrenchWord(rest);
      sub.forEach((chunk, cIdx) => {
        const suffix = (trailingSpace && cIdx === sub.length - 1) ? ' ' : '';
        rawPieces.push({ text: `${chunk}${suffix}`, label: chunk, article: false });
      });
      return;
    }

    if (trailingSpace && tok.length <= 5) {
      // 短前置词/冠词（un, une, le, la, les, des, du, ce, mon...）整体作一块并携带尾空格
      rawPieces.push({ text: `${tok} `, label: tok, article: true });
      return;
    }

    const sub = splitSingleFrenchWord(tok);
    sub.forEach((chunk, cIdx) => {
      const suffix = (!isLastToken && cIdx === sub.length - 1) ? ' ' : '';
      rawPieces.push({ text: `${chunk}${suffix}`, label: chunk, article: false });
    });
  });

  return rawPieces.map((p, idx) => ({ ...p, id: `t${idx}` }));
}

export function joinTileTexts(tilesOrTexts) {
  if (!Array.isArray(tilesOrTexts)) return '';
  return tilesOrTexts
    .map((item) => (typeof item === 'string' ? item : String(item?.text || '')))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function tileSpellTargetForWord(word) {
  if (!word || isPossessiveEntry(word)) return null;
  const noun = isNounAnswerEntry(word);
  const genderKnown = ['m', 'f', 'epicene', 'both'].includes(String(word.gender || ''));
  if (noun) {
    if (!genderKnown) {
      const target = nfc(String(word.lemma || '')).trim();
      return target ? { target, accepted: [target], articleHint: nounArticleHint(word) } : null;
    }
    const variants = nounAcceptedAnswers(word);
    if (!variants.length) return null;
    // 优先选 answer_display；若是 "un/une journalist" 等含逗号/斜杠的压缩形式，取第一个可用变体（单式）
    const preferred = variants.includes(word.answer_display) ? word.answer_display : variants[0];
    if (!preferred || /[,/]/.test(preferred)) return null;
    return { target: preferred, accepted: variants, articleHint: nounArticleHint(word) };
  }
  const lemma = nfc(String(word.lemma || '')).trim();
  const base = word.answer_display && !/[,/]/.test(word.answer_display)
    ? nfc(String(word.answer_display)).trim()
    : lemma;
  if (!base) return null;
  const accepted = [...new Set([base, ...(Array.isArray(word.accepted) ? word.accepted : [])])];
  return { target: base, accepted, articleHint: undefined };
}

export function canTileSpell(word) {
  const spec = tileSpellTargetForWord(word);
  if (!spec) return false;
  return splitFrenchIntoTiles(spec.target).length >= 2;
}

const OPPOSITE_ARTICLE = {
  'un ': 'une ',
  'une ': 'un ',
  'le ': 'la ',
  'la ': 'le ',
  'du ': 'de la ',
  "l'": 'le ',
};

function accentDistractorChunk(chunk) {
  const s = String(chunk || '');
  const swaps = [
    ['é', 'e'], ['è', 'e'], ['ê', 'e'], ['à', 'a'], ['â', 'a'],
    ['ç', 'c'], ['î', 'i'], ['ô', 'o'], ['ù', 'u'], ['û', 'u'],
    ['e', 'é'], ['c', 'ç'],
  ];
  for (const [from, to] of swaps) {
    if (s.includes(from)) return s.replace(from, to);
  }
  return null;
}

export function buildTileSpell(word, knownWords = [], { rng = Math.random } = {}) {
  const spec = tileSpellTargetForWord(word);
  if (!spec) return null;
  const targetTiles = splitFrenchIntoTiles(spec.target);
  if (targetTiles.length < 2) return null;

  const distractors = [];
  const usedLabels = new Set(targetTiles.map((t) => t.label));

  // 1. 名词带冠词时加入反性冠词干扰块，强化性数辨别
  const first = targetTiles[0];
  if (first?.article && OPPOSITE_ARTICLE[first.text]) {
    const opp = OPPOSITE_ARTICLE[first.text];
    if (!usedLabels.has(opp.trim())) {
      usedLabels.add(opp.trim());
      distractors.push({ text: opp, label: opp.trim(), article: true, distractor: true });
    }
  }

  // 2. 重音/拼写干扰块（如 é ↔ e, c ↔ ç）
  for (const tile of targetTiles) {
    if (tile.article) continue;
    const alt = accentDistractorChunk(tile.label);
    if (alt && !usedLabels.has(alt) && stripAccents(alt) === stripAccents(tile.label)) {
      usedLabels.add(alt);
      const suffix = tile.text.endsWith(' ') ? ' ' : '';
      distractors.push({ text: `${alt}${suffix}`, label: alt, article: false, distractor: true });
      break;
    }
  }

  // 3. 从已学同课/近义词抽取 1-2 个自然音节块补足干扰
  const peerPool = shuffle(
    (knownWords || []).filter((w) => w && w.id !== word.id && w.lemma && w.lemma.length >= 4),
    rng,
  );
  for (const peer of peerPool) {
    if (distractors.length >= 3) break;
    const peerChunks = splitSingleFrenchWord(peer.lemma);
    for (const ch of peerChunks) {
      if (ch.length >= 2 && ch.length <= 4 && !usedLabels.has(ch)) {
        usedLabels.add(ch);
        distractors.push({ text: ch, label: ch, article: false, distractor: true });
        break;
      }
    }
  }

  const allTiles = shuffle([...targetTiles, ...distractors], rng).map((t, idx) => ({
    id: `tile_${idx}`,
    text: t.text,
    label: t.label,
    article: Boolean(t.article),
  }));

  return {
    payload: {
      layer: 2,
      prompt: word.sense_zh,
      pos_label: redactGenderFromPosLabel(word.pos_label),
      tiles: allTiles,
      target_count: targetTiles.length,
      article_hint: spec.articleHint,
      allow_keyboard_fallback: true,
    },
    key: {
      type: 'tile_spell',
      word_id: word.id,
      entry: word,
      accepted: spec.accepted,
      expected_display: spec.target,
      note: word.note || '',
    },
  };
}

/**
 * 构建 Duolingo 多词快配板（4–5 对：本组 2–3 个新词 + 1–2 个已学巩固词）。
 * 点击左列法语项直接复用已生成的唯一标准单词音频。
 */
export function buildMatchPairs(batchWords = [], knownWords = [], { rng = Math.random } = {}) {
  const pairs = [];
  const usedIds = new Set();
  const usedFr = new Set();
  const usedZh = new Set();

  const tryAdd = (w) => {
    if (!w || !w.id || usedIds.has(w.id)) return false;
    const fr = formatCompactWordDisplay(w);
    const zh = String(w.sense_zh || '').trim();
    const frKey = normalizeKey(fr);
    const zhKey = normalizeKey(zh);
    if (!fr || !zh || usedFr.has(frKey) || usedZh.has(zhKey)) return false;
    usedIds.add(w.id);
    usedFr.add(frKey);
    usedZh.add(zhKey);
    pairs.push({ word: w, fr, zh, speech: canonicalWordSpeech(w) });
    return true;
  };

  for (const w of batchWords) {
    if (pairs.length >= 4) break;
    tryAdd(w);
  }
  const targetSize = Math.min(5, Math.max(4, pairs.length + 1));
  const candidates = shuffle((knownWords || []).filter((w) => w && !usedIds.has(w.id)), rng);
  for (const w of candidates) {
    if (pairs.length >= targetSize) break;
    tryAdd(w);
  }
  if (pairs.length < 3) return null;

  const left = shuffle(pairs.map((p, idx) => ({
    id: `L${idx}`,
    pair_key: p.word.id,
    text: p.fr,
    audio: p.speech.text ? { text: p.speech.text, h_aspire: p.speech.h_aspire } : undefined,
  })), rng);
  const right = shuffle(pairs.map((p, idx) => ({
    id: `R${idx}`,
    pair_key: p.word.id,
    text: p.zh,
  })), rng);

  const primary = pairs[0].word;
  return {
    payload: {
      type: 'match_pairs',
      layer: 1,
      word_id: primary.id,
      lesson_id: primary.lesson_id,
      prompt: '法中词义快配（点法语可听读音）',
      left,
      right,
      pair_count: pairs.length,
      word: {
        id: primary.id,
        pos_label: redactGenderFromPosLabel(primary.pos_label),
        sense_zh: primary.sense_zh,
        kind: primary.kind,
        lesson_id: primary.lesson_id,
      },
    },
    key: {
      type: 'match_pairs',
      word_id: primary.id,
      entry: primary,
      word_ids: batchWords.map((w) => w.id),
      pairs: pairs.map((p) => ({ id: p.word.id, fr: p.fr, zh: p.zh })),
      expected_display: pairs.map((p) => `${p.fr} = ${p.zh}`).join(' · '),
    },
  };
}

export function gradeMatchPairsQuestion(question, rawAnswer) {
  const pairs = question.pairs || [];
  const expectedMap = new Map(pairs.map((p) => [p.id, p]));
  const expectedSummary = pairs.map((p) => `${p.fr} = ${p.zh}`).join(' · ');

  let submittedMatches = [];
  let mistakes = 0;
  let wrongWordIds = [];

  if (rawAnswer && typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)) {
    submittedMatches = Array.isArray(rawAnswer.matches) ? rawAnswer.matches : [];
    mistakes = Math.max(0, Number(rawAnswer.mistakes) || 0);
    wrongWordIds = Array.isArray(rawAnswer.wrong_word_ids) ? rawAnswer.wrong_word_ids : [];
  } else if (Array.isArray(rawAnswer)) {
    submittedMatches = rawAnswer;
  }

  let matchedCount = 0;
  for (const m of submittedMatches) {
    const leftId = String(m?.left_id || m?.pair_key || '');
    const rightId = String(m?.right_id || m?.pair_key || '');
    if (leftId && rightId && leftId === rightId && expectedMap.has(leftId)) {
      matchedCount += 1;
    } else if (leftId || rightId) {
      mistakes += 1;
      if (leftId && !wrongWordIds.includes(leftId)) wrongWordIds.push(leftId);
    }
  }

  const allPaired = matchedCount >= pairs.length && pairs.length > 0;
  const perfect = allPaired && mistakes === 0;
  const wrongSummary = wrongWordIds
    .map((id) => expectedMap.get(id))
    .filter(Boolean)
    .map((p) => `${p.fr} = ${p.zh}`)
    .join('；');

  return {
    correct: perfect,
    feedback_type: perfect ? 'correct' : 'match_mistakes',
    message: perfect
      ? '全部一次配对成功！'
      : `已完成本组配对（中途点错 ${mistakes} 次${wrongSummary ? `，重点再记：${wrongSummary}` : ''}）。`,
    expected: expectedSummary,
    wrong_word_ids: wrongWordIds,
    mistakes,
    warning: null,
  };
}
