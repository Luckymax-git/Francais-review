/**
 * x-v6/v7：词库字段完整性、性别能力矩阵、字段状态、字段来源与补全状态（纯函数）。
 *
 * x-v7 起区分“硬错误”和“可选缺失”：
 *  - 可选缺失写入 optional_missing / quality_notes，不再阻塞 needs_review；
 *  - gender 支持 m/f/epicene/both/none/unknown；
 *  - 词性能力矩阵决定 gender_applicable，不能只相信 AI。
 */
import {
  isPossessiveEntry, possessiveContextStatus, possessiveExpectedForm,
} from './possessive.mjs';
import { safeJsonArray, safeJsonObject } from './utils.mjs';
import {
  GENDER_APPLICABLE_VALUES, genderCapabilityFromSchema, isAdjPos, isNounPos,
} from './pos-schema.mjs';

const H_START = /^[hH]/;

export const GENDER_VALUES = ['m', 'f', 'epicene', 'both', 'none', 'unknown'];
export { GENDER_APPLICABLE_VALUES };
export const FIELD_STATUS_VALUES = ['filled', 'not_applicable', 'ai_filled', 'unknown'];
// R-1：阳性名词可以“确认没有阴性形式”（none）或“阴性是另一个词条”（different_lexeme）。
export const FEMININE_KIND_VALUES = ['none', 'different_lexeme'];
// R-10：形容词一致性三分类。
export const AGREEMENT_VALUES = ['gender_number', 'number_only', 'invariable'];
// R-14：复数不适用（不变形容词、体育项目、问候语等）。
export const PLURAL_KIND_NONE = 'none';

export const FIELD_LABELS = {
  gender: '性别',
  feminine_form: '阴性形式',
  plural_form: '复数形式',
  h_aspire: 'h aspiré',
  elision: '省音',
  context_text: '语境/例句',
  context_zh: '中文语境',
  example_sentence_fr: '法语例句',
  example_sentence_zh: '例句中文',
  possessive_person: '拥有者人称',
  possessor_number: '拥有者数',
  possessed_gender: '被拥有名词性别',
  possessed_number: '被拥有名词数',
  starts_with_vowel_or_mute_h: '元音/哑音 h 开头',
  possessive_form: '主有形容词形式',
  invariable: '不变词形',
};

export function parseFieldSources(value) {
  return safeJsonObject(value);
}

export function parseFieldStatus(value) {
  return safeJsonObject(value);
}

export function mergeFieldSources(existing, updates = {}) {
  return { ...parseFieldSources(existing), ...updates };
}

export function mergeFieldStatus(existing, updates = {}) {
  return { ...parseFieldStatus(existing), ...updates };
}

export function parseJsonArray(value) {
  return safeJsonArray(value);
}

function hasSource(sources, field) {
  return Object.prototype.hasOwnProperty.call(sources, field);
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * 词性能力矩阵（委托给 pos-schema 单一声明表）。
 * @returns {{applicable:boolean|null, allowed:string[], reason:string}}
 */
export function genderCapability(word) {
  return genderCapabilityFromSchema(word);
}

export function genderApplicable(word) {
  if (word?.gender_applicable === 0 || word?.gender_applicable === 1) return Boolean(word.gender_applicable);
  return genderCapability(word).applicable;
}

export function normalizeGenderValue(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'm' || text === 'masculin' || text === ' masculine') return 'm';
  if (text === 'f' || text === 'féminin' || text === 'feminin') return 'f';
  if (text === 'epicene' || text === 'épicène') return 'epicene';
  if (text === 'both' || text === 'les_deux') return 'both';
  if (text === 'none' || text === 'n/a' || text === 'na') return 'none';
  if (text === 'unknown' || text === '') return 'unknown';
  return null;
}

export function isEpiceneGender(value) {
  return value === 'epicene' || value === 'both';
}

export function isInvariable(word) {
  if (!word) return false;
  return Boolean(word.invariable) || String(word.pos_raw || '') === 'adj.inv.';
}

/**
 * R-10：形容词一致性分类。noun / 非词条返回 null（不适用）。
 * 显式 agreement 列优先；否则按 invariable / feminine 推导。
 */
export function agreementFor(word) {
  if (!word) return null;
  const pos = String(word.pos_raw || '');
  if (!isAdjPos(pos) && !pos.startsWith('adj')) return null;
  if (String(word.agreement || '') === 'gender_number') return 'gender_number';
  if (String(word.agreement || '') === 'number_only') return 'number_only';
  if (isInvariable(word) || String(word.agreement || '') === 'invariable') return 'invariable';
  if (isPresent(word?.feminine_form) && String(word.feminine_form).trim() !== String(word.lemma || '').trim()) {
    return 'gender_number';
  }
  // 阴性同形或未填：默认按“性不变、数变”待确认（迁移/管理员可显式改写）。
  return null;
}

