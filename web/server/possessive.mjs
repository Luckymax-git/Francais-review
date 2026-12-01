/**
 * x-v5：主有形容词语境与形式推导（需求第 2 节）。
 *
 * 主有形容词的形式取决于：
 *  - 拥有者的人称和数；
 *  - 被拥有名词的性、数；
 *  - 被拥有名词是否以元音或哑音 h 开头（mon/ton/son 例外）。
 *
 * 这里只做纯计算，不读写数据库；判分、出题、管理员预览和播种脚本共用同一套规则，
 * 避免“题干不知道答案、答案不知道题干”的两套逻辑。
 */

export const POSSESSIVE_POS_RAW = 'adj.poss.';

const OWNER_LABELS = {
  '1:sg': '我的',
  '2:sg': '你的',
  '3:sg': '他/她的',
  '1:pl': '我们的',
  '2:pl': '您/你们的',
  '3:pl': '他们/她们的',
};

const SINGULAR_FORMS = ['mon', 'ton', 'son'];
const SINGULAR_FEMININE_FORMS = ['ma', 'ta', 'sa'];
const PLURAL_OWNER_SINGULAR_FORMS = ['notre', 'votre', 'leur'];
const PLURAL_OWNER_PLURAL_FORMS = ['nos', 'vos', 'leurs'];

export const POSSESSIVE_FORMS = [
  'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses',
  'notre', 'nos', 'votre', 'vos', 'leur', 'leurs',
];

/**
 * 已知主有形容词的规范语境。
 *
 * 这些映射由法语词形本身决定（不是从中文“我的”猜形式）：
 *  - mon/ma/mes、ton/ta/tes、son/sa/ses 由拥有者（1/2/3 单数）与名词性数决定；
 *  - notre/nos、votre/vos、leur/leurs 由拥有者复数与名词数决定。
 *
 * 单数阳性与“阴性单数 + 元音/哑音 h 开头”共用 mon/ton/son；这里给 mon/ton/son
 * 选阳性单数作为默认语境，题干与反馈会额外说明另一个可用语境。
 */
export const POSSESSIVE_SEED_CONTEXT = Object.freeze({
  mon: { person: '1', owner: 'sg', gender: 'm', number: 'sg', vowel: false, noun: null },
  ma: { person: '1', owner: 'sg', gender: 'f', number: 'sg', vowel: false, noun: null },
  mes: { person: '1', owner: 'sg', gender: 'none', number: 'pl', vowel: false, noun: null },
  ton: { person: '2', owner: 'sg', gender: 'm', number: 'sg', vowel: false, noun: null },
  ta: { person: '2', owner: 'sg', gender: 'f', number: 'sg', vowel: false, noun: null },
  tes: { person: '2', owner: 'sg', gender: 'none', number: 'pl', vowel: false, noun: null },
  son: { person: '3', owner: 'sg', gender: 'm', number: 'sg', vowel: false, noun: null },
  sa: { person: '3', owner: 'sg', gender: 'f', number: 'sg', vowel: false, noun: null },
  ses: { person: '3', owner: 'sg', gender: 'none', number: 'pl', vowel: false, noun: null },
  notre: { person: '1', owner: 'pl', gender: 'none', number: 'sg', vowel: false, noun: null },
  nos: { person: '1', owner: 'pl', gender: 'none', number: 'pl', vowel: false, noun: null },
  votre: { person: '2', owner: 'pl', gender: 'none', number: 'sg', vowel: false, noun: null },
  vos: { person: '2', owner: 'pl', gender: 'none', number: 'pl', vowel: false, noun: null },
  leur: { person: '3', owner: 'pl', gender: 'none', number: 'sg', vowel: false, noun: null },
  leurs: { person: '3', owner: 'pl', gender: 'none', number: 'pl', vowel: false, noun: null },
});

function isPresent(value) {
  return value !== undefined && value !== null && value !== '';
}

