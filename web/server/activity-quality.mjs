/**
 * x-v8 活动质量：复杂度、词汇/课次覆盖、句型指纹与近重复检测。
 * 全部为纯函数，便于单测；不读写数据库，由 activities.mjs 负责持久化。
 */
import { normalizeKey, tokenizeFrench } from './text.mjs';

export const QUALITY_DEFAULTS = {
  minWords: 8,
  maxWords: 18,
  complexRatio: 0.3,
  similarityThreshold: 0.75,
  recentWindow: 50,
  frameWindow: 20,
  prepNounWindow: 20,
  recentVocabularyWindow: 10,
  minPosFamilies: 3,
  minLessons: 2,
};

const COORDINATION_WORDS = new Set(['et', 'mais', 'ou', 'donc', 'car', 'puis', 'ensuite', 'pourtant', 'cependant', 'ni']);
const SUBORDINATION_WORDS = new Set(['quand', 'lorsque', 'puisque', 'comme', 'si', 'tandis', 'alors']);
const SUBORDINATION_SEQUENCES = [
  ['parce', 'que'], ['parce', 'qu'], ['pendant', 'que'], ['après', 'que'], ['avant', 'que'],
  ['pour', 'que'], ['afin', 'que'], ['bien', 'que'], ['dès', 'que'], ['tandis', 'que'], ['alors', 'que'],
];
const RELATIVE_WORDS = new Set(['qui', 'où', 'dont', 'que', 'qu', 'lequel', 'laquelle', 'lesquels', 'lesquelles']);
const NEGATION_HEADS = new Set(['ne', 'n']);
const NEGATION_WORDS = new Set(['pas', 'jamais', 'rien', 'personne', 'plus', 'aucun', 'aucune', 'guère', 'nullement']);
const QUESTION_WORDS = new Set(['combien', 'pourquoi', 'comment', 'quel', 'quelle', 'quels', 'quelles']);
const COMPLEMENT_MARKERS = new Set([
  "aujourd'hui", 'demain', 'hier', 'matin', 'soir', 'nuit', 'midi', 'week-end', 'semaine',
  'maintenant', 'souvent', 'toujours', 'parfois', 'rarement', 'ici', 'là', 'loin', 'près',
  'ensemble', 'vite', 'lentement', 'beaucoup', 'un peu', 'd\'abord', 'ensuite', 'enfin',
  'pied', 'train', 'voiture', 'bus', 'métro', 'vélo', 'avion',
]);
const STOPWORDS = new Set([
  'de', 'la', 'le', 'les', 'un', 'une', 'des', 'du', 'à', 'au', 'aux', 'en', 'avec', 'dans',
  'et', 'je', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'mon', 'ma', 'mes',
  'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'notre', 'nos', 'votre', 'vos', 'leur', 'leurs',
  'ce', 'cet', 'cette', 'ces', 'qui', 'que', 'où', 'est', 'sont', 'suis', 'es', 'sommes',
  'êtes', 'ai', 'as', 'a', 'avons', 'avez', 'ont', 'très', 'plus', 'moins', 'pas', 'ne',
  'sur', 'sous', 'chez', 'pour', 'par', 'mais', 'ou', 'car', 'quand', 'si', 'comme', 'tout',
  'toute', 'tous', 'toutes', 'aussi', 'bien', 'peu', 'beaucoup', 'encore', 'déjà', 'alors',
]);

/** x-v9：提示词不再要求模型输出 situation，由中文句意/目标词本地归类。 */
export const SITUATION_KEYWORDS = {
  交通: ['车站', '火车', '飞机', '公交', '地铁', '路', '街', '开车', '乘车', '交通'],
  学习: ['学校', '课', '学习', '教室', '学生', '老师', '语言', '图书馆', '作业', '考试', '法语', '中文'],
  饮食: ['吃', '喝', '饭', '咖啡', '面包', '餐厅', '食物', '菜单', '早餐', '午餐', '晚餐'],
  家庭: ['家', '爸爸', '妈妈', '父母', '兄弟', '姐妹', '孩子', '家人', '丈夫', '妻子'],
  工作: ['工作', '上班', '办公室', '职业', '公司', '同事', '老板', '下班', '会议'],
  休闲: ['公园', '电影', '音乐', '散步', '假期', '周末', '游戏', '阅读', '旅行'],
  购物: ['买', '商店', '市场', '礼物', '价格', '购物', '超市', '付钱'],
  健康: ['医院', '医生', '生病', '身体', '健康', '药', '休息'],
  天气: ['天气', '雨', '太阳', '热', '冷', '风', '雪'],
  旅行: ['旅行', '旅游', '国家', '城市', '假期', '出发', '到达', '酒店'],
  运动: ['运动', '踢球', '游泳', '跑步', '比赛', '球'],
  社交: ['朋友', '见面', '邀请', '说话', '聊天', '聚会', '认识'],
};

