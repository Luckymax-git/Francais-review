/**
 * 题目生成：L1 四选一、L2 默写/选词填空/连词成句、L3 语境填词/中翻法/自由造句。
 * 答案只在服务端保存，客户端拿到的是不含答案的题面。
 */
import { normalizeKey } from './text.mjs';
import { shuffle } from './utils.mjs';
import { answerShape, posFamily } from './content.mjs';
import { layerOf } from './srs.mjs';
import {
  isPossessiveEntry, possessiveAnswerHintZh, possessiveContextStatus, possessiveNoteZh,
} from './possessive.mjs';
import { isNounAnswerEntry, nounAcceptedAnswers, nounArticleHint } from './nouns.mjs';
import {
  canGenderArticleDrill, buildGenderArticleDrill, canFormTransform, buildFormTransform,
  redactGenderFromPosLabel,
} from './morphology-questions.mjs';
import { canContrastPair, buildContrastPair } from './contrast-questions.mjs';
import { canTileSpell, buildTileSpell } from './duolingo-questions.mjs';
import { formatCompactWordDisplay } from './french-inflection.mjs';
import {
  canonicalWordSpeech, findHomophoneDisambig, isSuitableForAudioDictation,
} from './french-speech.mjs';

const AMBIGUOUS_USAGE_HINTS = new Map([
  ['en|prép.', '搭配示例：___ France（在法国）、___ classe（在课上）'],
  ['à|prép.', '搭配示例：___ Paris（在巴黎）、___ l’école（在学校）'],
  ['dans|prép.', '搭配示例：___ la rue（在街上）、___ le sac（在包里），强调空间内部'],
  ['de|prép.', '搭配示例：le livre ___ Paul（保罗的书）、venir ___ Chine'],
  ['du|art.', '阳性单数部分冠词，如 boire ___ café'],
  ['sur|prép.', '搭配示例：___ la table（在桌子上）'],
  ['chez|prép.', '搭配示例：___ moi（在我家）、___ le médecin'],
  ['par|prép.', '搭配示例：deux fois ___ semaine（每周两次）'],
  ['pour|prép.', '搭配示例：un cadeau ___ toi（给你的礼物）'],
  ['y|adv.', '替代上文已出现的地点，如 j’___ vais'],
  ['ou|conj.', '连词「或者」，如 thé ___ café ?'],
  ['où|adv.interr.', '疑问副词「哪里」，如 ___ habites-tu ?'],
  ['et|conj.', '连词「和」，如 Paul ___ Marie'],
  ['que|pron.interr.', '句首疑问代词「什么」，如 ___ fais-tu ?'],
  ['quoi|pron.interr.', '句尾或介词后「什么」，如 c’est ___ ? / avec ___ ?'],
  ['cinéma|n.m.', '指「电影院 / 电影艺术」（非某一部具体影片）'],
  ['film|n.m.', '指「某一部具体电影 / 影片」'],
  ['mon|adj.poss.', '用于单数名词前（单数物主限定词）'],
  ['mes|adj.poss.', '用于复数名词前（复数物主限定词）'],
  ['votre|adj.poss.', '用于单数名词前（单数物主限定词）'],
  ['vos|adj.poss.', '用于复数名词前（复数物主限定词）'],
]);

/**
 * 为高歧义虚词（如 en / dans / à）及重名中文释义词（如 cinéma / film、que / quoi）
 * 提供不含目标词拼写的语境搭配消歧提示。
 */