function normalizeText(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** 是否为词性 adj.poss. 的词条（兼容 DB 行与 words.json 词条）。 */
export function isPossessiveEntry(entry) {
  return Boolean(entry) && String(entry.pos_raw || '').startsWith(POSSESSIVE_POS_RAW);
}

/** 从词条/DB 行提取规范化的主有语境界。缺失字段返回 null，而不是默认值。 */
export function possessiveFieldsOf(entry) {
  const source = entry || {};
  return {
    possessive_person: isPresent(source.possessive_person) ? String(source.possessive_person) : null,
    possessor_number: isPresent(source.possessor_number) ? String(source.possessor_number) : null,
    possessed_gender: isPresent(source.possessed_gender) ? String(source.possessed_gender) : null,
    possessed_number: isPresent(source.possessed_number) ? String(source.possessed_number) : null,
    starts_with_vowel_or_mute_h: source.starts_with_vowel_or_mute_h === undefined || source.starts_with_vowel_or_mute_h === null
      ? null
      : Boolean(source.starts_with_vowel_or_mute_h),
    possessive_form: isPresent(source.possessive_form) ? String(source.possessive_form) : null,
    prompt_noun: isPresent(source.prompt_noun) ? String(source.prompt_noun) : null,
  };
}

/**
 * 根据语境推导主有形容词形式（需求 2.3 形式对应表）。
 * @returns {string|null} mon/ma/mes/...；语境不足或非法时返回 null。
 */
export function possessiveExpectedForm(fields = {}) {
  const person = isPresent(fields.possessive_person) ? String(fields.possessive_person) : null;
  const owner = fields.possessor_number || null;
  const gender = fields.possessed_gender || null;
  const number = fields.possessed_number || null;
  if (!['1', '2', '3'].includes(person)) return null;
  if (!['sg', 'pl'].includes(owner)) return null;
  if (!['sg', 'pl'].includes(number)) return null;
  const index = Number(person) - 1;

  if (owner === 'pl') {
    const singular = PLURAL_OWNER_SINGULAR_FORMS[index];
    return number === 'pl' ? PLURAL_OWNER_PLURAL_FORMS[index] : singular;
  }
  if (number === 'pl') return ['mes', 'tes', 'ses'][index];
  if (gender === 'm') return SINGULAR_FORMS[index];
  if (gender === 'f') {
    if (fields.starts_with_vowel_or_mute_h === null || fields.starts_with_vowel_or_mute_h === undefined) return null;
    return fields.starts_with_vowel_or_mute_h
      ? SINGULAR_FORMS[index]
      : SINGULAR_FEMININE_FORMS[index];
  }
  return null;
}

/** 判断推导 mon/ton/son 与 ma/ta/sa 时是否需要“元音/哑音 h 开头”信息。 */
export function needsVowelInfo(fields = {}) {
  return fields.possessor_number === 'sg'
    && fields.possessed_number === 'sg'
    && fields.possessed_gender === 'f';
}

/**
 * 缺少哪些强制语境字段（需求 2.2 / 2.5）。
 * 只返回真正影响形式推导的字段，避免要求“复数名词”必须填性别。
 */
export function possessiveMissingFields(fields = {}) {
  const missing = [];
  if (!['1', '2', '3'].includes(isPresent(fields.possessive_person) ? String(fields.possessive_person) : '')) {
    missing.push('possessive_person');
  }
  if (!['sg', 'pl'].includes(fields.possessor_number)) missing.push('possessor_number');
  if (!['sg', 'pl'].includes(fields.possessed_number)) missing.push('possessed_number');
  if (fields.possessor_number === 'sg' && fields.possessed_number === 'sg') {
    if (!['m', 'f'].includes(fields.possessed_gender)) missing.push('possessed_gender');
    else if (fields.possessed_gender === 'f' && fields.starts_with_vowel_or_mute_h === null) {
      missing.push('starts_with_vowel_or_mute_h');
    }
  }
  return [...new Set(missing)];
}

function genderLabel(gender) {
  if (gender === 'm') return '阳性';
  if (gender === 'f') return '阴性';
  return '';
}

function numberLabel(number) {
  if (number === 'sg') return '单数';
  if (number === 'pl') return '复数';
  return '数待补全';
}

function vowelLabel(fields) {
  if (!needsVowelInfo(fields)) return '';
  if (fields.starts_with_vowel_or_mute_h === true) return '元音/哑音 h 开头';
  if (fields.starts_with_vowel_or_mute_h === false) return '辅音开头';
  return '';
}

function looksLikePossessiveForm(text) {
  const key = normalizeText(text);
  if (!key) return false;
  return key.split(/[^a-zàâäéèêëîïôöùûüÿœæ']+/u).some((token) => POSSESSIVE_FORMS.includes(token));
}

/**
 * 生成题干中文上下文（需求 2.2）。
 *
 * 绝不把 mon/ma/mes 三个形式同时放进题干；prompt_noun 若本身是主有形容词形式，
 * 会被忽略，避免题干泄露答案。
 */
export function possessivePromptZh(fields = {}) {
  const person = isPresent(fields.possessive_person) ? String(fields.possessive_person) : null;
  const owner = fields.possessor_number || null;
  const ownerLabel = OWNER_LABELS[`${person}:${owner}`] || '拥有者（待补全）';
  const noun = isPresent(fields.prompt_noun) && !looksLikePossessiveForm(fields.prompt_noun)
    ? String(fields.prompt_noun).trim()
    : null;

  if (noun) {
    const gender = fields.possessed_gender === 'm' || fields.possessed_gender === 'f'
      ? genderLabel(fields.possessed_gender)
      : '';
    const head = `${gender}${numberLabel(fields.possessed_number)}`;
    const vowel = vowelLabel(fields);
    return vowel
      ? `${ownerLabel} + ${noun}（${head}，${vowel}）`
      : `${ownerLabel} + ${noun}（${head}）`;
  }

  const gender = owner === 'sg' && fields.possessed_number === 'sg'
    ? (fields.possessed_gender === 'm' || fields.possessed_gender === 'f'
      ? genderLabel(fields.possessed_gender)
      : '性别待补全')
    : '';
  const head = `${gender}${numberLabel(fields.possessed_number)}`;
  const vowel = vowelLabel(fields);
  return vowel
    ? `${ownerLabel} + ${head}、${vowel}名词`
    : `${ownerLabel} + ${head}名词`;
}

/**
 * 主有词条语境的完整性。
 * @returns {{applicable:boolean, complete:boolean, missing:string[], expected_form:string|null, stored_form:string|null, form_mismatch:boolean, prompt_context_zh:string}}
 */
export function possessiveContextStatus(entry) {
  const applicable = isPossessiveEntry(entry);
  const fields = possessiveFieldsOf(entry);
  const contextMissing = applicable ? possessiveMissingFields(fields) : [];
  const expected = applicable ? possessiveExpectedForm(fields) : null;
  const stored = fields.possessive_form;
  const formMismatch = Boolean(applicable && stored && expected && normalizeText(stored) !== normalizeText(expected));
  const missing = [...new Set(contextMissing)];
  if (formMismatch) missing.push('possessive_form');
  return {
    applicable,
    context_complete: applicable && contextMissing.length === 0,
    context_missing: contextMissing,
    complete: applicable && missing.length === 0,
    missing,
    expected_form: expected,
    stored_form: stored,
    form_mismatch: formMismatch,
    prompt_context_zh: applicable ? possessivePromptZh(fields) : '',
  };
}

/** 判分/反馈里提示 mon/ton/son 的元音例外（不放在题干里）。 */
export function possessiveNoteZh(entry) {
  const expected = possessiveExpectedForm(possessiveFieldsOf(entry));
  if (!expected) return '';
  const index = ['mon', 'ton', 'son'].indexOf(expected);
  if (index >= 0) {
    return `${expected} 也用于阴性单数、元音或哑音 h 开头的名词前（例如 ${expected} amie）。`;
  }
  const feminineIndex = ['ma', 'ta', 'sa'].indexOf(expected);
  if (feminineIndex >= 0) {
    const masculine = ['mon', 'ton', 'son'][feminineIndex];
    return `后面的名词若以元音或哑音 h 开头，${expected} 要改成 ${masculine}。`;
  }
  return '';
}

/** 主有形容词默写题的答案提示（不含具体形式，避免泄露答案）。 */
export function possessiveAnswerHintZh() {
  return '只填主有形容词本身，不重复名词。';
}

/** 从已知词形取得规范语境；未知词形返回 null。 */
export function possessiveSeedFields(lemma) {
  const key = normalizeText(lemma);
  const seed = POSSESSIVE_SEED_CONTEXT[key];
  if (!seed) return null;
  return {
    possessive_person: seed.person,
    possessor_number: seed.owner,
    possessed_gender: seed.gender,
    possessed_number: seed.number,
    starts_with_vowel_or_mute_h: seed.vowel,
    possessive_form: key,
    prompt_noun: seed.noun,
  };
}

/** 管理员编辑时校验 prompt_noun 是否会泄露形式。 */
export function isSafePromptNoun(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  return !looksLikePossessiveForm(text);
}
