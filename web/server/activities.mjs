/**
 * 活动注册表（需求第 4 节）。
 * 当前只有“介词填空”；x-v2 增加预出题缓冲，x-v8 增加质量闸门，x-v9 改为
 * 10 题缓冲 / 低水位 5 / 种子首题优先 / 提示词瘦身 / 部分成功逐步入库。
 */
import { hashText, normalizeKey, truncate } from './text.mjs';
import { safeJsonObject, shuffle } from './utils.mjs';
import { gradeActivity, gradeMeasureWord } from './grading.mjs';
import { ACTIVITY_POLICY } from './llm-policy.mjs';
import { isBlockedSupplementaryWord } from './eligibility.mjs';
import {
  QUALITY_DEFAULTS, batchCoverage, buildKnownFormIndex, classifySituation, complexityIssues,
  complexityScore, detectStructures, frameSignatureOf, fullSentence, inferFrameParts,
  lexicalSignatureOf, maxChineseSimilarity, maxSimilarity, normalizeModelFrameSignature,
  prepositionNounSignatureOf, recentSignatureConflict, summarizeItems, summarizeRejections,
} from './activity-quality.mjs';

const DEFAULT_PREPOSITIONS = [
  { key: 'de', label: 'de', surface_forms: ['de', "d'", 'du', 'de la', "de l'", 'des'], weight: 20, enabled: true, builtin: true, sort_order: 1 },
  { key: 'à', label: 'à', surface_forms: ['à', 'au', 'à la', "à l'", 'aux'], weight: 20, enabled: true, builtin: true, sort_order: 2 },
  { key: 'en', label: 'en', surface_forms: ['en'], weight: 20, enabled: true, builtin: true, sort_order: 3 },
  { key: 'avec', label: 'avec', surface_forms: ['avec'], weight: 20, enabled: true, builtin: true, sort_order: 4 },
  { key: 'dans', label: 'dans', surface_forms: ['dans'], weight: 20, enabled: true, builtin: true, sort_order: 5 },
];
const COMMON_PREPOSITIONS = ['sur', 'sous', 'chez', 'pour', 'par', 'entre', 'vers', 'sans', 'avant', 'après', 'contre', 'depuis', 'pendant', 'malgré', 'selon'];
const BUFFER_DEFAULTS = { target: 10, low_water: 5, batch_size: 10, max: 20 };

// 量词填空：13 个量词（含用户补充的 une part de）。gender 用于“Un/Une ___ de”句式校验；
// domain 是生成端的语义域提示（必须符合语义的落地手段）。
export const MEASURE_WORDS = [
  { key: 'bouteille', label: 'bouteille', gender: 'f', domain: '瓶装液体：vin, eau, lait, jus, shampoing' },
  { key: 'canette', label: 'canette', gender: 'f', domain: '罐装饮料：soda, bière, cola' },
  { key: 'boîte', label: 'boîte (de conserve)', gender: 'f', domain: '罐头/盒装食品：thon, sardines, légumes, tomates' },
  { key: 'paquet', label: 'paquet', gender: 'm', domain: '包装食品：gâteaux, biscuits, cigarettes, chips' },
  { key: 'assiette', label: 'assiette', gender: 'f', domain: '盘装食物：spaghettis, charcuterie, couscous, fromage' },
  { key: 'bol', label: 'bol', gender: 'm', domain: '碗装：riz, soupe, lait, céréales' },
  { key: 'tasse', label: 'tasse', gender: 'f', domain: '杯装热饮：café, thé, chocolat chaud' },
  { key: 'verre', label: 'verre', gender: 'm', domain: '杯装饮品：vin, eau, lait, jus, bière' },
  { key: 'sachet', label: 'sachet', gender: 'm', domain: '小袋装：chips, thé, sucre, sauce' },
  { key: 'barquette', label: 'barquette', gender: 'f', domain: '小盒装：fraises, framboises, frites' },
  { key: 'morceau', label: 'morceau', gender: 'm', domain: '块状：viande, pain, fromage, gâteau, sucre, chocolat' },
  { key: 'tranche', label: 'tranche', gender: 'f', domain: '片状：pain, jambon, fromage, saucisson' },
  { key: 'part', label: 'part', gender: 'f', domain: '一份（蛋糕/馅饼类）：gâteau, tarte, quiche, pizza' },
];

export const ACTIVITY_IDS = ['prepositions', 'measure-words'];

/** 活动定义：注册表工厂按 def 参数化，介词行为完全不变。 */
export function activityDef(activityId) {
  if (activityId === 'measure-words') {
    return {
      id: 'measure-words',
      kind: 'measure-words',
      label: '量词填空',
      description: '根据中文句意与空后名词填入正确的法语量词（冠词 un/une 已在句中给出）。种子题库优先保证首题，后台按需补题。',
      defaults: MEASURE_WORDS.map((item, index) => ({
        key: item.key, label: item.label, weight: index < 9 ? 8 : 7, enabled: true, builtin: true, sort_order: index + 1,
        surface_forms: [item.key], gender: item.gender, domain: item.domain,
      })),
    };
  }
  return {
    id: 'prepositions',
    kind: 'prepositions',
    label: '介词填空',
    description: '根据中文句意填入唯一正确的介词或缩合形式。种子题库优先保证首题，生成在后台批量进行；受质量校验、缓冲上限、去重和成本预算约束。',
    defaults: DEFAULT_PREPOSITIONS,
  };
}

/**
 * 解析量词句式 “(Un|Une) ___ (de|d') + 名词” → { article, noun }；不符合返回 null。
 * 名词取 de 后的第一个词形（单复数均可，由词形索引识别）。
 */