export function usageHintForWord(word) {
  if (!word) return null;
  const lemmaKey = normalizeKey(word.lemma);
  const posKey = String(word.pos_raw || '').trim().toLowerCase();
  const specific = AMBIGUOUS_USAGE_HINTS.get(`${lemmaKey}|${posKey}`);
  if (specific) return specific;
  for (const [k, hint] of AMBIGUOUS_USAGE_HINTS.entries()) {
    if (k.startsWith(`${lemmaKey}|`)) return hint;
  }
  const ctx = String(word.context_text || '').trim();
  if (ctx && !new RegExp(`\\b${escapeRegExp(word.lemma)}\\b`, 'i').test(ctx)) {
    return ctx;
  }
  return null;
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function distractorTiers(target, knownWords) {
  const targetFamily = posFamily(target);
  const targetGender = target.gender || null;
  const targetShape = answerShape(target);
  const base = knownWords.filter((w) => (
    w.id !== target.id
    && normalizeKey(w.lemma) !== normalizeKey(target.lemma)
    && w.sense_zh !== target.sense_zh
  ));
  // 同词性优先（同性别/同数更优）；P3 第 4 档：同词性不足 3 个时允许借任意已学词兜底，
  // 避免为凑干扰项把选择题退化成默写——题型稳定性优先于词性纯度。
  return [
    base.filter((w) => posFamily(w) === targetFamily && (w.gender || null) === targetGender && answerShape(w) === targetShape),
    base.filter((w) => posFamily(w) === targetFamily && answerShape(w) === targetShape),
    base.filter((w) => posFamily(w) === targetFamily),
    base,
  ];
}

const DISTRACTOR_SCOPES = ['strict', 'same_pos_shape', 'same_pos', 'known_any_pos'];

export function pickDistractors(target, knownWords, { count = 3, rng = Math.random, display = 'answer' } = {}) {
  const targetOption = display === 'sense' ? target.sense_zh : formatCompactWordDisplay(target);
  const chosen = [];
  const used = new Set([normalizeKey(targetOption)]);
  let scope = 'strict';
  const tiers = distractorTiers(target, knownWords);
  for (let tierIndex = 0; tierIndex < tiers.length; tierIndex += 1) {
    const tier = shuffle(tiers[tierIndex], rng);
    for (const candidate of tier) {
      if (chosen.length >= count) break;
      const option = display === 'sense' ? candidate.sense_zh : formatCompactWordDisplay(candidate);
      const key = normalizeKey(option);
      if (!key || used.has(key)) continue;
      used.add(key);
      chosen.push({ entry: candidate, option });
    }
    if (chosen.length >= count) {
      if (tierIndex > 0) scope = DISTRACTOR_SCOPES[tierIndex] || 'same_pos';
      break;
    }
  }
  if (chosen.length < count) return null;
  return { distractors: chosen, scope };
}

export function knownWordsFor(content, states) {
  return content.words.filter((w) => {
    const state = states.get(w.id);
    return state && state.introduced_at;
  });
}

function bankItemText(type, item) {
  if (type === 'cloze' || type === 'context_fill') return item.sentence.replace('___', item.answer);
  if (type === 'word_order') return item.accepted?.[0] || (item.chunks || []).join(' ');
  if (type === 'translate') return item.accepted?.[0] || '';
  return '';
}

function availableBankItem(wordId, type, content, lexicon) {
  const items = content.bankByWord.get(wordId)?.[type] || [];
  for (const item of items) {
    const full = bankItemText(type, item);
    if (!full || !content.checkFrench(full, lexicon).ok) continue;
    if (type === 'cloze') {
      const ok = (item.distractors || []).every((d) => content.checkFrench(d, lexicon).ok);
      if (!ok) continue;
    }
    return item;
  }
  return null;
}

/** 提取词条的合法微例句（优先 DB 例句，其次从 sentence_bank 还原完整句子）。 */
export function exampleForWord(word, content, lexicon) {
  if (!word) return null;
  if (word.example_sentence_fr) {
    return { fr: word.example_sentence_fr, zh: word.example_sentence_zh || '' };
  }
  const bank = content?.bankByWord?.get(word.id);
  if (!bank) return null;
  for (const type of ['cloze', 'context_fill', 'word_order', 'translate']) {
    for (const item of bank[type] || []) {
      const full = bankItemText(type, item);
      if (!full) continue;
      if (lexicon && !content.checkFrench(full, lexicon).ok) continue;
      return { fr: full, zh: item.zh || '' };
    }
  }
  return null;
}

/** 学新词漏斗收尾巩固（阶段 0 末，仅出带支架轻产出，不出纯手打盲拼）：
 * 优先顺序：词块拼词 (tile_spell) / 性数速配 (gender_article_drill) > 选词填空 > 连词成句。 */
export function newWordL2Type({ word, state, content, lexicon, ttsEnabled = false, rng = Math.random }) {
  void state;
  void ttsEnabled;
  const candidates = [];
  const hasTile = canTileSpell(word);
  const hasGenderDrill = canGenderArticleDrill(word);
  if (hasGenderDrill && (!hasTile || rng() < 0.5)) candidates.push('gender_article_drill');
  if (hasTile && !candidates.includes('tile_spell')) candidates.push('tile_spell');
  if (hasGenderDrill && !candidates.includes('gender_article_drill')) candidates.push('gender_article_drill');
  if (availableBankItem(word.id, 'cloze', content, lexicon)) candidates.push('cloze');
  if (availableBankItem(word.id, 'word_order', content, lexicon)) candidates.push('word_order');
  if (!candidates.length) return null;
  return { type: candidates[0], layer: 2, candidates };
}

export function availableTypes({ word, state, content, lexicon, knownWords, llmEnabled, ttsEnabled = false }) {
  if (!state?.introduced_at) return ['present'];
  const types = [];
  const stage = state.stage;
  const possessive = isPossessiveEntry(word);
  const noun = isNounAnswerEntry(word);
  const genderKnown = !noun || ['m', 'f', 'epicene', 'both'].includes(String(word.gender || ''));
  const canDictate = !possessive || possessiveContextStatus(word).complete;
  const canZhFr = genderKnown && knownWords.length >= 4 && Boolean(pickDistractors(word, knownWords, { display: 'answer' }));
  const canFrZh = knownWords.length >= 4 && Boolean(pickDistractors(word, knownWords, { display: 'sense' }));
  const canAudioMcq = ttsEnabled && !possessive && canFrZh;
  const canAudioDict = ttsEnabled && !possessive && canDictate && isSuitableForAudioDictation(word);
  const canGenderDrill = canGenderArticleDrill(word);
  const canTile = canTileSpell(word);
  const canTransform = canFormTransform(word, content);

  if (stage <= 1) {
    // x-v5：主有形容词的“我的→mon/ma/mes”必须带语境，不再生成无语境四选一。
    if (canZhFr && !possessive) types.push('mcq_zh_fr');
    if (canFrZh) types.push('mcq_fr_zh');
    if (canAudioMcq) types.push('audio_mcq');
    if (stage === 1) {
      if (canTile) types.push('tile_spell');
      if (canGenderDrill) types.push('gender_article_drill');
      if (canDictate) types.push('dictation');
      if (canAudioDict) types.push('audio_dictation');
      if (canTransform) types.push('form_transform');
      if (canContrastPair(word, { knownWords })) types.push('contrast_pair');
      if (availableBankItem(word.id, 'cloze', content, lexicon)) types.push('cloze');
      if (availableBankItem(word.id, 'word_order', content, lexicon)) types.push('word_order');
    }
    // 无法生成合规干扰项时优先退到带支架的词块拼词，其次才退化到默写。
    if (stage === 0 && types.length === 0) {
      if (canTile) types.push('tile_spell');
      else if (canDictate) types.push('dictation');
    }
  }
  if (stage === 2) {
    if (canDictate) types.push('dictation');
    if (canAudioDict) types.push('audio_dictation');
    if (canGenderDrill) types.push('gender_article_drill');
    if (canTransform) types.push('form_transform');
    if (canContrastPair(word, { knownWords })) types.push('contrast_pair');
    if (canTile) types.push('tile_spell');
    if (availableBankItem(word.id, 'cloze', content, lexicon)) types.push('cloze');
    if (availableBankItem(word.id, 'word_order', content, lexicon)) types.push('word_order');
    if (availableBankItem(word.id, 'context_fill', content, lexicon)) types.push('context_fill');
    if (availableBankItem(word.id, 'translate', content, lexicon)) types.push('translate');
    if (llmEnabled) types.push('free_write');
  }
  return [...new Set(types)];
}

export function chooseType({ word, state, content, lexicon, knownWords, llmEnabled, ttsEnabled = false, rng = Math.random, today = new Date().toISOString().slice(0, 10) }) {
  const available = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled, ttsEnabled });
  if (!available.length) return null;
  if (available.includes('present')) return 'present';
  const stage = state.stage;
  let preferred = [];

  if (stage === 0) {
    const l1Pool = ['mcq_fr_zh', 'audio_mcq', 'mcq_zh_fr'];
    const missing = l1Pool.filter((t) => !(state.stage_types || []).includes(t));
    preferred = missing.filter((t) => available.includes(t));
    if (!preferred.length) preferred = available.filter((t) => l1Pool.includes(t));
  } else if (stage === 1) {
    const l2Pool = ['tile_spell', 'gender_article_drill', 'dictation', 'audio_dictation', 'form_transform', 'cloze', 'word_order'];
    const missing = l2Pool.filter((t) => !(state.stage_types || []).includes(t));
    preferred = missing.filter((t) => available.includes(t));
    if (!preferred.length) preferred = available.filter((t) => l2Pool.includes(t));
    if (!preferred.length) preferred = available.filter((t) => ['mcq_zh_fr', 'mcq_fr_zh', 'audio_mcq'].includes(t));
  } else {
    const freeNeeded = llmEnabled && !(state.free_pass_days || []).includes(today);
    if (freeNeeded && available.includes('free_write')) preferred = ['free_write'];
    else {
      preferred = available.filter((t) => ['context_fill', 'translate', 'free_write'].includes(t));
      if (!preferred.length) preferred = available.filter((t) => ['dictation', 'audio_dictation', 'gender_article_drill', 'form_transform', 'tile_spell', 'cloze', 'word_order'].includes(t));
    }
  }
  if (!preferred.length) preferred = available;
  return preferred[Math.floor(rng() * preferred.length)];
}

