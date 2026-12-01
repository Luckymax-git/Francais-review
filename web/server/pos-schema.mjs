/**
 * P10：声明式法语词性能力表（单一真值来源）。
 *
 * 此前词性识别、中文标签、性别适用性、SQL 前缀筛选分散在
 * content.mjs / wordmeta.mjs / nouns.mjs / admin.mjs 四处各自维护。
 * 新增或调整词性规则只需修改此表。
 */
import { isPossessiveEntry } from './possessive.mjs';

export const GENDER_APPLICABLE_VALUES = ['m', 'f', 'epicene', 'both'];

/**
 * 词性族声明表：
 * - sqlPrefix: 管理端按词性筛选的 pos_raw 前缀
 * - lexicalGender: 词条自身是否具有词汇阴阳性（仅普通名词为 true；形容词随被修饰词一致，为 false）
 * - allowedGenders: 允许的 gender 值集合
 */
export const POS_SCHEMA = Object.freeze({
  noun: {
    family: 'noun',
    sqlPrefix: 'n.',
    lexicalGender: true,
    allowedGenders: GENDER_APPLICABLE_VALUES,
    hasPlural: true,
  },
  verb: {
    family: 'verb',
    sqlPrefix: 'v.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  adj: {
    family: 'adj',
    sqlPrefix: 'adj.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: true,
  },
  adv: {
    family: 'adv',
    sqlPrefix: 'adv.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  prep: {
    family: 'prep',
    sqlPrefix: 'prép.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  conj: {
    family: 'conj',
    sqlPrefix: 'conj.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  pron: {
    family: 'pron',
    sqlPrefix: 'pron.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  art: {
    family: 'art',
    sqlPrefix: 'art.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  interj: {
    family: 'interj',
    sqlPrefix: 'interj.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  loc: {
    family: 'loc',
    sqlPrefix: 'loc.',
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  phrase: {
    family: 'phrase',
    sqlPrefix: null,
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  proper: {
    family: 'proper',
    sqlPrefix: null,
    lexicalGender: false,
    allowedGenders: ['none'],
    hasPlural: false,
  },
  other: {
    family: 'other',
    sqlPrefix: null,
    lexicalGender: null,
    allowedGenders: ['unknown'],
    hasPlural: false,
  },
});

/** 是否为名词 pos_raw（如 n. / n.m. / n.f. / n.m.pl.）。 */
export function isNounPos(posRaw) {
  return /^n\./.test(String(posRaw || '').trim());
}

/** 是否为形容词 pos_raw（如 adj. / adj.inv. / adj.poss.）。 */
export function isAdjPos(posRaw) {
  return /^adj\./.test(String(posRaw || '').trim());
}

/** 是否为动词 pos_raw（如 v. / v.t. / v.i. / v.pr.）。 */
export function isVerbPos(posRaw) {
  return /^v\./.test(String(posRaw || '').trim());
}

/**
 * 解析原始词性标记（CSV 导入 / 管理端新建词条使用）。
 * 返回：{ family, adminFamily, label, gender, pluralOnly, possessive, reflexive }
 */
export function classifyPos(posRaw) {
  const pos = String(posRaw || '').trim();
  if (!pos) return { family: 'phrase', adminFamily: 'phrase', label: '短语', gender: null, pluralOnly: false };
  if (pos.startsWith('n.m.pl.')) return { family: 'noun', adminFamily: 'noun', label: '名词（阳性复数）', gender: 'm', pluralOnly: true };
  if (pos.startsWith('n.f.pl.')) return { family: 'noun', adminFamily: 'noun', label: '名词（阴性复数）', gender: 'f', pluralOnly: true };
  if (pos.startsWith('n.m.')) return { family: 'noun', adminFamily: 'noun', label: '名词（阳性）', gender: 'm', pluralOnly: false };
  if (pos.startsWith('n.f.')) return { family: 'noun', adminFamily: 'noun', label: '名词（阴性）', gender: 'f', pluralOnly: false };
  if (pos.startsWith('n.')) return { family: 'noun', adminFamily: 'noun', label: '名词（性别待补全）', gender: null, pluralOnly: false };
  if (pos.startsWith('adj.poss.')) return { family: 'adj', adminFamily: 'adj', label: '主有形容词', gender: null, pluralOnly: false, possessive: true };
  if (pos.startsWith('adj.inv.')) return { family: 'adj', adminFamily: 'adj', label: '形容词（不变）', gender: null, pluralOnly: false, invariable: true };
  if (pos.startsWith('adj.') || /&n\./.test(pos)) return { family: 'adj', adminFamily: 'adj', label: '形容词', gender: null, pluralOnly: false };
  if (pos.startsWith('v.pr.')) return { family: 'verb', adminFamily: 'verb', label: '自反动词', gender: null, pluralOnly: false, reflexive: true };
  if (pos.startsWith('v.')) return { family: 'verb', adminFamily: 'verb', label: '动词', gender: null, pluralOnly: false };
  if (pos.startsWith('pron.')) return { family: 'pron', adminFamily: 'pronoun', label: '代词', gender: null, pluralOnly: false };
  if (pos.startsWith('art.')) return { family: 'art', adminFamily: 'article', label: '冠词', gender: null, pluralOnly: false };
  if (pos.startsWith('loc.')) return { family: 'loc', adminFamily: 'loc', label: '短语/固定表达', gender: null, pluralOnly: false };
  if (pos.startsWith('prép.') || pos.startsWith('prep.')) return { family: 'prep', adminFamily: 'prep', label: '介词', gender: null, pluralOnly: false };
  if (pos.startsWith('adv.')) return { family: 'adv', adminFamily: 'adv', label: '副词', gender: null, pluralOnly: false };
  if (pos.startsWith('conj.')) return { family: 'conj', adminFamily: 'conj', label: '连词', gender: null, pluralOnly: false };
  if (pos.startsWith('interj.')) return { family: 'interj', adminFamily: 'interj', label: '感叹词', gender: null, pluralOnly: false };
  return { family: 'other', adminFamily: 'other', label: pos, gender: null, pluralOnly: false };
}

/** 词条的干扰项/题型词性族（兼容 content.posFamily 既有返回值）。 */
export function posFamilyOf(entry) {
  if (!entry) return 'other';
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

/** 管理端按词性筛选时的 pos_raw SQL 前缀。 */
export function posSqlPrefix(posKey) {
  const key = String(posKey || '').trim();
  return POS_SCHEMA[key]?.sqlPrefix || key;
}

/**
 * 词性性别能力判定（供 wordmeta.genderCapability 调用）。
 * @returns {{applicable:boolean|null, allowed:string[], reason:string}}
 */
export function genderCapabilityFromSchema(word) {
  if (!word) return { applicable: null, allowed: ['unknown'], reason: 'no_entry' };
  const kind = String(word.kind || 'word');
  const pos = String(word.pos_raw || '');
  if (kind !== 'word') return { applicable: false, allowed: ['none'], reason: 'not_word' };
  if (isPossessiveEntry(word)) return { applicable: false, allowed: ['none'], reason: 'possessive_adjective' };
  if (isNounPos(pos)) {
    return { applicable: true, allowed: [...POS_SCHEMA.noun.allowedGenders], reason: 'noun' };
  }
  if (pos === 'adj.inv.' || Boolean(word.invariable)) {
    return { applicable: false, allowed: ['none'], reason: 'invariable_adjective' };
  }
  if (isAdjPos(pos)) {
    return { applicable: false, allowed: ['none'], reason: 'adjective_no_lexical_gender' };
  }
  if (/^(v\.|adv\.|loc\.|prép\.|prep\.|conj\.|interj\.)/.test(pos)) {
    return { applicable: false, allowed: ['none'], reason: 'no_gender_pos' };
  }
  if (/^pron\./.test(pos)) return { applicable: false, allowed: ['none'], reason: 'pronoun_no_lexical_gender' };
  if (/^art\./.test(pos)) return { applicable: false, allowed: ['none'], reason: 'article_no_lexical_gender' };
  return { applicable: null, allowed: ['unknown'], reason: 'unknown_pos' };
}