export function classifySituation(...texts) {
  const haystack = texts.filter(Boolean).join(' ').toLowerCase();
  if (!haystack) return '未标注';
  let best = { category: '未标注', score: 0 };
  for (const [category, words] of Object.entries(SITUATION_KEYWORDS)) {
    let score = 0;
    for (const word of words) if (haystack.includes(word.toLowerCase())) score += 1;
    if (score > best.score) best = { category, score };
  }
  return best.category;
}

/** 校验模型返回的 frame_signature 形状；不合法时由本地推断替代。 */
export function normalizeModelFrameSignature(value) {
  const text = String(value || '').trim();
  const parts = text.split('|').map((part) => part.trim());
  if (parts.length !== 3 || parts.some((part) => !part || part.length > 60)) return null;
  return parts.join('|');
}

export const STRUCTURE_LABELS_ZH = {
  coordination: '并列',
  subordination: '从句（原因/条件/时间）',
  relative: '关系从句',
  negation: '否定',
  question: '疑问/倒装',
};

export function fullSentence(item) {
  const sentence = String(item?.sentence || '');
  const answer = String(item?.answer || '');
  return sentence.includes('___') ? sentence.replace('___', answer) : (sentence || answer);
}

/** 法语词数（省音 l'école 计 2 个 token；作为启发式指标使用）。 */
export function wordCount(sentence) {
  return tokenizeFrench(sentence).length;
}

function hasSequence(tokens, sequence) {
  for (let i = 0; i + sequence.length <= tokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < sequence.length; j += 1) {
      if (tokens[i + j] !== sequence[j]) { matched = false; break; }
    }
    if (matched) return true;
  }
  return false;
}

export function detectStructures(sentence) {
  const raw = String(sentence || '');
  const tokens = tokenizeFrench(raw);
  const set = new Set(tokens);
  const structures = [];
  if ([...COORDINATION_WORDS].some((word) => set.has(word))) structures.push('coordination');
  if ([...SUBORDINATION_WORDS].some((word) => set.has(word))
    || SUBORDINATION_SEQUENCES.some((sequence) => hasSequence(tokens, sequence))) {
    structures.push('subordination');
  }
  if ([...RELATIVE_WORDS].some((word) => set.has(word))) structures.push('relative');
  if (tokens.some((token, index) => (
    NEGATION_HEADS.has(token) && tokens.slice(index + 1, index + 5).some((next) => NEGATION_WORDS.has(next))
  ))) structures.push('negation');
  if (/\?/.test(raw) || [...QUESTION_WORDS].some((word) => set.has(word))
    || hasSequence(tokens, ['est', 'ce']) || hasSequence(tokens, ['qu', 'est', 'ce'])) {
    structures.push('question');
  }
  return structures;
}