/** x-v8 各层级题型偏好；L2 中先轻产出/限定词速配后纯盲拼；L3 自由造句最后。 */
const LAYER_TYPE_ORDER = {
  1: ['mcq_fr_zh', 'mcq_zh_fr', 'audio_mcq'],
  2: ['tile_spell', 'gender_article_drill', 'dictation', 'audio_dictation', 'form_transform', 'cloze', 'word_order'],
  3: ['context_fill', 'translate', 'free_write'],
};

/**
 * x-v8 会话计划用的受约束选题：只在指定层级内选题，避免阶段 2 的词又退回 L1。
 * M3-A 增强：
 * - 多通道轮换：尽量避开该词上一次做过的题型（lastQuestionType），对 100% 词库天然生效；
 * - Stage 1 → 2 防死锁：若已通过 ≥1 种非默写 L2 题型且仍缺 dictation/audio_dictation，强制优先安排默写破锁。
 * @returns {{type:string, layer:number}|null}
 */
export function chooseConstrainedType({
  word, state, content, lexicon, knownWords, llmEnabled, ttsEnabled = false,
  layers = [1, 2, 3], allowFreeWrite = false, rng = Math.random, today = new Date().toISOString().slice(0, 10),
  lastQuestionType = null,
}) {
  const available = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled, ttsEnabled })
    .filter((type) => type !== 'present');
  if (!available.length) return null;
  const ordered = [];
  for (const layer of layers) {
    for (const type of LAYER_TYPE_ORDER[layer] || []) {
      if (type === 'free_write' && !allowFreeWrite) continue;
      if (available.includes(type)) ordered.push({ type, layer: layerOf(type) });
    }
  }
  if (!ordered.length) return null;

  const firstLayer = ordered[0].layer;
  const group = ordered.filter((item) => item.layer === firstLayer);

  // Stage 1 → 2 防死锁：srs.mjs 要求至少有 1 次 dictation 或 audio_dictation 才能晋级 Stage 2。
  const stageTypes = state?.stage_types || [];
  if (Number(state?.stage) === 1 && firstLayer === 2 && stageTypes.length >= 1
    && !stageTypes.includes('dictation') && !stageTypes.includes('audio_dictation')) {
    const dictItems = group.filter((item) => item.type === 'audio_dictation' || item.type === 'dictation');
    if (dictItems.length) {
      return dictItems[Math.floor(rng() * dictItems.length)];
    }
  }

  const primary = group.filter((item) => item.type !== 'free_write');
  const candidates = primary.length ? primary : group;
  const prevType = lastQuestionType || state?.last_question_type || null;
  if (prevType && candidates.length > 1) {
    const varied = candidates.filter((item) => item.type !== prevType);
    if (varied.length) return varied[Math.floor(rng() * varied.length)];
  }
  return candidates[Math.floor(rng() * candidates.length)];
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitHighlightSegments(sentence, tokens) {
  const text = String(sentence || '').trim();
  if (!text) return null;
  const cleanedTokens = [...new Set(tokens.map((t) => String(t || '').trim()).filter((t) => t.length >= 2))]
    .sort((a, b) => b.length - a.length);
  for (const tok of cleanedTokens) {
    const re = new RegExp(`(^|[\\s'’.,!?;:()\\-«»])(${escapeRegExp(tok)})(?=$|[\\s'’.,!?;:()\\-«»])`, 'i');
    const m = re.exec(text);
    if (!m) continue;
    const prefix = m[1] || '';
    const hit = m[2];
    const startIdx = m.index + prefix.length;
    const endIdx = startIdx + hit.length;
    const segments = [];
    if (startIdx > 0) segments.push({ text: text.slice(0, startIdx), highlight: false });
    segments.push({ text: text.slice(startIdx, endIdx), highlight: true });
    if (endIdx < text.length) segments.push({ text: text.slice(endIdx), highlight: false });
    return { segments, matchedToken: hit };
  }
  return null;
}

