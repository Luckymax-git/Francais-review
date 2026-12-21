/**
 * 第 98 课统一小分类词汇 — 无记忆曲线两阶段速背听写引擎。
 * 流程：阶段 0（展示 10–15 词 + 后台预生中法音频）
 *    → 阶段 1（听法语默写法语，累计对 2 次即逐词升级）
 *    → 阶段 2（随机听中文默法语 或 听法语默中文/无声调全拼；全批每词双方向均过关且二阶段连对满 5 题即通关）。
 */
import crypto from 'node:crypto';
import { comparisonKey, nfc, stripAccents, truncate } from './text.mjs';
import { sameMultiset, shuffle } from './utils.mjs';
import { nounAcceptedAnswers, elidesNoun } from './nouns.mjs';
import { isPurePinyinInput, normalizePinyinInput, buildChinesePinyinSet } from './pinyin.mjs';
import {
  CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, buildSupplementaryNounFields, withTransaction,
} from './db.mjs';

export const DRILL_CATEGORIES = [
  '住所类型',
  '楼层',
  '房间',
  '家具',
  '家用电器',
  '物品和装饰',
  '室内与室外',
  '方位介词',
  '衣物',
  '颜色',
  '花纹材质和尺寸感觉',
];

const MAIN_LESSON_CATEGORIES = [
  '名词',
  '形容词',
  '动词',
  '副词、介词与短语',
];

const RULE_HINTS = {
  noun_article: '名词 · 必带正确性数冠词',
  color_pair: '颜色 · 必写阴阳性双式',
  color_single: '颜色 · 写单式（注意不变色/重音）',
  pair_form: '阴阳性双式 · 必写阴阳性两种形式',
  relaxed_phrase: '短语/动词/词条 · 按要求拼写',
};

function ruleHintOf(item) {
  if (item?.grading_rule === 'noun_article' && item?.category === '衣物') {
    return '衣物 · 必带正确性数冠词';
  }
  if (item?.grading_rule === 'pair_form') {
    return item.lesson_id && item.lesson_id < 90
      ? '阴阳性双式 · 必写阴阳性两种形式'
      : RULE_HINTS.pair_form;
  }
  if (item?.grading_rule === 'relaxed_phrase') {
    if (item?.category === '方位介词') return '方位介词 · 注意重音与连字符';
    if (item?.category === '楼层') return '楼层表达 · 无需冠词变化';
    if (item?.category === '花纹材质和尺寸感觉') return '花纹/材质/尺寸 · 无需冠词、介词和阴阳性';
  }
  return RULE_HINTS[item?.grading_rule] || '按要求拼写法语';
}

function normalizePairParts(raw) {
  return nfc(String(raw || ''))
    .split(/[,，/、;；]+|\s+/)
    .map((p) => comparisonKey(p))
    .filter(Boolean);
}