/**
 * 计算字段状态。保留已有 ai_filled / filled 状态，缺失时按词性能力矩阵补 not_applicable/unknown。
 */
export function fieldStatusFor(word) {
  const existing = parseFieldStatus(word?.field_status);
  const baseCap = genderCapability(word);
  const cap = word?.gender_applicable === 0
    ? { applicable: false, allowed: ['none'], reason: 'stored_not_applicable' }
    : word?.gender_applicable === 1
      ? { applicable: true, allowed: baseCap.allowed, reason: 'stored_applicable' }
      : baseCap;
  const out = { ...existing };
  const hasFieldSource = (field) => hasSource(parseFieldSources(word?.field_sources), field);
  const setIfMissing = (field, status) => {
    if (!FIELD_STATUS_VALUES.includes(out[field])) out[field] = status;
  };

  if (cap.applicable === false) {
    if (!out.gender || !['filled', 'ai_filled'].includes(out.gender)) out.gender = 'not_applicable';
  } else if (cap.applicable === true) {
    const gender = normalizeGenderValue(word?.gender);
    if (GENDER_APPLICABLE_VALUES.includes(gender)) {
      if (!out.gender || out.gender === 'unknown') out.gender = 'filled';
    } else if (gender === 'none' || gender === 'unknown') {
      out.gender = 'unknown';
    } else {
      setIfMissing('gender', 'unknown');
    }
  } else {
    out.gender = 'unknown';
  }

  const lemma = String(word?.lemma || '');
  const hState = word?.h_aspire_state
    || (H_START.test(lemma) ? (word?.h_aspire ? 'true' : 'unknown') : 'not_applicable');
  if (hState === 'not_applicable' || !H_START.test(lemma)) {
    out.h_aspire = 'not_applicable';
  } else if (hState === 'true' || hState === 'false') {
    if (!out.h_aspire || out.h_aspire === 'unknown') out.h_aspire = 'filled';
  } else {
    out.h_aspire = 'unknown';
  }

  if (isPresent(word?.context_zh) || isPresent(word?.context_text)) {
    if (!out.context_zh || out.context_zh === 'unknown') out.context_zh = 'filled';
  } else if (Boolean(word?.draft) || ['admin_import', 'manual'].includes(String(word?.content_origin || ''))) {
    out.context_zh = 'unknown';
  } else {
    // 种子词没有语境也不影响学习；只有导入/手动新词把语境作为可选完善。
    out.context_zh = 'not_applicable';
  }

  const posRaw = String(word?.pos_raw || '');
  const genderValue = normalizeGenderValue(word?.gender);
  const feminineKind = String(word?.feminine_kind || '');
  const agreement = agreementFor(word);
  if (String(word?.kind || 'word') !== 'word' || ['proper_noun', 'sentence', 'phrase'].includes(String(word?.entry_type || ''))) {
    out.feminine_form = 'not_applicable';
  } else if (isInvariable(word)) {
    out.feminine_form = 'not_applicable';
  } else if (FEMININE_KIND_VALUES.includes(feminineKind)) {
    // R-1：确认无阴性 / 阴性是独立词条 → 结案，不再进入可选完善。
    out.feminine_form = 'not_applicable';
  } else if (isAdjPos(posRaw)) {
    // R-9/R-10：形容词按一致性分类决定阴性是否需要补全。
    if (agreement === 'invariable' || agreement === 'number_only') out.feminine_form = 'not_applicable';
    else if (isPresent(word?.feminine_form)) {
      if (!out.feminine_form || out.feminine_form === 'unknown') out.feminine_form = 'filled';
    } else out.feminine_form = 'unknown';
  } else if (isNounPos(posRaw) && ['f', 'epicene', 'both'].includes(genderValue)) {
    // 阴性名词 / 阴阳同形名词没有“阴性形式”这一字段。
    out.feminine_form = 'not_applicable';
  } else if (isPresent(word?.feminine_form)) {
    if (!out.feminine_form || out.feminine_form === 'unknown') out.feminine_form = 'filled';
  } else if (isNounPos(posRaw) || isAdjPos(posRaw)) {
    out.feminine_form = 'unknown';
  } else {
    out.feminine_form = 'not_applicable';
  }

  if (!isPossessiveEntry(word)) {
    for (const field of [
      'possessive_person', 'possessor_number', 'possessed_gender',
      'possessed_number', 'starts_with_vowel_or_mute_h',
    ]) out[field] = 'not_applicable';
  } else {
    const status = possessiveContextStatus(word);
    for (const field of [
      'possessive_person', 'possessor_number', 'possessed_gender',
      'possessed_number', 'starts_with_vowel_or_mute_h',
    ]) {
      if (status.context_missing.includes(field)) out[field] = 'unknown';
      else if (!out[field] || out[field] === 'unknown') out[field] = 'filled';
    }
  }

  if (isNounPos(posRaw) || isAdjPos(posRaw)) {
    if (word?.plural_kind === PLURAL_KIND_NONE || agreement === 'invariable') {
      out.plural_form = 'not_applicable';
    } else if (isPresent(word?.plural_form)) {
      if (!out.plural_form || out.plural_form === 'unknown') out.plural_form = 'filled';
    } else {
      out.plural_form = 'unknown';
    }
  } else {
    out.plural_form = 'not_applicable';
  }
  if (isNounPos(posRaw)) {
    if (isPresent(word?.elision) || hasFieldSource('elision')) out.elision = 'filled';
    else out.elision = 'unknown';
  } else {
    out.elision = 'not_applicable';
  }
  return out;
}