/**
 * 为首遇语境探索（context_discover）查找真线索例句。
 * 严格禁止使用 "C'est un/une ___" 等零线索垃圾模板；找不到合适例句返回 null，由上层优雅退回 present 词卡。
 */
export function findDiscoverSentence(word, content, lexicon = null) {
  if (!word) return null;
  const candidateTokens = [
    word.lemma,
    word.feminine_form,
    word.plural_form,
  ].filter(Boolean);

  if (word.example_sentence_fr && (!lexicon || content?.checkFrench?.(word.example_sentence_fr, lexicon)?.ok)) {
    const split = splitHighlightSegments(word.example_sentence_fr, candidateTokens);
    if (split) {
      return { fr: word.example_sentence_fr, zh: word.example_sentence_zh || '', ...split };
    }
  }

  const bank = content?.bankByWord?.get(word.id);
  if (!bank) return null;
  for (const type of ['cloze', 'context_fill', 'word_order', 'translate']) {
    for (const item of bank[type] || []) {
      const fr = bankItemText(type, item);
      if (!fr || fr.split(/\s+/).length < 3) continue;
      if (lexicon && content?.checkFrench && !content.checkFrench(fr, lexicon).ok) continue;
      const tokens = item.answer ? [item.answer, ...candidateTokens] : candidateTokens;
      const split = splitHighlightSegments(fr, tokens);
      if (split) {
        return { fr, zh: item.zh || '', ...split };
      }
    }
  }
  return null;
}