export function measureParts(sentence) {
  const match = String(sentence || '').match(/\b(un|une)\s+___\s+(?:de\s+|d')([\p{L}œæ-]+)/iu);
  if (!match) return null;
  return { article: match[1].toLowerCase(), noun: match[2].toLowerCase() };
}

/** 量词答案规范化：去掉可选冠词与括注（“une boîte (de conserve)” → “boîte”）。 */
export function canonicalMeasure(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/^(?:un|une|le|la|l['’])\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
const GRAMMAR_HINT_ORDER = ['present', 'articles', 'prepositions', 'place', 'negation', 'questions', 'gender_number', 'adjective_agreement', 'partitive_article', 'frequency', 'time'];
const CANDIDATE_SIZE = 40;
const SITUATION_CATEGORIES = ['交通', '学习', '饮食', '家庭', '工作', '休闲', '购物', '健康', '天气', '旅行', '运动', '社交'];

/** P5：确定性随机——同 seed 同结果，保证重试与缓存键稳定。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function stableSeed(...parts) {
  // hashText 返回 8 位十六进制字符串；这里转成数字供 mulberry32 使用。
  return parseInt(hashText(parts.join('\u0000')), 16);
}

/** seeded shuffle：输入先按 id 稳定排序，再以 seed 洗牌——结果只依赖 (seed, 输入集合)。 */
export function seededShuffle(array, seed) {
  const rng = mulberry32(typeof seed === 'number' ? seed : 2166136261);
  const out = [...array].sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function builtinFamily(key) {
  return DEFAULT_PREPOSITIONS.some((item) => item.key === key);
}

function normalizePrepositions(input, defaultsList = DEFAULT_PREPOSITIONS) {
  if (Array.isArray(input) && input.length === 0) throw new Error('at_least_one_preposition');
  const source = Array.isArray(input) ? input : defaultsList;
  const seenKeys = new Set();
  const seenSurfaces = new Set();
  const list = [];
  for (const raw of source) {
    const key = String(raw?.key || '').trim();
    if (!key) throw new Error('invalid_preposition_key:empty');
    if (!/^[a-zàâäéèêëîïôöùûüÿœæ'-]+$/i.test(key)) throw new Error(`invalid_preposition_key:${key}`);
    if (seenKeys.has(key)) throw new Error(`duplicate_preposition:${key}`);
    seenKeys.add(key);
    const defaults = defaultsList.find((item) => item.key === key);
    const builtin = Boolean(defaults) || raw?.builtin === true;
    const surfaces = builtin && defaults
      ? [...defaults.surface_forms]
      : [...new Set((Array.isArray(raw?.surface_forms) ? raw.surface_forms : [key]).map((s) => String(s).trim()).filter(Boolean))];
    if (!surfaces.length) throw new Error(`surface_forms_required:${key}`);
    for (const surface of surfaces) {
      if (seenSurfaces.has(surface)) throw new Error(`duplicate_surface_form:${surface}`);
      seenSurfaces.add(surface);
    }
    const weight = Number(raw?.weight ?? 0);
    if (!Number.isInteger(weight) || weight < 0 || weight > 100) throw new Error(`invalid_weight:${key}`);
    const enabled = raw?.enabled !== false;
    const entry = {
      key, label: String(raw?.label || defaults?.label || key), surface_forms: surfaces,
      weight, enabled, builtin,
      sort_order: Number.isInteger(Number(raw?.sort_order)) ? Number(raw.sort_order) : list.length + 1,
    };
    const gender = raw?.gender || defaults?.gender || null;
    const domain = raw?.domain || defaults?.domain || null;
    if (gender) entry.gender = gender;
    if (domain) entry.domain = domain;
    list.push(entry);
  }
  if (!list.some((item) => item.enabled)) throw new Error('at_least_one_preposition');
  const enabled = list.filter((item) => item.enabled);
  const total = enabled.reduce((sum, item) => sum + item.weight, 0);
  if (total !== 100) throw new Error(`weights_must_sum_100:${total}`);
  list.sort((a, b) => a.sort_order - b.sort_order || a.key.localeCompare(b.key));
  return list;
}

function surfaceKey(answer, list) {
  const value = String(answer || '').trim();
  for (const item of list) if (item.surface_forms.includes(value)) return item.key;
  return null;
}

function weightsOf(list) {
  return Object.fromEntries(list.filter((item) => item.enabled).map((item) => [item.key, item.weight]));
}

function answerSetOf(list) {
  return list.filter((item) => item.enabled).flatMap((item) => item.surface_forms);
}

export function allocateByWeights(weights, count) {
  const keys = Object.keys(weights || {});
  const total = keys.reduce((sum, key) => sum + (Number(weights[key]) || 0), 0);
  if (total !== 100 || count <= 0) return Object.fromEntries(keys.map((k) => [k, 0]));
  const exact = keys.map((key) => ({ key, value: (weights[key] * count) / 100 }));
  const out = Object.fromEntries(exact.map(({ key, value }) => [key, Math.floor(value)]));
  let remaining = count - Object.values(out).reduce((a, b) => a + b, 0);
  const order = [...exact].sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)));
  for (let i = 0; remaining > 0; i += 1) {
    out[order[i % order.length].key] += 1;
    remaining -= 1;
  }
  return out;
}

function validationOf(item, { content, lexicon, allowedAnswers }) {
  const errors = [];
  if (!item || typeof item !== 'object') return { ok: false, errors: ['not_object'] };
  if (typeof item.sentence !== 'string') errors.push('sentence');
  if (typeof item.answer !== 'string') errors.push('answer');
  if (typeof item.zh !== 'string' || !item.zh.trim()) errors.push('zh');
  if (errors.length) return { ok: false, errors };
  const sentence = item.sentence.trim();
  if ((sentence.match(/___/g) || []).length !== 1) errors.push('blank_count');
  const answer = item.answer.trim();
  if (!allowedAnswers.includes(answer)) errors.push('answer_not_allowed');
  const full = sentence.replace('___', answer);
  const check = content.checkFrench(full, lexicon, { allowProper: false });
  if (!check.ok) errors.push(`out_of_scope:${check.unknown.join(',')}`);
  if (check.proper.length) errors.push(`proper_noun:${check.proper.join(',')}`);
  if (!/[\u4e00-\u9fff]/.test(item.zh || '')) errors.push('zh_not_chinese');
  return { ok: errors.length === 0, errors };
}

export function createActivityRegistry({ db, content, logger, llm, timeZone = 'Asia/Shanghai', activityId = 'prepositions' }) {
  const USER_ID = 'local';
  const def = activityDef(activityId);
  // P7：进程重启后，把上次崩溃遗留的 running 批次标记为 interrupted，避免永久占用“在飞”判断。
  try {
    db.prepare(`
      UPDATE activity_generation_runs SET status = 'interrupted', failure_reason = 'process_restart'
      WHERE activity_id = ? AND status = 'running'
        AND started_at < datetime('now', '-15 minutes')
    `).run(activityId);
  } catch { /* 表可能尚未建（迁移前） */ }
  const state = {
    generating: null,
    generatingRequested: 0,
    retryTimer: null,
    attempt: 0,
    retryAt: null,
    lastGeneration: { status: 'idle', accepted: 0, error: null, at: null },
    lastBatch: null,
    knownIds: new Set(),
    lexicon: null,
    prepositions: null,
    nounScope: null,
    bufferConfig: null,
    blockedReason: null,
    seedGapLogged: false,
    config: {
      poolMax: BUFFER_DEFAULTS.max,
      targetBuffer: BUFFER_DEFAULTS.target,
      lowWater: BUFFER_DEFAULTS.low_water,
      batchSize: BUFFER_DEFAULTS.batch_size,
      maxConcurrent: 1,
    },
  };

  function bufferConfig() {
    if (state.bufferConfig) return state.bufferConfig;
    let row = null;
    try {
      row = db.prepare("SELECT * FROM activity_buffer WHERE activity_id = ?").get(activityId);
    } catch { row = null; }
    state.bufferConfig = {
      target: Math.max(1, Number(row?.target) || BUFFER_DEFAULTS.target),
      low_water: Math.max(0, Number(row?.low_water) || BUFFER_DEFAULTS.low_water),
      batch_size: Math.max(1, Number(row?.batch_size) || BUFFER_DEFAULTS.batch_size),
      max: Math.max(1, Number(row?.max) || BUFFER_DEFAULTS.max),
    };
    return state.bufferConfig;
  }

  function legacyToPrepositions(weights) {
    return DEFAULT_PREPOSITIONS.map((item) => ({
      ...item,
      weight: Number.isInteger(Number(weights?.[item.key])) ? Number(weights[item.key]) : item.weight,
    }));
  }

  function getPrepositions() {
    if (state.prepositions) return state.prepositions;
    const row = db.prepare('SELECT config_json FROM activity_configs WHERE activity_id = ?').get(activityId);
    if (row) {
      try {
        const config = JSON.parse(row.config_json);
        if (Array.isArray(config?.prepositions)) state.prepositions = normalizePrepositions(config.prepositions, def.defaults);
        else if (Array.isArray(config?.answers)) state.prepositions = normalizePrepositions(config.answers, def.defaults);
        else if (config?.weights) state.prepositions = normalizePrepositions(legacyToPrepositions(config.weights), def.defaults);
      } catch { /* fall through */ }
    }
    if (!state.prepositions) state.prepositions = normalizePrepositions(def.defaults, def.defaults);
    for (const item of state.prepositions) {
      if (item.enabled) content.scaffoldWords.add(normalizeKey(item.key));
    }
    return state.prepositions;
  }

  function getWeights() {
    return weightsOf(getPrepositions());
  }

  /** x-v9：种子题库覆盖（默认启用介词均应有已校验种子题）。 */
  function seedCoverage() {
    const enabled = getPrepositions().filter((item) => item.enabled);
    let rows = [];
    try {
      rows = db.prepare(`
        SELECT answer FROM activity_items
        WHERE activity_id = ? AND source = 'seed' AND validation_status = 'validated'
      `).all(activityId);
    } catch { rows = []; }
    const answers = new Set(rows.map((row) => String(row.answer || '').trim()));
    const covered = [];
    const gaps = [];
    for (const prep of enabled) {
      if (prep.surface_forms.some((surface) => answers.has(surface))) covered.push(prep.key);
      else gaps.push(prep.key);
    }
    const total = rows.length;
    return {
      seed_total: total, enabled_total: enabled.length,
      covered, gaps, ok: total >= 10 && gaps.length === 0,
    };
  }

  function logSeedGap(requestId) {
    if (state.seedGapLogged) return;
    const coverage = seedCoverage();
    if (!coverage.gaps.length) return;
    state.seedGapLogged = true;
    logger?.warn('activity.seed.gap', {
      module: 'activity', requestId,
      message: '启用介词缺少种子题，首题可能依赖生成',
      data: { seed_total: coverage.seed_total, gaps: coverage.gaps },
    });
  }

  function getConfig() {
    const row = db.prepare("SELECT * FROM activity_configs WHERE activity_id = ?").get(activityId);
    const cfg = bufferConfig();
    return {
      activity_id: activityId,
      kind: def.kind,
      label: def.label,
      allow_custom: def.kind !== 'measure-words',
      prepositions: getPrepositions(),
      weights: getWeights(),
      answer_set: answerSetOf(getPrepositions()),
      version: row?.version || 1,
      updated_at: row?.updated_at || null,
      updated_by: row?.updated_by || null,
      default_prepositions: def.defaults,
      common_prepositions: def.kind === 'measure-words' ? [] : COMMON_PREPOSITIONS,
      target_buffer: cfg.target,
      low_watermark: cfg.low_water,
      batch_size: cfg.batch_size,
      pool_max: cfg.max,
      buffer_config: { ...cfg },
      seed_coverage: seedCoverage(),
      recent_ratio: recentRatio(),
      buffer_distribution: bufferDistribution(),
      last_batch: state.lastBatch,
      quality_settings: {
        min_words: QUALITY_DEFAULTS.minWords,
        max_words: QUALITY_DEFAULTS.maxWords,
        complex_ratio: QUALITY_DEFAULTS.complexRatio,
        similarity_threshold: QUALITY_DEFAULTS.similarityThreshold,
        recent_window: QUALITY_DEFAULTS.recentWindow,
        frame_window: QUALITY_DEFAULTS.frameWindow,
        prep_noun_window: QUALITY_DEFAULTS.prepNounWindow,
        min_pos_families: QUALITY_DEFAULTS.minPosFamilies,
        min_lessons: QUALITY_DEFAULTS.minLessons,
      },
      situation_categories: SITUATION_CATEGORIES,
    };
  }

  function saveConfig({ prepositions, answers, weights, applyMode = 'next_batch', actor = 'admin', requestId }) {
    const oldList = getPrepositions();
    const oldKeys = new Set(oldList.map((item) => item.key));
    const listInput = Array.isArray(prepositions) ? prepositions : (Array.isArray(answers) ? answers : null);
    const candidate = listInput
      ? listInput
      : oldList.map((item) => ({ ...item, weight: Number(weights?.[item.key] ?? item.weight) }));
    const normalized = normalizePrepositions(candidate, def.defaults);
    const newKeys = new Set(normalized.map((item) => item.key));
    const removed = [...oldKeys].filter((key) => !newKeys.has(key));
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO activity_configs (activity_id, config_json, version, updated_at, updated_by)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(activity_id) DO UPDATE SET
        config_json = excluded.config_json,
        version = activity_configs.version + 1,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `).run(activityId, JSON.stringify(def.kind === 'measure-words' ? { answers: normalized } : { prepositions: normalized }), now, actor);
    state.prepositions = normalized;
    // 删除介词立即从其未出题缓冲移除；历史已出题/答题记录不动。
    let removedItems = 0;
    if (removed.length) {
      const rows = db.prepare("SELECT id, answer FROM activity_items WHERE activity_id = ? AND in_pool = 1").all(activityId);
      const update = db.prepare('UPDATE activity_items SET in_pool = 0 WHERE id = ?');
      for (const row of rows) {
        const key = surfaceKey(row.answer, oldList);
        if (key && removed.includes(key)) { update.run(row.id); removedItems += 1; }
      }
      for (const key of removed) logger?.info('admin.activity.preposition.remove', {
        module: 'admin', requestId, data: { key, removed_items: removedItems },
      });
    }
    if (applyMode === 'rebuild') rebuildBuffer({ requestId });
    state.seedGapLogged = false;
    logSeedGap(requestId);
    logger?.info('admin.activity.ratio.update', {
      module: 'admin', requestId,
      data: {
        activity_id: activityId,
        old_weights: weightsOf(oldList), new_weights: weightsOf(normalized),
        added: normalized.filter((item) => !oldKeys.has(item.key)).map((item) => item.key),
        removed, apply_mode: applyMode,
      },
    });
    return { ...getConfig(), removed_items: removedItems };
  }

  function rebuildBuffer({ requestId } = {}) {
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.attempt = 0;
    state.retryAt = null;
    state.lastGeneration = { status: 'idle', accepted: 0, error: null, at: new Date().toISOString() };
    // 只清生成题；种子题库由 source='seed' 单独兜底，不受重建影响。
    const result = db.prepare(`
      UPDATE activity_items SET in_pool = 0
      WHERE activity_id = ? AND in_pool = 1
        AND COALESCE(source, 'seed') <> 'seed'
        AND hash NOT IN (SELECT item_hash FROM activity_seen WHERE user_id = ?)
    `).run(activityId, USER_ID);
    logger?.info('activity.buffer.rebuild', {
      module: 'activity', requestId,
      data: { cleared: result.changes, weights: getWeights() },
    });
    return { cleared: result.changes };
  }

  function list() {
    const cfg = bufferConfig();
    return [{
      id: activityId,
      kind: def.kind,
      title: def.label,
      description: def.description,
      enabled: true,
      configSchema: {
        poolMax: cfg.max,
        targetBuffer: cfg.target,
        lowWater: cfg.low_water,
        batchSize: cfg.batch_size,
        maxConcurrent: 1,
        prepositions: getPrepositions(),
        answerSet: answerSetOf(getPrepositions()),
        commonPrepositions: def.kind === 'measure-words' ? [] : COMMON_PREPOSITIONS,
        weights: getWeights(),
        retryDelaysMs: ACTIVITY_POLICY.RETRY_DELAYS,
        seedCoverage: seedCoverage(),
      },
    }];
  }

  /**
   * 量词活动的名词范围：all = 全部已导入课（默认；食物/饮品名词集中在尚未学到的课次，
   * 量词填空本身是“量词 + 名词”的搭配场景）；learned = 仅已学词（与介词活动一致）。
   * 介词活动恒为仅已学词。
   */
  function nounScope() {
    if (def.kind !== 'measure-words') return 'learned';
    if (state.nounScope) return state.nounScope;
    try {
      const row = db.prepare('SELECT config_json FROM activity_configs WHERE activity_id = ?').get(activityId);
      state.nounScope = JSON.parse(row?.config_json || '{}').noun_scope === 'learned' ? 'learned' : 'all';
    } catch { state.nounScope = 'all'; }
    return state.nounScope;
  }

  function lexiconForKnown(knownIds) {
    if (nounScope() === 'all') return content.buildLexicon({});
    return content.buildLexicon({ knownWordIds: knownIds });
  }

  function inScope(item, lexicon) {
    // 量词填空种子题使用教材图示经典搭配名词（含 L8 食物/日用品），无 Key / 任意学习进度下均可立即练习。
    if (def.kind === 'measure-words' && item.source === 'seed') return true;
    const full = item.sentence.replace('___', item.answer);
    return content.checkFrench(full, lexicon, { allowProper: true }).ok;
  }

  function totalItems() {
    return db.prepare("SELECT COUNT(*) AS n FROM activity_items WHERE activity_id = ? AND validation_status = 'validated'").get(activityId).n;
  }

  function seenCount() {
    return db.prepare(`
      SELECT COUNT(*) AS n FROM activity_seen s
      JOIN activity_items i ON i.hash = s.item_hash
      WHERE s.user_id = ? AND i.activity_id = ?
    `).get(USER_ID, activityId).n;
  }

  function unseenRowsForSource(lexicon, source) {
    const rows = db.prepare(`
      SELECT i.* FROM activity_items i
      LEFT JOIN activity_seen s ON s.user_id = ? AND s.item_hash = i.hash
      WHERE i.activity_id = ?
        AND i.validation_status = 'validated'
        AND s.item_hash IS NULL
        AND (
          (? = 'seed' AND i.source = 'seed')
          OR (? = 'llm' AND COALESCE(i.source, 'llm') <> 'seed' AND i.in_pool = 1)
        )
    `).all(USER_ID, activityId, source, source);
    const list = getPrepositions();
    const weights = getWeights();
    return rows.filter((item) => {
      if (!inScope(item, lexicon)) return false;
      const key = surfaceKey(item.answer, list);
      return Boolean(key && weights[key] > 0);
    });
  }

  /** 生成题缓冲（x-v9：目标 10 / 低水位 5 / 上限 20）。 */
  function generatedUnseenItems(lexicon) {
    return unseenRowsForSource(lexicon, 'llm');
  }

  /** 已校验种子题兜底池；不受 in_pool 重建影响，出过即按 activity_seen 去重。 */
  function seedUnseenItems(lexicon) {
    return unseenRowsForSource(lexicon, 'seed');
  }

  function unseenItems(lexicon) {
    return [...generatedUnseenItems(lexicon), ...seedUnseenItems(lexicon)];
  }

  /** P7：补题决策量——available = 缓冲 + 在飞剩余 + 种子剩余，不再只看缓冲水位。 */
  function availableForDecision(lexicon) {
    const buffered = generatedUnseenItems(lexicon).length;
    const seeds = seedUnseenItems(lexicon).length;
    const inFlightRemaining = state.generating ? Math.max(0, Number(state.generatingRequested) || 0) : 0;
    return { buffered, seeds, inFlightRemaining, available: buffered + seeds + inFlightRemaining };
  }

  function bufferDistribution() {
    const list = getPrepositions();
    const out = Object.fromEntries(list.map((item) => [item.key, 0]));
    const lexicon = state.lexicon || content.buildLexicon({});
    for (const row of generatedUnseenItems(lexicon)) {
      const key = surfaceKey(row.answer, list);
      if (key) out[key] += 1;
    }
    return out;
  }

  function recentRatio() {
    const list = getPrepositions();
    const out = Object.fromEntries(list.map((item) => [item.key, 0]));
    const rows = db.prepare(`
      SELECT i.answer FROM activity_attempts a JOIN activity_items i ON i.id = a.item_id
      WHERE i.activity_id = ? ORDER BY a.id DESC LIMIT 50
    `).all(activityId);
    for (const row of rows) {
      const key = surfaceKey(row.answer, list);
      if (key) out[key] += 1;
    }
    return {
      total: rows.length,
      counts: out,
      percentages: Object.fromEntries(list.map((item) => [item.key, rows.length ? Math.round((out[item.key] / rows.length) * 100) : 0])),
    };
  }

  function markSeen(item) {
    db.prepare(`
      INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at)
      VALUES (?, ?, ?)
    `).run(USER_ID, item.hash, new Date().toISOString());
    db.prepare('UPDATE activity_items SET times_seen = times_seen + 1, last_served_at = ? WHERE id = ?')
      .run(new Date().toISOString(), item.id);
  }

  function generationStatus() {
    if (state.generating) return 'preparing';
    if (state.blockedReason === 'no_api_key') return 'no_api_key';
    if (state.blockedReason === 'auth') return 'auth_error';
    if (!llm?.available()) return 'no_api_key';
    if (state.retryTimer) return 'retrying';
    return state.lastGeneration.status;
  }

  function poolStatus(lexicon) {
    const buffer = generatedUnseenItems(lexicon);
    const seeds = seedUnseenItems(lexicon);
    const cfg = bufferConfig();
    const weights = getWeights();
    const retryIn = state.retryAt ? Math.max(0, state.retryAt - Date.now()) : 0;
    const status = generationStatus();
    return {
      ready_count: buffer.length + seeds.length,
      unseen: buffer.length + seeds.length,
      buffer_count: buffer.length,
      seed_available: seeds.length,
      total: totalItems(),
      seen: seenCount(),
      low_watermark: cfg.low_water,
      target_buffer: cfg.target,
      batch_size: cfg.batch_size,
      target_pool: cfg.target,
      pool_max: cfg.max,
      max: cfg.max,
      generation_status: status,
      prefetch_status: status,
      retry_in_ms: retryIn,
      attempt: state.attempt,
      last_error: state.lastGeneration.error || null,
      blocked_reason: state.blockedReason,
      llm_available: Boolean(llm?.available()),
      weights,
      prepositions: getPrepositions(),
      answer_set: answerSetOf(getPrepositions()),
      seed_coverage: seedCoverage(),
      recent_ratio: recentRatio(),
      buffer_distribution: Object.fromEntries(getPrepositions().map((item) => [item.key, 0])),
      last_batch: state.lastBatch,
      buffer: {
        target: cfg.target,
        low_water: cfg.low_water,
        batch_size: cfg.batch_size,
        max: cfg.max,
        count: buffer.length,
        seed_available: seeds.length,
        ready_count: buffer.length + seeds.length,
        generation_status: status,
        retry_in_ms: retryIn,
        blocked_reason: state.blockedReason,
      },
    };
  }

  function bufferStatus(lexicon = null) {
    const lex = lexicon || state.lexicon || lexiconForKnown(state.knownIds);
    const pool = poolStatus(lex);
    return {
      activity_id: activityId,
      target: pool.target_buffer,
      low_water: pool.low_watermark,
      batch_size: pool.batch_size,
      max: pool.pool_max,
      count: pool.buffer_count,
      seed_available: pool.seed_available,
      ready_count: pool.ready_count,
      generation_status: pool.generation_status,
      retry_in_ms: pool.retry_in_ms,
      blocked_reason: pool.blocked_reason,
      last_error: pool.last_error,
      seed_coverage: pool.seed_coverage,
      last_batch: pool.last_batch,
      llm_available: pool.llm_available,
    };
  }

  function parseValidation(row) {
    try { return JSON.parse(row.validation_json || '{}'); } catch { return {}; }
  }

  function recentValidated(limit = QUALITY_DEFAULTS.recentWindow) {
    return db.prepare(`
      SELECT id, sentence, answer, zh, target, validation_json, frame_signature,
        lexical_signature, complexity_score, created_at
      FROM activity_items
      WHERE activity_id = ? AND validation_status = 'validated'
      ORDER BY rowid DESC LIMIT ?
    `).all(activityId, limit);
  }

  function knownVocabulary(knownIds) {
    const ids = nounScope() === 'all'
      ? new Set(content.words.map((word) => word.id))
      : knownIds;
    const entries = content.words.filter((word) => (
      ids.has(word.id) && word.kind === 'word' && !word.proper && !isBlockedSupplementaryWord(word)
    ));
    const formIndex = buildKnownFormIndex({ entries, verbsByLemma: content.verbsByLemma });
    return { entries, formIndex };
  }

  function grammarScopeTags() {
    const tags = new Set();
    const rows = db.prepare('SELECT grammar_tags FROM lessons WHERE archived_at IS NULL AND unlocked = 1').all();
    for (const row of rows) {
      try {
        for (const tag of JSON.parse(row.grammar_tags || '[]')) tags.add(tag);
      } catch { /* ignore */ }
    }
    return [...tags];
  }

  function usageCounts() {
    const usage = new Map();
    try {
      for (const row of db.prepare(`
        SELECT word_id, COUNT(*) AS n FROM question_attempts WHERE word_id NOT LIKE 'verb:%' GROUP BY word_id
      `).all()) usage.set(row.word_id, row.n);
    } catch { /* ignore */ }
    return usage;
  }

  function introducedOnMap() {
    const map = new Map();
    try {
      for (const row of db.prepare('SELECT word_id, introduced_on FROM user_word_state WHERE introduced_at IS NOT NULL').all()) {
        map.set(row.word_id, row.introduced_on || '');
      }
    } catch { /* ignore */ }
    return map;
  }

  function recentWordIdsFor(entries, introducedOn, days = 30, limit = 5) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    return entries
      .filter((entry) => (introducedOn.get(entry.id) || '') >= cutoff)
      .sort((a, b) => String(introducedOn.get(b.id) || '').localeCompare(String(introducedOn.get(a.id) || '')))
      .slice(0, limit)
      .map((entry) => entry.id);
  }

  /** 提示词重点词：最近学习 + 较少使用 + 按词性抽样，避免总是 aller / maison / marché。
   * P5：seed 确定性——同 (seed, entries, usage) 必得同一候选集，重试与缓存键稳定。 */
  function buildPalette(entries, introducedOn, seed) {
    const usage = usageCounts();
    const recent = [...entries]
      .filter((entry) => introducedOn.get(entry.id))
      .sort((a, b) => String(introducedOn.get(b.id) || '').localeCompare(String(introducedOn.get(a.id) || '')) || String(a.id).localeCompare(String(b.id)))
      .slice(0, 6);
    const leastUsed = [...entries]
      .sort((a, b) => ((usage.get(a.id) || 0) - (usage.get(b.id) || 0)) || String(a.id).localeCompare(String(b.id)))
      .slice(0, 10);
    const byFamily = new Map();
    for (const entry of seededShuffle(entries, seed)) {
      const family = content.posFamily(entry);
      if (!byFamily.has(family)) byFamily.set(family, []);
      if (byFamily.get(family).length < 4) byFamily.get(family).push(entry);
    }
    const picked = [];
    const seen = new Set();
    for (const entry of [...recent, ...leastUsed, ...[...byFamily.values()].flat()]) {
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      picked.push(entry);
      if (picked.length >= 40) break;
    }
    return picked;
  }

  function uniqueStrings(list) {
    return [...new Set((list || []).filter(Boolean))];
  }

  function recentFramesOf(recent, formIndex) {
    return uniqueStrings(recent.slice(0, QUALITY_DEFAULTS.frameWindow).map((row) => (
      row.frame_signature
      || frameSignatureOf(inferFrameParts(row, { formIndex }))
    )));
  }

  function recentPrepNounsOf(recent, formIndex) {
    return uniqueStrings(recent.slice(0, QUALITY_DEFAULTS.prepNounWindow).map((row) => {
      const parts = inferFrameParts(row, { formIndex });
      return prepositionNounSignatureOf(parts);
    }));
  }

  function recentSituationsOf(recent) {
    return uniqueStrings(recent.slice(0, 10).map((row) => parseValidation(row).situation));
  }

  function frameMetrics(item, formIndex) {
    const list = getPrepositions();
    const answerKey = surfaceKey(item.answer, list) || normalizeKey(item.answer || '');
    const text = fullSentence(item);
    const parts = inferFrameParts(item, { answerKey, formIndex });
    const modelFrame = normalizeModelFrameSignature(item.frame_signature);
    const structures = detectStructures(text);
    const situation = classifySituation(item.zh, item.target, text) || '未标注';
    return {
      text,
      answer_key: answerKey,
      parts,
      model_frame_signature: modelFrame,
      frame_signature: frameSignatureOf(parts),
      prep_noun_signature: prepositionNounSignatureOf(parts),
      lexical_signature: lexicalSignatureOf(text),
      complexity_score: complexityScore(text),
      structures,
      situation,
      word_count: text.split(/\s+/).filter(Boolean).length,
    };
  }

  function rejectEventOf(reason) {
    const text = String(reason || '');
    if (/(^|; )(similarity|zh_similarity):/.test(text)) return 'activity.similarity.reject';
    if (/(^|; )(frame_repeat|prep_noun_repeat):/.test(text)) return 'activity.frame.reject';
    return 'activity.complexity.reject';
  }

  function recordRejected(item, reason, metrics, requestId, event = null) {
    const sentence = String(item?.sentence || '');
    const answer = String(item?.answer || '');
    const trimmedReason = truncate(reason || 'unknown', 300);
    try {
      db.prepare(`
        INSERT OR IGNORE INTO activity_items (
          id, activity_id, sentence, answer, zh, target, sense, difficulty, why_unique,
          source, validation_status, validation_json, hash, contrast, in_pool, created_at,
          complexity_score, frame_signature, lexical_signature, reject_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'llm', 'rejected', ?, ?, 'llm', 0, ?, ?, ?, ?, ?)
      `).run(
        `rej_${hashText(`${sentence}|${trimmedReason}`)}`,
        activityId,
        sentence, answer, String(item?.zh || ''), String(item?.target || ''), String(item?.sense || ''),
        Number(item?.difficulty) || 2, String(item?.why_unique || ''),
        JSON.stringify({ rejected: item?.rejected || [], rejected_at: new Date().toISOString() }),
        `rej:${normalizeKey(sentence)}`, new Date().toISOString(),
        metrics?.complexity_score ?? null, metrics?.frame_signature || null,
        metrics?.lexical_signature || null, trimmedReason,
      );
    } catch { /* 拒绝记录失败不阻断生成 */ }
    logger?.info(event || rejectEventOf(trimmedReason), {
      module: 'activity', requestId,
      message: '生成题被拒绝',
      data: {
        reason: trimmedReason, sentence_hash: hashText(sentence), answer,
        complexity_score: metrics?.complexity_score ?? null,
        frame_signature: metrics?.frame_signature || null,
        word_count: metrics?.text ? metrics.text.split(/\s+/).filter(Boolean).length : null,
      },
    });
  }

  function insertValidated(item, metrics) {
    const list = getPrepositions();
    const key = surfaceKey(item.answer, list);
    if (!key || getWeights()[key] <= 0) {
      recordRejected(item, 'preposition_disabled', metrics, null, 'activity.item.rejected');
      return false;
    }
    const hash = normalizeKey(item.sentence);
    const exists = db.prepare(`
      SELECT id FROM activity_items WHERE hash = ? AND validation_status = 'validated'
    `).get(hash);
    if (exists) return false;
    const id = `llm-${hashText(item.sentence)}`;
    const whyUnique = typeof item.why_unique === 'string' && item.why_unique.trim()
      ? item.why_unique.trim()
      : (def.kind === 'measure-words'
        ? `本地校验通过：量词「${item.answer.trim()}」在启用集合内，冠词阴阳性与空后名词搭配符合规则。`
        : `本地校验通过：答案「${item.answer.trim()}」在启用介词集合内，整句使用已学词汇并满足句长/结构/去重规则；替换成其他启用介词会改变语义或不合语法。`);
    const validationJson = {
      rejected: Array.isArray(item.rejected) ? item.rejected : [],
      validated_at: new Date().toISOString(),
      structures: metrics.structures,
      situation: metrics.situation,
      main_verb: metrics.parts.main_verb,
      core_noun: metrics.parts.core_noun,
      model_frame_signature: metrics.model_frame_signature,
      uniqueness: 'local_scope',
    };
    db.prepare(`
      INSERT INTO activity_items (
        id, activity_id, sentence, answer, zh, target, sense, difficulty, why_unique,
        source, validation_status, validation_json, hash, contrast, in_pool, created_at,
        complexity_score, frame_signature, lexical_signature
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'llm', 'validated', ?, ?, 'llm', 1, ?, ?, ?, ?)
    `).run(
      id, activityId, item.sentence.trim(), item.answer.trim(), item.zh.trim(),
      String(item.target || metrics.parts.core_noun || ''), String(item.sense || metrics.situation || ''),
      Math.max(1, Math.min(5, Math.round(metrics.complexity_score / 20))), whyUnique,
      JSON.stringify(validationJson), hash, new Date().toISOString(),
      metrics.complexity_score, metrics.frame_signature, metrics.lexical_signature,
    );
    return true;
  }

  function validateGenerated(item, ctx) {
    const list = getPrepositions();
    const base = validationOf(item, { content, lexicon: ctx.lexicon, allowedAnswers: answerSetOf(list) });
    const metrics = frameMetrics(item, ctx.formIndex);
    if (!base.ok) return { ok: false, baseOk: false, errors: base.errors, metrics };
    const errors = [];
    errors.push(...complexityIssues(metrics.text, { formIndex: ctx.formIndex }));
    const similarity = maxSimilarity(metrics.text, ctx.recent, { threshold: QUALITY_DEFAULTS.similarityThreshold });
    if (similarity.over) errors.push(`similarity:${similarity.score}:${truncate(similarity.matched, 60)}`);
    const zhSimilarity = maxChineseSimilarity(item.zh, ctx.recent, { threshold: QUALITY_DEFAULTS.similarityThreshold });
    if (zhSimilarity.over) errors.push(`zh_similarity:${zhSimilarity.score}`);
    if (recentSignatureConflict(metrics.frame_signature, ctx.recentFrames, QUALITY_DEFAULTS.frameWindow)) {
      errors.push(`frame_repeat:${metrics.frame_signature}`);
    }
    if (recentSignatureConflict(metrics.prep_noun_signature, ctx.recentPrepNouns, QUALITY_DEFAULTS.prepNounWindow)) {
      errors.push(`prep_noun_repeat:${metrics.prep_noun_signature}`);
    }
    if (!metrics.answer_key || getWeights()[metrics.answer_key] <= 0) errors.push('preposition_disabled');
    // 量词专项：句式 “Un/Une ___ de + 名词”——冠词已给且性别须匹配，空后必须跟 de/d' + 真实名词。
    if (def.kind === 'measure-words') {
      const sentence = String(item.sentence || '').trim();
      const shape = sentence.match(/\b(un|une)\s+___\s+(de\s+([\p{L}œæ-]+)|d'([\p{L}œæ-]+))/iu);
      if (!shape) errors.push('measure_shape');
      else {
        const article = shape[1].toLowerCase();
        const entry = getPrepositions().find((a) => a.key === item.answer.trim());
        const needArticle = entry?.gender === 'f' ? 'une' : 'un';
        if (article !== needArticle) errors.push(`measure_gender:${article}`);
        const noun = (shape[3] || shape[4] || '').toLowerCase();
        const nounInfo = ctx.formIndex?.get(noun);
        if (!nounInfo || nounInfo.family !== 'noun') errors.push(`measure_noun:${noun}`);
        else if (entry?.domain && !semanticOk(item.answer.trim(), noun)) errors.push(`measure_semantic:${noun}`);
      }
    }
    return {
      ok: errors.length === 0, baseOk: true, errors, metrics,
      similarity, zhSimilarity,
    };
  }

  /** 量词语义兜底：明显不属于该量词语义域的名词（黑名单式，生成端 domain 提示为主）。 */
  const MEASURE_NOUN_BLACKLIST = {
    bouteille: ['pain', 'fromage', 'viande', 'riz', 'café', 'thé'],
    canette: ['pain', 'riz', 'viande', 'café', 'thé', 'lait'],
    boîte: ['eau', 'lait', 'vin', 'café', 'thé', 'jus'],
    paquet: ['eau', 'lait', 'vin', 'café', 'thé', 'jus', 'riz'],
    assiette: ['eau', 'lait', 'vin', 'café', 'thé', 'jus'],
    bol: ['pain', 'viande', 'fromage', 'vin', 'bière'],
    tasse: ['eau', 'vin', 'bière', 'lait', 'jus', 'riz', 'pain', 'viande'],
    verre: ['pain', 'riz', 'viande', 'fromage', 'gâteau'],
    sachet: ['eau', 'lait', 'vin', 'riz', 'viande', 'fromage'],
    barquette: ['eau', 'lait', 'vin', 'café', 'thé', 'riz', 'fromage'],
    morceau: ['eau', 'lait', 'vin', 'café', 'thé', 'jus', 'bière'],
    tranche: ['eau', 'lait', 'vin', 'café', 'thé', 'jus', 'bière', 'riz'],
    part: ['eau', 'lait', 'vin', 'café', 'thé', 'jus', 'bière'],
  };
  function semanticOk(answerKey, noun) {
    const list = MEASURE_NOUN_BLACKLIST[normalizeKey(answerKey).replace(/\s+/g, '')];
    return !list || !list.includes(noun);
  }

  function startGenerationRun({ batchId, requested, candidateCount, requestId }) {
    const startedAt = new Date().toISOString();
    let runId = null;
    try {
      const result = db.prepare(`
        INSERT INTO activity_generation_runs (
          batch_id, activity_id, started_at, status, requested, candidate_count
        ) VALUES (?, ?, ?, 'running', ?, ?)
      `).run(batchId, activityId, startedAt, requested, candidateCount || 0);
      runId = Number(result.lastInsertRowid) || null;
      db.prepare(`
        DELETE FROM activity_generation_runs
        WHERE activity_id = ? AND id NOT IN (
          SELECT id FROM activity_generation_runs WHERE activity_id = ? ORDER BY id DESC LIMIT 300
        )
      `).run(activityId, activityId);
    } catch (error) {
      logger?.warn('activity.generation.run.fail', {
        module: 'activity', requestId, data: { error: truncate(error.message, 120) },
      });
    }
    return runId;
  }

  function finishGenerationRun(runId, patch) {
    if (!runId) return;
    try {
      db.prepare(`
        UPDATE activity_generation_runs SET
          finished_at = ?, status = ?, inserted = ?, rejected = ?, retry_count = ?,
          prompt_tokens = ?, completion_tokens = ?, prompt_chars = ?, candidate_count = ?,
          latency_ms = ?, first_byte_ms = ?, cached = ?, failure_reason = ?, quality_json = ?
        WHERE id = ?
      `).run(
        new Date().toISOString(), patch.status || 'failed', patch.inserted || 0, patch.rejected || 0,
        patch.retry_count || 0, patch.prompt_tokens || 0, patch.completion_tokens || 0,
        patch.prompt_chars || 0, patch.candidate_count || 0, patch.latency_ms || 0,
        patch.first_byte_ms ?? null, patch.cached ? 1 : 0, patch.failure_reason || null,
        JSON.stringify(patch.quality || {}), runId,
      );
    } catch (error) {
      logger?.warn('activity.generation.run.fail', {
        module: 'activity', data: { error: truncate(error.message, 120) },
      });
    }
  }

  function classifyGenerationError(error) {
    const status = Number(error?.status) || 0;
    if (status === 401 || status === 403) return 'auth';
    if (error?.retryable === false) return 'permanent';
    return 'retryable';
  }

  function markNoApiKey(requestId) {
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.retryAt = null;
    state.attempt = 0;
    state.blockedReason = 'no_api_key';
    state.lastGeneration = {
      status: 'no_api_key', accepted: 0, error: 'no_api_key', at: new Date().toISOString(),
    };
    logger?.info('activity.no_api_key', {
      module: 'activity', requestId,
      message: '未配置 API Key：停止自动生成，种子题库仍可出题',
    });
  }

  function markAuthError(error, requestId) {
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.retryAt = null;
    state.attempt = 0;
    state.blockedReason = 'auth';
    state.lastGeneration = {
      status: 'auth_error', accepted: 0, error: String(error?.message || 'llm_http_401').slice(0, 120),
      at: new Date().toISOString(),
    };
    logger?.warn('activity.prefetch.failure', {
      module: 'activity', requestId,
      data: { reason: 'auth_error', error: state.lastGeneration.error, retry_in_ms: 0 },
    });
  }

  function resetGenerationBlock() {
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.retryAt = null;
    state.attempt = 0;
    state.blockedReason = null;
    state.lastGeneration = { status: 'idle', accepted: 0, error: null, at: new Date().toISOString() };
    qualityCache = { at: 0, data: null };
  }

  /** 测试/进程关闭时清理计时器，避免数据库关闭后仍有重试回调。 */
  function dispose() {
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.retryAt = null;
    state.attempt = 0;
    state.generating = null;
  }

  function grammarHintTags() {
    const tags = grammarScopeTags();
    const set = new Set(tags);
    const preferred = GRAMMAR_HINT_ORDER.filter((tag) => set.has(tag));
    const rest = tags.filter((tag) => !GRAMMAR_HINT_ORDER.includes(tag));
    return [...preferred, ...rest].slice(0, 8);
  }

  async function generateBatch({ knownIds, lexicon, requestId, requested } = {}) {
    const cfg = bufferConfig();
    const lex = lexicon || lexiconForKnown(knownIds);
    const bufferBefore = generatedUnseenItems(lex).length;
    const capacity = Math.max(0, cfg.max - bufferBefore);
    if (capacity <= 0) {
      state.lastGeneration = { status: 'full', accepted: 0, error: null, at: new Date().toISOString() };
      return { accepted: 0, rejected: 0, status: 'full', target: {}, actual: {} };
    }
    if (!llm?.available()) {
      markNoApiKey(requestId);
      return { accepted: 0, rejected: 0, status: 'no_api_key', target: {}, actual: {}, blocked_reason: 'no_api_key' };
    }
    if (state.blockedReason === 'auth') {
      return { accepted: 0, rejected: 0, status: 'auth_error', target: {}, actual: {}, blocked_reason: 'auth' };
    }
    const vocab = knownVocabulary(knownIds);
    if (!vocab.entries.length) {
      state.lastGeneration = { status: 'failed', accepted: 0, error: 'known_vocabulary_empty', at: new Date().toISOString() };
      return { accepted: 0, rejected: 0, status: 'failed', target: {}, actual: {}, failure_reason: 'known_vocabulary_empty' };
    }
    // P7：请求量由调用方按缺口计算；缺省回退 batch_size。max 只作硬保护。
    const countRequested = Math.max(1, Math.min(Number(requested) || cfg.batch_size, capacity));
    const batchId = `batch_${hashText(`${Date.now()}-${Math.random()}`)}`;
    const startedAt = Date.now();
    const introducedOn = introducedOnMap();
    // P5：候选集按 (日期窗, 当日批次序, 答案集, 请求量) 确定性生成，
    // 整个批次的多次尝试复用同一候选集——重试不再换词，llm_cache 键得以命中。
    const dayKey = new Date().toISOString().slice(0, 10);
    const batchOrdinal = (() => {
      try {
        return db.prepare('SELECT COUNT(*) AS n FROM activity_generation_runs WHERE activity_id = ? AND started_at >= ?').all(activityId, `${dayKey}T00:00:00.000Z`)[0].n;
      } catch { return 0; }
    })();
    const paletteSeed = stableSeed(activityId, dayKey, String(batchOrdinal), answerSetOf(getPrepositions()).join(','), String(countRequested));
    const palette = buildPalette(vocab.entries, introducedOn, paletteSeed).slice(0, CANDIDATE_SIZE);
    const recentWordIds = recentWordIdsFor(vocab.entries, introducedOn);
    const recent = recentValidated(QUALITY_DEFAULTS.recentWindow);
    const recentSituations = recentSituationsOf(recent);
    const localRecent = [...recent];
    const localFrames = recentFramesOf(recent, vocab.formIndex);
    const localPrepNouns = recentPrepNounsOf(recent, vocab.formIndex);
    const actual = Object.fromEntries(Object.keys(getWeights()).map((key) => [key, 0]));
    const reasonCounts = {};
    const insertedEntries = [];
    let accepted = 0;
    let rejected = 0;
    let remaining = countRequested;
    let lastError = null;
    let targetDistribution = {};
    let candidateCount = 0;
    let calls = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let promptChars = 0;
    let firstByte = null;
    let cachedHit = false;
    let retryCount = 0;
    let quality = null;
    const runId = startGenerationRun({ batchId, requested: countRequested, candidateCount: 0, requestId });
    const noteReject = (reason) => {
      rejected += 1;
      const code = String(reason || 'unknown').split(':')[0];
      reasonCounts[code] = (reasonCounts[code] || 0) + 1;
    };
    logger?.info('activity.prefetch.batch.start', {
      module: 'activity', requestId,
      data: {
        batch_id: batchId, requested: countRequested, buffer_before: bufferBefore,
        target: cfg.target, low_water: cfg.low_water, max: cfg.max,
        known_vocabulary: vocab.entries.length, seed_coverage: seedCoverage(),
      },
    });
    for (let attempt = 0; attempt < ACTIVITY_POLICY.MAX_BATCH_ATTEMPTS && remaining > 0 && accepted < capacity; attempt += 1) {
      const candidates = palette;
      const weights = getWeights();
      const target = allocateByWeights(weights, remaining);
      targetDistribution = target;
      const targetPrepositions = Object.keys(weights).flatMap((key) => Array.from({ length: target[key] || 0 }, () => key));
      candidateCount = Math.max(candidateCount, candidates.length);
      const context = {
        candidates: candidates.map((entry) => ({
          lemma: entry.lemma, pos: content.posFamily(entry), lesson: entry.lesson_id,
        })),
        grammarScope: grammarHintTags(),
        recentSentences: localRecent.slice(0, 3).map((row) => fullSentence(row)),
        recentFrames: localFrames.slice(0, 10),
      };
      let result = null;
      try {
        result = await llm.generatePrepositions({
          count: remaining,
          kind: def.kind,
          answersMeta: getPrepositions().map((item) => ({
            key: item.key, label: item.label,
            gender: item.gender || null, domain: item.domain || null,
          })),
          answerSet: answerSetOf(getPrepositions()),
          targetPrepositions,
          context,
          cacheScope: {
            kind: def.kind,
            answer_set: [...answerSetOf(getPrepositions())].sort(),
            target,
            candidate_ids: candidates.map((entry) => entry.id).sort(),
            count: remaining,
          },
          requestId,
        });
      } catch (error) {
        lastError = error;
        retryCount += 1;
        const kind = classifyGenerationError(error);
        logger?.warn('activity.prefetch.failure', {
          module: 'activity', requestId,
          data: {
            batch_id: batchId, attempt: attempt + 1, kind,
            reason: truncate(error.message, 120), retry_in_ms: 0,
          },
        });
        if (kind === 'auth') { markAuthError(error, requestId); }
        // callChat 已按既有策略重试 3 次；其余失败交给外层退避，不叠加外层次数。
        break;
      }
      calls += 1;
      retryCount += Math.max(0, (Number(result.attempts) || 1) - 1);
      promptTokens += result.promptTokens || 0;
      completionTokens += result.completionTokens || 0;
      promptChars += result.promptChars || 0;
      if (firstByte === null && Number.isFinite(result.ttfb)) firstByte = result.ttfb;
      if (result.cached) cachedHit = true;
      for (const item of result.items || []) {
        if (accepted >= countRequested) break;
        const validation = validateGenerated(item, {
          lexicon: lex, formIndex: vocab.formIndex,
          recent: localRecent, recentFrames: localFrames, recentPrepNouns: localPrepNouns,
        });
        if (!validation.ok) {
          const reason = validation.errors.join('; ');
          recordRejected(item, reason, validation.metrics, requestId,
            validation.baseOk ? rejectEventOf(reason) : 'activity.item.rejected');
          noteReject(reason);
          continue;
        }
        if (!insertValidated(item, validation.metrics)) {
          recordRejected(item, 'duplicate', validation.metrics, requestId, 'activity.item.rejected');
          noteReject('duplicate');
          continue;
        }
        accepted += 1;
        remaining = Math.max(0, countRequested - accepted);
        insertedEntries.push({ item, metrics: validation.metrics });
        if (validation.metrics.answer_key) actual[validation.metrics.answer_key] += 1;
        localRecent.unshift({
          sentence: item.sentence, answer: item.answer, zh: item.zh,
          frame_signature: validation.metrics.frame_signature,
          lexical_signature: validation.metrics.lexical_signature,
        });
        localFrames.unshift(validation.metrics.frame_signature);
        localPrepNouns.unshift(validation.metrics.prep_noun_signature);
      }
      if (accepted > 0 && remaining > 0) {
        logger?.info('activity.prefetch.batch.partial', {
          module: 'activity', requestId,
          data: { batch_id: batchId, inserted: accepted, remaining, attempt: attempt + 1 },
        });
      }
    }
    const latencyMs = Date.now() - startedAt;
    const complexCount = insertedEntries.filter((entry) => entry.metrics.structures.length).length;
    const coverage = batchCoverage({
      items: insertedEntries.map((entry) => entry.item),
      formIndex: vocab.formIndex,
      recentWordIds,
    });
    const categorized = insertedEntries.map((entry) => entry.metrics.situation)
      .filter((situation) => SITUATION_CATEGORIES.includes(situation));
    const recentSituationSet = new Set(recentSituations);
    const situationDiverse = !recentSituations.length || !categorized.length
      || categorized.some((situation) => !recentSituationSet.has(situation));
    quality = {
      coverage,
      complex_count: complexCount,
      complex_ratio: insertedEntries.length ? Math.round((complexCount / insertedEntries.length) * 100) : 0,
      target_complex: Math.ceil(countRequested * QUALITY_DEFAULTS.complexRatio),
      avg_words: insertedEntries.length
        ? Math.round((insertedEntries.reduce((sum, entry) => sum + entry.metrics.word_count, 0) / insertedEntries.length) * 10) / 10
        : 0,
      reject_reasons: { ...reasonCounts },
      recent_word_ids: recentWordIds,
      situation_diverse: situationDiverse,
      latency_ms: latencyMs,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      prompt_chars: promptChars,
      first_byte_ms: firstByte,
      calls,
      cached: cachedHit,
      seed_coverage: seedCoverage(),
    };
    if (!coverage.ok && insertedEntries.length) {
      logger?.info('activity.coverage.warn', {
        module: 'activity', requestId,
        data: { batch_id: batchId, missing: coverage.missing, inserted: insertedEntries.length },
      });
    }
    if (!situationDiverse) {
      logger?.info('activity.situation.warn', {
        module: 'activity', requestId,
        data: { batch_id: batchId, recent: recentSituations.slice(0, 6), inserted: insertedEntries.length },
      });
    }
    const blocked = state.blockedReason;
    const runStatus = blocked === 'no_api_key' ? 'no_api_key'
      : blocked === 'auth' ? 'auth_error'
        : accepted > 0 ? (remaining > 0 ? 'partial' : 'ok')
          : 'failed';
    const failureReason = blocked ? blocked
      : lastError ? String(lastError.message).slice(0, 180)
        : accepted > 0 ? (remaining > 0 ? 'partial_slots_failed' : null) : 'no_valid_items';
    finishGenerationRun(runId, {
      status: runStatus,
      inserted: accepted,
      rejected,
      retry_count: Math.max(0, calls - 1) + retryCount,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      prompt_chars: promptChars,
      candidate_count: candidateCount,
      latency_ms: latencyMs,
      first_byte_ms: firstByte,
      cached: cachedHit,
      failure_reason: failureReason,
      quality,
    });
    state.lastGeneration = {
      status: blocked ? (blocked === 'auth' ? 'auth_error' : 'no_api_key')
        : accepted > 0 ? 'ok' : 'failed',
      accepted, rejected,
      error: blocked ? blocked : (lastError ? String(lastError.message).slice(0, 80) : (accepted > 0 ? null : 'no_valid_items')),
      at: new Date().toISOString(),
    };
    state.lastBatch = {
      batch_id: batchId, target: targetDistribution, actual, rejected, accepted,
      quality, latency_ms: latencyMs, prompt_tokens: promptTokens, cached: cachedHit,
      at: new Date().toISOString(),
    };
    try {
      db.prepare(`
        INSERT INTO activity_batches (id, activity_id, target_json, actual_json, rejected, source, created_at, quality_json)
        VALUES (?, ?, ?, ?, ?, 'llm', ?, ?)
      `).run(
        batchId, activityId, JSON.stringify(targetDistribution), JSON.stringify(actual), rejected,
        new Date().toISOString(), JSON.stringify(quality || {}),
      );
    } catch { /* 批次表失败不阻断答题 */ }
    logger?.info('activity.generation.latency', {
      module: 'activity', requestId,
      data: {
        batch_id: batchId, latency_ms: latencyMs, first_byte_ms: firstByte,
        prompt_tokens: promptTokens, completion_tokens: completionTokens,
        prompt_chars: promptChars, calls, cached: cachedHit,
        inserted: accepted, rejected, target: targetDistribution,
      },
    });
    logger?.info('activity.prefetch.batch.complete', {
      module: 'activity', requestId,
      data: {
        batch_id: batchId, status: runStatus, inserted: accepted, rejected, remaining,
        buffer_after: generatedUnseenItems(lex).length,
        latency_ms: latencyMs, prompt_tokens: promptTokens, cached: cachedHit,
        seed_coverage: quality.seed_coverage,
      },
    });
    return {
      accepted, rejected, status: runStatus, target: targetDistribution, actual, quality,
      latency_ms: latencyMs, prompt_tokens: promptTokens, blocked_reason: blocked,
      failure_reason: failureReason,
    };
  }

  function schedulePrefetch({ knownIds, lexicon, requestId, attempt = 0, force = false } = {}) {
    if (knownIds) state.knownIds = knownIds;
    const lex = lexicon || state.lexicon || lexiconForKnown(state.knownIds);
    if (state.generating || state.retryTimer) {
      return { started: false, reason: 'in_flight', buffer: bufferStatus(lex) };
    }
    const cfg = bufferConfig();
    const decision = availableForDecision(lex);
    const buffered = decision.buffered;
    if (buffered >= cfg.max) {
      state.lastGeneration = { status: 'full', accepted: 0, error: null, at: new Date().toISOString() };
      return { started: false, reason: 'full', buffer: bufferStatus(lex) };
    }
    // x-v9：无 Key / 鉴权失败要在水位判断之前结案，保证 UI 能提示配置而不是静默 buffer_ok。
    if (state.blockedReason === 'auth') {
      return { started: false, reason: 'auth_error', buffer: bufferStatus(lex) };
    }
    if (!llm?.available()) {
      markNoApiKey(requestId);
      return { started: false, reason: 'no_api_key', buffer: bufferStatus(lex) };
    }
    if (state.blockedReason === 'no_api_key') resetGenerationBlock();
    if (!force && decision.available >= cfg.low_water) {
      return { started: false, reason: 'buffer_ok', buffer: bufferStatus(lex) };
    }
    // P7：按缺口补题——补到 target 为止，最少 4、最多 batch_size，不再固定一批越过 target。
    const requested = Math.max(4, Math.min(cfg.batch_size, cfg.target - decision.available));
    const baseDelay = attempt === 0 ? 0 : ACTIVITY_POLICY.RETRY_DELAYS[Math.min(attempt, ACTIVITY_POLICY.RETRY_DELAYS.length - 1)];
    const jitter = attempt === 0 ? 0 : Math.floor(baseDelay * 0.15 * Math.random());
    const delay = baseDelay + jitter;
    state.attempt = attempt;
    state.retryAt = Date.now() + delay;
    logger?.info('activity.prefetch.retry', {
      module: 'activity', requestId,
      data: {
        attempt, retry_in_ms: delay, buffer_count: buffered,
        seeds_available: decision.seeds, in_flight: decision.inFlightRemaining,
        available: decision.available, requested,
        low_water: cfg.low_water, reason: state.lastGeneration.error || 'low_buffer',
      },
    });
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      state.retryAt = null;
      if (state.generating || state.blockedReason) return;
      const current = availableForDecision(lex);
      if (!force && current.available >= cfg.low_water) return;
      let accepted = 0;
      state.generatingRequested = requested;
      state.generating = generateBatch({ knownIds: state.knownIds, lexicon: lex, requestId, requested })
        .then((result) => {
          accepted = Number(result?.accepted) || 0;
          return result;
        })
        .catch((error) => {
          state.lastGeneration = {
            status: 'failed', accepted: 0,
            error: String(error?.message || error).slice(0, 80), at: new Date().toISOString(),
          };
          return { accepted: 0 };
        })
        .finally(() => {
          state.generating = null;
          state.generatingRequested = 0;
          const after = availableForDecision(lex);
          if (!state.blockedReason && after.available < cfg.low_water) {
            schedulePrefetch({
              knownIds: state.knownIds, lexicon: lex, requestId,
              attempt: accepted > 0 ? 0 : Math.min(state.attempt + 1, ACTIVITY_POLICY.RETRY_DELAYS.length - 1),
            });
          }
        });
    }, delay);
    return { started: true, reason: 'scheduled', delay_ms: delay, requested, buffer: bufferStatus(lex) };
  }

  function requestPrefetch({ knownIds, requestId, force = true } = {}) {
    const lex = lexiconForKnown(knownIds || state.knownIds);
    state.knownIds = knownIds || state.knownIds;
    state.lexicon = lex;
    const result = schedulePrefetch({
      knownIds: state.knownIds, lexicon: lex, requestId, attempt: 0, force,
    });
    return {
      ...result,
      buffer: bufferStatus(lex),
    };
  }

  function weightedPick(unseen) {
    const list = getPrepositions();
    const weights = getWeights();
    const weighted = unseen.map((item) => ({ item, weight: Math.max(0, weights[surfaceKey(item.answer, list)] || 0) }));
    const total = weighted.reduce((sum, entry) => sum + entry.weight, 0);
    if (total <= 0) return unseen[Math.floor(Math.random() * unseen.length)];
    let roll = Math.random() * total;
    for (const entry of weighted) {
      roll -= entry.weight;
      if (roll <= 0) return entry.item;
    }
    return weighted[weighted.length - 1].item;
  }

  function serveItem(chosen, lexicon, requestId, sessionId, source) {
    markSeen(chosen);
    schedulePrefetch({ knownIds: state.knownIds, lexicon, requestId, attempt: 0 });
    const pool = poolStatus(lexicon);
    pool.buffer_distribution = bufferDistribution();
    logger?.info('activity.item.served', {
      module: 'activity', requestId, sessionId,
      data: {
        user_id: USER_ID, item_id: chosen.id, item_hash: chosen.hash,
        source, ready_count: pool.ready_count, buffer_count: pool.buffer_count,
        seed_available: pool.seed_available,
      },
    });
    if (source === 'seed') {
      logger?.info('activity.seed.used', {
        module: 'activity', requestId, sessionId,
        data: {
          item_id: chosen.id, answer: chosen.answer,
          seed_available_after: pool.seed_available,
          buffer_count: pool.buffer_count,
        },
      });
    }
    return {
      status: 'ready',
      item: {
        id: chosen.id, sentence: chosen.sentence, zh: chosen.zh,
        difficulty: chosen.difficulty, sense: chosen.sense, target: chosen.target,
        source,
      },
      pool,
    };
  }

  async function next({ knownIds, requestId, sessionId }) {
    const lexicon = lexiconForKnown(knownIds);
    state.knownIds = knownIds;
    state.lexicon = lexicon;
    const generated = generatedUnseenItems(lexicon);
    if (generated.length) {
      return serveItem(weightedPick(generated), lexicon, requestId, sessionId, 'buffer');
    }
    // x-v9：生成缓冲为空时优先使用未出过的种子题，首题不等待模型。
    const seeds = seedUnseenItems(lexicon);
    if (seeds.length) {
      return serveItem(weightedPick(seeds), lexicon, requestId, sessionId, 'seed');
    }
    schedulePrefetch({ knownIds, lexicon, requestId, attempt: 0 });
    const pool = poolStatus(lexicon);
    pool.buffer_distribution = bufferDistribution();
    const status = pool.generation_status;
    if (status === 'no_api_key' || state.blockedReason === 'no_api_key') {
      logger?.info('activity.empty', {
        module: 'activity', requestId, sessionId,
        data: { reason: 'no_api_key', ready_count: pool.ready_count },
      });
      return { status: 'empty', item: null, reason: 'no_api_key', message: '未配置 API Key', pool };
    }
    if (status === 'auth_error' || state.blockedReason === 'auth') {
      return { status: 'empty', item: null, reason: 'auth_error', message: 'API Key 无效或无权限', pool };
    }
    const failed = status === 'failed' || state.lastGeneration.status === 'failed';
    if (!failed && (state.generating || state.retryTimer || status === 'idle' || status === 'preparing')) {
      return { status: 'preparing', item: null, message: '正在准备题目…', pool };
    }
    const reason = failed ? 'generation_failed' : 'all_seen';
    logger?.info('activity.empty', {
      module: 'activity', requestId, sessionId,
      data: { reason, ready_count: pool.ready_count, generation_status: pool.generation_status },
    });
    return { status: 'empty', item: null, reason, message: '题目还没出好', pool };
  }

  async function pool({ knownIds, requestId }) {
    const lexicon = lexiconForKnown(knownIds);
    state.knownIds = knownIds;
    state.lexicon = lexicon;
    schedulePrefetch({ knownIds, lexicon, requestId, attempt: 0 });
    const status = poolStatus(lexicon);
    status.buffer_distribution = bufferDistribution();
    if (status.ready_count > 0) {
      return { status: 'ready', reason: null, pool: status, message: '' };
    }
    if (status.generation_status === 'no_api_key' || state.blockedReason === 'no_api_key') {
      return { status: 'empty', reason: 'no_api_key', pool: status, message: '未配置 API Key' };
    }
    if (status.generation_status === 'auth_error' || state.blockedReason === 'auth') {
      return { status: 'empty', reason: 'auth_error', pool: status, message: 'API Key 无效或无权限' };
    }
    const failed = status.generation_status === 'failed' || state.lastGeneration.status === 'failed';
    if (failed) {
      return { status: 'empty', reason: 'generation_failed', pool: status, message: '题目还没出好' };
    }
    return { status: 'preparing', reason: null, pool: status, message: '正在准备题目…' };
  }

  function similarItems(item, lexicon, count = 3) {
    const generated = generatedUnseenItems(lexicon).filter((it) => it.id !== item.id);
    const pool = generated.length ? generated : seedUnseenItems(lexicon).filter((it) => it.id !== item.id);
    const same = pool.filter((it) => it.answer === item.answer || (it.contrast && it.contrast === item.contrast));
    const picked = same.slice(0, count);
    for (const row of picked) markSeen(row);
    return picked.map((row) => ({ id: row.id, sentence: row.sentence, zh: row.zh, difficulty: row.difficulty }));
  }

  async function answer({ itemId, answer, knownIds, requestId, sessionId }) {
    const item = db.prepare('SELECT * FROM activity_items WHERE id = ?').get(itemId);
    if (!item) throw new Error('activity_item_not_found');
    logger?.info('answer.submit', {
      module: 'activity', requestId, sessionId,
      data: { question_type: def.kind === 'measure-words' ? 'measure_word' : 'preposition', activity_id: activityId, item_id: item.id, answer_length: String(answer || '').length, normalized_answer: normalizeKey(answer) },
    });
    const measureMeta = def.kind === 'measure-words'
      ? getPrepositions().find((entry) => entry.key === String(item.answer || '').trim())
      : null;
    const result = def.kind === 'measure-words'
      ? gradeMeasureWord(item, answer, { gender: measureMeta?.gender || null })
      : gradeActivity(item, answer);
    const localDateStr = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    db.prepare(`
      INSERT INTO activity_attempts (request_id, item_id, answer, normalized_answer, correct, error_type, local_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requestId || null, item.id, truncate(answer, 100), normalizeKey(answer),
      result.correct ? 1 : 0, result.error_type || null, localDateStr, new Date().toISOString(),
    );
    const lexicon = lexiconForKnown(knownIds);
    schedulePrefetch({ knownIds, lexicon, requestId, attempt: 0 });
    let explanation = null;
    let similar = [];
    if (!result.correct) {
      if (def.kind === 'measure-words' && result.message) {
        explanation = result.message;
      } else {
        const explained = await llm.explainPreposition({
          item, answer, errorType: result.error_type, kind: def.kind, requestId, sessionId,
        });
        explanation = explained.text;
      }
      similar = similarItems(item, lexicon, 3);
      logger?.info('activity.answer.wrong', {
        module: 'activity', requestId, sessionId,
        data: { activity_id: activityId, item_id: item.id, error_type: result.error_type, expected: item.answer, similar_count: similar.length },
      });
    }
    return {
      correct: result.correct, expected: item.answer, error_type: result.error_type,
      message: result.message || '',
      explanation, why_unique: item.why_unique, sense: item.sense, similar,
    };
  }

  /* ---------------------- x-v8 质量观测（管理员） ---------------------- */

  let qualityCache = { at: 0, data: null };

  function quality() {
    if (qualityCache.data && Date.now() - qualityCache.at < 3000) return qualityCache.data;
    const recent = recentValidated(QUALITY_DEFAULTS.recentWindow);
    let knownIds = new Set();
    try {
      knownIds = new Set(db.prepare('SELECT word_id FROM user_word_state WHERE introduced_at IS NOT NULL').all().map((row) => row.word_id));
    } catch { /* ignore */ }
    const { formIndex } = knownVocabulary(knownIds);
    const list = getPrepositions();
    const enabledKeys = list.filter((item) => item.enabled).map((item) => item.key);
    const summary = summarizeItems(recent, { formIndex, prepositions: enabledKeys });
    const prepositionCounts = Object.fromEntries(enabledKeys.map((key) => [key, 0]));
    for (const row of recent) {
      const key = surfaceKey(row.answer, list);
      if (key && Object.prototype.hasOwnProperty.call(prepositionCounts, key)) prepositionCounts[key] += 1;
    }
    const rejectRows = db.prepare(`
      SELECT reject_reason, sentence, created_at FROM activity_items
      WHERE activity_id = ? AND validation_status = 'rejected'
      ORDER BY rowid DESC LIMIT 200
    `).all(activityId);
    const batches = db.prepare(`
      SELECT * FROM activity_batches WHERE activity_id = ?
      ORDER BY created_at DESC LIMIT 10
    `).all(activityId).map((row) => {
      let qualityJson = {};
      try { qualityJson = JSON.parse(row.quality_json || '{}'); } catch { qualityJson = {}; }
      return {
        batch_id: row.id, rejected: row.rejected, created_at: row.created_at,
        target: (() => { try { return JSON.parse(row.target_json || '{}'); } catch { return {}; } })(),
        actual: (() => { try { return JSON.parse(row.actual_json || '{}'); } catch { return {}; } })(),
        quality: qualityJson,
      };
    });
    const total = summary.total;
    const runs = (() => {
      try {
        return db.prepare(`
          SELECT * FROM activity_generation_runs WHERE activity_id = ?
          ORDER BY id DESC LIMIT 20
        `).all(activityId);
      } catch { return []; }
    })();
    const finishedRuns = runs.filter((run) => run.finished_at && run.latency_ms !== null);
    const latencies = finishedRuns.map((run) => Number(run.latency_ms) || 0);
    const sortedLatencies = [...latencies].sort((a, b) => a - b);
    const avgLatency = latencies.length
      ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : 0;
    const p95Latency = sortedLatencies.length
      ? sortedLatencies[Math.min(sortedLatencies.length - 1, Math.ceil(sortedLatencies.length * 0.95) - 1)] : 0;
    const promptTokenValues = finishedRuns.map((run) => Number(run.prompt_tokens) || 0).filter((value) => value > 0);
    const avgPromptTokens = promptTokenValues.length
      ? Math.round(promptTokenValues.reduce((sum, value) => sum + value, 0) / promptTokenValues.length) : 0;
    const lastThree = runs.slice(0, 3);
    const consecutiveSlow = lastThree.length >= 3
      && lastThree.every((run) => run.status === 'ok' || run.status === 'partial')
      && lastThree.every((run) => (Number(run.latency_ms) || 0) > ACTIVITY_POLICY.SLOW_BATCH_MS);
    // P4：告警以“有效产出率”为主信号——慢但产出正常只是信息项，产出率低才是问题。
    const yieldRuns = runs.filter((run) => run.status === 'ok' || run.status === 'partial');
    const requestedTotal = yieldRuns.reduce((sum, run) => sum + (Number(run.requested) || 0), 0);
    const insertedTotal = yieldRuns.reduce((sum, run) => sum + (Number(run.inserted) || 0), 0);
    const yieldRate = requestedTotal > 0 ? Math.round((insertedTotal / requestedTotal) * 100) / 100 : null;
    const lowYield = yieldRate !== null && requestedTotal >= 10 && yieldRate < 0.5;
    const warningParts = [];
    if (lowYield) warningParts.push(`生成产出率过低：${Math.round(yieldRate * 100)}%（入库 ${insertedTotal} / 请求 ${requestedTotal}）`);
    if (consecutiveSlow) warningParts.push(`连续 3 批生成超过 ${ACTIVITY_POLICY.SLOW_BATCH_MS / 1000} 秒（产出率 ${yieldRate === null ? '—' : `${Math.round(yieldRate * 100)}%`}）`);
    const generationWarning = warningParts.join('；') || null;
    const failureCounts = {};
    for (const run of runs) {
      if (!run.status || run.status === 'ok') continue;
      failureCounts[run.status] = (failureCounts[run.status] || 0) + 1;
    }
    const lex = lexiconForKnown(knownIds);
    const buffer = bufferStatus(lex);
    const data = {
      updated_at: new Date().toISOString(),
      recent_count: total,
      window: QUALITY_DEFAULTS.recentWindow,
      avg_words: summary.avg_words,
      complex_count: summary.complex_count,
      complex_ratio: summary.complex_ratio,
      structure_counts: summary.structure_counts,
      pos_families: summary.pos_families,
      pos_family_count: summary.pos_family_count,
      lessons: summary.lessons,
      word_count: summary.word_count,
      preposition_counts: prepositionCounts,
      preposition_percentages: Object.fromEntries(enabledKeys.map((key) => [
        key, total ? Math.round((prepositionCounts[key] / total) * 100) : 0,
      ])),
      rejections: summarizeRejections(rejectRows),
      targets: {
        min_words: QUALITY_DEFAULTS.minWords,
        max_words: QUALITY_DEFAULTS.maxWords,
        complex_ratio: QUALITY_DEFAULTS.complexRatio,
        similarity_threshold: QUALITY_DEFAULTS.similarityThreshold,
        recent_window: QUALITY_DEFAULTS.recentWindow,
        frame_window: QUALITY_DEFAULTS.frameWindow,
        prep_noun_window: QUALITY_DEFAULTS.prepNounWindow,
        min_pos_families: QUALITY_DEFAULTS.minPosFamilies,
        min_lessons: QUALITY_DEFAULTS.minLessons,
      },
      buffer,
      seed_coverage: buffer.seed_coverage,
      generation: {
        recent_runs: runs.slice(0, 10).map((run) => ({
          batch_id: run.batch_id, status: run.status, requested: run.requested,
          inserted: run.inserted, rejected: run.rejected, retry_count: run.retry_count,
          prompt_tokens: run.prompt_tokens, completion_tokens: run.completion_tokens,
          latency_ms: run.latency_ms, first_byte_ms: run.first_byte_ms,
          cached: Boolean(run.cached), failure_reason: run.failure_reason,
          started_at: run.started_at, finished_at: run.finished_at,
        })),
        avg_latency_ms: avgLatency,
        p95_latency_ms: p95Latency,
        avg_prompt_tokens: avgPromptTokens,
        target_latency_ms: ACTIVITY_POLICY.SLOW_BATCH_MS,
        consecutive_slow: consecutiveSlow,
        yield_rate: yieldRate,
        low_yield: lowYield,
        warning: generationWarning,
        failure_counts: failureCounts,
      },
      recent_batches: batches,
      last_batch: state.lastBatch,
      recent_items: summary.items.slice(0, 20),
    };
    qualityCache = { at: Date.now(), data };
    return data;
  }

  return {
    list,
    next,
    pool,
    answer,
    getConfig,
    saveConfig,
    rebuildBuffer,
    quality,
    buffer: bufferStatus,
    prefetch: requestPrefetch,
    resetGenerationBlock,
    dispose,
    seedCoverage,
    get(id) { return list().find((a) => a.id === id) || null; },
    get answerSet() { return answerSetOf(getPrepositions()); },
    get basePrepositions() { return getPrepositions().filter((item) => item.enabled).map((item) => item.key); },
  };
}