export function complexityScore(sentence) {
  const words = wordCount(sentence);
  const structures = detectStructures(sentence);
  const commas = (String(sentence || '').match(/,/g) || []).length;
  let score = 28 + words * 3;
  score += structures.length * 8;
  score += Math.min(9, commas * 3);
  if (words > QUALITY_DEFAULTS.maxWords) score -= (words - QUALITY_DEFAULTS.maxWords) * 2;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function isComplexSentence(sentence) {
  return detectStructures(sentence).length > 0;
}

function formIndexLookup(formIndex, token) {
  if (!formIndex) return null;
  return formIndex.get(token) || null;
}

/** 至少一个具体名词/时间/地点/方式补充。 */
export function hasConcreteComplement(sentence, formIndex = null) {
  const tokens = tokenizeFrench(sentence);
  for (const token of tokens) {
    if (COMPLEMENT_MARKERS.has(token)) return true;
    const hit = formIndexLookup(formIndex, token);
    if (hit && ['noun', 'adj', 'adv', 'pron', 'phrase'].includes(hit.family)) return true;
  }
  return false;
}

/** 本地启发式复杂度校验；返回错误码数组（空数组 = 通过）。 */
export function complexityIssues(sentence, { formIndex = null, minWords = QUALITY_DEFAULTS.minWords, maxWords = QUALITY_DEFAULTS.maxWords } = {}) {
  const issues = [];
  const words = wordCount(sentence);
  if (words < minWords) issues.push(`word_count_low:${words}`);
  if (words > maxWords) issues.push(`word_count_high:${words}`);
  // 无从句/并列/否定/疑问时，至少要有 12 个词，避免“主语 + 动词 + 介词短语”的极简模板。
  if (!isComplexSentence(sentence) && words < minWords + 4) issues.push(`too_simple:${words}`);
  if (!hasConcreteComplement(sentence, formIndex)) issues.push('no_complement');
  return issues;
}

/* ---------------------------- 近重复检测 ---------------------------- */

export function lexicalTokens(sentence) {
  return tokenizeFrench(sentence);
}

export function jaccardSimilarity(tokensA, tokensB) {
  const a = new Set(tokensA);
  const b = new Set(tokensB);
  if (!a.size && !b.size) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union ? intersection / union : 0;
}

export function charTrigrams(text) {
  const s = normalizeKey(text).replace(/[^a-zàâäéèêëîïôöùûüÿœæç' -]/g, '').replace(/[\s'-]+/g, '');
  const out = new Set();
  for (let i = 0; i + 3 <= s.length; i += 1) out.add(s.slice(i, i + 3));
  return out;
}

export function trigramSimilarity(textA, textB) {
  const a = charTrigrams(textA);
  const b = charTrigrams(textB);
  if (!a.size && !b.size) return 1;
  let intersection = 0;
  const small = a.size <= b.size ? a : b;
  const large = a.size <= b.size ? b : a;
  for (const gram of small) if (large.has(gram)) intersection += 1;
  const denominator = a.size + b.size;
  return denominator ? (2 * intersection) / denominator : 0;
}

/** 中文句意相似度：字符二元组 Dice 系数。 */
export function chineseSimilarity(textA, textB) {
  const grams = (text) => {
    const s = String(text || '').replace(/[\s，。！？、；：“”‘’（）()]/g, '');
    const out = new Set();
    for (let i = 0; i + 2 <= s.length; i += 1) out.add(s.slice(i, i + 2));
    if (!out.size && s) out.add(s);
    return out;
  };
  const a = grams(textA);
  const b = grams(textB);
  if (!a.size && !b.size) return 1;
  let intersection = 0;
  const small = a.size <= b.size ? a : b;
  const large = a.size <= b.size ? b : a;
  for (const gram of small) if (large.has(gram)) intersection += 1;
  return a.size + b.size ? (2 * intersection) / (a.size + b.size) : 0;
}

/**
 * 与最近题目的最大相似度。
 * @param {{sentence:string, zh?:string, lexical_signature?:string, frame_signature?:string, answer?:string}[]} recent
 */
export function maxSimilarity(sentence, recent, { threshold = QUALITY_DEFAULTS.similarityThreshold } = {}) {
  const tokens = lexicalTokens(sentence);
  let best = { score: 0, kind: null, matched: null };
  for (const item of recent || []) {
    const other = fullSentence(item);
    const stored = (() => {
      if (!item.lexical_signature) return null;
      try { return JSON.parse(item.lexical_signature); } catch { return null; }
    })();
    const tokenScore = jaccardSimilarity(tokens, stored?.tokens || lexicalTokens(other));
    const gramScore = trigramSimilarity(sentence, other);
    const score = Math.max(tokenScore, gramScore);
    if (score > best.score) {
      best = {
        score: Math.round(score * 1000) / 1000,
        kind: tokenScore >= gramScore ? 'jaccard' : 'trigram',
        matched: other,
      };
    }
  }
  return { ...best, threshold, over: best.score > threshold };
}

export function maxChineseSimilarity(zh, recent, { threshold = QUALITY_DEFAULTS.similarityThreshold } = {}) {
  let best = { score: 0, matched: null };
  for (const item of recent || []) {
    if (!item.zh) continue;
    const score = chineseSimilarity(zh, item.zh);
    if (score > best.score) best = { score: Math.round(score * 1000) / 1000, matched: item.zh };
  }
  return { ...best, threshold, over: best.score > threshold };
}

/* ---------------------------- 句型指纹 ---------------------------- */

export function lexicalSignatureOf(sentence) {
  return JSON.stringify({ tokens: lexicalTokens(sentence), trigrams: [...charTrigrams(sentence)] });
}

/** 推断句型指纹组成：主要动词、介词家族、核心名词。 */
export function inferFrameParts(item, { answerKey = '', formIndex = null } = {}) {
  const text = fullSentence(item);
  const tokens = lexicalTokens(text);
  let mainVerb = normalizeKey(item?.main_verb || '');
  let coreNoun = normalizeKey(item?.core_noun || '');
  if ((!mainVerb || !coreNoun) && formIndex) {
    for (const token of tokens) {
      const hit = formIndex.get(token);
      if (!hit) continue;
      if (!mainVerb && hit.family === 'verb') mainVerb = token;
      if (!coreNoun && hit.family === 'noun') coreNoun = token;
    }
  }
  if (!coreNoun) coreNoun = normalizeKey(item?.target || '');
  if (!coreNoun) {
    coreNoun = tokens.find((token) => token.length >= 4 && !STOPWORDS.has(token)) || tokens[tokens.length - 1] || '';
  }
  const preposition = normalizeKey(answerKey || item?.answer || '');
  return {
    main_verb: mainVerb || '?',
    core_noun: coreNoun || '?',
    preposition: preposition || '?',
  };
}

export function frameSignatureOf(parts) {
  return `${parts.main_verb}|${parts.preposition}|${parts.core_noun}`;
}

export function prepositionNounSignatureOf(parts) {
  return `${parts.preposition}|${parts.core_noun}`;
}

/** 最近窗口内是否出现同一句型 / 同一“介词 + 核心名词”组合。 */
export function recentSignatureConflict(signature, recentSignatures, window = QUALITY_DEFAULTS.frameWindow) {
  return (recentSignatures || []).slice(0, window).includes(signature);
}

export function recentSignatureCount(signature, recentSignatures, window = QUALITY_DEFAULTS.frameWindow) {
  return (recentSignatures || []).slice(0, window).filter((item) => item === signature).length;
}

/* ---------------------------- 词汇覆盖 ---------------------------- */

/**
 * 建立“词形 → 词条元信息”索引，用于判断句子实际用到了哪些已学词。
 * @param {{entries:object[], verbsByLemma?:Map}} opts
 */
export function buildKnownFormIndex({ entries = [], verbsByLemma = null } = {}) {
  const index = new Map();
  const register = (form, meta) => {
    const key = normalizeKey(form);
    if (!key || index.has(key)) return;
    index.set(key, meta);
  };
  for (const entry of entries) {
    const meta = {
      id: entry.id, lemma: entry.lemma, family: familyOf(entry), lesson_id: entry.lesson_id,
    };
    register(entry.lemma, meta);
    if (entry.feminine_form) register(entry.feminine_form, meta);
    if (entry.plural_form) register(entry.plural_form, meta);
    if (entry.feminine_form && entry.plural_form && entry.feminine_form !== entry.lemma) {
      register(`${entry.feminine_form}s`, meta);
    }
    for (const exposed of entry.expose || []) register(exposed, meta);
    if (String(entry.pos_raw || '').startsWith('v.')) {
      const verbs = verbsByLemma?.get(normalizeKey(entry.lemma)) || [];
      for (const verb of verbs) {
        register(verb.lemma, meta);
        for (const form of verb.forms || []) {
          register(form, meta);
          register(String(form).replace(/^(m'|t'|s'|nous |vous |se )/, ''), meta);
        }
      }
    }
  }
  return index;
}

function familyOf(entry) {
  if (entry.kind === 'phrase') return 'phrase';
  if (entry.kind === 'proper') return 'proper';
  const pos = String(entry.pos_raw || '');
  if (pos.startsWith('v.')) return 'verb';
  if (pos.startsWith('n.')) return 'noun';
  if (pos.startsWith('adj.')) return 'adj';
  if (pos.startsWith('adv.')) return 'adv';
  if (pos.startsWith('prép.')) return 'prep';
  if (pos.startsWith('conj.')) return 'conj';
  if (pos.startsWith('pron.')) return 'pron';
  if (pos.startsWith('art.')) return 'art';
  if (pos.startsWith('interj.')) return 'interj';
  return 'other';
}

export function coverageOfSentences(sentences, formIndex) {
  const families = new Map();
  const lessons = new Map();
  const words = new Set();
  for (const sentence of sentences || []) {
    for (const token of lexicalTokens(sentence)) {
      const hit = formIndex?.get(token);
      if (!hit) continue;
      families.set(hit.family, (families.get(hit.family) || 0) + 1);
      lessons.set(hit.lesson_id, (lessons.get(hit.lesson_id) || 0) + 1);
      words.add(hit.id);
    }
  }
  return {
    families: Object.fromEntries([...families.entries()].sort((a, b) => b[1] - a[1])),
    lessons: [...lessons.keys()].sort((a, b) => a - b),
    word_count: words.size,
    words: [...words],
  };
}

export function batchCoverage({ items, formIndex, recentWordIds = [], targets = {} } = {}) {
  const coverage = coverageOfSentences(items.map((item) => fullSentence(item)), formIndex);
  const posTarget = Math.max(1, Math.min(targets.posFamilies ?? QUALITY_DEFAULTS.minPosFamilies, items.length));
  const lessonTarget = Math.max(1, Math.min(targets.lessons ?? QUALITY_DEFAULTS.minLessons, items.length));
  const requireRecent = recentWordIds.length > 0 && items.length > 0;
  const recentUsed = requireRecent
    ? coverage.words.some((id) => recentWordIds.includes(id))
    : false;
  const missing = [];
  if (Object.keys(coverage.families).length < posTarget) missing.push(`pos_families:${Object.keys(coverage.families).length}/${posTarget}`);
  if (coverage.lessons.length < lessonTarget) missing.push(`lessons:${coverage.lessons.length}/${lessonTarget}`);
  if (requireRecent && !recentUsed) missing.push('recent_word');
  return { ...coverage, ok: missing.length === 0, missing, targets: { pos_families: posTarget, lessons: lessonTarget, recent_word: requireRecent } };
}

/* ---------------------------- 汇总统计 ---------------------------- */

export function summarizeItems(items, { formIndex = null, prepositions = [] } = {}) {
  const rows = (items || []).map((item) => {
    const text = fullSentence(item);
    const structures = (() => {
      if (item.structures) return item.structures;
      try {
        const parsed = JSON.parse(item.validation_json || '{}');
        if (Array.isArray(parsed.structures)) return parsed.structures;
      } catch { /* ignore */ }
      return detectStructures(text);
    })();
    const words = wordCount(text);
    return { item, text, words, structures, complex: structures.length > 0 };
  });
  const total = rows.length;
  const avgWords = total ? Math.round((rows.reduce((sum, row) => sum + row.words, 0) / total) * 10) / 10 : 0;
  const complex = rows.filter((row) => row.complex).length;
  const structureCounts = {};
  for (const row of rows) for (const key of row.structures) structureCounts[key] = (structureCounts[key] || 0) + 1;
  const coverage = coverageOfSentences(rows.map((row) => row.text), formIndex);
  const prepositionCounts = Object.fromEntries(prepositions.map((key) => [key, 0]));
  for (const row of rows) {
    const answer = String(row.item.answer || '').trim();
    if (Object.prototype.hasOwnProperty.call(prepositionCounts, answer)) prepositionCounts[answer] += 1;
  }
  return {
    total,
    avg_words: avgWords,
    complex_count: complex,
    complex_ratio: total ? Math.round((complex / total) * 100) : 0,
    structure_counts: structureCounts,
    pos_families: coverage.families,
    pos_family_count: Object.keys(coverage.families).length,
    lessons: coverage.lessons,
    word_count: coverage.word_count,
    preposition_counts: prepositionCounts,
    items: rows.map((row) => ({
      id: row.item.id, sentence: row.text, zh: row.item.zh, answer: row.item.answer,
      words: row.words, complex: row.complex, structures: row.structures,
      frame_signature: row.item.frame_signature || null,
    })),
  };
}

export function summarizeRejections(rows) {
  const byReason = {};
  for (const row of rows || []) {
    const reason = String(row.reject_reason || 'unknown').split(':')[0];
    byReason[reason] = (byReason[reason] || 0) + 1;
  }
  const order = Object.entries(byReason).sort((a, b) => b[1] - a[1]);
  return {
    total: (rows || []).length,
    by_reason: Object.fromEntries(order),
    recent: (rows || []).slice(0, 20).map((row) => ({
      reason: row.reject_reason, sentence: row.sentence, at: row.created_at,
    })),
  };
}