function pickCrossCategoryDistractors(target, pool, { count = 3, rng = Math.random } = {}) {
  const targetFamily = posFamily(target);
  const targetNote = String(target.note || '').trim();
  const base = pool.filter((w) => (
    w.id !== target.id
    && normalizeKey(w.lemma) !== normalizeKey(target.lemma)
    && w.sense_zh && w.sense_zh !== target.sense_zh
  ));
  // 语境探索刻意优先选“不同词性/不同语义分类”干扰项，确保借助句子语境能形成 75–85% 可推理性而非 25% 盲猜。
  const tiers = [
    base.filter((w) => posFamily(w) !== targetFamily && (!targetNote || String(w.note || '').trim() !== targetNote)),
    base.filter((w) => !targetNote || String(w.note || '').trim() !== targetNote),
    base,
  ];
  const used = new Set([normalizeKey(target.sense_zh)]);
  const chosen = [];
  for (const tier of tiers) {
    for (const cand of shuffle(tier, rng)) {
      if (chosen.length >= count) break;
      const k = normalizeKey(cand.sense_zh);
      if (!k || used.has(k)) continue;
      used.add(k);
      chosen.push(cand.sense_zh);
    }
    if (chosen.length >= count) break;
  }
  return chosen.length >= count ? chosen : null;
}

function baseQuestion(word, type, content, { includeLemma = false, hideGender = false } = {}) {
  const bankTypes = content?.bankByWord?.get(word.id);
  const hasL2 = Boolean(
    (bankTypes && (bankTypes.cloze.length || bankTypes.word_order.length))
    || canGenderArticleDrill(word)
    || canFormTransform(word, content),
  );
  const visiblePosLabel = hideGender ? redactGenderFromPosLabel(word.pos_label) : word.pos_label;
  return {
    type,
    word_id: word.id,
    lesson_id: word.lesson_id,
    content_status: word.kind === 'word' && hasL2 ? 'ready' : 'partial',
    word: {
      id: word.id,
      // 只有“新词呈现”需要显示词形；其他题型（尤其主有/名词默写）不在响应里带 lemma。
      lemma: includeLemma ? word.lemma : undefined,
      pos_label: visiblePosLabel,
      sense_zh: word.sense_zh,
      kind: word.kind,
      lesson_id: word.lesson_id,
      content_status: word.kind === 'word' && hasL2 ? 'ready' : 'partial',
    },
  };
}

/**
 * 生成一道题。
 * @returns {{payload:object, key:object}|null}
 */