/** 缺失的可选字段；不包含硬错误。 */
export function optionalMissingFields(word) {
  const status = fieldStatusFor(word);
  const fields = [];
  for (const [field, value] of Object.entries(status)) {
    if (field === 'elision') continue; // 省音由 lemma/h 派生，不需要单独完善
    if (value === 'unknown') fields.push(field);
  }
  // 主有语境用完整状态判断，避免只有部分字段被当作 optional。
  if (isPossessiveEntry(word)) {
    const poss = possessiveContextStatus(word);
    for (const field of poss.context_missing) if (!fields.includes(field)) fields.push(field);
  }
  return [...new Set(fields)];
}

/** 硬错误：只包含空词形、空释义、非法类型等；可选缺失不算。 */
export function hardErrors(word) {
  const errors = [];
  if (!word) return ['missing_entry'];
  if (!String(word.lemma || '').trim()) errors.push('empty_lemma');
  if (!String(word.sense_zh || '').trim()) errors.push('empty_sense_zh');
  if (!String(word.answer_display || '').trim()) errors.push('empty_answer_display');
  if (String(word.answer_display || '').includes(String.fromCharCode(10))) errors.push('answer_contains_newline');
  if (word.entry_type && !['word', 'phrase', 'sentence', 'proper_noun'].includes(String(word.entry_type))) {
    errors.push('invalid_entry_type');
  }
  if (word.kind && !['word', 'phrase', 'sentence', 'proper'].includes(String(word.kind))) {
    errors.push('invalid_kind');
  }
  if (word.article_mode && !['def', 'indef', 'pair', 'epicene', 'les', 'none'].includes(String(word.article_mode))) {
    errors.push('invalid_article_mode');
  }
  const pos = String(word.pos_raw || '');
  const gender = normalizeGenderValue(word.gender);
  const display = String(word.answer_display || '').trim();
  if (isNounPos(pos) && ['f', 'epicene', 'both'].includes(gender) && /^(un|le)\s/i.test(display)) {
    errors.push('gender_conflicts_with_answer');
  }
  // R-11：对称检查——阳性名词写成 la/une 也是硬错误。
  if (isNounPos(pos) && gender === 'm' && /^(une|la)\s/i.test(display)) {
    errors.push('gender_conflicts_with_answer');
  }
  if (isNounPos(pos) && gender === 'f' && word.feminine_form) {
    errors.push('feminine_not_applicable_for_noun_gender');
  }
  return errors;
}

export function needsReview(word) {
  return hardErrors(word).length > 0;
}

/** 检测需要 AI/管理员补全的字段；x-v7 起可选缺失也返回，但不再决定 needs_review。 */
export function detectMissingFields(word) {
  if (!word) return [];
  return optionalMissingFields(word);
}