function buildNounAcceptedList(item) {
  const isPlural = /\.pl\.$/i.test(String(item.pos_raw || ''));
  const elides = !isPlural && elidesNoun(item.lemma, Boolean(item.h_aspire));
  const articleMode = isPlural ? 'les' : (elides ? 'indef' : 'def');
  const fromNoun = nounAcceptedAnswers({
    kind: 'word',
    pos_raw: item.pos_raw || 'n.m.',
    lemma: item.lemma,
    gender: item.gender || 'm',
    article_mode: articleMode,
    h_aspire: Boolean(item.h_aspire),
    h_aspire_state: /^[hH]/.test(item.lemma) ? (item.h_aspire ? 'true' : 'false') : 'not_applicable',
    answer_display: item.answer_display,
    accepted: item.accepted || [],
  });
  const merged = new Set([...(Array.isArray(item.accepted) ? item.accepted : []), ...fromNoun]);
  // 元音开头且标明不定冠词形式（如 une écharpe / une école）强制排除 l'X，确保通过不定冠词考察阴阳性；
  // 若 answer_display 本身就是 l' 开头（如 l'anglais），保留定冠词省音写法。
  const displayStartsElision = /^l['’]/i.test(String(item.answer_display || '').trim());
  if (displayStartsElision && item.answer_display) {
    merged.add(item.answer_display);
  }
  if (elides && item.gender && !displayStartsElision) {
    for (const v of [...merged]) {
      if (/^l['’]/i.test(String(v).trim())) merged.delete(v);
    }
  }
  return [...merged];
}

const ZH_SYNONYMS = {
  1: ['男士衬衫', '男式衬衫', '男衬衫', '衬衫', '衬衣'],
  2: ['女式衬衫', '女士衬衫', '女衬衫'],
  3: ['t恤', 't恤衫', '短袖', '体恤'],
  4: ['毛衣', '套衫', '针织衫'],
  5: ['外套', '上衣', '西装外套', '短外套'],
  6: ['大衣', '风衣', '长外套'],
  7: ['夹克', '夹克衫', '短外套'],
  8: ['裤子', '长裤'],
  9: ['牛仔裤'],
  10: ['短裤'],
  11: ['半身裙', '半裙', '裙子', '短裙'],
  12: ['连衣裙', '长裙', '裙子'],
  13: ['西装', '西服', '男式西装'],
  14: ['女式套装', '女士套装', '女套装', '套装'],
  15: ['鞋', '鞋子'],
  16: ['运动鞋', '球鞋', '板鞋', '休闲鞋'],
  17: ['靴子', '长靴', '靴'],
  18: ['凉鞋'],
  19: ['袜子', '短袜', '短统袜', '袜'],
  20: ['帽子', '帽', '礼帽'],
  21: ['毛线帽', '针织帽', '冷帽'],
  22: ['鸭舌帽', '棒球帽', '遮阳帽'],
  23: ['围巾', '围脖'],
  24: ['手套'],
  25: ['腰带', '皮带', '裤带'],
  26: ['包', '包包', '书包', '手提包', '背包', '袋子'],
  27: ['眼镜'],
  28: ['白色', '白'],
  29: ['黑色', '黑'],
  30: ['蓝色', '蓝'],
  31: ['绿色', '绿'],
  32: ['灰色', '灰'],
  33: ['棕色', '褐色', '咖啡色', '棕'],
  34: ['紫色', '紫'],
  35: ['金色', '金黄色'],
  36: ['银色', '银白色'],
  37: ['红色', '红'],
  38: ['黄色', '黄'],
  39: ['粉色', '粉红', '粉红色', '玫瑰色', '粉'],
  40: ['淡紫色', '淡紫', '浅紫色', '浅紫'],
  41: ['米色', '米黄', '米黄色', '米白', '米白色'],
  42: ['栗色', '头发栗色', '头发的栗色', '浅棕色', '茶色'],
  43: ['栗色', '棕色', '褐色', '茶色'],
  44: ['橙色', '橘色', '橘黄色', '橙黄色', '橙'],
  45: ['柠檬黄', '柠檬黄色'],
  46: ['肉色', '肤色', '裸色'],
  47: ['奶油色', '奶白色', '米白色', '乳白色'],
  48: ['橄榄绿', '橄榄绿色', '橄榄色'],
  49: ['金', '金色', '黄金色'],
  50: ['银', '银色', '银白色'],
  51: ['卡其色', '卡其', '土黄色', '土黄', '军绿色'],
  52: ['橙红色', '橙红', '橘红', '橘红色'],
  53: ['酒红', '酒红色', '暗红色', '勃艮第红'],
  54: ['浅蓝色', '浅蓝', '淡蓝色', '淡蓝'],
  55: ['深蓝色', '深蓝', '暗蓝色'],
  56: ['天蓝色', '天蓝', '天空蓝'],
  57: ['藏青色', '藏青', '海军蓝', '藏蓝色', '藏蓝'],
  58: ['深绿色', '深绿', '墨绿色', '墨绿'],
  59: ['苹果绿', '苹果绿色', '嫩绿色'],
  60: ['橄榄绿', '橄榄绿色', '橄榄色'],
  61: ['鲜红', '鲜红色', '亮红', '亮红色', '大红', '大红色'],
  62: ['蛋黄', '蛋黄色', '鹅黄', '鹅黄色'],
  63: ['纯色', '无花纹', '素色', '单色', '纯色无花纹'],
  64: ['条纹', '条纹花纹', '竖条纹', '横条纹'],
  65: ['波点', '圆点', '斑点', '点状'],
  66: ['格子', '格纹', '方格'],
  67: ['花朵', '花朵花纹', '碎花', '花', '印花'],
  68: ['菱形', '菱形花纹', '菱格', '菱格纹'],
  69: ['豹纹', '豹纹印花'],
  70: ['棉', '棉质', '纯棉', '棉花'],
  71: ['羊毛', '羊毛材质', '毛线', '毛料'],
  72: ['皮', '皮质', '皮革', '真皮'],
  73: ['丝', '丝质', '蚕丝', '真丝', '丝绸'],
  74: ['太大', '过大'],
  75: ['太小', '过小'],
  76: ['太紧', '过紧', '很紧'],
  77: ['太宽松', '太宽', '太宽大', '太肥', '过宽'],
  78: ['太长', '过长'],
  79: ['太短', '过短'],
  80: ['太贵', '过贵'],
  81: ['便宜', '实惠', '划算', '不贵', '价廉'],
};

function normalizeChineseAnswer(raw) {
  const s = nfc(String(raw ?? ''))
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '');
  return s
    .toLowerCase()
    .replace(/[\s，,、。；;！!？?（）()【】[\]·'‘’"“”/\-]/g, '')
    .replace(/的+$/g, '')
    .trim();
}

function buildChineseAcceptedSet(item) {
  const rawParts = [];
  const cleanGloss = (s) => String(s || '').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim();
  for (const src of [cleanGloss(item.sense_zh), cleanGloss(item.zh_speech)]) {
    if (!src) continue;
    rawParts.push(src);
    for (const seg of src.split(/[，,、；;/]+/)) {
      if (seg.trim()) rawParts.push(seg.trim());
    }
  }
  const isLegacyL97 = String(item.word_id || '').startsWith('l97-')
    || (!item.word_id && Number(item.lesson_id || CLOTHING_DRILL_LESSON) === CLOTHING_DRILL_LESSON);
  const extra = isLegacyL97 ? (ZH_SYNONYMS[Number(item.order)] || []) : [];
  for (const s of extra) rawParts.push(s);
  for (const s of Array.isArray(item.zh_synonyms) ? item.zh_synonyms : []) rawParts.push(s);

  const accepted = new Set();
  for (const cand of rawParts) {
    const key = normalizeChineseAnswer(cand);
    if (!key) continue;
    accepted.add(key);
    if (item.category === '颜色' && key.length >= 2) {
      if (key.endsWith('色')) accepted.add(key.slice(0, -1));
      else accepted.add(`${key}色`);
    }
  }
  return accepted;
}

export function gradeDrillChineseAnswer(item, rawInput) {
  const raw = truncate(nfc(String(rawInput ?? '')).trim(), 300);
  const rawKey = normalizeChineseAnswer(raw);
  const baseResult = {
    expected: item.sense_zh,
    expected_fr: item.answer_display,
    sense_zh: item.sense_zh,
    fr_speech: item.fr_speech || item.answer_display,
    zh_speech: item.zh_speech || item.sense_zh,
    note: item.note || '',
    rule_hint: '听法语读音 · 默写中文（支持无声调全拼）',
    answer_lang: 'zh',
    in_l9: Boolean(item.in_l9),
  };

  if (!rawKey) {
    return { ...baseResult, correct: false, reason: 'empty', message: '请输入中文意思或无声调全拼。' };
  }

  const accepted = buildChineseAcceptedSet(item);
  if (accepted.has(rawKey)) {
    return { ...baseResult, correct: true, reason: null, message: '' };
  }
  if (isPurePinyinInput(raw)) {
    const pinyinKey = normalizePinyinInput(raw);
    const acceptedPinyin = buildChinesePinyinSet(accepted);
    if (
      pinyinKey
      && (acceptedPinyin.has(pinyinKey)
        || (pinyinKey.endsWith('de') && pinyinKey.length > 2 && acceptedPinyin.has(pinyinKey.slice(0, -2))))
    ) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
  }
  return {
    ...baseResult,
    correct: false,
    reason: 'mismatch',
    message: `正确中文意思是：${item.sense_zh}（${item.answer_display}）。`,
  };
}

export function gradeDrillAnswer(item, rawInput) {
  const raw = truncate(nfc(String(rawInput ?? '')).trim(), 300);
  const rawKey = comparisonKey(raw);
  const baseResult = {
    expected: item.answer_display,
    expected_fr: item.answer_display,
    sense_zh: item.sense_zh,
    fr_speech: item.fr_speech || item.answer_display,
    zh_speech: item.zh_speech || item.sense_zh,
    note: item.note || '',
    rule_hint: ruleHintOf(item),
    answer_lang: 'fr',
    in_l9: Boolean(item.in_l9),
  };

  if (!rawKey) {
    return { ...baseResult, correct: false, reason: 'empty', message: '请输入法语拼写。' };
  }

  const rule = item.grading_rule;

  if (rule === 'noun_article') {
    const accepted = buildNounAcceptedList(item);
    const acceptedKeys = accepted.map((a) => comparisonKey(a)).filter(Boolean);
    if (acceptedKeys.includes(rawKey)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
    const bareKey = comparisonKey(item.lemma);
    if (rawKey === bareKey) {
      const nounLabel = item.category === '衣物' ? '衣物类' : '名词';
      return {
        ...baseResult,
        correct: false,
        reason: 'missing_article',
        message: `${nounLabel}必须带正确冠词，例如：${item.answer_display}。`,
      };
    }
    if (elidesNoun(item.lemma, Boolean(item.h_aspire))
      && !/^l['’]/i.test(String(item.answer_display || '').trim())
      && /^l['’]/i.test(raw)) {
      return {
        ...baseResult,
        correct: false,
        reason: 'elision_gender',
        message: `元音开头请用不定冠词标明阴阳性，例如：${item.answer_display}。`,
      };
    }
    if (acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(rawKey))) {
      return {
        ...baseResult,
        correct: false,
        reason: 'accent',
        message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
      };
    }
    return {
      ...baseResult,
      correct: false,
      reason: 'mismatch',
      message: `正确答案是：${item.answer_display}（注意冠词性数与拼写）。`,
    };
  }

  if (rule === 'color_pair' || rule === 'pair_form') {
    const isColor = rule === 'color_pair';
    const expectedClauses = isColor
      ? [item.lemma, item.feminine_form].filter(Boolean)
      : String(item.answer_display || '')
        .split(/[,，]+/)
        .map((p) => p.trim())
        .filter(Boolean);
    const expectedPair = expectedClauses.length >= 2
      ? expectedClauses.slice(0, 2).map((p) => comparisonKey(p))
      : [comparisonKey(item.lemma), comparisonKey(item.feminine_form)].filter(Boolean);

    const acceptedKeys = (Array.isArray(item.accepted) ? item.accepted : [])
      .map((a) => comparisonKey(a))
      .filter(Boolean);
    if (acceptedKeys.includes(rawKey)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }

    const bothSingleWords = expectedClauses.length === 2
      && expectedClauses.every((c) => !/\s/.test(c.trim()));
    const parts = (/[,，/]/.test(raw) || isColor || bothSingleWords)
      ? nfc(String(raw || ''))
        .split(isColor || bothSingleWords ? /[,，/、;；]+|\s+/ : /[,，/]+/)
        .map((p) => comparisonKey(p))
        .filter(Boolean)
      : [rawKey];

    if (parts.length === 2 && sameMultiset(parts, expectedPair)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
    const bareLemma = comparisonKey(item.lemma);
    const bareFem = comparisonKey(item.feminine_form);
    if (parts.length === 1 && (
      expectedPair.includes(parts[0])
      || parts[0] === bareLemma
      || (bareFem && parts[0] === bareFem)
    )) {
      return {
        ...baseResult,
        correct: false,
        reason: 'missing_pair',
        message: `${isColor ? '颜色' : '该词'}需同时写出阴阳性双式，例如：${item.answer_display}。`,
      };
    }
    if ((parts.length === 2 && sameMultiset(parts.map(stripAccents), expectedPair.map(stripAccents)))
      || acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(rawKey))) {
      return {
        ...baseResult,
        correct: false,
        reason: 'accent',
        message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
      };
    }
    return {
      ...baseResult,
      correct: false,
      reason: 'mismatch',
      message: `正确答案是：${item.answer_display}。`,
    };
  }

  // color_single 或 relaxed_phrase
  const accepted = Array.isArray(item.accepted) && item.accepted.length
    ? item.accepted
    : [item.answer_display || item.lemma];
  const acceptedKeys = accepted.map((a) => comparisonKey(a)).filter(Boolean);
  if (acceptedKeys.includes(rawKey)) {
    return { ...baseResult, correct: true, reason: null, message: '' };
  }
  if (item.feminine_form && rule === 'color_single') {
    const parts = normalizePairParts(raw);
    const pair = [comparisonKey(item.lemma), comparisonKey(item.feminine_form)];
    if (parts.length === 2 && sameMultiset(parts, pair)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
  }
  if (acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(rawKey))) {
    return {
      ...baseResult,
      correct: false,
      reason: 'accent',
      message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
    };
  }
  return {
    ...baseResult,
    correct: false,
    reason: 'mismatch',
    message: `正确答案是：${item.answer_display}。`,
  };
}

export function createDrillService({ db, content, logger = null, rng = Math.random } = {}) {
  const sessions = new Map();
  const SESSION_TTL_MS = 4 * 60 * 60 * 1000;

  function pruneSessions() {
    const nowMs = Date.now();
    for (const [id, sess] of sessions) {
      if (nowMs - sess.updated_at_ms > SESSION_TTL_MS) sessions.delete(id);
    }
  }

  function normalizeLessonId(raw) {
    if (raw === 'course') return 'course';
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n < 90) return n;
    return SUPPLEMENTARY_NOUNS_LESSON;
  }

  function safeJsonArray(raw) {
    if (Array.isArray(raw)) return raw;
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function mainWordCategory(posRaw) {
    const p = String(posRaw || '').trim().toLowerCase();
    if (p.startsWith('n.') || p === 'n') return '名词';
    if (p.startsWith('adj.')) return '形容词';
    if (p.startsWith('v.')) return '动词';
    return '副词、介词与短语';
  }

  function cleanZhSpeech(senseZh) {
    const stripped = String(senseZh || '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/（[^）]*）/g, '')
      .replace(/\([^)]*\)/g, '')
      .trim();
    const parts = stripped.split(/[；;]+/).map((p) => p.trim()).filter(Boolean);
    return (parts[0] || stripped || String(senseZh || '')).slice(0, 40);
  }

  function buildZhSynonyms(senseZh) {
    const raw = String(senseZh || '').trim();
    if (!raw) return [];
    const stripped = raw
      .replace(/\[[^\]]*\]/g, '')
      .replace(/（[^）]*）/g, '')
      .replace(/\([^)]*\)/g, '')
      .trim();
    const segs = stripped.split(/[；;/，,、]+/).map((s) => s.trim()).filter(Boolean);
    return [...new Set([raw, stripped, ...segs].filter(Boolean))];
  }

  function listMainLessonsMeta() {
    try {
      return db.prepare(`
        SELECT id, title, theme, learning_locked_at, learning_lock_reason
        FROM lessons
        WHERE id < 90 AND archived_at IS NULL
        ORDER BY id ASC
      `).all();
    } catch {
      return [];
    }
  }

const MAIN_DRILL_L98_EXCLUDED_IDS = new Set(['w4-26']);

  function loadMainLessonItems(lessonId = null) {
    try {
      const rows = lessonId === null
        ? db.prepare(`
          SELECT * FROM word_senses
          WHERE lesson_id < 90 AND deleted_at IS NULL AND COALESCE(draft, 0) = 0
          ORDER BY lesson_id ASC, COALESCE(in_lesson_order, 999999) ASC, rowid ASC
        `).all()
        : db.prepare(`
          SELECT * FROM word_senses
          WHERE lesson_id = ? AND deleted_at IS NULL AND COALESCE(draft, 0) = 0
          ORDER BY COALESCE(in_lesson_order, 999999) ASC, rowid ASC
        `).all(lessonId);

      return rows
        .filter((row) => !MAIN_DRILL_L98_EXCLUDED_IDS.has(row.id))
        .map((row, idx) => {
        const lid = Number(row.lesson_id);
        const posRaw = String(row.pos_raw || '').trim();
        const articleMode = String(row.article_mode || 'none').trim();
        const answerDisplay = String(row.answer_display || row.lemma || '').trim();
        const category = mainWordCategory(posRaw);
        const isNoun = /^n(\.|&|$)/i.test(posRaw)
          && ['def', 'indef', 'les'].includes(articleMode);
        const isPair = !isNoun && (
          (Boolean(row.feminine_form) && answerDisplay.includes(','))
          || articleMode === 'pair'
        );
        const gradingRule = isNoun ? 'noun_article' : (isPair ? 'pair_form' : 'relaxed_phrase');
        const accepted = [...new Set([
          answerDisplay,
          ...safeJsonArray(row.accepted_json),
          ...safeJsonArray(row.accepted_article_variants),
        ].map((x) => String(x || '').trim()).filter(Boolean))];
        const senseZh = String(row.sense_zh || '').trim();
        const item = {
          order: Number(row.in_lesson_order) || (idx + 1),
          word_id: row.id,
          lesson_id: lid,
          category,
          sub_group: `第 ${lid} 课`,
          lemma: row.lemma,
          pos_raw: posRaw,
          gender: row.gender || (articleMode === 'pair' ? 'both' : 'none'),
          feminine_form: row.feminine_form || null,
          plural_form: row.plural_form || null,
          h_aspire: Boolean(row.h_aspire),
          answer_display: answerDisplay,
          sense_zh: senseZh,
          fr_speech: answerDisplay || row.lemma,
          zh_speech: cleanZhSpeech(senseZh),
          zh_synonyms: buildZhSynonyms(senseZh),
          accepted: accepted.length ? accepted : [answerDisplay || row.lemma],
          grading_rule: gradingRule,
          note: row.note || '',
          in_l9: lid === 9,
        };
        item.rule_hint = ruleHintOf(item);
        return item;
      });
    } catch {
      return [];
    }
  }

  function loadCustomDrillItems() {
    try {
      const rows = db.prepare('SELECT * FROM drill_custom_words ORDER BY created_at ASC').all();
      return rows.map((row, idx) => {
        const zhSynonyms = (() => {
          try { const a = JSON.parse(row.zh_synonyms_json || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
        })();
        const accepted = (() => {
          try { const a = JSON.parse(row.accepted_json || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
        })();
        const rule = row.grading_rule || 'relaxed_phrase';
        const customItem = {
          order: 1000 + idx,
          word_id: row.word_id,
          lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
          category: row.category || '课文生词',
          sub_group: row.sub_group || '课文生词',
          lemma: row.lemma,
          pos_raw: row.pos_raw || 'expr.',
          gender: row.gender || 'none',
          h_aspire: false,
          answer_display: row.answer_display,
          sense_zh: row.sense_zh,
          fr_speech: row.fr_speech || row.answer_display,
          zh_speech: row.zh_speech || row.sense_zh,
          zh_synonyms: zhSynonyms,
          accepted: accepted.length ? accepted : [row.answer_display || row.lemma],
          grading_rule: rule,
          note: row.note || '',
          in_l9: false,
        };
        customItem.rule_hint = ruleHintOf(customItem);
        return customItem;
      });
    } catch {
      return [];
    }
  }

  function loadItems(lessonId = SUPPLEMENTARY_NOUNS_LESSON) {
    if (lessonId === 'course') {
      return loadMainLessonItems(null);
    }
    const lid = Number(lessonId);
    if (Number.isInteger(lid) && lid >= 1 && lid < 90) {
      return loadMainLessonItems(lid);
    }
    const clothingItems = Array.isArray(content?.lesson97Seed?.items) ? content.lesson97Seed.items : [];
    const mappedClothing = clothingItems.map((item) => {
      const order = Number(item.order) || 0;
      const wordId = `l97-${String(order).padStart(3, '0')}`;
      return {
        ...item,
        word_id: wordId,
        lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
        rule_hint: ruleHintOf({ ...item, word_id: wordId, lesson_id: SUPPLEMENTARY_NOUNS_LESSON }),
      };
    });

    const housingItems = Array.isArray(content?.lesson98HousingSeed?.items) ? content.lesson98HousingSeed.items : [];
    const mappedHousing = housingItems.map((item, idx) => {
      const order = Number(item.order) || (idx + 1);
      const wordId = `l98-home-${String(order).padStart(3, '0')}`;
      return {
        ...item,
        word_id: wordId,
        lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
        rule_hint: ruleHintOf({ ...item, word_id: wordId, lesson_id: SUPPLEMENTARY_NOUNS_LESSON }),
      };
    });

    const suppItems = Array.isArray(content?.supplementaryNounsSeed?.items) ? content.supplementaryNounsSeed.items : [];
    const mappedSupp = suppItems.map((item, idx) => {
      const order = Number(item.order) || (idx + 1);
      const wordId = `supp-n98-${String(order).padStart(3, '0')}`;
      const f = buildSupplementaryNounFields(item);
      const senseZh = String(item.sense_zh || '').trim();
      const zhSpeech = senseZh.split(/[，,、；;/]+/)[0].trim() || senseZh;
      const category = String(item.category || '补充名词').trim();
      const accepted = item.lemma === 'micro-ondes'
        ? [...new Set([...f.accepted, 'un four à micro-ondes', 'le four à micro-ondes'])]
        : (item.lemma === 'réfrigérateur'
          ? [...new Set([...f.accepted, 'un frigo', 'le frigo'])]
          : f.accepted);
      const note = [
        f.h_aspire ? 'h aspiré（不省音）' : '',
        item.lemma === 'réfrigérateur' ? '口语简称：un frigo / le frigo' : '',
      ].filter(Boolean).join('；');
      return {
        order,
        word_id: wordId,
        lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
        category,
        sub_group: category,
        lemma: f.lemma,
        pos_raw: f.pos_raw,
        gender: f.gender,
        h_aspire: Boolean(f.h_aspire),
        answer_display: f.answer_display,
        sense_zh: senseZh,
        fr_speech: f.answer_display,
        zh_speech: zhSpeech,
        accepted,
        grading_rule: 'noun_article',
        rule_hint: '名词 · 必带正确性数冠词',
        note,
        in_l9: false,
      };
    });

    return [...mappedHousing, ...mappedClothing, ...mappedSupp, ...loadCustomDrillItems()];
  }

  function clearedMap() {
    const map = new Map();
    try {
      const rows = db.prepare('SELECT word_id, cleared_count, last_cleared_at FROM drill_cleared').all();
      for (const r of rows) map.set(r.word_id, r);
    } catch { /* ignore before migration */ }
    return map;
  }

  function summarizeLesson(items, cleared) {
    let clearedCount = 0;
    for (const item of items) {
      if (cleared.has(item.word_id)) clearedCount += 1;
    }
    const catCount = new Set(items.map((item) => item.category).filter(Boolean)).size;
    return {
      id: SUPPLEMENTARY_NOUNS_LESSON,
      title: '第 98 课 · 分类词汇速背',
      subtitle: `${catCount} 个小分类（住所/家具/方位介词/衣物颜色/生活饮食等）`,
      total: items.length,
      cleared_total: clearedCount,
      uncleared_total: items.length - clearedCount,
      category_count: catCount,
    };
  }

  function buildAvailableLessons(cleared) {
    const mainMetas = listMainLessonsMeta();
    const allMainItems = loadMainLessonItems(null);
    const byLesson = new Map(mainMetas.map((m) => [
      Number(m.id),
      {
        id: Number(m.id),
        title: m.title || `第 ${m.id} 课`,
        theme: m.theme || '',
        total: 0,
        cleared_total: 0,
        uncleared_total: 0,
      },
    ]));
    for (const it of allMainItems) {
      let bucket = byLesson.get(it.lesson_id);
      if (!bucket) {
        bucket = { id: it.lesson_id, title: `第 ${it.lesson_id} 课`, theme: '', total: 0, cleared_total: 0, uncleared_total: 0 };
        byLesson.set(it.lesson_id, bucket);
      }
      bucket.total += 1;
      if (cleared.has(it.word_id)) bucket.cleared_total += 1;
      else bucket.uncleared_total += 1;
    }
    const l98Items = loadItems(SUPPLEMENTARY_NOUNS_LESSON);
    const l98Summary = summarizeLesson(l98Items, cleared);
    return {
      mainList: [...byLesson.values()].filter((l) => l.total > 0).sort((a, b) => a.id - b.id),
      l98Summary,
    };
  }

  function catalog({ lessonId = SUPPLEMENTARY_NOUNS_LESSON } = {}) {
    const lid = normalizeLessonId(lessonId);
    const cleared = clearedMap();
    const { mainList, l98Summary } = buildAvailableLessons(cleared);
    const availableLessons = [
      ...mainList,
      {
        id: SUPPLEMENTARY_NOUNS_LESSON,
        title: '第 98 课 · 专项',
        theme: l98Summary.subtitle,
        total: l98Summary.total,
        cleared_total: l98Summary.cleared_total,
        uncleared_total: l98Summary.uncleared_total,
        category_count: l98Summary.category_count,
      },
    ];

    if (lid === 'course') {
      const total = mainList.reduce((acc, l) => acc + l.total, 0);
      const clearedTotal = mainList.reduce((acc, l) => acc + l.cleared_total, 0);
      return {
        lesson_id: 'course',
        title: '主课程词汇速背（第 1–11 课）',
        lessons: mainList,
        available_lessons: availableLessons,
        l98_summary: l98Summary,
        total,
        cleared_total: clearedTotal,
        uncleared_total: total - clearedTotal,
        categories: mainList.map((l) => ({
          id: l.id,
          name: l.title,
          theme: l.theme,
          total: l.total,
          cleared: l.cleared_total,
          uncleared: l.uncleared_total,
        })),
        items: [],
      };
    }

    const items = loadItems(lid);
    const l98Row = db
      .prepare('SELECT learning_locked_at, learning_lock_reason FROM lessons WHERE id = ?')
      .get(SUPPLEMENTARY_NOUNS_LESSON);

    const catSeedOrder = lid === SUPPLEMENTARY_NOUNS_LESSON ? DRILL_CATEGORIES : MAIN_LESSON_CATEGORIES;
    const orderedCats = [...new Set([
      ...catSeedOrder,
      ...items.map((item) => item.category).filter(Boolean),
    ])];
    const byCat = new Map(orderedCats.map((c) => [c, { name: c, total: 0, cleared: 0, uncleared: 0 }]));
    let clearedTotal = 0;

    const enrichedItems = items.map((item) => {
      const cState = cleared.get(item.word_id) || null;
      const isCleared = Boolean(cState);
      if (isCleared) clearedTotal += 1;
      let bucket = byCat.get(item.category);
      if (!bucket) {
        bucket = { name: item.category, total: 0, cleared: 0, uncleared: 0 };
        byCat.set(item.category, bucket);
      }
      bucket.total += 1;
      if (isCleared) bucket.cleared += 1;
      else bucket.uncleared += 1;
      return {
        word_id: item.word_id,
        lesson_id: item.lesson_id,
        order: item.order,
        category: item.category,
        sub_group: item.sub_group,
        answer_display: item.answer_display,
        sense_zh: item.sense_zh,
        fr_speech: item.fr_speech,
        zh_speech: item.zh_speech,
        rule_hint: item.rule_hint,
        note: item.note || '',
        in_l9: Boolean(item.in_l9),
        cleared: isCleared,
        cleared_count: cState?.cleared_count || 0,
      };
    });

    let summary;
    if (lid === SUPPLEMENTARY_NOUNS_LESSON) {
      summary = summarizeLesson(items, cleared);
    } else {
      const meta = mainList.find((l) => l.id === lid) || {
        id: lid,
        title: `第 ${lid} 课`,
        theme: '',
      };
      const catCount = [...byCat.values()].filter((c) => c.total > 0).length;
      summary = {
        id: lid,
        title: `${meta.title} · 词汇速背`,
        theme: meta.theme || '',
        subtitle: meta.theme || `${catCount} 个词性分类`,
        total: items.length,
        cleared_total: clearedTotal,
        uncleared_total: items.length - clearedTotal,
        category_count: catCount,
      };
    }

    return {
      lesson_id: lid,
      title: summary.title,
      theme: summary.theme || '',
      lessons: [summary],
      available_lessons: availableLessons,
      l98_locked: Boolean(l98Row?.learning_locked_at),
      l98_lock_reason: l98Row?.learning_lock_reason || '第 98 课已统一移入「活动 · 词汇速背」分类模式，不与常规课程混背',
      total: enrichedItems.length,
      cleared_total: clearedTotal,
      uncleared_total: enrichedItems.length - clearedTotal,
      categories: [...byCat.values()].filter((c) => c.total > 0),
      items: enrichedItems,
    };
  }

  function buildProgress(session) {
    const stage1Count = session.words.filter((w) => w.stage === 1).length;
    const stage2Count = session.words.length - stage1Count;
    const stage2ClearedCount = session.words.filter((w) => w.stage === 2 && w.stage2_cleared).length;
    const stage2DirectionsDone = session.words.reduce(
      (acc, w) => acc + (w.stage === 2 ? (w.stage2_fr_ok ? 1 : 0) + (w.stage2_zh_ok ? 1 : 0) : 0),
      0,
    );
    return {
      total_words: session.words.length,
      stage1_remaining: stage1Count,
      stage2_upgraded: stage2Count,
      stage2_cleared: stage2ClearedCount,
      stage2_directions_done: stage2DirectionsDone,
      stage2_directions_total: session.words.length * 2,
      all_stage2_cleared: session.words.length > 0 && stage2ClearedCount === session.words.length,
      stage2_streak: session.stage2_streak,
      target_streak: session.target_streak,
      total_attempts: session.total_attempts,
      total_correct: session.total_correct,
      done: session.done,
      finish_reason: session.finish_reason,
    };
  }

  function buildSummary(session) {
    const wrongWords = session.words
      .filter((w) => w.wrongs > 0)
      .map((w) => ({
        word_id: w.word_id,
        category: w.item.category,
        sub_group: w.item.sub_group,
        answer_display: w.item.answer_display,
        sense_zh: w.item.sense_zh,
        fr_speech: w.item.fr_speech,
        zh_speech: w.item.zh_speech,
        wrongs: w.wrongs,
        attempts: w.attempts,
      }));
    const accuracy = session.total_attempts > 0
      ? Math.round((session.total_correct / session.total_attempts) * 100)
      : 100;
    return {
      session_id: session.id,
      lesson_id: session.lesson_id,
      category: session.category,
      finish_reason: session.finish_reason,
      duration_ms: Math.max(0, Date.now() - session.started_at),
      total_words: session.words.length,
      total_attempts: session.total_attempts,
      total_correct: session.total_correct,
      accuracy,
      stage2_streak: session.stage2_streak,
      target_streak: session.target_streak,
      wrong_words: wrongWords,
      words: session.words.map((w) => ({
        word_id: w.word_id,
        answer_display: w.item.answer_display,
        sense_zh: w.item.sense_zh,
        stage: w.stage,
        stage1_correct: w.stage1_correct,
        stage2_fr_ok: Boolean(w.stage2_fr_ok),
        stage2_zh_ok: Boolean(w.stage2_zh_ok),
        stage2_cleared: w.stage2_cleared,
        wrongs: w.wrongs,
      })),
    };
  }

  function startSession({
    lessonId = SUPPLEMENTARY_NOUNS_LESSON, category = 'all', count = 12, onlyUncleared = true, wordIds = null,
  } = {}) {
    pruneSessions();
    const rawLid = normalizeLessonId(lessonId);
    const cleared = clearedMap();
    let lid = rawLid;
    if (rawLid === 'course' && (!Array.isArray(wordIds) || !wordIds.length)) {
      const { mainList } = buildAvailableLessons(cleared);
      const nextLesson = mainList.find((l) => l.uncleared_total > 0) || mainList[0];
      lid = nextLesson ? nextLesson.id : SUPPLEMENTARY_NOUNS_LESSON;
    }
    const allItems = loadItems(lid);
    const validCategories = new Set(allItems.map((item) => item.category));
    const cat = validCategories.has(category) ? category : 'all';

    let batch;
    if (Array.isArray(wordIds) && wordIds.length > 0) {
      const idSet = new Set(wordIds.map((x) => String(x)));
      batch = allItems.filter((item) => idSet.has(item.word_id));
      if (!batch.length) throw Object.assign(new Error('no_matching_drill_words'), { status: 400 });
    } else {
      const clampedCount = Math.max(10, Math.min(15, Number(count) || 12));
      const pool = cat === 'all' ? allItems : allItems.filter((item) => item.category === cat);
      if (!pool.length) throw Object.assign(new Error('empty_drill_category'), { status: 400 });
      const unclearedPool = pool.filter((item) => !cleared.has(item.word_id));
      const targetPool = (onlyUncleared && unclearedPool.length > 0) ? unclearedPool : pool;
      batch = shuffle(targetPool, rng).slice(0, Math.min(clampedCount, targetPool.length));
    }

    const sessionId = `drill_${crypto.randomUUID()}`;
    const wordStates = batch.map((item) => ({
      word_id: item.word_id,
      item,
      stage: 1,
      stage1_correct: 0,
      stage2_fr_ok: false,
      stage2_zh_ok: false,
      stage2_cleared: false,
      attempts: 0,
      wrongs: 0,
      last_stage2_lang: null,
    }));

    const session = {
      id: sessionId,
      lesson_id: lid,
      category: cat,
      started_at: Date.now(),
      updated_at_ms: Date.now(),
      target_streak: 5,
      stage2_streak: 0,
      total_attempts: 0,
      total_correct: 0,
      last_word_id: null,
      current_question: null,
      last_submitted: null,
      done: false,
      finish_reason: null,
      words: wordStates,
    };
    sessions.set(sessionId, session);

    logger?.info('drill.start', {
      module: 'drill',
      data: {
        session_id: sessionId, lesson_id: lid, category: cat,
        count: wordStates.length, only_uncleared: Boolean(onlyUncleared),
      },
    });

    return {
      session_id: sessionId,
      lesson_id: lid,
      category: cat,
      target_streak: session.target_streak,
      words: batch.map((item) => ({
        word_id: item.word_id,
        lesson_id: item.lesson_id,
        lemma: item.lemma,
        pos_raw: item.pos_raw,
        gender: item.gender,
        category: item.category,
        sub_group: item.sub_group,
        answer_display: item.answer_display,
        sense_zh: item.sense_zh,
        fr_speech: item.fr_speech,
        zh_speech: item.zh_speech,
        feminine_form: item.feminine_form,
        plural_form: item.plural_form,
        h_aspire: Boolean(item.h_aspire),
        grading_rule: item.grading_rule,
        rule_hint: item.rule_hint,
        note: item.note || '',
        in_l9: Boolean(item.in_l9),
      })),
      progress: buildProgress(session),
    };
  }

  function pickWeightedWord(session) {
    const all = session.words;
    const pool = all.length > 1
      ? all.filter((w) => w.word_id !== session.last_word_id)
      : all;

    const weights = pool.map((w) => {
      if (w.stage === 2 && !w.stage2_cleared) return 4;
      if (w.stage === 1) return 3;
      return 1;
    });
    const total = weights.reduce((sum, x) => sum + x, 0);
    let pick = rng() * total;
    for (let i = 0; i < pool.length; i += 1) {
      pick -= weights[i];
      if (pick <= 0) return pool[i];
    }
    return pool[pool.length - 1];
  }

  function nextQuestion(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('drill_session_not_found'), { status: 404 });
    session.updated_at_ms = Date.now();

    if (session.done) {
      return { done: true, summary: buildSummary(session), progress: buildProgress(session) };
    }

    if (session.current_question) {
      return {
        done: false,
        question: session.current_question.payload,
        progress: buildProgress(session),
      };
    }

    const w = pickWeightedWord(session);
    let promptLang = 'fr';
    if (w.stage === 2) {
      if (!w.stage2_fr_ok && w.stage2_zh_ok) {
        promptLang = 'zh';
      } else if (w.stage2_fr_ok && !w.stage2_zh_ok) {
        promptLang = 'fr';
      } else {
        let zhProb = 0.5;
        if (w.last_stage2_lang === 'fr') zhProb = 0.65;
        else if (w.last_stage2_lang === 'zh') zhProb = 0.35;
        promptLang = rng() < zhProb ? 'zh' : 'fr';
      }
    }
    const answerLang = (w.stage === 2 && promptLang === 'fr') ? 'zh' : 'fr';

    const questionId = `dq_${crypto.randomUUID()}`;
    const payload = {
      question_id: questionId,
      word_id: w.word_id,
      lesson_id: session.lesson_id,
      category: w.item.category,
      sub_group: w.item.sub_group,
      stage: w.stage,
      stage1_correct: w.stage1_correct,
      stage2_fr_ok: Boolean(w.stage2_fr_ok),
      stage2_zh_ok: Boolean(w.stage2_zh_ok),
      stage2_cleared: w.stage2_cleared,
      prompt_lang: promptLang,
      answer_lang: answerLang,
      audio_text: promptLang === 'fr' ? w.item.fr_speech : w.item.zh_speech,
      voice_lang: promptLang,
      h_aspire: Boolean(w.item.h_aspire),
      rule_hint: answerLang === 'zh' ? '听法语读音 · 默写中文（支持无声调全拼）' : w.item.rule_hint,
      grading_rule: w.item.grading_rule,
      in_l9: Boolean(w.item.in_l9),
    };

    session.last_word_id = w.word_id;
    session.current_question = {
      question_id: questionId,
      word_id: w.word_id,
      stage: w.stage,
      prompt_lang: promptLang,
      answer_lang: answerLang,
      payload,
    };

    return {
      done: false,
      question: payload,
      progress: buildProgress(session),
    };
  }

  function persistBatchCleared(session) {
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at)
      VALUES (?, 1, ?)
      ON CONFLICT(word_id) DO UPDATE SET
        cleared_count = cleared_count + 1,
        last_cleared_at = excluded.last_cleared_at
    `);
    withTransaction(db, () => {
      for (const w of session.words) stmt.run(w.word_id, now);
    });
  }

  function submitAnswer(sessionId, { questionId, answer } = {}) {
    const session = sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('drill_session_not_found'), { status: 404 });
    session.updated_at_ms = Date.now();

    if (session.last_submitted && session.last_submitted.question_id === questionId) {
      return session.last_submitted.response;
    }

    const q = session.current_question;
    if (!q || q.question_id !== questionId) {
      throw Object.assign(new Error('invalid_drill_question'), { status: 400 });
    }

    const w = session.words.find((item) => item.word_id === q.word_id);
    if (!w) throw Object.assign(new Error('drill_word_not_found'), { status: 404 });

    const grade = q.answer_lang === 'zh'
      ? gradeDrillChineseAnswer(w.item, answer)
      : gradeDrillAnswer(w.item, answer);
    session.total_attempts += 1;
    w.attempts += 1;

    let upgraded = false;
    if (w.stage === 1) {
      if (grade.correct) {
        session.total_correct += 1;
        w.stage1_correct += 1;
        if (w.stage1_correct >= 2) {
          w.stage = 2;
          upgraded = true;
        }
      } else {
        w.wrongs += 1;
      }
    } else {
      w.last_stage2_lang = q.prompt_lang;
      if (grade.correct) {
        session.total_correct += 1;
        session.stage2_streak += 1;
        if (q.answer_lang === 'fr') w.stage2_fr_ok = true;
        else w.stage2_zh_ok = true;
        w.stage2_cleared = Boolean(w.stage2_fr_ok && w.stage2_zh_ok);
      } else {
        w.wrongs += 1;
        session.stage2_streak = 0;
        w.stage2_fr_ok = false;
        w.stage2_zh_ok = false;
        w.stage2_cleared = false;
      }
    }

    const allCleared = session.words.every((item) => item.stage === 2 && item.stage2_cleared);
    const streakReached = session.stage2_streak >= session.target_streak;
    if (allCleared && streakReached) {
      session.done = true;
      session.finish_reason = 'all_cleared_streak_5';
      persistBatchCleared(session);
      logger?.info('drill.complete', {
        module: 'drill',
        data: {
          session_id: session.id,
          finish_reason: session.finish_reason,
          total_words: session.words.length,
          total_attempts: session.total_attempts,
          stage2_streak: session.stage2_streak,
        },
      });
    }

    session.current_question = null;
    const response = {
      ...grade,
      word_id: w.word_id,
      user_answer: String(answer ?? ''),
      stage_before: q.stage,
      stage_after: w.stage,
      stage1_correct: w.stage1_correct,
      stage2_fr_ok: Boolean(w.stage2_fr_ok),
      stage2_zh_ok: Boolean(w.stage2_zh_ok),
      stage2_cleared: w.stage2_cleared,
      prompt_lang: q.prompt_lang,
      upgraded,
      done: session.done,
      finish_reason: session.finish_reason,
      progress: buildProgress(session),
      summary: session.done ? buildSummary(session) : null,
    };
    session.last_submitted = { question_id: questionId, response };
    return response;
  }

  function resetProgress({ lessonId = SUPPLEMENTARY_NOUNS_LESSON, category = 'all' } = {}) {
    const lid = normalizeLessonId(lessonId);
    const items = loadItems(lid);
    const matching = (category && category !== 'all')
      ? items.filter((item) => item.category === category)
      : items;
    const ids = matching.map((item) => item.word_id);
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(', ');
      db.prepare(`DELETE FROM drill_cleared WHERE word_id IN (${placeholders})`).run(...ids);
    }
    return catalog({ lessonId: lid });
  }

  return {
    catalog,
    startSession,
    nextQuestion,
    submitAnswer,
    resetProgress,
  };
}