export function buildQuestion({
  word, state, type, content, lexicon, knownWords,
  contrastCategory = null, prepositionFocus = null, rng = Math.random,
}) {
  if (type === 'present') {
    const possessive = isPossessiveEntry(word) ? possessiveContextStatus(word) : null;
    const speech = canonicalWordSpeech(word);
    const example = exampleForWord(word, content, lexicon);
    return {
      payload: {
        ...baseQuestion(word, 'present', content, { includeLemma: true }),
        prompt: word.sense_zh,
        answer_format: formatCompactWordDisplay(word, { includeIrregularPlural: true }),
        note: word.note || '',
        pos_label: word.pos_label,
        gender: word.gender,
        feminine_form: word.feminine_form,
        plural_form: word.plural_form,
        kind: word.kind,
        audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire } : undefined,
        example: example || undefined,
        article_hint: ['m', 'f', 'epicene', 'both'].includes(String(word.gender || '')) ? (nounArticleHint(word) || undefined) : undefined,
        possessive_context: possessive ? {
          context_provided: possessive.complete,
          prompt_context_zh: possessive.prompt_context_zh,
          note: possessive.complete ? possessiveNoteZh(word) : '该词条的主有语境尚未补全，暂时只做认读。',
          missing: possessive.missing,
        } : undefined,
      },
      key: { type, word_id: word.id, entry: word, present: true },
    };
  }

  if (type === 'context_discover') {
    const sent = findDiscoverSentence(word, content, lexicon);
    if (!sent) return null;
    const pool = [...(knownWords || []), ...(content?.words || [])];
    const distractors = pickCrossCategoryDistractors(word, pool, { count: 3, rng });
    if (!distractors) return null;
    const speech = canonicalWordSpeech(word);
    const options = shuffle([word.sense_zh, ...distractors], rng);
    const revealCard = {
      lemma: word.lemma,
      answer_format: formatCompactWordDisplay(word, { includeIrregularPlural: true }),
      pos_label: word.pos_label || '',
      sense_zh: word.sense_zh,
      note: word.note || '',
      sentence_fr: sent.fr,
      sentence_zh: sent.zh || '',
    };
    return {
      payload: {
        ...baseQuestion(word, type, content, { includeLemma: false, hideGender: true }),
        layer: 1,
        prompt: '结合句子语境，猜测高亮生词的含义',
        sentence: sent.fr,
        sentence_segments: sent.segments,
        options,
        audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire, scope: 'word' } : undefined,
        sentence_audio: { text: sent.fr, scope: 'sentence', on_demand: true },
        reveal_card: revealCard,
      },
      key: {
        type,
        word_id: word.id,
        entry: word,
        accepted: [word.sense_zh],
        expected_display: word.sense_zh,
        correct_option: word.sense_zh,
        reveal_card: revealCard,
      },
    };
  }

  if (type === 'triage_mcq') {
    const pool = (knownWords && knownWords.length >= 20) ? knownWords : (content?.words || []);
    const picked = pickDistractors(word, pool, { display: 'sense', rng })
      || pickDistractors(word, content?.words || [], { display: 'sense', rng });
    if (!picked) return null;
    const options = shuffle([word.sense_zh, ...picked.distractors.map((d) => d.option)], rng);
    const speech = canonicalWordSpeech(word);
    const revealCard = {
      lemma: word.lemma,
      answer_format: formatCompactWordDisplay(word, { includeIrregularPlural: true }),
      pos_label: word.pos_label || '',
      sense_zh: word.sense_zh,
      note: word.note || '',
      example: exampleForWord(word, content, lexicon) || undefined,
    };
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        layer: 1,
        prompt: formatCompactWordDisplay(word),
        pos_label: redactGenderFromPosLabel(word.pos_label),
        options,
        distractor_scope: picked.scope,
        allow_dont_know: true,
        audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire, scope: 'word' } : undefined,
        reveal_card: revealCard,
      },
      key: {
        type,
        word_id: word.id,
        entry: word,
        accepted: [word.sense_zh],
        expected_display: word.sense_zh,
        correct_option: word.sense_zh,
        reveal_card: revealCard,
      },
    };
  }

  if (type === 'audio_mcq') {
    if (isPossessiveEntry(word)) return null;
    const picked = pickDistractors(word, knownWords, { display: 'sense', rng });
    if (!picked) return null;
    const speech = canonicalWordSpeech(word);
    if (!speech.text) return null;
    const options = shuffle([word.sense_zh, ...picked.distractors.map((d) => d.option)], rng);
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        layer: 1,
        prompt: '听音辨义',
        pos_label: redactGenderFromPosLabel(word.pos_label),
        options,
        distractor_scope: picked.scope,
        audio: { text: speech.text, h_aspire: speech.h_aspire },
      },
      key: {
        type, word_id: word.id, entry: word, accepted: [word.sense_zh],
        expected_display: word.sense_zh, correct_option: word.sense_zh,
        reveal_fr: formatCompactWordDisplay(word),
      },
    };
  }

  if (type === 'audio_dictation') {
    if (isPossessiveEntry(word) || !isSuitableForAudioDictation(word)) return null;
    const noun = isNounAnswerEntry(word);
    const genderKnown = ['m', 'f', 'epicene', 'both'].includes(String(word.gender || ''));
    const speech = canonicalWordSpeech(word);
    if (!speech.text) return null;
    const nounAnswers = noun && genderKnown ? nounAcceptedAnswers(word) : null;
    const nounExpected = nounAnswers && nounAnswers.length
      ? (nounAnswers.includes(word.answer_display) ? word.answer_display : nounAnswers[0])
      : word.answer_display;
    const expectedDisplay = noun && !genderKnown ? word.lemma : nounExpected;
    const accepted = noun && !genderKnown ? [word.lemma] : (noun ? nounAcceptedAnswers(word) : word.accepted);
    const disambigZh = findHomophoneDisambig(word, knownWords);
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        layer: 2,
        prompt: '听音写词',
        pos_label: redactGenderFromPosLabel(word.pos_label),
        disambig_zh: disambigZh || undefined,
        can_zh_hint: true,
        audio: { text: speech.text, h_aspire: speech.h_aspire },
        article_hint: noun && genderKnown ? nounArticleHint(word) : undefined,
      },
      key: {
        type, word_id: word.id, entry: word, accepted,
        expected_display: expectedDisplay,
        spoken_form: null,
        pair: word.gender === 'm' && Boolean(word.feminine_form) && word.feminine_form !== word.lemma,
        note: word.note,
      },
    };
  }

  if (type === 'tile_spell') {
    const built = buildTileSpell(word, knownWords, { rng });
    if (!built) return null;
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        ...built.payload,
      },
      key: built.key,
    };
  }

  if (type === 'gender_article_drill') {
    const built = buildGenderArticleDrill(word, { rng });
    if (!built) return null;
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        ...built.payload,
      },
      key: built.key,
    };
  }

  if (type === 'form_transform') {
    const built = buildFormTransform(word, content, { rng });
    if (!built) return null;
    return {
      payload: {
        ...baseQuestion(word, type, content),
        ...built.payload,
      },
      key: built.key,
    };
  }

  if (type === 'contrast_pair') {
    const built = buildContrastPair({
      word,
      knownWords,
      errorCategory: contrastCategory,
      prepositionFocus,
      rng,
    });
    if (!built) return null;
    return {
      payload: {
        ...(word ? baseQuestion(word, type, content, { hideGender: true }) : {}),
        ...built.payload,
      },
      key: built.key,
    };
  }

  if (type === 'mcq_zh_fr') {
    // 主有形容词不能只用“我的”考 mon/ma/mes；必须走带语境的默写题。
    if (isPossessiveEntry(word)) return null;
    // x-v7：性别未知的名词不能出依赖 le/la/un/une 的选择题。
    if (isNounAnswerEntry(word) && !['m', 'f', 'epicene', 'both'].includes(String(word.gender || ''))) return null;
    const picked = pickDistractors(word, knownWords, { display: 'answer', rng });
    if (!picked) return null;
    const compactOption = formatCompactWordDisplay(word);
    const options = shuffle([compactOption, ...picked.distractors.map((d) => d.option)], rng);
    const usageHint = usageHintForWord(word);
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        layer: 1,
        prompt: word.sense_zh,
        pos_label: redactGenderFromPosLabel(word.pos_label),
        usage_hint: usageHint || undefined,
        options,
        distractor_scope: picked.scope,
      },
      key: {
        type, word_id: word.id, entry: word,
        accepted: [...new Set([compactOption, ...(word.accepted || [])])],
        expected_display: compactOption, correct_option: compactOption,
        pair: word.gender === 'm' && Boolean(word.feminine_form) && word.feminine_form !== word.lemma,
      },
    };
  }

  if (type === 'mcq_fr_zh') {
    const picked = pickDistractors(word, knownWords, { display: 'sense', rng });
    if (!picked) return null;
    const options = shuffle([word.sense_zh, ...picked.distractors.map((d) => d.option)], rng);
    const speech = canonicalWordSpeech(word);
    return {
      payload: {
        ...baseQuestion(word, type, content),
        layer: 1,
        prompt: formatCompactWordDisplay(word),
        pos_label: word.pos_label,
        options,
        distractor_scope: picked.scope,
        audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire } : undefined,
      },
      key: {
        type, word_id: word.id, entry: word, accepted: [word.sense_zh],
        expected_display: word.sense_zh, correct_option: word.sense_zh,
      },
    };
  }

  if (type === 'dictation') {
    const possessive = isPossessiveEntry(word) ? possessiveContextStatus(word) : null;
    // x-v5：缺语境的主有形容词不生成默写题，接口也不返回“猜”的答案。
    if (possessive && !possessive.complete) return null;
    const noun = isNounAnswerEntry(word);
    const genderKnown = ['m', 'f', 'epicene', 'both'].includes(String(word.gender || ''));
    const nounAnswers = noun && genderKnown ? nounAcceptedAnswers(word) : null;
    // x-v8：`un/une architecte` 这类压缩展示不是可接受答案，默写答案必须取自接受集合。
    const nounExpected = nounAnswers && nounAnswers.length
      ? (nounAnswers.includes(word.answer_display) ? word.answer_display : nounAnswers[0])
      : word.answer_display;
    // x-v7：性别 unknown 时只做“无语境默写”，不强行猜冠词。
    const expectedDisplay = possessive
      ? possessive.expected_form
      : (noun && !genderKnown ? word.lemma : nounExpected);
    const accepted = possessive
      ? [possessive.expected_form]
      : (noun && !genderKnown ? [word.lemma] : (noun ? nounAcceptedAnswers(word) : word.accepted));
    const safePosLabel = redactGenderFromPosLabel(word.pos_label);
    const usageHint = possessive ? null : usageHintForWord(word);
    return {
      payload: {
        ...baseQuestion(word, type, content, { hideGender: true }),
        layer: 2,
        prompt: possessive ? possessive.prompt_context_zh : word.sense_zh,
        pos_label: safePosLabel,
        usage_hint: usageHint || undefined,
        answer_hint: possessive
          ? possessiveAnswerHintZh()
          : (noun && !genderKnown
            ? '性别未知：只写名词原形，不要求冠词'
            : (word.kind === 'word' ? safePosLabel : '按整句/短语写出')),
        fallback: state?.stage === 0,
        article_hint: noun && genderKnown ? nounArticleHint(word) : undefined,
        possessive_context: possessive ? {
          context_provided: true,
          prompt_context_zh: possessive.prompt_context_zh,
          answer_hint: possessiveAnswerHintZh(),
        } : undefined,
      },
      key: {
        type, word_id: word.id, entry: word, accepted,
        expected_display: expectedDisplay,
        pair: word.gender === 'm' && Boolean(word.feminine_form) && word.feminine_form !== word.lemma,
        note: word.note,
        possessive: possessive ? {
          expected_form: possessive.expected_form,
          context_provided: true,
          prompt_context_zh: possessive.prompt_context_zh,
        } : undefined,
      },
    };
  }

  if (type === 'cloze' || type === 'word_order' || type === 'context_fill' || type === 'translate') {
    const item = availableBankItem(word.id, type, content, lexicon);
    if (!item) return null;
    if (type === 'cloze') {
      const options = shuffle([item.answer, ...item.distractors], rng);
      return {
        payload: {
          ...baseQuestion(word, type, content),
          layer: 2,
          prompt: item.sentence,
          sentence: item.sentence,
          zh: item.zh,
          options,
          note: item.note || '',
        },
        key: {
          type, word_id: word.id, entry: word, accepted: [item.answer],
          expected_display: item.answer, correct_option: item.answer, item,
        },
      };
    }
    if (type === 'word_order') {
      let chunks = shuffle(item.chunks, rng);
      if (item.accepted.length === 1 && normalizeKey(chunks.join(' ')) === normalizeKey(item.accepted[0])) {
        chunks = [...item.chunks.slice(1), item.chunks[0]];
      }
      return {
        payload: {
          ...baseQuestion(word, type, content),
          layer: 2,
          prompt: item.zh,
          zh: item.zh,
          chunks,
        },
        key: {
          type, word_id: word.id, entry: word, accepted: item.accepted,
          expected_display: item.accepted[0], item,
        },
      };
    }
    if (type === 'context_fill') {
      return {
        payload: {
          ...baseQuestion(word, type, content),
          layer: 3,
          prompt: item.sentence,
          sentence: item.sentence,
          lemma: item.lemma,
          hint: item.hint,
          zh: item.zh,
        },
        key: {
          type, word_id: word.id, entry: word,
          accepted: item.accepted || [item.answer],
          expected_display: item.answer, item,
          allow_part_set: false,
        },
      };
    }
    return {
      payload: {
        ...baseQuestion(word, type, content),
        layer: 3,
        prompt: item.zh,
        zh: item.zh,
      },
      key: {
        type, word_id: word.id, entry: word,
        accepted: item.accepted || [item.answer],
        expected_display: item.accepted?.[0] || item.answer,
        item,
      },
    };
  }

  if (type === 'free_write') {
    const family = posFamily(word);
    const scene = family === 'noun'
      ? `请用「${word.sense_zh}」（${word.lemma}）写一句法语，描述一个和它有关的场景。词形、单复数不限。`
      : family === 'verb'
        ? `请用「${word.sense_zh}」（${word.lemma}）写一句法语，说说谁做什么。时态、人称、词形不限。`
        : family === 'adj'
          ? `请用「${word.sense_zh}」（${word.lemma}）写一句法语，描述一个人或事物。阴阳性、单复数不限。`
          : `请用「${word.sense_zh}」（${word.lemma}）写一句法语，说明一个场景。词形不限。`;
    return {
      payload: {
        ...baseQuestion(word, type, content),
        layer: 3,
        prompt: scene,
        target_lemma: word.lemma,
        target_sense: word.sense_zh,
        zh: word.sense_zh,
        form_free: true,
      },
      key: { type, word_id: word.id, entry: word, expected_display: word.answer_display, free: true, prompt: scene },
    };
  }

  return null;
}