/** 单个字段是否已有可用值（AI 不覆盖已有值）。 */
export function fieldHasValue(word, field) {
  if (!word) return false;
  const status = parseFieldStatus(word.field_status);
  if (['filled', 'ai_filled', 'not_applicable'].includes(status[field])) return true;
  if (field === 'gender') {
    const value = normalizeGenderValue(word.gender);
    if (!genderApplicable(word)) return true;
    return GENDER_APPLICABLE_VALUES.includes(value);
  }
  if (field === 'feminine_form') {
    return isInvariable(word) || FEMININE_KIND_VALUES.includes(String(word.feminine_kind || ''))
      || isPresent(word.feminine_form)
      || ['invariable', 'number_only'].includes(String(agreementFor(word) || ''));
  }
  if (field === 'plural_form') {
    return isPresent(word.plural_form) || word.plural_kind === PLURAL_KIND_NONE
      || String(agreementFor(word) || '') === 'invariable';
  }
  if (field === 'h_aspire') {
    if (!H_START.test(String(word.lemma || ''))) return true;
    return word.h_aspire_state === 'true' || word.h_aspire_state === 'false'
      || (word.h_aspire_state === undefined && Boolean(word.h_aspire));
  }
  if (field === 'elision') return Boolean(word.elision) || hasSource(parseFieldSources(word.field_sources), 'elision');
  if (field === 'context_zh' || field === 'context_text') return isPresent(word.context_zh) || isPresent(word.context_text);
  if (field === 'example_sentence_fr') return isPresent(word.example_sentence_fr);
  if (field === 'example_sentence_zh') return isPresent(word.example_sentence_zh);
  if (field === 'possessive_person') return isPresent(word.possessive_person);
  if (field === 'possessor_number') return isPresent(word.possessor_number);
  if (field === 'possessed_gender') return isPresent(word.possessed_gender);
  if (field === 'possessed_number') return isPresent(word.possessed_number);
  if (field === 'starts_with_vowel_or_mute_h') return word.starts_with_vowel_or_mute_h !== null && word.starts_with_vowel_or_mute_h !== undefined;
  if (field === 'possessive_form') return isPresent(word.possessive_form);
  return isPresent(word[field]);
}

/** 计算字段来源；source 为 csv / admin / ai_accepted / ai。 */
export function fieldSourcesFor(word, source = 'csv') {
  if (!word) return {};
  const out = {};
  const mark = (field, present) => { if (present) out[field] = source; };
  mark('lemma', isPresent(word.lemma));
  mark('pos_raw', isPresent(word.pos_raw));
  mark('sense_zh', isPresent(word.sense_zh));
  mark('gender', GENDER_APPLICABLE_VALUES.includes(normalizeGenderValue(word.gender)));
  mark('feminine_form', isPresent(word.feminine_form));
  mark('plural_form', isPresent(word.plural_form));
  mark('article_mode', isPresent(word.article_mode));
  mark('answer_display', isPresent(word.answer_display));
  mark('note', isPresent(word.note));
  mark('context_zh', isPresent(word.context_zh));
  mark('context_text', isPresent(word.context_text));
  mark('example_sentence_fr', isPresent(word.example_sentence_fr));
  mark('example_sentence_zh', isPresent(word.example_sentence_zh));
  mark('h_aspire', word.h_aspire_state === 'true' || word.h_aspire_state === 'false' || Boolean(word.h_aspire));
  mark('elision', Boolean(word.elision));
  mark('possessive_person', isPresent(word.possessive_person));
  mark('possessor_number', isPresent(word.possessor_number));
  mark('possessed_gender', isPresent(word.possessed_gender));
  mark('possessed_number', isPresent(word.possessed_number));
  mark('starts_with_vowel_or_mute_h', word.starts_with_vowel_or_mute_h !== null && word.starts_with_vowel_or_mute_h !== undefined);
  mark('possessive_form', isPresent(word.possessive_form));
  mark('prompt_noun', isPresent(word.prompt_noun));
  return out;
}

/**
 * 词条补全状态：not_needed / suggested / needs_review / complete。
 * x-v7：只有硬错误进入 needs_review；可选缺失不再触发待审核。
 */
export function enrichmentStatusFor(word, { hasSuggestions = false } = {}) {
  if (!word) return 'not_needed';
  if (needsReview(word)) return 'needs_review';
  if (hasSuggestions) return 'suggested';
  if (String(word.kind || 'word') !== 'word') return 'not_needed';
  return 'complete';
}

/** 主有语境写入后的形式校验。 */
export function possessiveFormIssue(word) {
  if (!isPossessiveEntry(word)) return null;
  const status = possessiveContextStatus(word);
  if (!status.context_complete) return null;
  const expected = status.expected_form || possessiveExpectedForm(word);
  if (!expected) return null;
  return String(expected).toLowerCase() === String(word.lemma || '').trim().toLowerCase()
    ? null
    : `possessive_form_mismatch:${expected}`;
}
