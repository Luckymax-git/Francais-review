/**
 * x-v2 管理员模式：登录、实时看板、Anki CSV 导入、活动权重、词条补全。
 * 仅本地使用；密码使用 scrypt（Node 内置，无额外依赖）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  withTransaction, localDate, ensureWordOrder, repairStageZero,
  recomputeUserProgress, getAllStates, initializeContent, seedState, contentSeedHash, getSettings,
  defaultState, saveState, getState, wordNaturalKey,
  SUPPLEMENTARY_NOUNS_LESSON, buildSupplementaryNounFields,
} from './db.mjs';
import { hydrateContentFromDb } from './content.mjs';
import { isNounAnswerEntry, nounAcceptedAnswers } from './nouns.mjs';
import {
  isPossessiveEntry, isSafePromptNoun, possessiveContextStatus,
  possessiveFieldsOf, possessivePromptZh,
} from './possessive.mjs';
import {
  FIELD_LABELS, detectMissingFields, enrichmentStatusFor, fieldHasValue,
  fieldSourcesFor, mergeFieldSources, parseFieldSources, possessiveFormIssue,
  genderCapability, isInvariable, normalizeGenderValue, fieldStatusFor,
  optionalMissingFields, hardErrors,
} from './wordmeta.mjs';
import { normalizeKey } from './text.mjs';
import { safeJson, safeJsonArray, safeJsonObject } from './utils.mjs';
import { classifyPos, posSqlPrefix } from './pos-schema.mjs';

const BASE_PREPOSITIONS = ['de', 'à', 'en', 'avec', 'dans'];
// x-v5：CSV 没有 language 列；这几个词按语言名称处理（定冠词，不用 un/une）。
const IMPORT_LANGUAGE_NOUNS = new Set(['français', 'anglais', 'allemand', 'espagnol', 'italien']);
const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 10000;
const SESSION_HOURS = 12;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

function nowIso() { return new Date().toISOString(); }
function randomToken() { return crypto.randomBytes(32).toString('base64url'); }
function hashToken(token) { return crypto.createHash('sha256').update(token).digest('hex'); }

// P14：单用户本地管理端使用 N=32768（~32MB），避免 N=131072 每次同步占用 128MB 阻塞事件循环；
// parsePasswordHash/verifyPassword 仍兼容旧 131072 与 16384 哈希，登录成功后透明重哈希。
const MIN_SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

function encodeScrypt(password, params = MIN_SCRYPT) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, params.keylen, {
    N: params.N, r: params.r, p: params.p, maxmem: params.maxmem,
  });
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function parsePasswordHash(stored, legacySalt, legacyHash) {
  const text = String(stored || '');
  if (text.startsWith('scrypt$')) {
    const [algo, N, r, p, salt, hash] = text.split('$');
    if (algo !== 'scrypt' || !salt || !hash) return null;
    return {
      format: 'scrypt', N: Number(N), r: Number(r), p: Number(p),
      salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64'),
    };
  }
  if (legacySalt && legacyHash) {
    return {
      format: 'legacy', N: 16384, r: 8, p: 1,
      salt: legacySalt, hash: Buffer.from(legacyHash, 'hex'),
    };
  }
  return null;
}

function verifyPassword(password, parsed) {
  if (!parsed) return false;
  try {
    const actual = crypto.scryptSync(password, parsed.salt, parsed.hash.length, {
      N: parsed.N, r: parsed.r, p: parsed.p,
      maxmem: Math.max(256 * 1024 * 1024, 128 * parsed.N * parsed.r * 2),
    });
    return actual.length === parsed.hash.length && crypto.timingSafeEqual(actual, parsed.hash);
  } catch {
    return false;
  }
}

export function parseCsv(text) {
  let value = String(text || '');
  if (value.charCodeAt(0) === 0xFEFF) value = value.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quoted) {
      if (ch === '"') {
        if (value[i + 1] === '"') { field += '"'; i += 1; } else { quoted = false; }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; continue; }
    field += ch;
  }
  if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function posInfo(posRaw) {
  const info = classifyPos(posRaw);
  return { ...info, family: info.adminFamily };
}

function feminineFromParts(lemma, second) {
  const value = String(second || '').trim();
  if (!value) return { form: null, reliable: false };
  if (value.length > 2 && !['e', 've', 'se', 'trice', 'ère', 'ne', 'le', 'elle'].includes(value)) return { form: value, reliable: true };
  if (value === 'e') return { form: `${lemma}e`, reliable: true };
  if (value === 've') return { form: /f$/.test(lemma) ? `${lemma.slice(0, -1)}ve` : `${lemma}ve`, reliable: true };
  if (value === 'se') return { form: /x$/.test(lemma) ? `${lemma.slice(0, -1)}se` : `${lemma}se`, reliable: true };
  if (value === 'trice') {
    if (/eur$/.test(lemma)) return { form: `${lemma.slice(0, -3)}rice`, reliable: true };
    return { form: null, reliable: false };
  }
  if (value === 'ère') return { form: /er$/.test(lemma) ? `${lemma.slice(0, -2)}ère` : `${lemma}ère`, reliable: true };
  if (value === 'elle') return { form: /eau$/.test(lemma) ? `${lemma.slice(0, -3)}elle` : `${lemma}elle`, reliable: true };
  if (value.length <= 3) return { form: null, reliable: false };
  return { form: value, reliable: true };
}

function startsVowel(text) {
  return /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(String(text || ''));
}

function articleFor(gender, pluralOnly, lemma) {
  if (pluralOnly) return 'les';
  if (!gender) return '';
  if (gender === 'f') return startsVowel(lemma) ? 'une' : 'la';
  return startsVowel(lemma) ? 'un' : 'le';
}

/** 剥离教材注释、音标、复数说明；只对名词/形容词按逗号拆阴性。 */
function cleanFrenchCell(raw, pos) {
  let text = String(raw || '').trim();
  let plural = null;
  const pluralMatches = [...text.matchAll(/\(\s*pl\.?\s*([^)]+)\)/gi)];
  if (pluralMatches.length) {
    plural = String(pluralMatches[pluralMatches.length - 1][1] || '').trim().replace(/[.;]+$/, '') || null;
  }
  text = text.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  let feminine = null;
  if (['noun', 'adj'].includes(pos.family)) {
    const match = text.match(/^(.+?),\s*([^,]+)$/);
    if (match) {
      const result = feminineFromParts(match[1].trim(), match[2].trim());
      if (result.form && !/\s/.test(result.form) && !/[.!?]/.test(result.form)) {
        text = match[1].trim();
        feminine = result.form;
      }
    }
  } else {
    text = text.replace(/,\s*(e|ne|trice|ère|ere|elle|ve|se)\s*$/i, '').trim();
  }
  return { text, feminine, plural };
}

function isProperLike(lemma, zh, pos) {
  if (!/^[A-ZÀÂÄÉÈÊËÎÏÔÖÙÛÜŸŒÆ]/.test(lemma)) return false;
  if (/人名|地名|姓氏|名字|城市|国家/.test(zh)) return true;
  return pos.family === 'phrase' && !lemma.includes(' ');
}

function mapRow(row) {
  const [lessonRaw, orderRaw, frenchRaw, posRaw, zhRaw] = row.map((v) => String(v || '').trim());
  const lesson = Number(lessonRaw);
  const order = Number(orderRaw);
  const warnings = [];
  const errors = [];
  if (!Number.isInteger(lesson) || lesson <= 0) errors.push('课次必须是正整数');
  if (!Number.isInteger(order) || order <= 0) errors.push('课内序号必须是正整数');
  if (!frenchRaw) errors.push('法语不能为空');
  if (!zhRaw) errors.push('中文不能为空');
  if (errors.length) return { errors, warnings, lesson, order };

  const pos = posInfo(posRaw);
  const cleaned = cleanFrenchCell(frenchRaw, pos);
  const lemma = cleaned.text;
  if (!lemma) errors.push('法语清洗后为空');
  if (errors.length) return { errors, warnings, lesson, order };

  const possessive = Boolean(pos.possessive);
  const isSentence = /[.!?]$/.test(lemma);
  const proper = isProperLike(lemma, zhRaw, pos);
  const properNoun = proper || (pos.family === 'phrase' && proper);
  let entryType = 'word';
  if (isSentence) entryType = 'sentence';
  else if (properNoun) entryType = 'proper_noun';
  else if (['pronoun', 'article'].includes(pos.family)) entryType = 'word';
  else if (['phrase', 'loc', 'other'].includes(pos.family)) entryType = 'phrase';

  const language = pos.family === 'noun' && IMPORT_LANGUAGE_NOUNS.has(lemma);
  const gender = pos.gender;
  let feminine = cleaned.feminine;
  const plural = cleaned.plural || (pos.family === 'noun' && pos.pluralOnly ? lemma : null);

  if (pos.family === 'noun' && ['f', 'epicene', 'both'].includes(String(gender || '')) && feminine) {
    warnings.push('阴性名词/同形名词不接受 feminine_form，已忽略 CSV 的阴性部分');
    feminine = null;
  }
  if (pos.family === 'noun' && gender === 'm' && feminine === lemma) {
    errors.push('阴性形式等于 lemma：名词同形请标 epicene/both，不能生成成对答案');
  }
  if (feminine) {
    const feminineError = validateFeminineForEntry({
      lemma, pos_raw: posRaw, gender, feminine_form: feminine,
    });
    if (feminineError) errors.push(feminineError);
  }
  if (pos.family === 'noun' && !gender) warnings.push('名词缺性别，需管理员/AI 补全');
  if (/^[hH]/.test(lemma)) warnings.push('h aspiré / h muet 未提供，先按 unknown 处理');
  if (pos.family === 'pronoun' || pos.family === 'article') warnings.push('代词/冠词不设置词汇性别');
  if (proper) warnings.push('识别为专有名词，不自动加冠词');

  let answerDisplay = lemma;
  let articleMode = null;
  let accepted = [lemma];
  if (properNoun) {
    articleMode = 'none';
    answerDisplay = lemma;
    accepted = [lemma];
  } else if (pos.family === 'noun') {
    if (pos.pluralOnly) {
      articleMode = 'les';
      answerDisplay = `les ${lemma}`;
      accepted = [answerDisplay, lemma, plural].filter(Boolean);
    } else if (language) {
      articleMode = 'def';
      answerDisplay = startsVowel(lemma) ? `l'${lemma}` : `${gender === 'f' ? 'la' : 'le'} ${lemma}`;
      accepted = [answerDisplay, lemma];
    } else if (gender === 'm' && feminine && feminine !== lemma) {
      articleMode = 'pair';
      answerDisplay = `un ${lemma}, une ${feminine}`;
      accepted = [answerDisplay];
    } else if (gender) {
      articleMode = /^[hH]/.test(lemma) || (gender === 'f' && startsVowel(lemma)) ? 'indef' : 'def';
      const article = articleFor(gender, false, lemma);
      answerDisplay = article ? `${article} ${lemma}` : lemma;
      accepted = [answerDisplay, lemma];
    } else {
      articleMode = null;
      answerDisplay = lemma;
      accepted = [lemma];
    }
  } else if (pos.family === 'adj') {
    if (feminine && feminine !== lemma) {
      answerDisplay = `${lemma}, ${feminine}`;
      accepted = [answerDisplay];
    } else {
      answerDisplay = lemma;
      accepted = [lemma];
    }
  } else if (pos.family === 'verb') {
    answerDisplay = (pos.reflexive || /^s['’]/i.test(lemma)) ? (lemma.startsWith('s') ? lemma : `s'${lemma}`) : lemma;
    accepted = [answerDisplay, lemma];
  } else {
    answerDisplay = lemma;
    accepted = [lemma];
  }

  const grammarTags = [];
  if (pos.family === 'noun') grammarTags.push('articles', 'gender_number');
  if (pos.family === 'adj') grammarTags.push('adjective_agreement', 'gender_number');
  if (pos.family === 'verb') grammarTags.push('verbs');
  if (['pronoun', 'article', 'prep', 'adv', 'conj', 'interj', 'loc'].includes(pos.family)) grammarTags.push('closed_class');
  if (language) grammarTags.push('languages');
  if (proper) grammarTags.push('proper_noun');

  const warningsOut = [...warnings];
  if (entryType === 'proper_noun') warningsOut.push('专有名词，不进入自动例句/活动生成');
  if (entryType === 'sentence') warningsOut.push('完整句子，仅开放认读类题型');
  if (pos.family === 'verb') warningsOut.push('CSV 无变位表，动词暂不进入变位库');
  if (['other', 'phrase', 'loc'].includes(pos.family)) warningsOut.push('词性为空或未知，按短语处理');
  if (possessive) warningsOut.push('主有形容词缺语境字段（拥有者/名词性数/元音或哑音 h），需管理员补全后才能出默写题');

  return {
    lesson, order, rawFrench: frenchRaw, rawPos: posRaw, zh: zhRaw,
    lemma, kind: entryType === 'sentence' ? 'sentence' : entryType === 'phrase' || entryType === 'proper_noun' ? 'phrase' : 'word',
    entryType, proper: proper || properNoun,
    phrase: entryType === 'phrase' || entryType === 'proper_noun',
    possessive, language, grammarTags, posRaw, posLabel: pos.label, gender,
    feminine, plural,
    hAspire: false,
    hAspireState: /^[hH]/.test(lemma) ? 'unknown' : 'not_applicable',
    reflexive: Boolean(pos.reflexive || /^s[’']/i.test(lemma)),
    answerDisplay, articleMode, accepted: [...new Set(accepted.filter(Boolean))],
    reviewStatus: 'active',
    warnings: warningsOut, errors: [],
  };
}

function escapeCsv(value) {
  let text = String(value ?? '');
  if ([61, 43, 45, 64, 9, 13].includes(text.charCodeAt(0))) text = `'${text}`;
  const needsQuote = text.includes('"') || text.includes(String.fromCharCode(10)) || text.includes(String.fromCharCode(13));
  return needsQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

const ENTRY_TYPES = new Set(['word', 'phrase', 'sentence', 'proper_noun']);
const GENDERS = new Set(['m', 'f', 'epicene', 'both', 'none', 'unknown', null]);
const ARTICLE_MODES = new Set(['def', 'indef', 'pair', 'epicene', 'les', 'none', null]);
const REVIEW_STATUSES = new Set(['active', 'ready', 'needs_review']);
const ENRICHMENT_STATUSES = new Set(['not_needed', 'suggested', 'needs_review', 'complete']);

function startsVowelText(text) {
  return /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(String(text || ''));
}

function isFrenchText(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/[\u4e00-\u9fff]/.test(value)) return false;
  return /^[\p{L}\p{M}'’\-\s.,;:!?()]+$/u.test(value);
}

const FEMININE_IRREGULAR = new Set([
  'beau/belle', 'nouveau/nouvelle', 'vieux/vieille', 'fou/folle', 'mou/molle',
  'blanc/blanche', 'franc/franche', 'sec/sèche', 'frais/fraîche', 'doux/douce',
  'faux/fausse', 'roux/rousse', 'long/longue', 'public/publique', 'grec/grecque',
  'turc/turque', 'gentil/gentille', 'beau/bel', 'nouveau/nouvel', 'vieux/vieil',
  // R-18：不规则但合法的名词阴性（词干完全不同却真实存在）。
  'cheval/jument', 'copain/copine',
]);
const FEMININE_NOT_PAIR = new Set([
  'père/mère', 'frère/sœur', 'frere/soeur', 'oncle/tante', 'roi/reine',
  'homme/femme', 'monsieur/madame', 'jour/journée', 'matin/matinée', 'soir/soirée',
  'an/année',
  // R-18：不同词根、不是同一词条阴阳性对的常见教材词。
  // 注意 cousin/cousine、garçon/garçonne 这类是真正的阴阳性对，不进本名单。
  'garçon/fille', 'garcon/fille', 'mari/femme', 'neveu/nièce', 'neveu/niece',
  'fils/fille', 'gendre/brue', 'bœuf/vache', 'boeuf/vache', 'coq/poule', 'canard/cane',
]);
const FEMININE_FRAGMENTS = new Set(['e', 've', 'se', 'trice', 'ère', 'ere', 'elle', 'ne', 'le', 'ère', 'euse', 'rice']);

function formKey(value) {
  return normalizeKey(String(value || '').trim());
}

function isPresentValue(value) {
  return value !== undefined && value !== null && value !== '';
}


function longestPrefix(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
}

function feminineLikelySameLexeme(lemma, feminine) {
  const a = formKey(lemma);
  const b = formKey(feminine);
  if (!a || !b) return false;
  if (a === b) return true;
  if (FEMININE_NOT_PAIR.has(`${a}/${b}`)) return false;
  if (FEMININE_IRREGULAR.has(`${a}/${b}`)) return true;
  // jour/journée、matin/matinée 等 -ée 派生名词不是阴阳性对。
  if (/ée$/.test(b) && !/é$/.test(a)) return false;
  // héros→hérose、sympathique→sympathiquee 这类机械加 e 不是词。
  if (lemma.endsWith('s') && feminine === `${lemma}e`) return false;
  if (lemma.endsWith('e') && feminine === `${lemma}e`) return false;
  return longestPrefix(a, b) >= 3;
}

/** 格式校验：单行、单个词，不允许冠词/空格/标点；不判断词义。 */
function validateFeminineForm(lemma, value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (FEMININE_FRAGMENTS.has(text)) return 'incomplete_feminine_form';
  if (/\s/.test(text)) return 'feminine_single_word_required';
  if (/[.,;:!?"«»()\[\]{}]/.test(text)) return 'feminine_no_punctuation';
  if (/^(le|la|les|un|une|des|du|de la|l['’])\s*/i.test(text)) return 'feminine_article_not_allowed';
  if (text.length < 2) return 'incomplete_feminine_form';
  return null;
}

/** 名词/形容词上下文校验：不适用、同形、不同词根、词干不相容。 */
function validateFeminineForEntry(entry) {
  const text = String(entry?.feminine_form || '').trim();
  if (!text) return null;
  const formatError = validateFeminineForm(entry.lemma, text);
  if (formatError) return formatError;
  const pos = String(entry.pos_raw || '');
  const gender = String(entry.gender || '');
  if (pos.startsWith('n.')) {
    if (['f', 'epicene', 'both'].includes(gender)) {
      return 'feminine_not_applicable_for_noun_gender';
    }
    if (text === entry.lemma) return 'feminine_same_requires_epicene';
    if (!feminineLikelySameLexeme(entry.lemma, text)) return 'feminine_stem_mismatch';
    return null;
  }
  if (pos.startsWith('adj.')) {
    // 同形形容词合法，由 invariable 表达；不同形只做格式/词干相容的轻校验。
    if (text !== entry.lemma && !feminineLikelySameLexeme(entry.lemma, text)) {
      return 'feminine_stem_mismatch';
    }
    return null;
  }
  return 'feminine_not_applicable';
}

/** 根据词条字段重算名词/形容词/动词的标准答案与接受集合。 */
function buildWordAnswer(entry) {
  const lemma = String(entry.lemma || '').trim();
  const pos = String(entry.pos_raw || '');
  const kind = String(entry.kind || 'word');
  let answerDisplay = lemma;
  let accepted = [lemma];

  if (kind === 'phrase' || kind === 'proper' || kind === 'sentence') {
    answerDisplay = lemma;
    accepted = [lemma];
  } else if (pos.startsWith('n.')) {
    const mode = entry.article_mode || '';
    const gender = ['m', 'f', 'epicene', 'both'].includes(String(entry.gender || '')) ? entry.gender : null;
    const elide = startsVowelText(lemma) && !(entry.h_aspire && /^[hH]/.test(lemma));
    const feminine = String(entry.feminine_form || '').trim();
    // 只有“阳性名词 + 不同词根形式”的阴性才允许成对答案。
    const pairAllowed = gender === 'm' && feminine && feminine !== lemma && !entry.language;
    if (!gender && !['les', 'none'].includes(mode)) {
      answerDisplay = lemma;
      accepted = [lemma];
      return { answer_display: answerDisplay, accepted: [...new Set(accepted)] };
    }
    if (mode === 'none') answerDisplay = lemma;
    else if (mode === 'les') answerDisplay = `les ${lemma}`;
    else if (mode === 'epicene' || gender === 'epicene' || gender === 'both') answerDisplay = `un/une ${lemma}`;
    else if (mode === 'pair' && pairAllowed) answerDisplay = `un ${lemma}, une ${feminine}`;
    else if (entry.language) answerDisplay = elide ? `l'${lemma}` : `${gender === 'f' ? 'la' : 'le'} ${lemma}`;
    else if (pairAllowed) answerDisplay = `un ${lemma}, une ${feminine}`;
    else if (entry.gender && elide) {
      answerDisplay = `${gender === 'f' ? 'une' : 'un'} ${lemma}`;
    } else if (entry.gender) {
      answerDisplay = `${gender === 'f' ? 'la' : 'le'} ${lemma}`;
    }
    const base = { ...entry, kind: 'word', answer_display: answerDisplay, accepted: [answerDisplay, lemma].filter(Boolean) };
    const variants = nounAcceptedAnswers(base);
    accepted = variants.length ? variants : [answerDisplay, lemma].filter(Boolean);
  } else if (pos.startsWith('adj.')) {
    const feminine = String(entry.feminine_form || '').trim();
    if (feminine && feminine !== lemma) {
      answerDisplay = `${lemma}, ${feminine}`;
      accepted = [answerDisplay];
    } else {
      answerDisplay = lemma;
      accepted = [lemma];
    }
  } else if (pos.startsWith('v.')) {
    answerDisplay = entry.reflexive && !/^s['’]/.test(lemma) ? `s'${lemma}` : lemma;
    accepted = [answerDisplay, lemma].filter(Boolean);
  }
  return { answer_display: answerDisplay, accepted: [...new Set(accepted.filter(Boolean))] };
}

function sourceLabel(row) {
  const sources = parseFieldSources(row.field_sources);
  if (Object.values(sources).includes('ai_accepted')) return 'ai';
  if (row.content_origin === 'admin_import' || row.content_origin === 'manual') return 'admin';
  return 'seed';
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 导入预览的 camelCase item → 词形能力模型使用的 snake_case 视图。 */
function importWordShape(item, overrides = {}) {
  const posRaw = String(item.posRaw || '');
  return {
    lemma: item.lemma,
    kind: item.kind,
    pos_raw: posRaw,
    pos_label: item.posLabel,
    sense_zh: item.zh,
    gender: item.gender,
    feminine_form: item.feminine,
    plural_form: item.plural,
    article_mode: item.articleMode,
    answer_display: item.answerDisplay,
    entry_type: item.entryType,
    invariable: /^adj\.inv\./.test(posRaw) ? 1 : 0,
    h_aspire: false,
    h_aspire_state: /^[hH]/.test(String(item.lemma || '')) ? 'unknown' : 'not_applicable',
    context_zh: item.contextText || null,
    content_origin: 'admin_import',
    draft: 1,
    field_sources: {},
    ...overrides,
  };
}

/** x-v7：根据词性与字段值计算能力矩阵、字段状态、可选缺失与质量备注。 */
function v7FieldsFor(entry, { sources = null, reviewStatus = 'active' } = {}) {
  const invariable = isInvariable(entry) ? 1 : 0;
  const cap = genderCapability({ ...entry, invariable });
  const existingGender = normalizeGenderValue(entry.gender);
  const gender = (() => {
    if (cap.applicable === false) return 'none';
    if (['m', 'f', 'epicene', 'both'].includes(existingGender)) return existingGender;
    if (entry.article_mode === 'epicene') return 'epicene';
    return 'unknown';
  })();
  const fieldSources = sources || fieldSourcesFor({ ...entry, gender }, 'admin');
  const contextZh = entry.context_zh || entry.context_text || null;
  const merged = {
    ...entry, gender, invariable,
    context_zh: contextZh,
    field_sources: typeof fieldSources === 'string' ? fieldSources : JSON.stringify(fieldSources),
    review_status: reviewStatus,
  };
  const status = fieldStatusFor(merged);
  const optional = optionalMissingFields({ ...merged, field_status: JSON.stringify(status) });
  const qualityNotes = optional.length
    ? [{ code: 'optional_missing', fields: optional, note: '可选字段缺失，不阻塞启用/学习' }]
    : [];
  return {
    cap, invariable, gender, contextZh, status, optional, qualityNotes,
    sources: fieldSources,
    sameFormInfo: String(entry.pos_raw || '').startsWith('adj.')
      && entry.feminine_form && entry.feminine_form === entry.lemma ? 1 : 0,
  };
}

const H_ASPIRE_WORDS = new Set([
  'héros', 'hasard', 'haut', 'haute', 'honte', 'haine', 'hérisson', 'haricot',
  'hall', 'hamburger', 'haïr', 'hockey', 'hollandais', 'hongrois', 'hors', 'huit',
  // R-18：常见 h aspiré 词补充。
  'hache', 'hibou', 'homard', 'hameçon', 'handicap', 'harpe', 'hamecon',
  'hardi', 'huer', 'huppé', 'huppe',
]);

/** x-v7：AI 性别不一致时的规则复核（只在高置信后缀/已知词时返回）。 */
function ruleGenderFor(lemma, content, posRaw = '') {
  const key = normalizeKey(lemma);
  const candidates = content?.words?.filter((word) => normalizeKey(word.lemma) === key
    && ['m', 'f', 'epicene', 'both'].includes(word.gender)) || [];
  // 同形异义（le tour / la tour）必须按词性/词义区分；没有唯一匹配时不要猜。
  const byPos = posRaw ? candidates.filter((word) => String(word.pos_raw || '') === String(posRaw)) : candidates;
  if (byPos.length === 1) return byPos[0].gender;
  if (candidates.length === 1) return candidates[0].gender;
  return null;
}

/** x-v7：h aspiré 规则复核；不确定返回 null。 */
function ruleHAspire(lemma) {
  const key = normalizeKey(String(lemma || '').replace(/^(se |s')/i, ''));
  if (!/^h/i.test(key)) return false;
  if (H_ASPIRE_WORDS.has(key)) return true;
  return null;
}

export function createAdminService({ db, content, services, logger, llm = null, timeZone = 'Asia/Shanghai' }) {
  const previews = new Map();
  const loginFailures = new Map();
  const autoJobs = new Set();

  let statsCache = { at: 0, data: null, computes: 0 };
  function invalidateStats() {
    statsCache.at = 0;
    statsCache.data = null;
  }

  function audit(adminId, action, target, details, ip) {
    invalidateStats();
    try {
      db.prepare(`
        INSERT INTO admin_audit_logs (admin_id, action, target, details_json, ip, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(adminId || null, action, target || '', JSON.stringify(details || {}), ip || '', nowIso());
    } catch (error) {
      logger?.warn('admin.audit.error', { module: 'admin', data: { error: String(error.message).slice(0, 80) } });
    }
    logger?.info(`admin.${action}`, { module: 'admin', data: { target, ...(details || {}), ip } });
  }

  function adminCount() {
    return db.prepare('SELECT COUNT(*) AS n FROM admin_users').get().n;
  }

  function createSession(adminId) {
    const token = randomToken();
    const now = nowIso();
    const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    db.prepare(`
      INSERT INTO admin_sessions (token_hash, admin_id, created_at, expires_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(hashToken(token), adminId, now, expires, now);
    return { token, expires_at: expires };
  }

  function sessionInfo(token) {
    if (!token) return null;
    const row = db.prepare(`
      SELECT s.*, u.username FROM admin_sessions s JOIN admin_users u ON u.id = s.admin_id
      WHERE s.token_hash = ?
    `).get(hashToken(token));
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(row.token_hash);
      return null;
    }
    db.prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?').run(nowIso(), row.token_hash);
    return { admin_id: row.admin_id, username: row.username, expires_at: row.expires_at };
  }

  function setup({ username = 'admin', password, ip }) {
    if (adminCount() > 0) throw Object.assign(new Error('admin_already_exists'), { status: 409 });
    const name = String(username || 'admin').trim();
    if (name.length < 3) throw Object.assign(new Error('invalid_username'), { status: 400 });
    if (String(password || '').length < 8) throw Object.assign(new Error('password_too_short'), { status: 400 });
    const encoded = encodeScrypt(String(password));
    const info = db.prepare(`
      INSERT INTO admin_users (username, password_hash, password_salt, role, created_at)
      VALUES (?, ?, '', 'admin', ?)
    `).run(name, encoded, nowIso());
    const session = createSession(Number(info.lastInsertRowid));
    audit(Number(info.lastInsertRowid), 'login.setup', name, { success: true }, ip);
    return { ...session, username: name };
  }

  function login({ username, password, ip }) {
    const key = `${ip}|${username}`;
    const now = Date.now();
    const record = loginFailures.get(key) || { count: 0, until: 0 };
    if (record.until > now) throw Object.assign(new Error('too_many_failures'), { status: 429 });
    const row = db.prepare('SELECT * FROM admin_users WHERE username = ?').get(String(username || ''));
    const parsed = row ? parsePasswordHash(row.password_hash, row.password_salt, row.password_hash) : null;
    const ok = row ? verifyPassword(String(password || ''), parsed) : false;
    if (!ok) {
      record.count += 1;
      if (record.count >= LOGIN_MAX_FAILURES) { record.count = 0; record.until = now + LOGIN_WINDOW_MS; }
      loginFailures.set(key, record);
      audit(row?.id, 'login', String(username || ''), { success: false, ip }, ip);
      throw Object.assign(new Error(record.until > now ? 'too_many_failures' : 'invalid_credentials'), { status: record.until > now ? 429 : 401 });
    }
    if (!parsed || parsed.format !== 'scrypt' || parsed.N !== MIN_SCRYPT.N) {
      const rehashed = encodeScrypt(String(password));
      db.prepare("UPDATE admin_users SET password_hash = ?, password_salt = '' WHERE id = ?").run(rehashed, row.id);
      audit(row.id, 'password.rehash', row.username, { success: true }, ip);
    }
    loginFailures.delete(key);
    const session = createSession(row.id);
    audit(row.id, 'login', row.username, { success: true }, ip);
    return { ...session, username: row.username };
  }

  function logout(token, ip) {
    const info = sessionInfo(token);
    if (token) db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashToken(token));
    if (info) audit(info.admin_id, 'logout', info.username, {}, ip);
    return { ok: true };
  }

  function dailyGoal() {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'daily_new_limit'").get();
      return Number(JSON.parse(row?.value)) || 20;
    } catch {
      return 20;
    }
  }

  function lessonRow(lessonId) {
    const id = Number(lessonId);
    const row = Number.isInteger(id) ? db.prepare('SELECT * FROM lessons WHERE id = ?').get(id) : null;
    if (!row) throw Object.assign(new Error('lesson_not_found'), { status: 404 });
    return row;
  }

/** P2：按 natural_key（含历史键）查找活行，作为导入 merge 的第一优先级。 */
function findWordByNaturalKey(lesson, lemma, posRaw) {
  const key = wordNaturalKey(lesson, lemma, posRaw);
  const direct = db.prepare('SELECT * FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL').get(key);
  if (direct) return direct;
  const candidates = db.prepare('SELECT * FROM word_senses WHERE former_natural_keys IS NOT NULL AND deleted_at IS NULL').all();
  for (const row of candidates) {
    try {
      if (JSON.parse(row.former_natural_keys || '[]').includes(key)) return row;
    } catch { /* 忽略坏数据 */ }
  }
  return null;
}

/** P2：词条身份变更——旧键记入 former_natural_keys，写新键；冲突时抛错。 */
function retargetNaturalKey(row, { lemma, posRaw } = {}) {
  const nextLemma = lemma !== undefined ? lemma : row.lemma;
  const nextPos = posRaw !== undefined ? posRaw : row.pos_raw;
  const nextKey = wordNaturalKey(row.lesson_id, nextLemma, nextPos);
  const oldKey = row.natural_key || wordNaturalKey(row.lesson_id, row.lemma, row.pos_raw);
  if (nextKey === oldKey) return nextKey;
  const conflict = db.prepare('SELECT id FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL AND id != ?').get(nextKey, row.id);
  if (conflict) throw Object.assign(new Error('natural_key_conflict'), { status: 409 });
  let former = [];
  try { former = JSON.parse(row.former_natural_keys || '[]'); } catch { former = []; }
  if (!former.includes(oldKey)) former.push(oldKey);
  db.prepare('UPDATE word_senses SET natural_key = ?, former_natural_keys = ? WHERE id = ?')
    .run(nextKey, JSON.stringify(former), row.id);
  return nextKey;
}

  function wordRow(wordId) {
    const row = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(wordId);
    if (!row) throw Object.assign(new Error('word_not_found'), { status: 404 });
    return row;
  }

  function conjugationStatusFor(row) {
    if (!String(row.pos_raw || '').startsWith('v.')) return null;
    const verbs = db.prepare("SELECT id, conjugation_status FROM verbs WHERE lemma = ? AND source = 'canonical'").all(row.lemma);
    if (!verbs.length) return 'missing';
    for (const verb of verbs) {
      const forms = db.prepare("SELECT COUNT(*) AS n FROM verb_forms WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'").get(verb.id).n;
      if (Number(forms) >= 6 && (verb.conjugation_status || 'complete') !== 'missing') return 'complete';
    }
    return 'missing';
  }

  function wordResponse(row, lesson = null) {
    const sources = parseFieldSources(row.field_sources);
    const missing = detectMissingFields({ ...row, field_sources: sources });
    return {
      id: row.id,
      lesson_id: row.lesson_id,
      in_lesson_order: row.in_lesson_order,
      lemma: row.lemma,
      raw_french: row.raw_french,
      raw_pos: row.pos_raw,
      pos_raw: row.pos_raw,
      pos_label: row.pos_label,
      sense_zh: row.sense_zh,
      gender: row.gender,
      gender_applicable: row.gender_applicable === null || row.gender_applicable === undefined
        ? null : Boolean(row.gender_applicable),
      invariable: Boolean(row.invariable),
      feminine_same_as_masculine_info: Boolean(row.feminine_same_as_masculine_info),
      feminine_form: row.feminine_form,
      plural_form: row.plural_form,
      article_mode: row.article_mode,
      answer_display: row.answer_display,
      accepted: parseJsonArray(row.accepted_json),
      h_aspire: (row.h_aspire_state || (row.h_aspire ? 'true' : (/^[hH]/.test(String(row.lemma || '')) ? 'unknown' : 'not_applicable'))) === 'true',
      h_aspire_state: row.h_aspire_state || (/^[hH]/.test(String(row.lemma || '')) ? (row.h_aspire ? 'true' : 'unknown') : 'not_applicable'),
      elision: Boolean(row.elision),
      reflexive: Boolean(row.reflexive),
      proper_noun: Boolean(row.proper_noun),
      entry_type: row.entry_type,
      kind: row.kind,
      context_text: row.context_text || '',
      context_zh: row.context_zh || row.context_text || '',
      example_sentence_fr: row.example_sentence_fr || '',
      example_sentence_zh: row.example_sentence_zh || '',
      note: row.note || '',
      grammar_tags: parseJsonArray(row.grammar_tags),
      review_status: row.review_status,
      enrichment_status: row.enrichment_status || 'not_needed',
      field_sources: sources,
      field_status: (() => { try { return JSON.parse(row.field_status || '{}'); } catch { return {}; } })(),
      optional_missing: parseJsonArray(row.optional_missing),
      quality_notes: parseJsonArray(row.quality_notes),
      ai_verification: (() => { try { return JSON.parse(row.ai_verification || 'null'); } catch { return null; } })(),
      draft: Boolean(row.draft),
      hard_errors: hardErrors(row),
      source: sourceLabel(row),
      source_label: row.content_origin || row.source || 'seed',
      deleted_at: row.deleted_at || null,
      archived: Boolean(row.deleted_at || lesson?.archived_at),
      questions_stale: Boolean(row.questions_stale),
      updated_at: row.updated_at || null,
      conjugation_status: conjugationStatusFor(row),
      missing_fields: missing,
      missing_field_labels: missing.map((field) => FIELD_LABELS[field] || field),
      possessive: isPossessiveEntry(row) ? (() => {
        const status = possessiveContextStatus(row);
        return {
          ...possessiveFieldsOf(row),
          context_complete: status.context_complete,
          complete: status.complete,
          form_mismatch: status.form_mismatch,
          missing: status.missing,
          context_missing: status.context_missing,
          expected_form: status.expected_form,
          prompt_context_zh: status.prompt_context_zh,
          matches_lemma: status.expected_form ? normalizeKey(status.expected_form) === normalizeKey(row.lemma) : false,
        };
      })() : null,
    };
  }

  function lastImportForLesson(lessonId) {
    const rows = db.prepare('SELECT * FROM import_batches ORDER BY created_at DESC LIMIT 200').all();
    for (const row of rows) {
      if (String(row.status || '').startsWith('enrichment')) continue;
      const lessons = (() => { try { return JSON.parse(row.lesson_numbers || '[]'); } catch { return []; } })();
      if (lessons.map(Number).includes(Number(lessonId))) return row;
    }
    return null;
  }

  function lessonCounts(lessonId) {
    const lesson = lessonRow(lessonId);
    const id = Number(lessonId);
    const now = nowIso();
    // 合并原先 8 条独立 COUNT 查询为单次条件聚合扫描。
    const agg = db.prepare(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN w.deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN s.introduced_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS introduced,
        COALESCE(SUM(CASE WHEN s.introduced_at IS NOT NULL AND s.stage = 0 THEN 1 ELSE 0 END), 0) AS stage0,
        COALESCE(SUM(CASE WHEN s.stage = 1 THEN 1 ELSE 0 END), 0) AS stage1,
        COALESCE(SUM(CASE WHEN s.stage = 2 THEN 1 ELSE 0 END), 0) AS stage2,
        COALESCE(SUM(CASE WHEN w.deleted_at IS NULL AND s.srs_enabled = 1 AND s.due_at IS NOT NULL AND s.due_at <= ? THEN 1 ELSE 0 END), 0) AS due,
        COALESCE(SUM(CASE WHEN w.deleted_at IS NULL AND w.review_status = 'needs_review' THEN 1 ELSE 0 END), 0) AS needs_review
      FROM word_senses w
      LEFT JOIN user_word_state s ON s.word_id = w.id
      WHERE w.lesson_id = ?
    `).get(now, id);
    const total = Number(agg.total) || 0;
    const active = Number(agg.active) || 0;
    const deleted = total - active;
    const introduced = Number(agg.introduced) || 0;
    const stage0 = Number(agg.stage0) || 0;
    const stage1 = Number(agg.stage1) || 0;
    const stage2 = Number(agg.stage2) || 0;
    const due = Number(agg.due) || 0;
    const needsReview = Number(agg.needs_review) || 0;
    const verbs = db.prepare("SELECT COUNT(*) AS n FROM verbs WHERE lesson = ? AND source = 'canonical'").get(id).n;
    const missingFields = db.prepare('SELECT * FROM word_senses WHERE lesson_id = ? AND deleted_at IS NULL').all(id)
      .filter((row) => detectMissingFields(row).length > 0).length;
    const settings = getSettings(db);
    const currentLesson = Number(settings.current_lesson) || db.prepare('SELECT MAX(id) AS id FROM lessons WHERE unlocked = 1 AND archived_at IS NULL').get()?.id || null;
    const lastImport = lastImportForLesson(id);
    const activeSessions = services.activeSessionsForLesson?.(id) || { word_sessions: 0, verb_sessions: 0, total: 0 };
    return {
      lesson: {
        id: lesson.id, title: lesson.title, theme: lesson.theme,
        unlocked: Boolean(lesson.unlocked), archived: Boolean(lesson.archived_at),
        archived_at: lesson.archived_at || null,
        learning_locked: Boolean(lesson.learning_locked_at),
        learning_locked_at: lesson.learning_locked_at || null,
        learning_lock_reason: lesson.learning_lock_reason || null,
        learning_locked_by: lesson.learning_locked_by || null,
        learning_lock_updated_at: lesson.learning_lock_updated_at || null,
        learning_lock_updated_by: lesson.learning_lock_updated_by || null,
      },
      total,
      active,
      deleted,
      introduced,
      stage0,
      stage1,
      stage2,
      due,
      verbs,
      needs_review: needsReview,
      missing_fields: missingFields,
      active_sessions: activeSessions,
      last_import_at: lastImport?.created_at || null,
      last_import: lastImport ? {
        id: lastImport.id, file_name: lastImport.file_name, created_at: lastImport.created_at,
      } : null,
      is_current: currentLesson === id && !lesson.archived_at,
    };
  }

  function lessonDeleteImpact(lessonId) {
    return lessonCounts(lessonId);
  }

  /** x-v8：上锁影响预览（词条数、今日到期、阶段分布、关联动词、进行中会话）。 */
  function lessonLockImpact(lessonId) {
    const counts = lessonCounts(lessonId);
    return {
      ...counts,
      impact: {
        words: counts.active,
        due_today: counts.due,
        stage_distribution: { 0: counts.stage0, 1: counts.stage1, 2: counts.stage2 },
        related_verbs: counts.verbs,
        active_sessions: counts.active_sessions,
        introduced: counts.introduced,
      },
      warning: '上锁后该课暂停进入新词、复习和变位排题；今日复习会减少。已学知识仍可作为活动阅读/介词填空的已知词汇。',
      confirm_required: true,
    };
  }

  function lockLessonLearning(lessonId, { reason = '', actor = null } = {}, { adminId, ip } = {}) {
    const lesson = lessonRow(lessonId);
    if (lesson.archived_at) throw Object.assign(new Error('lesson_archived'), { status: 400 });
    const impact = lessonCounts(lessonId);
    const result = services.lockLessonLearning(lessonId, { reason, actor, requestId: null });
    audit(adminId, 'lesson.learning.lock', String(lessonId), {
      title: lesson.title,
      reason: reason || null,
      impact: {
        words: impact.active, due: impact.due,
        stage_distribution: { 0: impact.stage0, 1: impact.stage1, 2: impact.stage2 },
        verbs: impact.verbs, active_sessions: impact.active_sessions,
      },
    }, ip);
    return { ...result, impact, lock_impact: lessonLockImpact(lessonId) };
  }

  function unlockLessonLearning(lessonId, { actor = null } = {}, { adminId, ip } = {}) {
    const lesson = lessonRow(lessonId);
    const result = services.unlockLessonLearning(lessonId, { actor, requestId: null });
    audit(adminId, 'lesson.learning.unlock', String(lessonId), {
      title: lesson.title, already_unlocked: Boolean(result.already_unlocked),
    }, ip);
    return { ...result, lock_impact: lessonLockImpact(lessonId) };
  }

  function activityQuality(activityId = 'prepositions') {
    return services.activityQuality ? services.activityQuality(activityId) : null;
  }

  function missingFieldsSql(alias = 'w') {
    return `(
      (${alias}.entry_type = 'word' AND ${alias}.pos_raw LIKE 'n.%' AND ${alias}.gender IS NULL AND COALESCE(${alias}.article_mode, '') <> 'epicene')
      OR (${alias}.entry_type = 'word' AND ${alias}.pos_raw LIKE 'adj.%' AND ${alias}.pos_raw <> 'adj.inv.' AND ${alias}.feminine_form IS NULL)
      OR (${alias}.lemma LIKE 'h%' AND COALESCE(${alias}.field_sources, '') NOT LIKE '%"h_aspire"%')
      OR (${alias}.pos_raw LIKE 'adj.poss.%' AND (
        ${alias}.possessive_person IS NULL OR ${alias}.possessor_number IS NULL OR ${alias}.possessed_number IS NULL
        OR (${alias}.possessor_number = 'sg' AND ${alias}.possessed_number = 'sg' AND ${alias}.possessed_gender IS NULL)
        OR (${alias}.possessor_number = 'sg' AND ${alias}.possessed_number = 'sg' AND ${alias}.possessed_gender = 'f'
            AND ${alias}.starts_with_vowel_or_mute_h IS NULL)
      ))
    )`;
  }

  function missingContextSql(alias = 'w') {
    return `(${alias}.pos_raw LIKE 'adj.poss.%' AND (
      ${alias}.possessive_person IS NULL OR ${alias}.possessor_number IS NULL OR ${alias}.possessed_number IS NULL
      OR (${alias}.possessor_number = 'sg' AND ${alias}.possessed_number = 'sg' AND ${alias}.possessed_gender IS NULL)
      OR (${alias}.possessor_number = 'sg' AND ${alias}.possessed_number = 'sg' AND ${alias}.possessed_gender = 'f'
          AND ${alias}.starts_with_vowel_or_mute_h IS NULL)
    ))`;
  }

  function listLessonWords(lessonId, query = {}) {
    const lesson = lessonRow(lessonId);
    const id = Number(lessonId);
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(200, Math.max(5, Number(query.page_size) || 20));
    const onlyArchived = String(query.archived || '') === '1';
    const includeArchived = onlyArchived || String(query.include_archived || '') === '1' || Boolean(lesson.archived_at);
    const conditions = ['w.lesson_id = ?'];
    const params = [id];

    if (onlyArchived) conditions.push('w.deleted_at IS NOT NULL');
    else if (!includeArchived) conditions.push('w.deleted_at IS NULL');

    const q = String(query.q || '').trim();
    if (q) {
      conditions.push('(w.lemma LIKE ? OR w.sense_zh LIKE ? OR CAST(w.in_lesson_order AS TEXT) = ?)');
      params.push(`%${q}%`, `%${q}%`, q);
    }

    const pos = String(query.pos || '').trim();
    if (pos) {
      conditions.push('w.pos_raw LIKE ?');
      params.push(`${posSqlPrefix(pos)}%`);
    }

    const gender = String(query.gender || '').trim();
    if (gender === 'none') conditions.push('w.gender IS NULL');
    else if (gender === 'm' || gender === 'f') {
      conditions.push('w.gender = ?');
      params.push(gender);
    }

    const review = String(query.review_status || '').trim();
    if (review === 'ready' || review === 'complete') conditions.push("w.review_status IN ('ready','active')");
    else if (review === 'needs_review') conditions.push("w.review_status = 'needs_review'");
    else if (review === 'optional' || review === 'optional_missing') conditions.push("COALESCE(w.optional_missing, '[]') <> '[]'");
    else if (review === 'missing_context') conditions.push(missingContextSql('w'));
    else if (review === 'missing_conjugation') {
      conditions.push(`(w.pos_raw LIKE 'v.%' AND NOT EXISTS (
        SELECT 1 FROM verbs v
        WHERE v.lemma = w.lemma AND v.source = 'canonical'
          AND (SELECT COUNT(*) FROM verb_forms f WHERE f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent') >= 6
      ))`);
    } else if (review === 'missing_fields') conditions.push(missingFieldsSql('w'));

    const source = String(query.source || '').trim();
    if (source === 'seed') conditions.push("(w.content_origin IN ('seed_json','legacy_preseeded') OR w.content_origin IS NULL)");
    else if (source === 'admin') conditions.push("w.content_origin IN ('admin_import','manual')");
    else if (source === 'ai') conditions.push("COALESCE(w.field_sources, '') LIKE '%\"ai_accepted\"%'");

    if (String(query.missing || '') === '1') conditions.push(missingFieldsSql('w'));

    const where = conditions.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS n FROM word_senses w WHERE ${where}`).get(...params).n;
    const rows = db.prepare(`
      SELECT w.* FROM word_senses w
      WHERE ${where}
      ORDER BY w.in_lesson_order, w.id
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize);
    return {
      lesson: {
        id: lesson.id, title: lesson.title, theme: lesson.theme,
        unlocked: Boolean(lesson.unlocked), archived: Boolean(lesson.archived_at),
        archived_at: lesson.archived_at || null,
      },
      counts: lessonCounts(id),
      page,
      page_size: pageSize,
      total,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      words: rows.map((row) => wordResponse(row, lesson)),
    };
  }

  function createWord(lessonId, body = {}, { adminId, ip } = {}) {
    const lesson = lessonRow(lessonId);
    if (lesson.archived_at) throw Object.assign(new Error('lesson_archived'), { status: 400 });
    const lemma = String(body.lemma || '').trim();
    const sense = String(body.sense_zh || '').trim();
    if (!lemma) throw Object.assign(new Error('lemma_required'), { status: 400 });
    if (!sense) throw Object.assign(new Error('sense_zh_required'), { status: 400 });
    const posRaw = String(body.pos_raw || '').trim();
    const pos = posInfo(posRaw);
    const maxOrder = db.prepare('SELECT MAX(in_lesson_order) AS n FROM word_senses WHERE lesson_id = ?').get(Number(lessonId))?.n || 0;
    const order = body.in_lesson_order === undefined || body.in_lesson_order === ''
      ? maxOrder + 1
      : Number(body.in_lesson_order);
    if (!Number.isInteger(order) || order <= 0) throw Object.assign(new Error('invalid_in_lesson_order'), { status: 400 });
    const duplicate = db.prepare('SELECT id FROM word_senses WHERE lesson_id = ? AND in_lesson_order = ?').get(Number(lessonId), order);
    if (duplicate) throw Object.assign(new Error('duplicate_lesson_order'), { status: 409 });
    // P2：同课同词形词性只允许一条活行。
    const naturalKeyDup = db.prepare('SELECT id FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL')
      .get(wordNaturalKey(lessonId, lemma, posRaw));
    if (naturalKeyDup) throw Object.assign(new Error('duplicate_word'), { status: 409 });

    let entryType = String(body.entry_type || '').trim();
    if (!entryType) {
      if (body.kind === 'sentence' || /[.!?]$/.test(lemma)) entryType = 'sentence';
      else if (body.proper_noun) entryType = 'proper_noun';
      else if (!posRaw || pos.family === 'phrase') entryType = 'phrase';
      else entryType = 'word';
    }
    if (!ENTRY_TYPES.has(entryType)) throw Object.assign(new Error('invalid_entry_type'), { status: 400 });
    const kind = entryType === 'sentence' ? 'sentence' : entryType === 'word' ? 'word' : 'phrase';
    const proper = entryType === 'proper_noun';
    const phrase = entryType === 'phrase' || proper;

    let gender = body.gender !== undefined ? (body.gender === '' ? null : body.gender) : pos.gender;
    if (!GENDERS.has(gender)) throw Object.assign(new Error('invalid_gender'), { status: 400 });
    const feminine = body.feminine_form !== undefined ? (String(body.feminine_form || '').trim() || null) : null;
    const plural = body.plural_form !== undefined ? (String(body.plural_form || '').trim() || null) : (pos.pluralOnly ? lemma : null);
    const hAspireState = !/^[hH]/.test(lemma) ? 'not_applicable'
      : (['true', 'false', 'unknown'].includes(String(body.h_aspire_state || '')) ? String(body.h_aspire_state)
        : (body.h_aspire === undefined ? 'unknown' : (body.h_aspire ? 'true' : 'false')));
    const normalizedHState = /^[hH]/.test(lemma) && hAspireState === 'not_applicable' ? 'unknown' : hAspireState;
    const hAspire = normalizedHState === 'true';
    const elision = body.elision === undefined ? startsVowelText(lemma) : Boolean(body.elision);
    const reflexive = body.reflexive === undefined ? Boolean(pos.reflexive) : Boolean(body.reflexive);
    const language = pos.family === 'noun' && IMPORT_LANGUAGE_NOUNS.has(lemma);
    const elide = startsVowelText(lemma) && !(hAspire && /^[hH]/.test(lemma));

    let articleMode = body.article_mode !== undefined ? (body.article_mode || null) : null;
    if (!ARTICLE_MODES.has(articleMode)) throw Object.assign(new Error('invalid_article_mode'), { status: 400 });
    if (articleMode === null && pos.family === 'noun') {
      if (pos.pluralOnly) articleMode = 'les';
      else if (gender === 'epicene' || gender === 'both') articleMode = 'epicene';
      else if (gender === 'm' && feminine && feminine !== lemma) articleMode = 'pair';
      else if (language) articleMode = 'def';
      else if (gender && elide) articleMode = 'indef';
      else if (gender) articleMode = 'def';
    }
    if (articleMode === null && pos.family !== 'noun') articleMode = 'none';

    const contextText = String(body.context_zh || body.context_text || '').trim() || null;
    if (contextText && isFrenchText(contextText)) {
      const check = content.checkFrench(contextText, content.buildLexicon({ maxLesson: Number(lessonId) }));
      if (!check.ok) throw Object.assign(new Error(`context_out_of_scope:${check.unknown.join('|')}`), { status: 400 });
    }
    const grammarTags = Array.isArray(body.grammar_tags) ? body.grammar_tags : parseJsonArray(body.grammar_tags);

    const entry = {
      kind, lemma, pos_raw: posRaw, pos_label: body.pos_label || pos.label || posRaw,
      sense_zh: sense, gender, feminine_form: feminine, plural_form: plural,
      article_mode: articleMode, h_aspire: hAspire, h_aspire_state: normalizedHState, elision, reflexive, language,
      invariable: Boolean(body.invariable),
      grammar_tags: grammarTags, context_text: contextText, context_zh: contextText,
      content_origin: 'manual', draft: 0,
      example_sentence_fr: String(body.example_sentence_fr || '').trim() || null,
      example_sentence_zh: String(body.example_sentence_zh || '').trim() || null,
      possessive_person: body.possessive_person ?? null,
      possessor_number: body.possessor_number ?? null,
      possessed_gender: body.possessed_gender ?? null,
      possessed_number: body.possessed_number ?? null,
      starts_with_vowel_or_mute_h: body.starts_with_vowel_or_mute_h === undefined || body.starts_with_vowel_or_mute_h === null
        ? null : (body.starts_with_vowel_or_mute_h ? 1 : 0),
      possessive_form: body.possessive_form ?? null,
      prompt_noun: body.prompt_noun ?? null,
    };
    if (String(posRaw || '').startsWith('adj.') && feminine && feminine === lemma) {
      entry.invariable = true;
    }
    const feminineError = validateFeminineForEntry(entry);
    if (feminineError) throw Object.assign(new Error(feminineError), { status: 400 });
    if (isPossessiveEntry(entry)) {
      const issue = possessiveFormIssue({ ...entry, starts_with_vowel_or_mute_h: entry.starts_with_vowel_or_mute_h === null ? null : Boolean(entry.starts_with_vowel_or_mute_h) });
      if (issue) throw Object.assign(new Error(issue), { status: 400 });
    }
    const answer = buildWordAnswer(entry);
    const reviewStatus = hardErrors({ ...entry, answer_display: answer.answer_display }).length
      ? 'needs_review'
      : (REVIEW_STATUSES.has(body.review_status) ? body.review_status : 'active');
    const preliminarySources = fieldSourcesFor({ ...entry, answer_display: answer.answer_display }, 'admin');
    if (body.h_aspire !== undefined || ['true', 'false'].includes(hAspireState) && body.h_aspire_state !== undefined) preliminarySources.h_aspire = 'admin';
    if (body.elision !== undefined) preliminarySources.elision = 'admin';
    if (contextText) {
      preliminarySources.context_text = 'admin';
      preliminarySources.context_zh = 'admin';
    }
    const sources = preliminarySources;
    const v7 = v7FieldsFor({ ...entry, answer_display: answer.answer_display }, { sources, reviewStatus });
    const enrichmentStatus = enrichmentStatusFor({
      ...entry, answer_display: answer.answer_display, review_status: reviewStatus,
      field_sources: JSON.stringify(sources), gender: v7.gender,
      field_status: JSON.stringify(v7.status),
    });
    const id = `man-l${lessonId}-${order}-${crypto.randomUUID().slice(0, 8)}`;
    const acceptedVariants = isNounAnswerEntry({ ...entry, answer_display: answer.answer_display })
      ? nounAcceptedAnswers({ ...entry, answer_display: answer.answer_display })
      : [];
    const now = nowIso();
    const contentStatus = kind === 'word' ? 'partial' : 'ready';
    db.prepare(`
      INSERT INTO word_senses (
        id, lesson_id, lemma, kind, pos_raw, pos_label, sense_zh, gender, feminine_form, plural_form,
        article_mode, answer_display, accepted_json, h_aspire, elision, reflexive, proper, phrase,
        audio_url, grammar_tags, note, expose_json, content_status, source,
        in_lesson_order, raw_french, entry_type, proper_noun, import_batch_id, review_status, content_origin,
        accepted_article_variants, possessive_person, possessor_number, possessed_gender, possessed_number,
        starts_with_vowel_or_mute_h, possessive_form, prompt_noun, field_sources, enrichment_status,
        context_text, updated_at, natural_key
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        NULL, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `).run(
      id, Number(lessonId), lemma, kind, posRaw, entry.pos_label, sense, gender, feminine, plural,
      articleMode, answer.answer_display, JSON.stringify(answer.accepted), hAspire ? 1 : 0, elision ? 1 : 0,
      reflexive ? 1 : 0, proper ? 1 : 0, phrase ? 1 : 0, body.audio_url || null,
      JSON.stringify(grammarTags), body.note || '', JSON.stringify(Array.isArray(body.expose) ? body.expose : []),
      contentStatus, 'canonical', order, lemma, entryType, proper ? 1 : 0, reviewStatus,
      acceptedVariants.length ? JSON.stringify(acceptedVariants) : null,
      entry.possessive_person, entry.possessor_number, entry.possessed_gender, entry.possessed_number,
      entry.starts_with_vowel_or_mute_h, entry.possessive_form, entry.prompt_noun,
      JSON.stringify(sources), enrichmentStatus, contextText, now,
      wordNaturalKey(lessonId, lemma, posRaw),
    );
    db.prepare(`
      UPDATE word_senses SET
        gender = ?, invariable = ?, feminine_same_as_masculine_info = ?,
        gender_applicable = ?, field_status = ?, context_zh = ?, h_aspire_state = ?,
        optional_missing = ?, quality_notes = ?, example_sentence_fr = ?, example_sentence_zh = ?, updated_at = ?
      WHERE id = ?
    `).run(
      v7.gender, v7.invariable, v7.sameFormInfo,
      v7.cap.applicable === null ? null : (v7.cap.applicable ? 1 : 0),
      JSON.stringify(v7.status), v7.contextZh, normalizedHState,
      JSON.stringify(v7.optional), JSON.stringify(v7.qualityNotes),
      entry.example_sentence_fr, entry.example_sentence_zh, now, id,
    );
    db.prepare('DELETE FROM word_forms WHERE word_id = ?').run(id);
    const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');
    insertForm.run(id, lemma, 'lemma');
    if (feminine) insertForm.run(id, feminine, 'feminine');
    if (plural) insertForm.run(id, plural, 'plural');
    for (const acceptedValue of answer.accepted || []) insertForm.run(id, acceptedValue, 'answer');
    if (String(posRaw || '').startsWith('v.') && kind === 'word') {
      const existingVerb = db.prepare('SELECT id FROM verbs WHERE lemma = ? LIMIT 1').get(lemma);
      if (!existingVerb) {
        db.prepare(`
          INSERT INTO verbs (id, lemma, lesson, verb_group, is_common, reflexive, supplementary, h_aspire, h_muet, note, source, conjugation_status)
          VALUES (?, ?, ?, NULL, 0, ?, 0, ?, 0, '', 'canonical', 'missing')
        `).run(`man-v-${crypto.randomUUID().slice(0, 12)}`, lemma, Number(lessonId), reflexive ? 1 : 0, hAspire ? 1 : 0);
      }
    }
    hydrateContentFromDb(content, db);
    audit(adminId, 'word.create', id, { lesson_id: Number(lessonId), order, lemma, review_status: reviewStatus }, ip);
    logger?.info('admin.word.update', {
      module: 'admin', message: '新增词条',
      data: { word_id: id, lesson_id: Number(lessonId), action: 'create', review_status: reviewStatus },
    });
    return wordResponse(wordRow(id), lesson);
  }

  function exportLessonWords(lessonId, { format = 'csv', includeArchived = false } = {}) {
    const lesson = lessonRow(lessonId);
    const rows = db.prepare(`
      SELECT * FROM word_senses
      WHERE lesson_id = ? ${includeArchived || lesson.archived_at ? '' : 'AND deleted_at IS NULL'}
      ORDER BY in_lesson_order, id
    `).all(Number(lessonId));
    if (format === 'json') {
      return {
        filename: `lesson-${lesson.id}-words.json`,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          lesson: { id: lesson.id, title: lesson.title, theme: lesson.theme },
          words: rows.map((row) => wordResponse(row, lesson)),
        }, null, 2),
      };
    }
    const lines = ['课次,课内序号,法语,词性,中文'];
    for (const row of rows) {
      lines.push([
        lesson.id,
        row.in_lesson_order,
        row.raw_french || row.lemma,
        row.pos_raw || '',
        row.sense_zh || '',
      ].map(escapeCsv).join(','));
    }
    return {
      filename: `lesson-${lesson.id}-words.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: `\uFEFF${lines.join('\r\n')}\r\n`,
    };
  }

  function archiveLesson(lessonId, { confirmLesson, keepHistory = true } = {}, { adminId, ip } = {}) {
    const lesson = lessonRow(lessonId);
    if (lesson.archived_at) {
      return { ok: true, already_archived: true, impact: lessonCounts(lessonId) };
    }
    const confirm = String(confirmLesson ?? '').trim();
    if (confirm !== String(lesson.id) && confirm !== String(lesson.title)) {
      throw Object.assign(new Error('confirm_mismatch'), { status: 400 });
    }
    const impact = lessonCounts(lessonId);
    const at = nowIso();
    withTransaction(db, () => {
      db.prepare('UPDATE lessons SET archived_at = ? WHERE id = ?').run(at, Number(lessonId));
      db.prepare('UPDATE word_senses SET deleted_at = ?, updated_at = ? WHERE lesson_id = ? AND deleted_at IS NULL').run(at, at, Number(lessonId));
    });
    hydrateContentFromDb(content, db);
    audit(adminId, 'lesson.words.delete', String(lessonId), {
      archived_at: at, words: impact.active, introduced: impact.introduced,
      keep_history: Boolean(keepHistory), history_kept: true,
    }, ip);
    logger?.info('admin.lesson.words.delete', {
      module: 'admin', message: '归档课次词库',
      data: { lesson_id: Number(lessonId), words: impact.active, introduced: impact.introduced, is_current: impact.is_current },
    });
    return { ok: true, archived_at: at, history_kept: true, impact };
  }

  function restoreLesson(lessonId, { adminId, ip } = {}) {
    const lesson = lessonRow(lessonId);
    if (!lesson.archived_at) return { ok: true, already_active: true, impact: lessonCounts(lessonId) };
    const archivedAt = lesson.archived_at;
    let restored = 0;
    withTransaction(db, () => {
      const result = db.prepare('UPDATE word_senses SET deleted_at = NULL, updated_at = ? WHERE lesson_id = ? AND deleted_at = ?')
        .run(nowIso(), Number(lessonId), archivedAt);
      restored = Number(result.changes) || 0;
      db.prepare('UPDATE lessons SET archived_at = NULL WHERE id = ?').run(Number(lessonId));
    });
    hydrateContentFromDb(content, db);
    audit(adminId, 'lesson.words.restore', String(lessonId), { archived_at: archivedAt, restored }, ip);
    logger?.info('admin.lesson.words.restore', {
      module: 'admin', message: '恢复课次词库',
      data: { lesson_id: Number(lessonId), restored },
    });
    return { ok: true, restored, impact: lessonCounts(lessonId) };
  }

  function archiveWord(wordId, { adminId, ip } = {}) {
    const row = wordRow(wordId);
    if (row.deleted_at) return { ok: true, already_archived: true, word: wordResponse(row) };
    const at = nowIso();
    db.prepare('UPDATE word_senses SET deleted_at = ?, updated_at = ? WHERE id = ?').run(at, at, wordId);
    hydrateContentFromDb(content, db);
    audit(adminId, 'word.delete', wordId, { lesson_id: row.lesson_id, deleted_at: at }, ip);
    logger?.info('admin.word.update', {
      module: 'admin', message: '软删除词条', data: { word_id: wordId, action: 'archive' },
    });
    return { ok: true, deleted_at: at, word: wordResponse(wordRow(wordId)) };
  }

  function restoreWord(wordId, { adminId, ip } = {}) {
    const row = wordRow(wordId);
    const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(row.lesson_id);
    if (lesson?.archived_at) throw Object.assign(new Error('lesson_archived'), { status: 400 });
    if (!row.deleted_at) return { ok: true, already_active: true, word: wordResponse(row, lesson) };
    db.prepare('UPDATE word_senses SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), wordId);
    hydrateContentFromDb(content, db);
    audit(adminId, 'word.restore', wordId, { lesson_id: row.lesson_id }, ip);
    logger?.info('admin.word.update', {
      module: 'admin', message: '恢复词条', data: { word_id: wordId, action: 'restore' },
    });
    return { ok: true, word: wordResponse(wordRow(wordId), lesson) };
  }

  function batchWords({ action, ids } = {}, { adminId, ip } = {}) {
    if (!['archive', 'restore'].includes(action)) throw Object.assign(new Error('invalid_batch_action'), { status: 400 });
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
    if (!list.length) throw Object.assign(new Error('empty_ids'), { status: 400 });
    if (list.length > 500) throw Object.assign(new Error('too_many_ids'), { status: 400 });
    const at = nowIso();
    let changed = 0;
    const skipped = [];
    withTransaction(db, () => {
      for (const id of list) {
        const row = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(id);
        if (!row) { skipped.push({ id, reason: 'not_found' }); continue; }
        const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(row.lesson_id);
        if (action === 'restore' && lesson?.archived_at) { skipped.push({ id, reason: 'lesson_archived' }); continue; }
        if (action === 'archive') {
          if (row.deleted_at) continue;
          db.prepare('UPDATE word_senses SET deleted_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
        } else {
          if (!row.deleted_at) continue;
          db.prepare('UPDATE word_senses SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(at, id);
        }
        changed += 1;
      }
    });
    hydrateContentFromDb(content, db);
    audit(adminId, `words.batch.${action}`, 'batch', { ids: list, changed, skipped }, ip);
    logger?.info('admin.word.update', {
      module: 'admin', message: '批量词条操作', data: { action, changed, skipped: skipped.length },
    });
    return { ok: true, action, changed, skipped };
  }

  function stats() {
    statsCache.computes += 1;
    const date = localDate(new Date(), timeZone);
    const now = nowIso();
    const sevenDaysLater = new Date(Date.now() + 7 * 86400000).toISOString();
    const states = getAllStates(db);
    const progress = recomputeUserProgress(db, { date, goal: dailyGoal() });
    // P13：将原先 8 条独立 user_word_state COUNT 查询合并为单次聚合扫描。
    const totalsRow = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN introduced_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS learned,
        COALESCE(SUM(CASE WHEN sentence_ready = 1 THEN 1 ELSE 0 END), 0) AS mastered,
        COALESCE(SUM(CASE WHEN introduced_at IS NOT NULL AND stage = 0 THEN 1 ELSE 0 END), 0) AS stage0,
        COALESCE(SUM(CASE WHEN stage = 1 THEN 1 ELSE 0 END), 0) AS stage1,
        COALESCE(SUM(CASE WHEN stage = 2 THEN 1 ELSE 0 END), 0) AS stage2,
        COALESCE(SUM(CASE WHEN due_at IS NOT NULL AND due_at <= ? AND srs_enabled = 1 THEN 1 ELSE 0 END), 0) AS due,
        COALESCE(SUM(CASE WHEN due_at IS NOT NULL AND due_at < ? AND srs_enabled = 1 THEN 1 ELSE 0 END), 0) AS overdue,
        COALESCE(SUM(CASE WHEN due_at IS NOT NULL AND srs_enabled = 1 AND due_at BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS due7
      FROM user_word_state
    `).get(now, now, now, sevenDaysLater);
    const totals = {
      learned: Number(totalsRow.learned) || 0,
      mastered: Number(totalsRow.mastered) || 0,
      stage0: Number(totalsRow.stage0) || 0,
      stage1: Number(totalsRow.stage1) || 0,
      stage2: Number(totalsRow.stage2) || 0,
      due: Number(totalsRow.due) || 0,
      overdue: Number(totalsRow.overdue) || 0,
      due7: Number(totalsRow.due7) || 0,
    };

    // P13：消除原先每课调一次 lessonCounts（9×11 条查询）的 N+1，改为单次 GROUP BY 聚合 + 一次导入历史扫描。
    const byLessonRows = db.prepare(`
      SELECT
        w.lesson_id,
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN w.deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN s.introduced_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS introduced,
        COALESCE(SUM(CASE WHEN s.stage = 1 THEN 1 ELSE 0 END), 0) AS stage1,
        COALESCE(SUM(CASE WHEN s.stage = 2 THEN 1 ELSE 0 END), 0) AS stage2,
        COALESCE(SUM(CASE WHEN w.deleted_at IS NULL AND w.review_status = 'needs_review' THEN 1 ELSE 0 END), 0) AS needs_review
      FROM word_senses w
      LEFT JOIN user_word_state s ON s.word_id = w.id
      GROUP BY w.lesson_id
    `).all();
    const countsByLesson = new Map(byLessonRows.map((r) => [Number(r.lesson_id), r]));

    const recentBatches = db.prepare("SELECT * FROM import_batches WHERE status NOT LIKE 'enrichment%' ORDER BY created_at DESC LIMIT 200").all();
    const lastImport = recentBatches[0] || null;
    const lastImportAtByLesson = new Map();
    for (const batch of recentBatches) {
      for (const lid of safeJsonArray(batch.lesson_numbers).map(Number)) {
        if (!lastImportAtByLesson.has(lid)) lastImportAtByLesson.set(lid, batch.created_at);
      }
    }

    const lessonRows = db.prepare('SELECT * FROM lessons ORDER BY id').all();
    const settings = getSettings(db);
    const maxUnlocked = lessonRows
      .filter((l) => l.unlocked && !l.archived_at)
      .reduce((max, l) => Math.max(max, Number(l.id)), 0) || null;
    const currentLessonId = Number(settings.current_lesson) || maxUnlocked;

    const lessons = lessonRows.map((lesson) => {
      const lid = Number(lesson.id);
      const agg = countsByLesson.get(lid);
      const total = Number(agg?.total) || 0;
      const active = Number(agg?.active) || 0;
      const introduced = Number(agg?.introduced) || 0;
      const words = content.lessonWords(lid);
      const ready = words.filter((w) => states.get(w.id)?.sentence_ready).length;
      const today = words.filter((w) => states.get(w.id)?.introduced_on === date).length;
      const activeSessions = services.activeSessionsForLesson?.(lid) || { word_sessions: 0, verb_sessions: 0, total: 0 };
      return {
        id: lesson.id, title: lesson.title, theme: lesson.theme,
        grammar_tags: safeJsonArray(lesson.grammar_tags),
        unlocked: Boolean(lesson.unlocked),
        archived: Boolean(lesson.archived_at),
        archived_at: lesson.archived_at || null,
        learning_locked: Boolean(lesson.learning_locked_at),
        learning_locked_at: lesson.learning_locked_at || null,
        learning_lock_reason: lesson.learning_lock_reason || null,
        learning_locked_by: lesson.learning_locked_by || null,
        learning_lock_updated_at: lesson.learning_lock_updated_at || null,
        learning_lock_updated_by: lesson.learning_lock_updated_by || null,
        active_sessions: activeSessions,
        total: active,
        deleted: total - active,
        introduced,
        stage1: Number(agg?.stage1) || 0,
        stage2: Number(agg?.stage2) || 0,
        sentence_ready: ready,
        today,
        needs_review: Number(agg?.needs_review) || 0,
        last_import_at: lastImportAtByLesson.get(lid) || null,
        is_current: currentLessonId === lid && !lesson.archived_at,
        progress: active ? Math.round((introduced / active) * 100) : 0,
      };
    });
    const activity = services.activityConfig();
    const readyRows = db.prepare(`
      SELECT i.answer FROM activity_items i
      LEFT JOIN activity_seen s ON s.user_id = 'local' AND s.item_hash = i.hash
      WHERE i.activity_id = 'prepositions' AND i.validation_status = 'validated'
        AND i.in_pool = 1 AND s.item_hash IS NULL
    `).all();
    const prepList = activity.prepositions || [];
    const bufferDistribution = Object.fromEntries(prepList.map((item) => [item.key, 0]));
    for (const row of readyRows) {
      const prep = prepList.find((item) => (item.surface_forms || []).includes(row.answer));
      if (prep) bufferDistribution[prep.key] += 1;
    }
    const lastBatchRow = db.prepare("SELECT * FROM activity_batches WHERE activity_id = 'prepositions' ORDER BY created_at DESC LIMIT 1").get();
    if (lastBatchRow) {
      try {
        activity.last_batch = {
          batch_id: lastBatchRow.id,
          target: JSON.parse(lastBatchRow.target_json || '{}'),
          actual: JSON.parse(lastBatchRow.actual_json || '{}'),
          rejected: lastBatchRow.rejected,
          quality: JSON.parse(lastBatchRow.quality_json || '{}'),
          at: lastBatchRow.created_at,
        };
      } catch { /* ignore */ }
    }
    const attempts = db.prepare('SELECT correct, error_type FROM activity_attempts WHERE local_date = ?').all(date);
    const activityCorrect = attempts.length ? Math.round((attempts.filter((a) => a.correct).length / attempts.length) * 100) : 0;
    const llm = services.llmInfo();
    // x-v8：新词/旧词/L3 实际比例（最近 20 次单词会话）。
    const planRows = db.prepare("SELECT * FROM session_plans WHERE section = 'words' ORDER BY id DESC LIMIT 20").all();
    const planTotals = planRows.reduce((acc, row) => ({
      total: acc.total + (row.total || 0),
      new_count: acc.new_count + (row.new_count || 0),
      old_count: acc.old_count + (row.due_count || 0) + (row.practice_count || 0),
      l3_count: acc.l3_count + (row.l3_count || 0),
      l2_count: acc.l2_count + (row.l2_count || 0),
      l1_count: acc.l1_count + (row.l1_count || 0),
    }), { total: 0, new_count: 0, old_count: 0, l3_count: 0, l2_count: 0, l1_count: 0 });
    const pct = (value) => (planTotals.total ? Math.round((value / planTotals.total) * 100) : 0);
    // P3：题型回退（实际层级 ≠ 计划层级）计数——计划比例与实际比例的差值来源。
    const fallbackCount = planRows.reduce((sum, row) => {
      try { return sum + (Number(JSON.parse(row.meta_json || '{}').fallback_count) || 0); }
      catch { return sum; }
    }, 0);
    // 实际作答比例：按这些会话的答题记录统计（用户可能提前结束会话）。
    let actualPlan = null;
    const planSessionIds = planRows.map((row) => row.session_id).filter(Boolean);
    if (planSessionIds.length) {
      try {
        const placeholders = planSessionIds.map(() => '?').join(', ');
        const row = db.prepare(`
          SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN is_new = 1 THEN 1 ELSE 0 END), 0) AS new_count,
            COALESCE(SUM(CASE WHEN layer = 3 THEN 1 ELSE 0 END), 0) AS l3_count,
            COALESCE(SUM(CASE WHEN layer = 2 THEN 1 ELSE 0 END), 0) AS l2_count,
            COALESCE(SUM(CASE WHEN layer = 1 THEN 1 ELSE 0 END), 0) AS l1_count
          FROM question_attempts
          WHERE session_id IN (${placeholders}) AND word_id NOT LIKE 'verb:%'
        `).get(...planSessionIds);
        const total = Number(row.total) || 0;
        const newCount = Number(row.new_count) || 0;
        const l3Count = Number(row.l3_count) || 0;
        const actPct = (value) => (total ? Math.round((value / total) * 100) : 0);
        actualPlan = {
          total, new_count: newCount, old_count: total - newCount,
          l3_count: l3Count, l2_count: Number(row.l2_count) || 0, l1_count: Number(row.l1_count) || 0,
          new_pct: actPct(newCount), old_pct: actPct(total - newCount), l3_pct: actPct(l3Count),
        };
      } catch { actualPlan = null; }
    }
    const wordPlan = {
      sessions: planRows.length,
      ...planTotals,
      new_pct: pct(planTotals.new_count),
      old_pct: pct(planTotals.old_count),
      l3_pct: pct(planTotals.l3_count),
      fallback_count: fallbackCount,
      actual: actualPlan,
      target: {
        new_quota: planRows[0]?.new_quota ?? null,
        l3_quota: planRows[0]?.l3_quota ?? null,
        new_max: 4,
        new_ratio: 0.2,
        l3_ratio: 0.15,
      },
    };
    // x-v8：L3 内容缺口（LLM 不可用时按句库统计）。
    const l3ReadyRows = db.prepare(`
      SELECT w.id FROM word_senses w
      JOIN user_word_state s ON s.word_id = w.id
      JOIN lessons l ON l.id = w.lesson_id
      WHERE s.sentence_ready = 1 AND w.deleted_at IS NULL
        AND l.archived_at IS NULL AND l.learning_locked_at IS NULL AND l.unlocked = 1
    `).all();
    let l3Gap = 0;
    if (!llm.available) {
      for (const row of l3ReadyRows) {
        const bank = content.bankByWord.get(row.id);
        if (!bank || (!bank.context_fill.length && !bank.translate.length)) l3Gap += 1;
      }
    }
    const contentGap = { l3_ready: l3ReadyRows.length, l3_gap: l3Gap, llm_available: Boolean(llm.available) };
    const quality = services.activityQuality ? services.activityQuality() : null;
    const activityQuality = quality ? {
      updated_at: quality.updated_at,
      recent_count: quality.recent_count,
      avg_words: quality.avg_words,
      complex_count: quality.complex_count,
      complex_ratio: quality.complex_ratio,
      pos_families: quality.pos_families,
      pos_family_count: quality.pos_family_count,
      lessons: quality.lessons,
      preposition_percentages: quality.preposition_percentages,
      rejections: quality.rejections,
      last_batch: quality.last_batch,
      targets: quality.targets,
      buffer: quality.buffer,
      seed_coverage: quality.seed_coverage,
      generation: quality.generation,
    } : null;
    return {
      date,
      updated_at: nowIso(),
      progress,
      totals,
      lessons,
      word_plan: wordPlan,
      content_gap: contentGap,
      activity_quality: activityQuality,
      activity: {
        ...activity,
        ready_count: readyRows.length,
        buffer_distribution: bufferDistribution,
        recent_ratio: activity.recent_ratio,
        today_attempts: attempts.length,
        today_correct_rate: activityCorrect,
      },
      words: {
        needs_review: db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE deleted_at IS NULL AND review_status = 'needs_review'").get().n,
        missing_gender: db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE deleted_at IS NULL AND entry_type = 'word' AND gender IS NULL AND kind = 'word' AND pos_raw LIKE 'n.%' AND COALESCE(article_mode, '') <> 'epicene'").get().n,
        missing_conjugation: db.prepare(`
          SELECT COUNT(*) AS n FROM verbs v
          JOIN lessons l ON l.id = v.lesson AND l.archived_at IS NULL
          WHERE v.source = 'canonical' AND (v.conjugation_status = 'missing'
            OR NOT EXISTS (SELECT 1 FROM verb_forms f WHERE f.verb_id = v.id))
        `).get().n,
        archived: db.prepare('SELECT COUNT(*) AS n FROM word_senses WHERE deleted_at IS NOT NULL').get().n,
        archived_lessons: db.prepare('SELECT COUNT(*) AS n FROM lessons WHERE archived_at IS NOT NULL').get().n,
      },
      imports: lastImport ? {
        id: lastImport.id, file_name: lastImport.file_name, lesson_numbers: (() => { try { return JSON.parse(lastImport.lesson_numbers || '[]'); } catch { return []; } })(),
        rows: lastImport.rows, inserted: lastImport.inserted, updated: lastImport.updated, skipped: lastImport.skipped,
        errors: lastImport.errors, warnings: lastImport.warnings, status: lastImport.status, created_at: lastImport.created_at,
      } : null,
      activity_config: activity,
      llm: {
        configured: llm.has_key, mode: llm.mode, available: llm.available,
        model: llm.model, usage_today: llm.usage_today, usage_month: llm.usage_month, limits: llm.limits,
      },
    };
  }

  /** P13：供多路 SSE 共享的短期快照缓存（写操作经 audit 自动失效）。 */
  function statsSnapshot({ ttlMs = 2000 } = {}) {
    const now = Date.now();
    if (statsCache.data && now - statsCache.at < ttlMs) return statsCache.data;
    const fresh = stats();
    statsCache.at = now;
    statsCache.data = fresh;
    return fresh;
  }

  function statsCacheInfo() {
    return { computes: statsCache.computes, cached: Boolean(statsCache.data) };
  }

  function previewImport({ csv, filename = 'import.csv', adminId, ip }) {
    const text = String(csv || '');
    if (Buffer.byteLength(text, 'utf8') > MAX_CSV_BYTES) throw Object.assign(new Error('file_too_large'), { status: 413 });
    const rawRows = parseCsv(text);
    if (!rawRows.length) throw Object.assign(new Error('empty_csv'), { status: 400 });
    const header = rawRows[0].map((h) => h.trim());
    const expected = ['课次', '课内序号', '法语', '词性', '中文'];
    if (header.join(',') !== expected.join(',')) throw Object.assign(new Error('invalid_header'), { status: 400 });
    if (rawRows.length - 1 > MAX_ROWS) throw Object.assign(new Error('too_many_rows'), { status: 400 });
    const errors = [];
    const warnings = [];
    const mapped = [];
    const seen = new Set();
    for (let i = 1; i < rawRows.length; i += 1) {
      const row = rawRows[i];
      if (row.length !== 5) { errors.push({ row: i + 1, error: '字段数必须为 5' }); continue; }
      const item = mapRow(row);
      if (item.errors?.length) { errors.push({ row: i + 1, error: item.errors.join('；') }); continue; }
      const key = `${item.lesson}:${item.order}`;
      if (seen.has(key)) { errors.push({ row: i + 1, error: '同课次课内序号重复' }); continue; }
      seen.add(key);
      // P2：身份按 natural_key（课次+词形+词性）判定；同批同词形重复直接硬错误。
      const naturalKey = wordNaturalKey(item.lesson, item.lemma, item.posRaw);
      if (seen.has(`nat:${naturalKey}`)) { errors.push({ row: i + 1, error: '同课次同词形词性重复（natural_key 冲突）' }); continue; }
      seen.add(`nat:${naturalKey}`);
      const existing = findWordByNaturalKey(item.lesson, item.lemma, item.posRaw)
        || (() => {
          // 兼容迁移前语义：同课同序号且词形一致仍视为同一条（词性可能被管理员改过）。
          const byOrder = db.prepare('SELECT * FROM word_senses WHERE lesson_id = ? AND in_lesson_order = ? AND deleted_at IS NULL').get(item.lesson, item.order);
          return byOrder && normalizeKey(byOrder.lemma) === normalizeKey(item.lemma) ? byOrder : null;
        })();
      item.naturalKey = naturalKey;
      item.existingId = existing?.id || null;
      item.missingFields = detectMissingFields(importWordShape(item));
      if (item.missingFields.length) item.reviewStatus = 'active';
      if (item.warnings.length) warnings.push({ row: i + 1, warnings: item.warnings });
      mapped.push(item);
    }
    const previewId = `preview_${crypto.randomUUID()}`;
    const fileHash = crypto.createHash('sha256').update(text).digest('hex');
    previews.set(previewId, { mapped, filename, fileHash, createdAt: Date.now(), adminId });
    for (const [id, value] of previews) if (Date.now() - value.createdAt > 30 * 60 * 1000) previews.delete(id);
    const lessonNumbers = [...new Set(mapped.map((r) => r.lesson))].sort((a, b) => a - b);
    const enrichmentCandidates = mapped.filter((r) => r.missingFields.length > 0);
    audit(adminId, 'import.preview', filename, {
      preview_id: previewId, file_hash: fileHash, lesson_numbers: lessonNumbers,
      rows: mapped.length, errors: errors.length, warnings: warnings.length,
      enrichment_candidates: enrichmentCandidates.length,
    }, ip);
    return {
      preview_id: previewId, filename, file_hash: fileHash, rows: mapped.length,
      lesson_numbers: lessonNumbers,
      inserted: mapped.filter((r) => !r.existingId).length,
      updated: mapped.filter((r) => r.existingId).length,
      warnings: warnings.length, errors: errors.length,
      enrichment_candidates: enrichmentCandidates.length,
      missing_fields_total: mapped.reduce((sum, r) => sum + r.missingFields.length, 0),
      error_rows: errors.slice(0, 100),
      warning_rows: warnings.slice(0, 100),
      error_csv: ['行,错误', ...errors.map((e) => `${e.row},"${String(e.error).replace(/"/g, '""')}"`)].join('\n'),
      first20: mapped.slice(0, 20).map((r) => ({
        lesson: r.lesson, order: r.order, raw_french: r.rawFrench, pos: r.rawPos,
        zh: r.zh, lemma: r.lemma, answer_display: r.answerDisplay, entry_type: r.entryType,
        review_status: r.reviewStatus, possessive: Boolean(r.possessive), language: Boolean(r.language),
        missing_fields: r.missingFields,
      })),
      can_commit: errors.length === 0,
    };
  }

  function commitImport({ previewId, adminId, ip }) {
    const preview = previews.get(previewId);
    if (!preview) throw Object.assign(new Error('preview_not_found'), { status: 404 });
    if (!preview.mapped.length) throw Object.assign(new Error('empty_import'), { status: 400 });
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    const batchId = `import_${preview.fileHash.slice(0, 12)}_${Date.now()}`;
    withTransaction(db, () => {
      for (const item of preview.mapped) {
        let lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(item.lesson);
        if (!lesson) {
          // 解锁规则收紧：导入的新课一律不解锁；前一课全部生词学完后由自动解锁开放。
          db.prepare(`
            INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
            VALUES (?, ?, '导入课次', '[]', 0, NULL, NULL)
          `).run(item.lesson, `第 ${item.lesson} 课`);
          logger?.info('admin.lesson.create', { module: 'admin', data: { lesson_number: item.lesson, source: 'import' } });
        }
        // P2：身份按 natural_key 判定（预览已算好 existingId/naturalKey）；
        // in_lesson_order 是展示序——同一词条允许 CSV 调序，不再因此报冲突。
        const existing = (item.existingId
          && normalizeKey(item.lemma) === normalizeKey(db.prepare('SELECT lemma FROM word_senses WHERE id = ?').get(item.existingId)?.lemma || '')
          ? db.prepare('SELECT * FROM word_senses WHERE id = ?').get(item.existingId)
          : null)
          || findWordByNaturalKey(item.lesson, item.lemma, item.posRaw);
        const id = existing?.id || `imp-l${item.lesson}-${item.order}`;
        const importedEntry = {
          kind: item.kind,
          pos_raw: item.posRaw,
          lemma: item.lemma,
          gender: item.gender,
          feminine_form: item.feminine,
          plural_form: item.plural,
          article_mode: item.articleMode,
          answer_display: item.answerDisplay,
          accepted: item.accepted,
          grammar_tags: item.grammarTags || [],
        };
        const acceptedVariants = isNounAnswerEntry(importedEntry) ? nounAcceptedAnswers(importedEntry) : [];
        const existingSources = existing ? parseFieldSources(existing.field_sources) : {};
        const keepProtected = (field, incoming) => {
          const source = existingSources[field];
          if (existing && ['ai_accepted', 'admin'].includes(source)) {
            // 管理员/AI 已确认字段默认优先于 CSV；预览会显示 CSV 被忽略的差异。
            return existing[field];
          }
          return incoming;
        };
        const preserveAnswer = Boolean(existing && ['answer_display', 'gender', 'feminine_form', 'article_mode']
          .some((field) => ['ai_accepted', 'admin'].includes(existingSources[field])));
        const importedGender = keepProtected('gender', item.gender);
        const importedFeminine = keepProtected('feminine_form', item.feminine);
        const importedPlural = keepProtected('plural_form', item.plural);
        const importedArticleMode = keepProtected('article_mode', item.articleMode);
        let importedAnswer = keepProtected('answer_display', item.answerDisplay);
        const importedHState = existing && ['admin', 'ai_accepted'].includes(existingSources.h_aspire)
          ? (existing.h_aspire_state || (existing.h_aspire ? 'true' : (/^[hH]/.test(item.lemma) ? 'unknown' : 'not_applicable')))
          : (/^[hH]/.test(item.lemma) ? 'unknown' : 'not_applicable');
        const importedShape = importWordShape(item, {
          gender: importedGender, feminine_form: importedFeminine, plural_form: importedPlural,
          article_mode: importedArticleMode, answer_display: importedAnswer,
          h_aspire: importedHState === 'true', h_aspire_state: importedHState,
        });
        const v7GenderProbe = (() => {
          const cap = genderCapability(importedShape);
          if (cap.applicable === false) return 'none';
          const g = normalizeGenderValue(importedGender);
          if (['m', 'f', 'epicene', 'both'].includes(g)) return g;
          return item.articleMode === 'epicene' ? 'epicene' : 'unknown';
        })();
        // 重新导入不带主有语境字段的 CSV 时，不覆盖管理员已补全的语境。
        // x-v7：可选字段缺失不再进入待审核；只有硬错误才 needs_review。
        let reviewStatus = 'active';
        if (preserveAnswer && existing?.review_status === 'active') reviewStatus = 'active';
        const columns = `
          id, lesson_id, lemma, kind, pos_raw, pos_label, sense_zh, gender, feminine_form, plural_form,
          article_mode, answer_display, accepted_json, h_aspire, elision, reflexive, proper, phrase,
          audio_url, grammar_tags, note, expose_json, content_status, source,
          in_lesson_order, raw_french, entry_type, proper_noun, import_batch_id, review_status, content_origin,
          accepted_article_variants, possessive_person, possessor_number, possessed_gender, possessed_number,
          starts_with_vowel_or_mute_h, possessive_form, prompt_noun
        `;
        const values = [
          id, item.lesson, item.lemma, item.kind, item.posRaw, item.posLabel, item.zh, item.gender,
          item.feminine, item.plural, item.articleMode, importedAnswer, JSON.stringify(item.accepted),
          0, 0, item.reflexive ? 1 : 0, item.proper ? 1 : 0, item.phrase ? 1 : 0,
          null, JSON.stringify(item.grammarTags || []), '', '[]', 'ready', 'canonical', item.order, item.rawFrench,
          item.entryType, item.proper ? 1 : 0, batchId, reviewStatus, 'admin_import',
          acceptedVariants.length ? JSON.stringify(acceptedVariants) : null,
          null, null, null, null, null, null, null,
        ];
        if (existing) {
          db.prepare(`
            UPDATE word_senses SET
              lemma = ?, kind = ?, pos_raw = ?, pos_label = ?, sense_zh = ?, gender = ?, feminine_form = ?,
              plural_form = ?, article_mode = ?, answer_display = ?, accepted_json = ?, grammar_tags = ?,
              reflexive = ?, proper = ?, phrase = ?,
              raw_french = ?, entry_type = ?, proper_noun = ?, review_status = ?, accepted_article_variants = ?,
              content_origin = 'admin_import'
            WHERE id = ?
          `).run(
            item.lemma, item.kind, item.posRaw, item.posLabel, item.zh, importedGender, importedFeminine,
            importedPlural, importedArticleMode, importedAnswer,
            preserveAnswer ? existing.accepted_json : JSON.stringify(item.accepted),
            JSON.stringify(item.grammarTags || []), item.reflexive ? 1 : 0,
            item.proper ? 1 : 0, item.phrase ? 1 : 0, item.rawFrench, item.entryType,
            item.proper ? 1 : 0, reviewStatus,
            preserveAnswer ? existing.accepted_article_variants : (acceptedVariants.length ? JSON.stringify(acceptedVariants) : null),
            existing.id,
          );
          // P2：CSV 的 lemma/pos_raw 总是覆盖；身份键随之迁移（旧键进 former_natural_keys）。
          retargetNaturalKey(existing, { lemma: item.lemma, posRaw: item.posRaw });
          updated += 1;
        } else {
          db.prepare(`INSERT INTO word_senses (${columns}, natural_key) VALUES (${Array(values.length).fill('?').join(', ')}, ?)`)
            .run(...values, item.naturalKey || wordNaturalKey(item.lesson, item.lemma, item.posRaw));
          inserted += 1;
        }
        const incomingSources = fieldSourcesFor({
          lemma: item.lemma, pos_raw: item.posRaw, sense_zh: item.zh,
          gender: importedGender, feminine_form: importedFeminine, plural_form: importedPlural,
          article_mode: importedArticleMode, answer_display: importedAnswer,
          context_zh: existing?.context_zh || existing?.context_text || null,
          h_aspire: importedHState === 'true', h_aspire_state: importedHState, elision: false,
        }, 'csv');
        for (const [field, source] of Object.entries(incomingSources)) {
          if (!existingSources[field] || existingSources[field] === 'csv') existingSources[field] = source;
        }
        if (!['m', 'f', 'epicene', 'both'].includes(v7GenderProbe) && item.kind === 'word'
          && String(item.posRaw || '').startsWith('n.')) {
          importedAnswer = item.lemma;
        }
        const v7 = v7FieldsFor({
          ...importedShape,
          context_zh: existing?.context_zh || existing?.context_text || null,
        }, { sources: existingSources, reviewStatus });
        const enrichment = enrichmentStatusFor({
          ...importedShape,
          gender: v7.gender,
          answer_display: importedAnswer,
          context_text: existing?.context_text || '',
          context_zh: existing?.context_zh || existing?.context_text || null,
          review_status: reviewStatus,
          field_sources: JSON.stringify(existingSources),
          field_status: JSON.stringify(v7.status),
        });
        const contentChanged = Boolean(existing && (
          existing.lemma !== item.lemma
          || String(existing.pos_raw || '') !== String(item.posRaw || '')
          || String(existing.sense_zh || '') !== String(item.zh || '')
          || String(existing.gender || '') !== String(importedGender || '')
          || String(existing.feminine_form || '') !== String(importedFeminine || '')
          || String(existing.answer_display || '') !== String(importedAnswer || '')
        ));
        db.prepare(`
          UPDATE word_senses SET
            field_sources = ?, enrichment_status = ?, updated_at = ?, deleted_at = NULL,
            draft = ?, gender = ?, invariable = ?, feminine_same_as_masculine_info = ?,
            gender_applicable = ?, field_status = ?, context_zh = ?, h_aspire_state = ?,
            optional_missing = ?, quality_notes = ?
          WHERE id = ?
        `).run(
          JSON.stringify(existingSources), enrichment, nowIso(),
          existing ? (existing.draft || contentChanged ? 1 : 0) : 1,
          v7.gender, v7.invariable, v7.sameFormInfo,
          v7.cap.applicable === null ? null : (v7.cap.applicable ? 1 : 0),
          JSON.stringify(v7.status), v7.contextZh, importedHState,
          JSON.stringify(v7.optional), JSON.stringify(v7.qualityNotes), id,
        );
        db.prepare('DELETE FROM word_forms WHERE word_id = ?').run(id);
        const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');
        insertForm.run(id, item.lemma, 'lemma');
        if (item.feminine) insertForm.run(id, item.feminine, 'feminine');
        for (const accepted of item.accepted) insertForm.run(id, accepted, 'answer');
        if (item.entryType === 'word' && item.posRaw.startsWith('v.')) {
          const verbId = `imp-v-${item.lesson}-${item.order}`;
          // R-19：h 开头导入动词的 h 状态未确认前不省音（displaySubject 有对应门禁）。
          const hNote = /^h/i.test(item.lemma) ? 'h 状态待确认（CSV 导入）' : '';
          db.prepare(`
            INSERT INTO verbs (id, lemma, lesson, verb_group, is_common, reflexive, supplementary, h_aspire, h_muet, note, source, conjugation_status)
            VALUES (?, ?, ?, NULL, 0, ?, 0, 0, 0, ?, 'canonical', 'missing')
            ON CONFLICT(id) DO UPDATE SET lemma = excluded.lemma, lesson = excluded.lesson,
              reflexive = excluded.reflexive, conjugation_status = 'missing'
          `).run(verbId, item.lemma, item.lesson, item.reflexive ? 1 : 0, hNote);
        }
      }
      // x-v6：重新导入整课时恢复归档课次，按课内序号更新/恢复，不产生重复词条。
      for (const lessonNumber of new Set(preview.mapped.map((row) => row.lesson))) {
        db.prepare('UPDATE lessons SET archived_at = NULL WHERE id = ?').run(lessonNumber);
      }
      const errors = 0;
      db.prepare(`
        INSERT INTO import_batches (
          id, file_name, file_hash, lesson_numbers, rows, inserted, updated, skipped, errors, warnings,
          result_json, status, enrichment_state, created_at, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', 'parsed', ?, ?)
      `).run(
        batchId, preview.filename, preview.fileHash, JSON.stringify([...new Set(preview.mapped.map((r) => r.lesson))]),
        preview.mapped.length, inserted, updated, skipped, errors,
        preview.mapped.reduce((n, r) => n + (r.warnings.length ? 1 : 0), 0),
        JSON.stringify({ inserted, updated, skipped }), nowIso(), String(adminId || ''),
      );
      preview.batchId = batchId;
    });
    ensureWordOrder(db);
    hydrateContentFromDb(content, db);
    audit(adminId, 'import.commit', preview.filename, {
      batch_id: preview.batchId, inserted, updated, skipped, enrichment_state: 'parsed', draft: true,
    }, ip);
    previews.delete(previewId);
    queueAutoEnrichment(preview.batchId, { adminId, ip });
    return {
      ok: true, batch_id: preview.batchId, inserted, updated, skipped, errors: 0,
      lessons: [...new Set(preview.mapped.map((r) => r.lesson))],
      enrichment_state: 'parsed', draft: true,
    };
  }

  function importHistory() {
    return db.prepare('SELECT * FROM import_batches ORDER BY created_at DESC LIMIT 20').all().map((row) => ({
      ...row,
      lesson_numbers: (() => { try { return JSON.parse(row.lesson_numbers || '[]'); } catch { return []; } })(),
      result: (() => { try { return JSON.parse(row.result_json || '{}'); } catch { return {}; } })(),
    }));
  }

  function normalizePossessivePatch(patch = {}) {
    const out = {};
    const pick = (key) => patch[key];
    if (pick('possessive_person') !== undefined) {
      const raw = pick('possessive_person');
      const value = raw === null || raw === '' ? null : String(raw);
      if (value !== null && !['1', '2', '3'].includes(value)) {
        throw Object.assign(new Error('invalid_possessive_person'), { status: 400 });
      }
      out.possessive_person = value;
    }
    if (pick('possessor_number') !== undefined) {
      const raw = pick('possessor_number');
      const value = raw === null || raw === '' ? null : String(raw);
      if (value !== null && !['sg', 'pl'].includes(value)) {
        throw Object.assign(new Error('invalid_possessor_number'), { status: 400 });
      }
      out.possessor_number = value;
    }
    if (pick('possessed_gender') !== undefined) {
      const raw = pick('possessed_gender');
      const value = raw === null || raw === '' ? null : String(raw);
      if (value !== null && !['m', 'f', 'none'].includes(value)) {
        throw Object.assign(new Error('invalid_possessed_gender'), { status: 400 });
      }
      out.possessed_gender = value;
    }
    if (pick('possessed_number') !== undefined) {
      const raw = pick('possessed_number');
      const value = raw === null || raw === '' ? null : String(raw);
      if (value !== null && !['sg', 'pl'].includes(value)) {
        throw Object.assign(new Error('invalid_possessed_number'), { status: 400 });
      }
      out.possessed_number = value;
    }
    if (pick('starts_with_vowel_or_mute_h') !== undefined) {
      const raw = pick('starts_with_vowel_or_mute_h');
      out.starts_with_vowel_or_mute_h = raw === null || raw === '' ? null : (raw ? 1 : 0);
    }
    if (pick('possessive_form') !== undefined) {
      const raw = pick('possessive_form');
      out.possessive_form = raw === null || String(raw).trim() === '' ? null : String(raw).trim();
    }
    if (pick('prompt_noun') !== undefined) {
      const raw = pick('prompt_noun');
      const value = raw === null ? null : String(raw).trim();
      if (value && !isSafePromptNoun(value)) {
        throw Object.assign(new Error('unsafe_prompt_noun'), { status: 400 });
      }
      out.prompt_noun = value || null;
    }
    return out;
  }

  function previewPossessive(id, patch, { adminId, ip } = {}) {
    const row = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(id);
    if (!row) throw Object.assign(new Error('word_not_found'), { status: 404 });
    if (!isPossessiveEntry(row)) throw Object.assign(new Error('not_possessive_word'), { status: 400 });
    const normalized = normalizePossessivePatch(patch);
    const next = { ...row, ...normalized };
    const status = possessiveContextStatus(next);
    const fields = possessiveFieldsOf(next);
    const expected = status.expected_form;
    const result = {
      word_id: id,
      lemma: next.lemma,
      context_provided: status.context_complete,
      missing: status.context_missing,
      form_mismatch: status.form_mismatch,
      expected_form: expected,
      prompt_context_zh: possessivePromptZh(fields),
      matches_lemma: expected ? normalizeKey(expected) === normalizeKey(next.lemma) : false,
    };
    audit(adminId, 'word.possessive_preview', id, { ...normalized, complete: status.complete }, ip);
    return result;
  }

  function updateWord(id, patch, { adminId, ip, fieldSource = 'admin' } = {}) {
    const row = wordRow(id);
    const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(row.lesson_id);
    const possessivePatch = normalizePossessivePatch(patch);
    const changed = {};
    const next = { ...row, ...possessivePatch };

    const normalizeTextValue = (key, value) => {
      if (value === null || value === undefined) return null;
      return String(value).trim();
    };

    for (const key of [
      'lemma', 'pos_raw', 'pos_label', 'sense_zh', 'gender', 'feminine_form', 'plural_form',
      'entry_type', 'proper_noun', 'h_aspire', 'h_aspire_state', 'elision', 'invariable', 'grammar_tags', 'article_mode',
      'review_status', 'enrichment_status', 'context_text', 'context_zh',
      'example_sentence_fr', 'example_sentence_zh', 'note', 'answer_display',
      'feminine_kind', 'plural_kind', 'agreement',
    ]) {
      if (patch[key] === undefined) continue;
      let value = patch[key];
      if (['lemma', 'sense_zh', 'pos_raw', 'pos_label', 'character'].includes(key)) value = normalizeTextValue(key, value) || '';
      if (key === 'lemma' && !value) throw Object.assign(new Error('lemma_required'), { status: 400 });
      if (key === 'sense_zh' && !value) throw Object.assign(new Error('sense_zh_required'), { status: 400 });
      if (key === 'gender') {
        value = value === '' || value === null ? null : String(value);
        if (!GENDERS.has(value)) throw Object.assign(new Error('invalid_gender'), { status: 400 });
      }
      if (key === 'feminine_form' || key === 'plural_form') {
        value = value === '' || value === null ? null : String(value).trim();
      }
      if (['proper_noun', 'h_aspire', 'elision', 'invariable'].includes(key)) value = value ? 1 : 0;
      if (key === 'h_aspire_state') {
        value = value === null || value === '' ? 'unknown' : String(value);
        if (!['true', 'false', 'unknown', 'not_applicable'].includes(value)) {
          throw Object.assign(new Error('invalid_h_aspire_state'), { status: 400 });
        }
        if (value === 'not_applicable' && /^[hH]/.test(next.lemma)) {
          throw Object.assign(new Error('h_aspire_state_required'), { status: 400 });
        }
      }
      if (key === 'grammar_tags') value = JSON.stringify(Array.isArray(value) ? value : parseJsonArray(value));
      if (key === 'feminine_kind') {
        value = value === '' || value === null ? null : String(value);
        if (value && !['none', 'different_lexeme'].includes(value)) {
          throw Object.assign(new Error('invalid_feminine_kind'), { status: 400 });
        }
      }
      if (key === 'plural_kind') {
        value = value === '' || value === null ? null : String(value);
        if (value && !['none'].includes(value)) {
          throw Object.assign(new Error('invalid_plural_kind'), { status: 400 });
        }
      }
      if (key === 'agreement') {
        value = value === '' || value === null ? null : String(value);
        if (value && !['gender_number', 'number_only', 'invariable'].includes(value)) {
          throw Object.assign(new Error('invalid_agreement'), { status: 400 });
        }
      }
      if (key === 'entry_type') {
        if (!ENTRY_TYPES.has(value)) throw Object.assign(new Error('invalid_entry_type'), { status: 400 });
      }
      if (key === 'article_mode') {
        value = value === null || value === '' ? null : String(value);
        if (!ARTICLE_MODES.has(value)) throw Object.assign(new Error('invalid_article_mode'), { status: 400 });
      }
      if (key === 'review_status' && !REVIEW_STATUSES.has(value)) {
        throw Object.assign(new Error('invalid_review_status'), { status: 400 });
      }
      if (key === 'enrichment_status' && !ENRICHMENT_STATUSES.has(value)) {
        throw Object.assign(new Error('invalid_enrichment_status'), { status: 400 });
      }
      if (key === 'context_text' || key === 'context_zh') value = value === '' ? null : value;
      if (key === 'example_sentence_fr' || key === 'example_sentence_zh') value = value === '' ? null : value;
      if (key === 'answer_display') value = value === '' ? null : value;
      next[key] = value;
      if (value !== row[key]) changed[key] = { old: row[key], new: value };
    }

    if (changed.h_aspire && !changed.h_aspire_state) {
      next.h_aspire_state = next.h_aspire ? 'true' : 'false';
      changed.h_aspire_state = { old: row.h_aspire_state, new: next.h_aspire_state };
    }
    if (changed.h_aspire_state) {
      const hValue = next.h_aspire_state === 'true' ? 1 : 0;
      if (next.h_aspire !== hValue) {
        next.h_aspire = hValue;
        changed.h_aspire = { old: row.h_aspire, new: hValue };
      }
    }
    // 词条类型/phrase/proper/kind 保持一致。
    if (changed.entry_type) {
      const entryType = next.entry_type;
      const kind = entryType === 'sentence' ? 'sentence' : entryType === 'word' ? 'word' : 'phrase';
      const proper = entryType === 'proper_noun';
      const phrase = entryType === 'phrase' || proper;
      for (const [column, value] of [['kind', kind], ['proper', proper ? 1 : 0], ['phrase', phrase ? 1 : 0]]) {
        if (next[column] !== value) changed[column] = { old: next[column], new: value };
        next[column] = value;
      }
    }

    if (changed.gender && ['m', 'f', 'epicene', 'both'].includes(String(row.gender || ''))
      && changed.gender.new !== row.gender && patch.confirm_gender_change !== true) {
      throw Object.assign(new Error('gender_change_requires_confirmation'), { status: 400 });
    }
    if (changed.gender) {
      const display = String(row.answer_display || '').trim();
      const nextGender = String(next.gender || '');
      const startsF = /^(la|une)\s/i.test(display);
      const startsM = /^(le|un)\s/i.test(display);
      if ((startsF && nextGender === 'm') || (startsM && nextGender === 'f')) {
        throw Object.assign(new Error('gender_conflicts_with_answer'), { status: 400 });
      }
    }
    if (String(next.pos_raw || '').startsWith('adj.') && next.feminine_form
      && next.feminine_form === next.lemma && !next.invariable) {
      next.invariable = 1;
      changed.invariable = { old: row.invariable, new: 1 };
    }
    if (changed.feminine_form || changed.gender || changed.pos_raw || changed.lemma) {
      const feminineError = validateFeminineForEntry(next);
      if (feminineError) throw Object.assign(new Error(feminineError), { status: 400 });
    }
    // R-1/R-14：feminine_kind / plural_kind 与已有值互斥。
    if (changed.feminine_kind && next.feminine_kind && next.feminine_form) {
      throw Object.assign(new Error('feminine_kind_conflicts_with_form'), { status: 400 });
    }
    // P2：lemma/词性是身份字段——变更即迁移 natural_key，旧键记入历史便于重导入命中。
    if (changed.lemma || changed.pos_raw) {
      const nextKey = wordNaturalKey(row.lesson_id, next.lemma, next.pos_raw);
      if (nextKey !== (row.natural_key || wordNaturalKey(row.lesson_id, row.lemma, row.pos_raw))) {
        const conflict = db.prepare('SELECT id FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL AND id != ?')
          .get(nextKey, id);
        if (conflict) throw Object.assign(new Error('natural_key_conflict'), { status: 409 });
        let former = [];
        try { former = JSON.parse(row.former_natural_keys || '[]'); } catch { former = []; }
        const oldKey = row.natural_key || wordNaturalKey(row.lesson_id, row.lemma, row.pos_raw);
        if (oldKey && !former.includes(oldKey)) former.push(oldKey);
        next.natural_key = nextKey;
        next.former_natural_keys = JSON.stringify(former);
        changed.natural_key = { old: row.natural_key, new: nextKey };
        changed.former_natural_keys = { old: row.former_natural_keys, new: next.former_natural_keys };
      }
    }
    if (changed.plural_kind && next.plural_kind === 'none' && next.plural_form) {
      throw Object.assign(new Error('plural_kind_conflicts_with_form'), { status: 400 });
    }
    if (changed.agreement && next.agreement === 'invariable' && next.feminine_form
      && next.feminine_form !== next.lemma && !next.invariable) {
      next.invariable = 1;
      changed.invariable = { old: row.invariable, new: 1 };
    }
    const formFields = ['lemma', 'pos_raw', 'gender', 'feminine_form', 'article_mode', 'entry_type', 'h_aspire', 'h_aspire_state', 'invariable', 'feminine_kind', 'agreement'];
    const formChanged = formFields.some((field) => changed[field]);
    if (changed.pos_raw && !changed.pos_label) {
      const label = posInfo(next.pos_raw).label || '';
      next.pos_label = label;
      changed.pos_label = { old: row.pos_label, new: label };
    }
    if (changed.proper_noun) {
      next.proper = next.proper_noun ? 1 : 0;
      next.phrase = next.entry_type === 'phrase' || next.entry_type === 'proper_noun' ? 1 : 0;
      changed.proper = { old: row.proper, new: next.proper };
      changed.phrase = { old: row.phrase, new: next.phrase };
    }
    if (formChanged) {
      next.kind = next.kind || 'word';
      next.language = next.kind === 'word' && String(next.pos_raw || '').startsWith('n.') && IMPORT_LANGUAGE_NOUNS.has(next.lemma);
      const answer = buildWordAnswer(next);
      const explicitAnswer = Object.prototype.hasOwnProperty.call(patch, 'answer_display') && patch.answer_display;
      next.answer_display = explicitAnswer ? patch.answer_display : answer.answer_display;
      next.accepted_json = JSON.stringify(answer.accepted);
      if (changed.answer_display?.new !== next.answer_display) {
        changed.answer_display = { old: row.answer_display, new: next.answer_display };
      }
      changed.accepted_json = { old: row.accepted_json, new: next.accepted_json };
      // 草稿还没有生成过题目，不标记“题目待重建”。
      if (!next.questions_stale && !next.draft) {
        next.questions_stale = 1;
        changed.questions_stale = { old: row.questions_stale, new: 1 };
      }
    }
    if (!next.answer_display) throw Object.assign(new Error('answer_display_required'), { status: 400 });
    if (changed.context_text?.new && isFrenchText(changed.context_text.new)) {
      const check = content.checkFrench(changed.context_text.new, content.buildLexicon({ maxLesson: row.lesson_id }));
      if (!check.ok) throw Object.assign(new Error(`context_out_of_scope:${check.unknown.join('|')}`), { status: 400 });
    }

    // x-v5：主有语境必须能推导出与词条一致的形式；语境不完整时强制待审核。
    let possessiveStatus = null;
    if (isPossessiveEntry(next)) {
      possessiveStatus = possessiveContextStatus(next);
      if (possessiveStatus.context_complete
        && normalizeKey(possessiveStatus.expected_form) !== normalizeKey(next.lemma)) {
        throw Object.assign(new Error(`possessive_form_mismatch:${possessiveStatus.expected_form}`), { status: 400 });
      }
      const form = possessiveStatus.context_complete ? possessiveStatus.expected_form : next.possessive_form;
      if (form !== next.possessive_form) {
        next.possessive_form = form;
        changed.possessive_form = { old: row.possessive_form, new: form };
      }
    }

    for (const key of Object.keys(possessivePatch)) {
      const value = possessivePatch[key];
      if (value === (row[key] ?? null)) continue;
      next[key] = value;
      changed[key] = { old: row[key], new: value };
    }

    const sources = parseFieldSources(row.field_sources);
    const sourceFields = [
      'lemma', 'pos_raw', 'pos_label', 'sense_zh', 'gender', 'feminine_form', 'plural_form',
      'article_mode', 'answer_display', 'note', 'context_text', 'context_zh',
      'example_sentence_fr', 'example_sentence_zh', 'invariable',
      'possessive_person', 'possessor_number', 'possessed_gender', 'possessed_number',
      'possessive_form', 'prompt_noun',
    ];
    for (const field of sourceFields) {
      if (changed[field]) sources[field] = fieldSource;
    }
    if (patch.h_aspire !== undefined || patch.h_aspire_state !== undefined) sources.h_aspire = fieldSource;
    if (patch.elision !== undefined) sources.elision = fieldSource;
    if (bodyHasField(patch, 'starts_with_vowel_or_mute_h')) sources.starts_with_vowel_or_mute_h = fieldSource;
    if (changed.field_sources === undefined) {
      const serialized = JSON.stringify(sources);
      if (serialized !== row.field_sources) {
        changed.field_sources = { old: row.field_sources, new: serialized };
        next.field_sources = serialized;
      }
    }

    if (bodyHasField(patch, 'context_zh')) {
      next.context_text = next.context_zh;
      changed.context_text = { old: row.context_text, new: next.context_text };
    } else if (bodyHasField(patch, 'context_text')) {
      next.context_zh = next.context_text;
      changed.context_zh = { old: row.context_zh, new: next.context_zh };
    }
    const v7 = v7FieldsFor(next, { sources, reviewStatus: next.review_status });
    for (const field of ['gender', 'feminine_form', 'h_aspire', 'context_zh', 'invariable']) {
      if (!v7.status[field] || v7.status[field] === 'not_applicable') continue;
      if (sources[field] === 'ai_accepted') v7.status[field] = 'ai_filled';
      else if (sources[field] === 'admin' && (changed[field] || patch[field] !== undefined)) v7.status[field] = 'filled';
    }
    for (const [column, value] of [
      ['gender', v7.gender], ['invariable', v7.invariable],
      ['feminine_same_as_masculine_info', v7.sameFormInfo],
      ['gender_applicable', v7.cap.applicable === null ? null : (v7.cap.applicable ? 1 : 0)],
      ['context_zh', v7.contextZh], ['field_status', JSON.stringify(v7.status)],
      ['optional_missing', JSON.stringify(v7.optional)], ['quality_notes', JSON.stringify(v7.qualityNotes)],
    ]) {
      if ((next[column] ?? null) !== value) {
        changed[column] = { old: row[column] ?? null, new: value };
        next[column] = value;
      }
    }
    if (!changed.enrichment_status) {
      const hasSuggestions = Boolean(db.prepare(`
        SELECT id FROM word_enrichment_suggestions
        WHERE word_id = ? AND status = 'suggested' LIMIT 1
      `).get(id));
      const status = enrichmentStatusFor({
        ...next, field_sources: JSON.stringify(sources),
      }, { hasSuggestions });
      if (status !== row.enrichment_status) {
        next.enrichment_status = status;
        changed.enrichment_status = { old: row.enrichment_status, new: status };
      }
    }

    next.updated_at = nowIso();
    changed.updated_at = { old: row.updated_at, new: next.updated_at };

    if (patch.conjugation_status !== undefined) {
      const status = String(patch.conjugation_status || '').trim();
      if (!['complete', 'missing'].includes(status)) throw Object.assign(new Error('invalid_conjugation_status'), { status: 400 });
      const verbs = db.prepare("SELECT id FROM verbs WHERE lemma = ?").all(row.lemma);
      if (verbs.length) {
        for (const verb of verbs) db.prepare('UPDATE verbs SET conjugation_status = ? WHERE id = ?').run(status, verb.id);
      } else if (String(row.pos_raw || '').startsWith('v.')) {
        db.prepare(`
          INSERT INTO verbs (id, lemma, lesson, verb_group, is_common, reflexive, supplementary, h_aspire, h_muet, note, source, conjugation_status)
          VALUES (?, ?, ?, NULL, 0, ?, 0, 0, 0, '', 'canonical', ?)
          ON CONFLICT(id) DO UPDATE SET conjugation_status = excluded.conjugation_status
        `).run(`man-v-${row.lesson_id}-${row.in_lesson_order}`, row.lemma, row.lesson_id, row.reflexive ? 1 : 0, status);
      }
    }
    if (changed.lemma) {
      db.prepare('UPDATE verbs SET lemma = ? WHERE lemma = ? AND lesson = ?').run(next.lemma, row.lemma, row.lesson_id);
    }

    const updates = [];
    const params = [];
    for (const [column, entry] of Object.entries(changed)) {
      if (column === 'field_sources' && entry.new === undefined) continue;
      updates.push(`${column} = ?`);
      params.push(entry.new);
    }
    if (updates.length) {
      updates.push("content_origin = 'manual'");
      db.prepare(`UPDATE word_senses SET ${updates.join(', ')} WHERE id = ?`).run(...params, id);
    }

    // 名词接受集合随性别/阴性形式/冠词模式变化重算；主有语境变化后重算形式。
    const after = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(id);
    if (after) {
      if (isPossessiveEntry(after)) {
        const status = possessiveContextStatus(after);
        if (status.complete && after.possessive_form !== status.expected_form) {
          db.prepare('UPDATE word_senses SET possessive_form = ? WHERE id = ?').run(status.expected_form, id);
        }
      }
      const accepted = parseJsonArray(after.accepted_json);
      const variants = isNounAnswerEntry(after) ? nounAcceptedAnswers({ ...after, accepted }) : [];
      db.prepare('UPDATE word_senses SET accepted_article_variants = ? WHERE id = ?')
        .run(variants.length ? JSON.stringify(variants) : null, id);
      db.prepare('DELETE FROM word_forms WHERE word_id = ?').run(id);
      const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');
      insertForm.run(id, after.lemma, 'lemma');
      if (after.feminine_form) insertForm.run(id, after.feminine_form, 'feminine');
      if (after.plural_form) insertForm.run(id, after.plural_form, 'plural');
      for (const form of accepted) insertForm.run(id, form, 'answer');
    }
    hydrateContentFromDb(content, db);
    const updated = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(id);
    audit(adminId, 'word.update', id, changed, ip);
    logger?.info('admin.word.update', {
      module: 'admin', message: '编辑词条',
      data: {
        word_id: id, lesson_id: row.lesson_id, fields: Object.keys(changed),
        form_changed: formChanged, review_status: updated?.review_status || null,
      },
    });
    const changedPossessive = Object.keys(changed).filter((column) => [
      'possessive_person', 'possessor_number', 'possessed_gender', 'possessed_number',
      'starts_with_vowel_or_mute_h', 'possessive_form', 'prompt_noun',
    ].includes(column));
    if (changedPossessive.length) {
      logger?.info('admin.word.possessive_metadata_update', {
        module: 'admin', message: '主有语境界更新',
        data: {
          word_id: id, fields: changedPossessive,
          complete: Boolean(possessiveStatus?.complete),
          expected_form: possessiveStatus?.expected_form || null,
          review_status: updated?.review_status || null,
        },
      });
    }
    const responseWord = wordResponse(updated, lesson);
    return {
      ok: true,
      changed,
      word: responseWord,
      possessive: responseWord.possessive,
    };
  }

  function bodyHasField(body, field) {
    return Object.prototype.hasOwnProperty.call(body || {}, field);
  }

  function parseSuggestedValue(value) {
    if (value === null || value === undefined) return null;
    try { return JSON.parse(value); } catch { return value; }
  }

  function validateSuggestedField(row, field, value) {
    if (fieldHasValue(row, field)) return { ok: false, error: 'field_already_set' };
    const pos = String(row.pos_raw || '');
    if (field === 'gender') {
      const cap = genderCapability(row);
      if (!['m', 'f', 'epicene', 'both', null].includes(value)) return { ok: false, error: 'invalid_gender' };
      if (value && cap.applicable !== true) return { ok: false, error: 'gender_not_applicable_for_pos' };
      const display = String(row.answer_display || '').trim();
      const startsF = /^(la|une)\s/i.test(display);
      const startsM = /^(le|un)\s/i.test(display);
      if ((value === 'm' && startsF) || (value === 'f' && startsM)) {
        return { ok: false, error: 'gender_conflicts_with_answer' };
      }
      if (['m', 'f', 'epicene', 'both'].includes(String(row.gender || '')) && value !== row.gender) {
        return { ok: false, error: 'gender_change_requires_confirmation' };
      }
      return { ok: true, value };
    }
    if (field === 'feminine_form') {
      if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'invalid_feminine_form' };
      const text = value.trim();
      // R-1：AI 回答“没有阴性形式”→ 改写为 feminine_kind=none 结案。
      if (['none', 'aucune', '无', 'n/a'].includes(text.toLowerCase())) {
        if (!String(pos).startsWith('n.')) return { ok: false, error: 'feminine_kind_only_for_nouns' };
        if (['f', 'epicene', 'both'].includes(String(row.gender || ''))) {
          return { ok: false, error: 'feminine_not_applicable_for_noun_gender' };
        }
        if (isPresentValue(row.feminine_form)) return { ok: false, error: 'field_already_set' };
        return { ok: true, value: 'none', rewrite: { field: 'feminine_kind', value: 'none' } };
      }
      const error = validateFeminineForEntry({ ...row, feminine_form: text });
      if (error) return { ok: false, error };
      return {
        ok: true, value: text,
        info: text === row.lemma ? 'feminine_same_as_masculine_info' : null,
      };
    }
    if (field === 'feminine_kind') {
      if (!['none', 'different_lexeme'].includes(value)) return { ok: false, error: 'invalid_feminine_kind' };
      if (!String(pos).startsWith('n.')) return { ok: false, error: 'feminine_kind_only_for_nouns' };
      if (['f', 'epicene', 'both'].includes(String(row.gender || ''))) {
        return { ok: false, error: 'feminine_not_applicable_for_noun_gender' };
      }
      return { ok: true, value };
    }
    if (field === 'agreement') {
      if (!['gender_number', 'number_only', 'invariable'].includes(value)) {
        return { ok: false, error: 'invalid_agreement' };
      }
      if (!String(pos).startsWith('adj.')) return { ok: false, error: 'agreement_only_for_adjectives' };
      return { ok: true, value };
    }
    if (field === 'plural_form') {
      if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'invalid_plural_form' };
      return { ok: true, value: value.trim() };
    }
    if (field === 'h_aspire') {
      if (!/^[hH]/.test(String(row.lemma || ''))) return { ok: false, error: 'h_aspire_only_for_h_words' };
      if (typeof value !== 'boolean') return { ok: false, error: 'invalid_h_aspire' };
      return { ok: true, value };
    }
    if (field === 'elision') {
      if (typeof value !== 'boolean') return { ok: false, error: 'invalid_elision' };
      return { ok: true, value };
    }
    if (field === 'context_text' || field === 'context_zh') {
      if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'invalid_context' };
      const text = value.trim();
      if (isFrenchText(text)) {
        const check = content.checkFrench(text, content.buildLexicon({ maxLesson: row.lesson_id }));
        if (!check.ok) return { ok: false, error: `context_out_of_scope:${check.unknown.join('|')}` };
      }
      return { ok: true, value: text };
    }
    if (field === 'example_sentence_fr') {
      if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'invalid_example' };
      const text = value.trim();
      const check = content.checkFrench(text, content.buildLexicon({ maxLesson: row.lesson_id }));
      if (!check.ok) return { ok: false, error: `example_out_of_scope:${check.unknown.join('|')}` };
      return { ok: true, value: text };
    }
    if (field === 'example_sentence_zh') {
      if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'invalid_example_zh' };
      return { ok: true, value: value.trim() };
    }
    if (field === 'invariable') {
      if (typeof value !== 'boolean') return { ok: false, error: 'invalid_invariable' };
      return { ok: true, value };
    }
    if (field === 'article_mode') {
      if (!ARTICLE_MODES.has(value)) return { ok: false, error: 'invalid_article_mode' };
      return { ok: true, value };
    }
    if (field === 'entry_type') {
      if (!ENTRY_TYPES.has(value)) return { ok: false, error: 'invalid_entry_type' };
      return { ok: true, value };
    }
    if (['possessive_person', 'possessor_number', 'possessed_gender', 'possessed_number'].includes(field)) {
      const allowed = field === 'possessive_person' ? ['1', '2', '3']
        : field === 'possessed_gender' ? ['m', 'f', 'none'] : ['sg', 'pl'];
      if (!allowed.includes(String(value))) return { ok: false, error: `invalid_${field}` };
      return { ok: true, value: String(value) };
    }
    if (field === 'starts_with_vowel_or_mute_h') {
      if (typeof value !== 'boolean') return { ok: false, error: 'invalid_vowel_flag' };
      const next = { ...row, [field]: value ? 1 : 0 };
      const issue = possessiveFormIssue(next);
      if (issue) return { ok: false, error: issue };
      return { ok: true, value };
    }
    if (field === 'grammar_tags') {
      if (!Array.isArray(value)) return { ok: false, error: 'invalid_grammar_tags' };
      return { ok: true, value };
    }
    if (field === 'prompt_noun') {
      if (value === null || value === '') return { ok: true, value: null };
      if (!isSafePromptNoun(value)) return { ok: false, error: 'unsafe_prompt_noun' };
      return { ok: true, value: String(value).trim() };
    }
    return { ok: false, error: 'unsupported_field' };
  }

  function markEnrichmentNeedsReview(rows) {
    const at = nowIso();
    for (const row of rows) {
      // x-v7：可选字段缺失/补全失败不进入待审核；失败由导入任务状态和 quality_notes 表达。
      db.prepare(`
        UPDATE word_senses SET review_status = 'active', enrichment_status = 'complete', updated_at = ?
        WHERE id = ? AND deleted_at IS NULL
      `).run(at, row.id);
    }
  }

  async function previewEnrichment(payload = {}, { adminId, ip, requestId } = {}) {
    if (Object.prototype.hasOwnProperty.call(payload, 'api_key')) {
      throw Object.assign(new Error('api_key_not_allowed'), { status: 400 });
    }
    let rows;
    if (Array.isArray(payload.word_ids) && payload.word_ids.length) {
      const ids = [...new Set(payload.word_ids.map(String))].slice(0, 200);
      const placeholders = ids.map(() => '?').join(',');
      rows = db.prepare(`SELECT * FROM word_senses WHERE id IN (${placeholders}) AND deleted_at IS NULL`).all(...ids);
    } else if (payload.batch_id) {
      rows = db.prepare('SELECT * FROM word_senses WHERE import_batch_id = ? AND deleted_at IS NULL').all(String(payload.batch_id));
    } else if (payload.lesson_id !== undefined) {
      const lesson = lessonRow(payload.lesson_id);
      if (lesson.archived_at) throw Object.assign(new Error('lesson_archived'), { status: 400 });
      rows = db.prepare('SELECT * FROM word_senses WHERE lesson_id = ? AND deleted_at IS NULL').all(Number(payload.lesson_id));
    } else {
      rows = db.prepare("SELECT * FROM word_senses WHERE deleted_at IS NULL AND review_status = 'needs_review' ORDER BY lesson_id, in_lesson_order LIMIT 200").all();
    }
    rows = rows.map((row) => ({ ...row, missing_fields: detectMissingFields(row) }))
      .filter((row) => row.missing_fields.length > 0)
      .slice(0, 200);
    if (!rows.length) {
      return { ok: true, available: false, candidates: 0, batch_id: null, suggestions: [] };
    }
    const llmAvailable = (() => {
      try {
        const info = services?.llmInfo?.();
        if (info && info.available === false) return false;
      } catch { /* ignore */ }
      return Boolean(llm && typeof llm.enrichWords === 'function' && llm.available());
    })();
    const batchId = `enrich_${crypto.randomUUID()}`;
    const now = nowIso();
    const candidates = rows.map((row) => ({
      word_id: row.id, lemma: row.lemma, pos_raw: row.pos_raw, pos_label: row.pos_label,
      sense_zh: row.sense_zh, gender: row.gender, feminine_form: row.feminine_form,
      plural_form: row.plural_form, h_aspire: Boolean(row.h_aspire), article_mode: row.article_mode,
      entry_type: row.entry_type, context_text: row.context_zh || row.context_text || '',
      context_zh: row.context_zh || row.context_text || '',
      gender_applicable: row.gender_applicable,
      invariable: Boolean(row.invariable),
      field_status: (() => { try { return JSON.parse(row.field_status || '{}'); } catch { return {}; } })(),
      missing_fields: row.missing_fields,
    }));
    if (!llmAvailable) {
      markEnrichmentNeedsReview(rows);
      const message = llm ? 'llm_not_configured' : 'llm_unavailable';
      db.prepare(`
        INSERT INTO import_batches (
          id, file_name, file_hash, lesson_numbers, rows, inserted, updated, skipped, errors, warnings,
          result_json, status, created_at, created_by, enrichment_json, retry_count, last_error
        ) VALUES (?, 'AI 词库补全', NULL, ?, ?, 0, 0, 0, ?, 0, ?, 'enrichment_failed', ?, ?, ?, 0, ?)
      `).run(
        batchId, JSON.stringify([...new Set(rows.map((row) => row.lesson_id))]), rows.length, rows.length,
        JSON.stringify({ error: message, marked_needs_review: rows.length }), now, String(adminId || ''),
        JSON.stringify({ available: false, error: message }), message,
      );
      audit(adminId, 'word.enrich.preview', batchId, { candidates: rows.length, error: message }, ip);
      logger?.warn('admin.word.enrich.fail', {
        module: 'admin', message: 'AI 词库补全不可用',
        data: { batch_id: batchId, error: message, candidates: rows.length },
      });
      return {
        ok: true, available: false, error: message, batch_id: batchId,
        candidates: rows.length, marked_needs_review: rows.map((row) => row.id), suggestions: [],
      };
    }

    const suggestions = [];
    const failed = [];
    let maxAttempts = 0;
    let lastError = null;
    for (let offset = 0; offset < candidates.length; offset += 20) {
      const batch = candidates.slice(offset, offset + 20);
      const result = await llm.enrichWords({ words: batch, requestId });
      maxAttempts = Math.max(maxAttempts, Number(result.attempts) || 0);
      const byId = new Map((Array.isArray(result.data) ? result.data : []).map((item) => [item.word_id, item]));
      if (!result.available || result.error) {
        const failedRows = rows.filter((row) => batch.some((item) => item.word_id === row.id));
        markEnrichmentNeedsReview(failedRows);
        lastError = result.error || 'llm_unavailable';
        failed.push(...failedRows.map((row) => ({ word_id: row.id, error: lastError, attempts: result.attempts || 0 })));
        logger?.warn('admin.word.enrich.fail', {
          module: 'admin', message: 'AI 补全批次失败',
          data: { batch_id: batchId, words: failedRows.length, error: lastError, attempts: result.attempts || 0 },
        });
        continue;
      }
      if ((result.attempts || 0) > 1) {
        logger?.info('admin.word.enrich.retry', {
          module: 'admin', message: 'AI 补全重试后成功',
          data: { batch_id: batchId, attempts: result.attempts },
        });
      }
      for (const item of batch) {
        const row = rows.find((entry) => entry.id === item.word_id);
        if (!row) continue;
        const returned = byId.get(item.word_id)?.fields || {};
        let anySuggestion = false;
        for (const field of row.missing_fields) {
          if (fieldHasValue(row, field)) continue;
          let storeField = field;
          const suggestion = returned[field];
          let value = suggestion?.value ?? null;
          let status = suggestion?.status === 'suggested' && value !== null ? 'suggested' : 'unknown';
          let confidence = Number.isFinite(Number(suggestion?.confidence)) ? Number(suggestion.confidence) : 0;
          let reason = String(suggestion?.reason || (suggestion ? '' : '模型未返回该字段'));
          if (status !== 'suggested') value = null;
          if (status === 'suggested') {
            const validation = validateSuggestedField(row, field, value);
            if (!validation.ok) {
              status = 'unknown';
              reason = `业务校验未通过：${validation.error}`;
              value = null;
              confidence = 0;
            } else {
              value = validation.value;
              // R-1：如“没有阴性形式”改写为 feminine_kind=none。
              if (validation.rewrite) {
                storeField = validation.rewrite.field;
                value = validation.rewrite.value;
              }
            }
          }
          const id = `sug_${crypto.randomUUID()}`;
          db.prepare(`
            INSERT OR REPLACE INTO word_enrichment_suggestions (
              id, batch_id, word_id, field, suggested_value, confidence, reason, status,
              model, prompt_version, attempt_count, last_error, next_retry_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          `).run(
            id, batchId, row.id, storeField, JSON.stringify(value), confidence, reason, status,
            result.model || null, result.promptVersion || llm.enrichPromptVersion || null,
            result.attempts || 1, null, now, now,
          );
          suggestions.push({
            id, batch_id: batchId, word_id: row.id, lesson_id: row.lesson_id,
            lemma: row.lemma, pos_raw: row.pos_raw, pos_label: row.pos_label, sense_zh: row.sense_zh,
            field: storeField, field_label: FIELD_LABELS[storeField] || storeField,
            original: row[storeField] ?? null, suggested_value: value, confidence, reason, status,
            attempt_count: result.attempts || 1,
          });
          anySuggestion = true;
        }
        if (anySuggestion) {
          db.prepare("UPDATE word_senses SET enrichment_status = 'suggested' WHERE id = ?").run(row.id);
        }
      }
      logger?.info('admin.word.enrich.suggest', {
        module: 'admin', message: '生成 AI 补全建议',
        data: { batch_id: batchId, words: batch.length, attempts: result.attempts || 0 },
      });
    }
    const status = failed.length ? (suggestions.length ? 'enrichment_partial' : 'enrichment_failed') : 'enrichment_suggested';
    db.prepare(`
      INSERT INTO import_batches (
        id, file_name, file_hash, lesson_numbers, rows, inserted, updated, skipped, errors, warnings,
        result_json, status, created_at, created_by, enrichment_json, retry_count, last_error
      ) VALUES (?, 'AI 词库补全', NULL, ?, ?, 0, 0, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      batchId, JSON.stringify([...new Set(rows.map((row) => row.lesson_id))]), rows.length,
      failed.length, JSON.stringify({
        candidates: rows.length, suggestions: suggestions.length, failed: failed.length,
      }), status, now, String(adminId || ''),
      JSON.stringify({
        model: llm.model, prompt_version: llm.enrichPromptVersion || null,
        attempts: maxAttempts, failed, last_error: lastError,
      }), maxAttempts, lastError,
    );
    audit(adminId, 'word.enrich.preview', batchId, {
      candidates: rows.length, suggestions: suggestions.length, failed: failed.length, attempts: maxAttempts,
    }, ip);
    logger?.info('admin.word.enrich.preview', {
      module: 'admin', message: 'AI 词库补全建议完成',
      data: { batch_id: batchId, candidates: rows.length, suggestions: suggestions.length, failed: failed.length },
    });
    return {
      ok: true, available: true, batch_id: batchId, candidates: rows.length,
      suggestions: suggestions.sort((a, b) => a.lesson_id - b.lesson_id || a.lemma.localeCompare(b.lemma)),
      failed, attempts: maxAttempts,
      marked_needs_review: failed.map((item) => item.word_id),
      model: llm.model, prompt_version: llm.enrichPromptVersion || null,
      llm_mode: llm.mode?.() || null,
    };
  }

  async function commitEnrichment(payload = {}, { adminId, ip, requestId } = {}) {
    if (Object.prototype.hasOwnProperty.call(payload, 'api_key')) {
      throw Object.assign(new Error('api_key_not_allowed'), { status: 400 });
    }
    const batchId = String(payload.batch_id || '').trim();
    if (!batchId) throw Object.assign(new Error('batch_id_required'), { status: 400 });
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    if (!batch) throw Object.assign(new Error('batch_not_found'), { status: 404 });
    const rows = db.prepare('SELECT * FROM word_enrichment_suggestions WHERE batch_id = ? ORDER BY word_id, field').all(batchId);
    if (!rows.length) return { ok: true, accepted: 0, rejected: 0, skipped: 0, errors: [] };
    const decisions = payload.decisions && typeof payload.decisions === 'object' ? payload.decisions : {};
    const auto = payload.auto === true || payload.auto === '1';
    const threshold = Number(payload.threshold ?? 0.85);
    const accepted = [];
    const rejected = [];
    const skipped = [];
    const errors = [];
    const now = nowIso();
    for (const suggestion of rows) {
      if (suggestion.status !== 'suggested' && suggestion.status !== 'unknown') {
        skipped.push({ id: suggestion.id, reason: 'already_processed' });
        continue;
      }
      const decision = decisions[suggestion.id] ?? decisions[String(suggestion.id)];
      const action = typeof decision === 'string' ? decision : decision?.action || (auto ? 'accept' : null);
      if (!action) continue;
      if (action === 'reject') {
        db.prepare("UPDATE word_enrichment_suggestions SET status = 'rejected', updated_at = ? WHERE id = ?")
          .run(now, suggestion.id);
        rejected.push({ id: suggestion.id, word_id: suggestion.word_id, field: suggestion.field });
        audit(adminId, 'word.enrich.reject', suggestion.word_id, { batch_id: batchId, field: suggestion.field }, ip);
        logger?.info('admin.word.enrich.reject', {
          module: 'admin', message: '拒绝 AI 建议',
          data: { word_id: suggestion.word_id, field: suggestion.field, batch_id: batchId },
        });
        continue;
      }
      const isAuto = auto && !decision;
      if (isAuto) {
        const field = suggestion.field;
        if (field === 'h_aspire') { skipped.push({ id: suggestion.id, reason: 'h_aspire_requires_manual_accept' }); continue; }
        if (suggestion.status !== 'suggested' || Number(suggestion.confidence) < threshold) {
          skipped.push({ id: suggestion.id, reason: 'low_confidence' }); continue;
        }
      }
      const word = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(suggestion.word_id);
      if (!word) { skipped.push({ id: suggestion.id, reason: 'word_not_found' }); continue; }
      if (word.deleted_at) { skipped.push({ id: suggestion.id, reason: 'word_archived' }); continue; }
      const modified = decision && typeof decision === 'object' && decision.value !== undefined;
      const acceptSource = (decision && typeof decision === 'object' && decision.source === 'ai_accepted')
        ? 'ai_accepted' : (modified || suggestion.field === 'h_aspire' ? 'admin' : 'ai_accepted');
      const value = modified ? decision.value : parseSuggestedValue(suggestion.suggested_value);
      if (value === null || value === undefined) { skipped.push({ id: suggestion.id, reason: 'value_required' }); continue; }
      const validation = validateSuggestedField(word, suggestion.field, value);
      if (!validation.ok) {
        errors.push({ id: suggestion.id, word_id: word.id, field: suggestion.field, error: validation.error });
        continue;
      }
      // R-3：阴性补全会把答案从单形式改成成对（single→pair）时，不允许自动接受。
      if (isAuto && suggestion.field === 'feminine_form' && !validation.rewrite
        && String(word.pos_raw || '').startsWith('n.') && String(word.gender || '') === 'm'
        && !String(word.answer_display || '').includes(',')) {
        skipped.push({ id: suggestion.id, reason: 'feminine_shape_change_requires_manual_accept' });
        continue;
      }
      const applyField = validation.rewrite ? validation.rewrite.field : suggestion.field;
      const applyValue = validation.rewrite ? validation.rewrite.value : validation.value;
      try {
        updateWord(word.id, { [applyField]: applyValue }, {
          adminId, ip, fieldSource: acceptSource,
        });
        db.prepare(`
          UPDATE word_enrichment_suggestions SET status = 'accepted', suggested_value = ?, updated_at = ?
          WHERE id = ?
        `).run(JSON.stringify(applyValue), now, suggestion.id);
        accepted.push({ id: suggestion.id, word_id: word.id, field: applyField, value: applyValue });
        audit(adminId, 'word.enrich.accept', word.id, {
          batch_id: batchId, field: applyField, value: applyValue,
          source: acceptSource,
        }, ip);
        logger?.info('admin.word.enrich.accept', {
          module: 'admin', message: '接受 AI 建议',
          data: {
            word_id: word.id, field: applyField,
            source: acceptSource, batch_id: batchId,
          },
        });
      } catch (error) {
        errors.push({ id: suggestion.id, word_id: word.id, field: suggestion.field, error: error.message });
        logger?.warn('admin.word.enrich.fail', {
          module: 'admin', message: '接受 AI 建议失败',
          data: { word_id: word.id, field: suggestion.field, error: String(error.message).slice(0, 120) },
        });
      }
    }
    try {
      db.prepare(`
        UPDATE import_batches SET status = 'enrichment_committed', result_json = ?
        WHERE id = ?
      `).run(JSON.stringify({
        accepted: accepted.length, rejected: rejected.length, skipped: skipped.length, errors: errors.length,
      }), batchId);
    } catch { /* ignore */ }
    hydrateContentFromDb(content, db);
    audit(adminId, 'word.enrich.commit', batchId, {
      accepted: accepted.length, rejected: rejected.length, skipped: skipped.length, errors,
    }, ip);
    logger?.info('admin.word.enrich.accept', {
      module: 'admin', message: '提交 AI 补全建议',
      data: { batch_id: batchId, accepted: accepted.length, rejected: rejected.length, errors: errors.length },
    });
    return {
      ok: true, batch_id: batchId, accepted, rejected, skipped, errors,
      accepted_count: accepted.length, rejected_count: rejected.length,
      skipped_count: skipped.length, error_count: errors.length,
    };
  }

  function getEnrichmentBatch(batchId, { adminId, ip } = {}) {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    if (!batch) throw Object.assign(new Error('batch_not_found'), { status: 404 });
    const suggestions = db.prepare(`
      SELECT s.*, w.lemma, w.lesson_id, w.pos_raw, w.answer_display, w.gender, w.feminine_form,
        w.plural_form, w.h_aspire, w.elision, w.context_text, w.article_mode,
        w.possessive_person, w.possessor_number, w.possessed_gender, w.possessed_number,
        w.starts_with_vowel_or_mute_h
      FROM word_enrichment_suggestions s
      LEFT JOIN word_senses w ON w.id = s.word_id
      WHERE s.batch_id = ?
      ORDER BY w.lesson_id, w.in_lesson_order, s.field
    `).all(batchId);
    audit(adminId, 'word.enrich.batch', batchId, { suggestions: suggestions.length }, ip);
    return {
      batch: {
        ...batch,
        lesson_numbers: (() => { try { return JSON.parse(batch.lesson_numbers || '[]'); } catch { return []; } })(),
        result: (() => { try { return JSON.parse(batch.result_json || '{}'); } catch { return {}; } })(),
        enrichment: (() => { try { return JSON.parse(batch.enrichment_json || '{}'); } catch { return {}; } })(),
      },
      suggestions: suggestions.map((row) => ({
        id: row.id, batch_id: row.batch_id, word_id: row.word_id, lesson_id: row.lesson_id,
        lemma: row.lemma, field: row.field, field_label: FIELD_LABELS[row.field] || row.field,
        original: row[row.field] ?? null, suggested_value: parseSuggestedValue(row.suggested_value),
        confidence: row.confidence, reason: row.reason, status: row.status,
        model: row.model, prompt_version: row.prompt_version,
        attempt_count: row.attempt_count, last_error: row.last_error,
        next_retry_at: row.next_retry_at, created_at: row.created_at, updated_at: row.updated_at,
      })),
    };
  }

  function unlockLesson(id, { adminId, ip }) {
    // 解锁规则收紧：手动解锁课次已停用；唯一解锁方式是前一课全部生词学完（自动解锁）。
    throw Object.assign(new Error('manual_unlock_disabled'), { status: 400 });
  }

  function recompute({ adminId, ip }) {
    const repaired = repairStageZero(db);
    const progress = recomputeUserProgress(db, {
      date: localDate(new Date(), timeZone), goal: dailyGoal(),
    });
    services.ensureLessonUnlocks(null);
    audit(adminId, 'recompute', 'progress', { repaired_stage_zero: repaired, progress }, ip);
    return { ok: true, repaired_stage_zero: repaired, progress };
  }

  function listWords({ status = 'needs_review', limit = 100, scope = null } = {}) {
    const max = Math.min(500, Number(limit) || 100);
    let rows;
    if (scope === 'possessive') {
      rows = db.prepare("SELECT * FROM word_senses WHERE pos_raw LIKE 'adj.poss.%' AND deleted_at IS NULL ORDER BY lesson_id, in_lesson_order LIMIT ?").all(max);
    } else if (status) {
      rows = db.prepare('SELECT * FROM word_senses WHERE review_status = ? AND deleted_at IS NULL ORDER BY lesson_id, in_lesson_order LIMIT ?').all(status, max);
    } else {
      rows = db.prepare('SELECT * FROM word_senses WHERE deleted_at IS NULL ORDER BY lesson_id, in_lesson_order LIMIT ?').all(max);
    }
    return rows.map((row) => {
      let possessive = null;
      if (isPossessiveEntry(row)) {
        const statusInfo = possessiveContextStatus(row);
        possessive = {
          ...possessiveFieldsOf(row),
          context_complete: statusInfo.context_complete,
          complete: statusInfo.complete,
          form_mismatch: statusInfo.form_mismatch,
          missing: statusInfo.missing,
          context_missing: statusInfo.context_missing,
          expected_form: statusInfo.expected_form,
          prompt_context_zh: statusInfo.prompt_context_zh,
          matches_lemma: statusInfo.expected_form
            ? normalizeKey(statusInfo.expected_form) === normalizeKey(row.lemma)
            : false,
        };
      }
      return {
        id: row.id, lesson_id: row.lesson_id, in_lesson_order: row.in_lesson_order,
        lemma: row.lemma, raw_french: row.raw_french, raw_pos: row.pos_raw, sense_zh: row.sense_zh,
        gender: row.gender, feminine_form: row.feminine_form, entry_type: row.entry_type,
        proper_noun: Boolean(row.proper_noun), h_aspire: Boolean(row.h_aspire), elision: Boolean(row.elision),
        review_status: row.review_status, answer_display: row.answer_display,
        possessive,
        grammar_tags: (() => { try { return JSON.parse(row.grammar_tags || '[]'); } catch { return []; } })(),
      };
    });
  }

  function updateLesson(id, patch, { adminId, ip }) {
    const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(Number(id));
    if (!lesson) throw Object.assign(new Error('lesson_not_found'), { status: 404 });
    if (patch.title !== undefined) {
      const title = String(patch.title || '').trim();
      if (!title) throw Object.assign(new Error('invalid_title'), { status: 400 });
      db.prepare('UPDATE lessons SET title = ? WHERE id = ?').run(title, Number(id));
    }
    if (patch.theme !== undefined) db.prepare('UPDATE lessons SET theme = ? WHERE id = ?').run(String(patch.theme || ''), Number(id));
    if (patch.grammar_tags !== undefined) {
      const tags = Array.isArray(patch.grammar_tags) ? patch.grammar_tags : [];
      db.prepare('UPDATE lessons SET grammar_tags = ? WHERE id = ?').run(JSON.stringify(tags), Number(id));
    }
    if (patch.unlocked !== undefined) {
      // 解锁规则收紧：unlocked 不再允许手动修改，由“前一课全部生词学完”自动解锁。
      throw Object.assign(new Error('manual_unlock_disabled'), { status: 400 });
    }
    audit(adminId, 'lesson.update', String(id), patch, ip);
    return { ok: true };
  }

  function compareSeed({ adminId, ip } = {}) {
    const state = seedState(db);
    const inFile = contentSeedHash(content);
    const counts = {
      sql_words: db.prepare('SELECT COUNT(*) AS n FROM word_senses').get().n,
      json_words: content.words.length,
      sql_lessons: db.prepare('SELECT COUNT(*) AS n FROM lessons').get().n,
      json_lessons: content.lessons.length,
      admin_import: db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE content_origin = 'admin_import'").get().n,
      manual: db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE content_origin = 'manual'").get().n,
    };
    audit(adminId, 'seed.compare', 'words_json', { in_sync: state?.seed_hash === inFile }, ip);
    return {
      seed_state: state,
      in_sync: Boolean(state?.seed_hash && state.seed_hash === inFile),
      json_hash: inFile,
      counts,
      authority: 'sql',
    };
  }

  function applySeed({ adminId, ip } = {}) {
    const dir = process.env.APP_DATA_DIR || path.resolve('data');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    const backupFile = path.join(dir, 'backups', `seed-before-${Date.now()}.json`);
    fs.writeFileSync(backupFile, JSON.stringify({
      exported_at: nowIso(),
      word_senses: db.prepare('SELECT * FROM word_senses').all(),
      lessons: db.prepare('SELECT * FROM lessons').all(),
      verbs: db.prepare('SELECT * FROM verbs').all(),
      verb_forms: db.prepare('SELECT * FROM verb_forms').all(),
    }, null, 2));
    const result = initializeContent(db, content, { force: true });
    ensureWordOrder(db);
    hydrateContentFromDb(content, db);
    services.ensureLessonUnlocks(null);
    audit(adminId, 'seed.apply', 'words_json', { backup: backupFile, ...result }, ip);
    return { ok: true, backup: backupFile, ...result };
  }

  function validateVerbForms(forms, { reflexive = false } = {}) {
    if (!Array.isArray(forms) || forms.length !== 6) return 'forms_required_six';
    const cleaned = forms.map((form) => String(form || '').trim().toLowerCase());
    if (cleaned.some((form) => !form || form.length > 60)) return 'invalid_form';
    if (cleaned.some((form) => /[.!?;,]/.test(form))) return 'invalid_form_punctuation';
    if (reflexive) {
      const prefixes = ["me ", "m'", "m’", 'te ', "t'", 't’', 'se ', "s'", 's’', 'nous ', 'vous '];
      if (cleaned.some((form) => !prefixes.some((prefix) => form.startsWith(prefix)))) {
        return 'reflexive_pronoun_required';
      }
    } else if (cleaned.some((form) => /\s/.test(form) && !/^j['’]/.test(form))) {
      return 'subject_pronoun_not_allowed';
    }
    return null;
  }

  function verbRowFor(id) {
    return db.prepare(`
      SELECT v.*, w.id AS word_id, w.lesson_id AS word_lesson
      FROM verbs v LEFT JOIN word_senses w ON w.lemma = v.lemma AND w.deleted_at IS NULL
      WHERE v.id = ?
    `).get(String(id));
  }

  async function conjugateVerb(id, { adminId, ip } = {}) {
    const verb = verbRowFor(id);
    if (!verb) throw Object.assign(new Error('verb_not_found'), { status: 404 });
    if (!llm || typeof llm.generateConjugation !== 'function') {
      throw Object.assign(new Error('llm_not_configured'), { status: 503 });
    }
    try {
      const info = services?.llmInfo?.();
      if (info && info.available === false) throw new Error('llm_not_configured');
    } catch (error) {
      throw Object.assign(new Error(error.message || 'llm_not_configured'), { status: 503 });
    }
    const result = await llm.generateConjugation({
      lemma: verb.lemma,
      verb_group: verb.verb_group,
      reflexive: Boolean(verb.reflexive),
      requestId: crypto.randomUUID(),
    });
    if (!result.available || result.error) {
      db.prepare(`
        UPDATE verbs SET conjugation_status = 'failed', conjugation_error = ? WHERE id = ?
      `).run(String(result.error || 'llm_not_configured').slice(0, 500), verb.id);
      audit(adminId, 'verb.conjugate.fail', verb.id, { error: result.error }, ip);
      return { ok: false, error: result.error || 'llm_not_configured', attempts: result.attempts || 0 };
    }
    const data = result.data || {};
    const error = validateVerbForms(data.forms, { reflexive: Boolean(data.reflexive) });
    if (error) {
      db.prepare(`
        UPDATE verbs SET conjugation_status = 'failed', conjugation_error = ? WHERE id = ?
      `).run(error, verb.id);
      audit(adminId, 'verb.conjugate.fail', verb.id, { error }, ip);
      return { ok: false, error, attempts: result.attempts || 0 };
    }
    const at = nowIso();
    const groupValue = [1, 2, 3].includes(Number(data.verb_group)) ? Number(data.verb_group) : (Number(verb.verb_group) || null);
    withTransaction(db, () => {
      db.prepare('DELETE FROM verb_forms WHERE verb_id = ? AND mood = ? AND tense = ?').run(verb.id, 'indicatif', 'présent');
      const insert = db.prepare(`
        INSERT INTO verb_forms (verb_id, mood, tense, person, form, accepted_json, elision_required, generated_by)
        VALUES (?, 'indicatif', 'présent', ?, ?, '[]', 0, 'ai')
      `);
      for (let i = 0; i < data.forms.length; i += 1) {
        insert.run(verb.id, ['je', 'tu', 'il', 'nous', 'vous', 'ils'][i], String(data.forms[i]).trim());
      }
      db.prepare(`
        UPDATE verbs SET verb_group = ?, reflexive = ?, conjugation_status = 'complete',
          conjugation_error = NULL, generated_by = 'ai', note = ? WHERE id = ?
      `).run(
        groupValue ? String(groupValue) : null,
        data.reflexive ? 1 : 0,
        String(data.notes || verb.note || '').slice(0, 500), verb.id,
      );
      if (verb.word_id) db.prepare('UPDATE word_senses SET updated_at = ? WHERE id = ?').run(at, verb.word_id);
    });
    hydrateContentFromDb(content, db);
    audit(adminId, 'verb.conjugate.accept', verb.id, { forms: 6, attempts: result.attempts || 0 }, ip);
    logger?.info('admin.verb.conjugate', {
      module: 'admin', message: 'AI 生成并写入变位',
      data: { verb_id: verb.id, attempts: result.attempts || 0 },
    });
    return { ok: true, verb_id: verb.id, forms: data.forms, verb_group: groupValue, reflexive: Boolean(data.reflexive) };
  }

  function updateVerbForms(id, { forms, adminId, ip } = {}) {
    const verb = verbRowFor(id);
    if (!verb) throw Object.assign(new Error('verb_not_found'), { status: 404 });
    const error = validateVerbForms(forms, { reflexive: Boolean(verb.reflexive) });
    if (error) throw Object.assign(new Error(error), { status: 400 });
    withTransaction(db, () => {
      db.prepare('DELETE FROM verb_forms WHERE verb_id = ? AND mood = ? AND tense = ?').run(verb.id, 'indicatif', 'présent');
      const insert = db.prepare(`
        INSERT INTO verb_forms (verb_id, mood, tense, person, form, accepted_json, elision_required, generated_by)
        VALUES (?, 'indicatif', 'présent', ?, ?, '[]', 0, 'admin')
      `);
      for (let i = 0; i < forms.length; i += 1) {
        insert.run(verb.id, ['je', 'tu', 'il', 'nous', 'vous', 'ils'][i], String(forms[i]).trim());
      }
      db.prepare(`
        UPDATE verbs SET conjugation_status = 'complete', conjugation_error = NULL, generated_by = 'admin' WHERE id = ?
      `).run(verb.id);
    });
    hydrateContentFromDb(content, db);
    audit(adminId, 'verb.forms.update', verb.id, { forms: 6 }, ip);
    return { ok: true, verb_id: verb.id, forms: forms.map((form) => String(form).trim()) };
  }

  function listVerbForms(id) {
    const verb = verbRowFor(id);
    if (!verb) throw Object.assign(new Error('verb_not_found'), { status: 404 });
    const forms = db.prepare(`
      SELECT person, form, accepted_json, generated_by FROM verb_forms
      WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'
      ORDER BY id
    `).all(verb.id);
    return {
      verb: {
        id: verb.id, lemma: verb.lemma, lesson: verb.lesson, verb_group: [1, 2, 3].includes(Number(verb.verb_group)) ? Number(verb.verb_group) : null,
        reflexive: Boolean(verb.reflexive), source: verb.source,
        conjugation_status: verb.conjugation_status || 'complete',
        conjugation_error: verb.conjugation_error || '',
      },
      forms: forms.map((row) => ({
        person: row.person, form: row.form, generated_by: row.generated_by || null,
      })),
    };
  }

  function listAdminVerbs() {
    const rows = db.prepare(`
      SELECT v.*, w.id AS word_id, w.draft,
        (SELECT COUNT(*) FROM verb_forms f WHERE f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent') AS forms_count,
        (SELECT introduced_at FROM user_word_state s WHERE s.word_id = w.id) AS introduced_at
      FROM verbs v LEFT JOIN word_senses w ON w.lemma = v.lemma AND w.deleted_at IS NULL
      ORDER BY v.lesson, v.lemma
    `).all();
    return rows.map((row) => ({
      id: row.id, lemma: row.lemma, lesson: row.lesson, verb_group: [1, 2, 3].includes(Number(row.verb_group)) ? Number(row.verb_group) : null,
      reflexive: Boolean(row.reflexive), source: row.source,
      supplementary: row.source === 'supplementary' || Boolean(row.supplementary),
      forms_count: Number(row.forms_count || 0),
      conjugation_status: row.conjugation_status || 'complete',
      conjugation_error: row.conjugation_error || '',
      word_id: row.word_id || null,
      draft: Boolean(row.draft),
      learned: Boolean(row.introduced_at),
    }));
  }

  async function completeMissingConjugations({ adminId, ip, limit = 20 } = {}) {
    const available = (() => {
      try {
        const info = services?.llmInfo?.();
        if (info && info.available === false) return false;
      } catch { /* ignore */ }
      return Boolean(llm && typeof llm.generateConjugation === 'function');
    })();
    if (!available) return { ok: false, error: 'llm_not_configured', attempted: 0, completed: [], failed: [] };
    const rows = db.prepare(`
      SELECT v.id, v.lemma FROM verbs v
      JOIN lessons l ON l.id = v.lesson AND l.archived_at IS NULL
      WHERE v.conjugation_status = 'missing'
        AND NOT EXISTS (
          SELECT 1 FROM verb_forms f
          WHERE f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent'
        )
      ORDER BY v.lesson, v.lemma
      LIMIT ?
    `).all(Math.max(1, Math.min(50, Number(limit) || 20)));
    const completed = [];
    const failed = [];
    for (const row of rows) {
      const result = await conjugateVerb(row.id, { adminId, ip });
      if (result.ok) completed.push({ id: row.id, lemma: row.lemma, verb_group: result.verb_group });
      else failed.push({ id: row.id, lemma: row.lemma, error: result.error });
    }
    if (completed.length) {
      hydrateContentFromDb(content, db);
      logger?.info('admin.verb.backfill.complete', {
        module: 'admin', message: '自动补全缺失变位',
        data: { attempted: rows.length, completed: completed.length, failed: failed.length },
      });
    }
    return { ok: true, attempted: rows.length, completed, failed };
  }

  function deleteSupplementaryVerb(id, { adminId, ip } = {}) {
    const verb = verbRowFor(id);
    if (!verb) throw Object.assign(new Error('verb_not_found'), { status: 404 });
    if (!(verb.source === 'supplementary' || verb.supplementary)) {
      throw Object.assign(new Error('not_supplementary_verb'), { status: 400 });
    }
    const at = nowIso();
    let deletedWord = false;
    withTransaction(db, () => {
      db.prepare('DELETE FROM verb_forms WHERE verb_id = ?').run(verb.id);
      db.prepare('DELETE FROM verbs WHERE id = ?').run(verb.id);
      if (verb.word_id) {
        db.prepare(`
          UPDATE word_senses SET deleted_at = ?, draft = 0, updated_at = ? WHERE id = ?
        `).run(at, at, verb.word_id);
        deletedWord = true;
      }
    });
    hydrateContentFromDb(content, db);
    audit(adminId, 'verb.supplementary.delete', verb.id, {
      lemma: verb.lemma, word_id: verb.word_id || null, deleted_word: deletedWord,
    }, ip);
    logger?.info('admin.verb.delete', {
      module: 'admin', message: '删除补充动词',
      data: { verb_id: verb.id, lemma: verb.lemma, word_id: verb.word_id || null },
    });
    return { ok: true, verb_id: verb.id, lemma: verb.lemma, word_id: verb.word_id || null, deleted_word: deletedWord };
  }

  async function autoConjugateBatch(importBatchId, { adminId, ip } = {}) {
    const rows = db.prepare(`
      SELECT id, lemma FROM word_senses
      WHERE import_batch_id = ? AND deleted_at IS NULL AND entry_type = 'word' AND pos_raw LIKE 'v.%'
    `).all(importBatchId);
    const results = [];
    for (const row of rows) {
      const verb = db.prepare('SELECT id FROM verbs WHERE lemma = ? ORDER BY id LIMIT 1').get(row.lemma);
      if (!verb) continue;
      try {
        const result = await conjugateVerb(verb.id, { adminId, ip });
        results.push({ verb_id: verb.id, lemma: row.lemma, ...result });
      } catch (error) {
        results.push({ verb_id: verb.id, lemma: row.lemma, ok: false, error: error.message });
      }
    }
    return results;
  }

  async function createSupplementaryVerb(payload = {}, { adminId, ip } = {}) {
    const lemma = String(payload.lemma || '').trim().toLowerCase();
    if (!lemma || !/^[a-zà-ÿœæ'’ -]+$/i.test(lemma)) {
      throw Object.assign(new Error('invalid_lemma'), { status: 400 });
    }
    const group = Number(payload.verb_group);
    if (![1, 2, 3].includes(group)) throw Object.assign(new Error('invalid_verb_group'), { status: 400 });
    const groupText = String(group);
    const existing = db.prepare('SELECT id FROM verbs WHERE lemma = ?').get(lemma);
    if (existing) throw Object.assign(new Error('verb_already_exists'), { status: 409 });
    const now = nowIso();
    db.prepare(`
      INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
      VALUES (99, '补充动词', '补充动词', '[]', 1, ?, 'supplementary')
      ON CONFLICT(id) DO UPDATE SET unlocked = 1, unlocked_at = COALESCE(lessons.unlocked_at, excluded.unlocked_at)
    `).run(now);
    const maxOrder = db.prepare('SELECT COALESCE(MAX(in_lesson_order), 0) AS n FROM word_senses WHERE lesson_id = 99').get().n;
    const word = createWord(99, {
      lemma,
      pos_raw: 'v.',
      sense_zh: payload.sense_zh || '补充动词',
      in_lesson_order: maxOrder + 1,
      entry_type: 'word',
      review_status: 'active',
      context_zh: payload.context_zh || null,
    }, { adminId, ip });
    db.prepare(`
      UPDATE word_senses SET source = 'supplementary', content_origin = 'manual', note = ? WHERE id = ?
    `).run(String(payload.note || '补充动词，可由 AI 生成现在时变位').slice(0, 500), word.id);
    const existingVerb = db.prepare('SELECT id FROM verbs WHERE lemma = ? LIMIT 1').get(lemma);
    const verbId = existingVerb?.id || `supp-v-${crypto.randomUUID().slice(0, 12)}`;
    if (existingVerb) {
      db.prepare(`
        UPDATE verbs SET lesson = 99, verb_group = ?, reflexive = ?, supplementary = 1,
          source = 'supplementary', conjugation_status = 'missing', generated_by = NULL
        WHERE id = ?
      `).run(groupText, payload.reflexive ? 1 : 0, verbId);
    } else {
      db.prepare(`
        INSERT INTO verbs (id, lemma, lesson, verb_group, is_common, reflexive, supplementary, h_aspire, h_muet, note, source, conjugation_status, generated_by)
        VALUES (?, ?, 99, ?, 0, ?, 1, 0, 0, '', 'supplementary', 'missing', NULL)
      `).run(verbId, lemma, groupText, payload.reflexive ? 1 : 0);
    }
    const state = defaultState(word.id);
    state.introduced_at = now;
    state.introduced_on = localDate(new Date(), timeZone);
    state.stage = 1;
    state.known = payload.learned === false ? 0 : 1;
    state.srs_enabled = 1;
    state.sentence_ready = 1;
    state.due_at = now;
    saveState(db, state);
    hydrateContentFromDb(content, db);
    audit(adminId, 'verb.supplementary.create', verbId, { lemma, verb_group: group, word_id: word.id }, ip);
    let conjugated = null;
    if (payload.auto_conjugate !== false) {
      conjugated = await conjugateVerb(verbId, { adminId, ip });
    }
    return { ok: true, word, verb: verbRowFor(verbId), conjugated };
  }

  function listSupplementaryNouns({ category = '', q = '' } = {}) {
    const rows = db.prepare(`
      SELECT id, lesson_id, in_lesson_order, lemma, pos_raw, gender, article_mode,
        answer_display, accepted_json, sense_zh, h_aspire, h_aspire_state, note,
        source, content_origin, updated_at
      FROM word_senses
      WHERE lesson_id = ? AND deleted_at IS NULL
      ORDER BY in_lesson_order ASC, id ASC
    `).all(SUPPLEMENTARY_NOUNS_LESSON);
    const catMap = new Map();
    for (const r of rows) {
      const cat = String(r.note || '未分类').trim() || '未分类';
      catMap.set(cat, (catMap.get(cat) || 0) + 1);
    }
    const categories = [...catMap.entries()].map(([name, count]) => ({ name, count }));
    const catFilter = String(category || '').trim();
    const query = String(q || '').trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (catFilter && String(r.note || '未分类').trim() !== catFilter) return false;
      if (query) {
        const hay = `${r.lemma} ${r.answer_display} ${r.sense_zh} ${r.note || ''} ${r.pos_raw}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    }).map((r) => ({
      id: r.id,
      order: r.in_lesson_order,
      lemma: r.lemma,
      pos_raw: r.pos_raw,
      gender: r.gender,
      article_mode: r.article_mode,
      answer_display: r.answer_display,
      accepted: safeJsonArray(r.accepted_json),
      sense_zh: r.sense_zh,
      h_aspire: Boolean(r.h_aspire),
      h_aspire_state: r.h_aspire_state || 'not_applicable',
      category: String(r.note || '未分类').trim() || '未分类',
      source: r.source,
      content_origin: r.content_origin,
    }));
    return {
      lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
      total: rows.length,
      filtered: filtered.length,
      categories,
      nouns: filtered,
    };
  }

  function createSupplementaryNoun(payload = {}, { adminId, ip } = {}) {
    const lemma = String(payload.lemma || '').trim().replace(/\s+/g, ' ');
    if (!lemma || !/^[a-zà-ÿœæ'’ -]+$/i.test(lemma)) {
      throw Object.assign(new Error('invalid_lemma'), { status: 400 });
    }
    const posRaw = String(payload.pos_raw || 'n.m.').trim();
    if (!['n.m.', 'n.f.', 'n.m.pl.', 'n.f.pl.'].includes(posRaw)) {
      throw Object.assign(new Error('invalid_pos_raw'), { status: 400 });
    }
    const senseZh = String(payload.sense_zh || '').trim();
    if (!senseZh) {
      throw Object.assign(new Error('missing_sense_zh'), { status: 400 });
    }
    const category = String(payload.category || '其他物品').trim().slice(0, 60) || '其他物品';
    const gender = /^n\.f\./i.test(posRaw) ? 'f' : 'm';
    const hAspire = Boolean(payload.h_aspire);
    const f = buildSupplementaryNounFields({ lemma, pos_raw: posRaw, gender, h_aspire: hAspire });
    const nkey = wordNaturalKey(SUPPLEMENTARY_NOUNS_LESSON, f.lemma, f.pos_raw);
    const existing = db.prepare('SELECT id FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL').get(nkey);
    if (existing) {
      throw Object.assign(new Error('noun_already_exists'), { status: 409 });
    }
    const now = nowIso();
    const id = `supp-n98-m-${crypto.randomUUID().slice(0, 10)}`;
    const acceptedJson = JSON.stringify(f.accepted);
    let order = 1;
    withTransaction(db, () => {
      db.prepare(`
        INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
        VALUES (?, '补充名词', '现实生活物品（食物、厨具、家电与量词）', '["articles","gender_number"]', 1, ?, 'supplementary')
        ON CONFLICT(id) DO UPDATE SET unlocked = 1, unlocked_at = COALESCE(lessons.unlocked_at, excluded.unlocked_at)
      `).run(SUPPLEMENTARY_NOUNS_LESSON, now);
      const maxOrder = db.prepare('SELECT COALESCE(MAX(in_lesson_order), 0) AS n FROM word_senses WHERE lesson_id = ?').get(SUPPLEMENTARY_NOUNS_LESSON).n;
      order = Number(maxOrder) + 1;
      db.prepare(`
        INSERT INTO word_senses (
          id, lesson_id, in_lesson_order, lemma, pos_raw, kind, entry_type,
          gender, gender_applicable, article_mode, answer_display, accepted_json,
          accepted_article_variants, sense_zh, grammar_tags, source, content_origin,
          h_aspire, h_aspire_state, note, review_status, draft,
          natural_key, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, 'word', 'word',
          ?, 1, ?, ?, ?,
          ?, ?, '["articles","gender_number"]', 'supplementary', 'manual',
          ?, ?, ?, 'ready', 0,
          ?, ?
        )
      `).run(
        id, SUPPLEMENTARY_NOUNS_LESSON, order, f.lemma, f.pos_raw,
        f.gender, f.article_mode, f.answer_display, acceptedJson,
        acceptedJson, senseZh,
        f.h_aspire ? 1 : 0, f.h_aspire_state, category,
        nkey, now,
      );
      db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)').run(id, f.lemma, 'lemma');
    });
    hydrateContentFromDb(content, db);
    invalidateStats('noun.supplementary.create');
    audit(adminId, 'noun.supplementary.create', id, { lemma: f.lemma, pos_raw: f.pos_raw, category }, ip);
    logger?.info('admin.noun.create', {
      module: 'admin', message: '新增补充名词',
      data: { id, lemma: f.lemma, pos_raw: f.pos_raw, category },
    });
    return {
      ok: true,
      noun: {
        id,
        order,
        lemma: f.lemma,
        pos_raw: f.pos_raw,
        gender: f.gender,
        article_mode: f.article_mode,
        answer_display: f.answer_display,
        accepted: f.accepted,
        sense_zh: senseZh,
        h_aspire: f.h_aspire,
        h_aspire_state: f.h_aspire_state,
        category,
        source: 'supplementary',
        content_origin: 'manual',
      },
    };
  }

  function deleteSupplementaryNoun(id, { adminId, ip } = {}) {
    const row = db.prepare(`
      SELECT id, lemma, pos_raw, lesson_id, source FROM word_senses
      WHERE id = ? AND lesson_id = ? AND deleted_at IS NULL
    `).get(String(id), SUPPLEMENTARY_NOUNS_LESSON);
    if (!row) throw Object.assign(new Error('noun_not_found'), { status: 404 });
    const at = nowIso();
    db.prepare('UPDATE word_senses SET deleted_at = ?, draft = 0, updated_at = ? WHERE id = ?').run(at, at, row.id);
    hydrateContentFromDb(content, db);
    invalidateStats('noun.supplementary.delete');
    audit(adminId, 'noun.supplementary.delete', row.id, { lemma: row.lemma, pos_raw: row.pos_raw }, ip);
    logger?.info('admin.noun.delete', {
      module: 'admin', message: '删除补充名词',
      data: { id: row.id, lemma: row.lemma },
    });
    return { ok: true, id: row.id, lemma: row.lemma };
  }

  // x-v7：导入批次的后端自动补全队列。状态持久化在 import_batches，刷新/关闭页面不影响；
  // 服务重启时 resumeAutoEnrichment() 会重新排队未完成批次。
  function queueAutoEnrichment(batchId, { adminId, ip, force = false } = {}) {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(String(batchId));
    if (!batch) throw Object.assign(new Error('import_batch_not_found'), { status: 404 });
    if (batch.enrichment_state === 'active' && !force) return { queued: false, state: 'active' };
    if (autoJobs.has(batch.id)) return { queued: false, state: 'enriching' };
    if (force || batch.enrichment_state === 'failed') {
      db.prepare(`
        UPDATE import_batches SET enrichment_state = 'parsed', last_enrich_error = NULL,
          ready_for_activation_at = NULL, enrich_progress_json = NULL WHERE id = ?
      `).run(batch.id);
    }
    autoJobs.add(batch.id);
    setImmediate(() => {
      runAutoEnrichment(batch.id, { adminId, ip })
        .catch((error) => {
          const message = String(error?.message || 'enrichment_failed');
          db.prepare(`
            UPDATE import_batches SET enrichment_state = 'failed', last_enrich_error = ?, enrich_progress_json = ?
            WHERE id = ?
          `).run(message.slice(0, 800), JSON.stringify({ error: message.slice(0, 800) }), batch.id);
          logger?.error('admin.import.enrich.fail', {
            module: 'admin', message: '自动补全失败',
            data: { batch_id: batch.id, error: message.slice(0, 200) },
          });
        })
        .finally(() => autoJobs.delete(batch.id));
    });
    return { queued: true, state: 'parsed' };
  }

  async function runAutoEnrichment(batchId, { adminId, ip } = {}) {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(String(batchId));
    if (!batch) throw new Error('import_batch_not_found');
    if (batch.enrichment_state === 'active') return { ok: true, state: 'active' };
    const startedAt = nowIso();
    db.prepare(`
      UPDATE import_batches SET enrichment_state = 'enriching',
        auto_enrich_started_at = COALESCE(auto_enrich_started_at, ?),
        enrich_attempt_count = enrich_attempt_count + 1,
        last_enrich_error = NULL
      WHERE id = ?
    `).run(startedAt, batch.id);
    logger?.info('admin.import.enrich.start', {
      module: 'admin', message: '开始自动补全导入批次',
      data: { batch_id: batch.id, attempt: (batch.enrich_attempt_count || 0) + 1 },
    });

    const rows = db.prepare(`
      SELECT * FROM word_senses WHERE import_batch_id = ? AND deleted_at IS NULL
      ORDER BY in_lesson_order, id
    `).all(batch.id);
    if (!rows.length) {
      db.prepare(`
        UPDATE import_batches SET enrichment_state = 'ready_for_activation',
          ready_for_activation_at = ?, enrich_progress_json = ? WHERE id = ?
      `).run(nowIso(), JSON.stringify({ words: 0, fields_applied: 0 }), batch.id);
      return { ok: true, state: 'ready_for_activation' };
    }

    const preview = await previewEnrichment({ batch_id: batch.id, _auto: true }, { adminId, ip });
    if (preview.candidates === 0) {
      const at = nowIso();
      db.prepare(`UPDATE word_senses SET review_status = 'active', updated_at = ? WHERE import_batch_id = ?`).run(at, batch.id);
      db.prepare(`UPDATE import_batches SET enrichment_state = 'ready_for_activation', ready_for_activation_at = ?, enrich_progress_json = ? WHERE id = ?`)
        .run(at, JSON.stringify({ words: rows.length, suggestions: 0, accepted: 0, failed_fields: 0 }), batch.id);
      return { ok: true, state: 'ready_for_activation' };
    }
    if (!preview.available) throw new Error(preview.error || 'llm_not_configured');
    if (preview.failed?.length) throw new Error(`llm_batch_failed:${preview.failed.length}`);

    const suggestions = preview.suggestions || [];
    const verification = {};
    const highRiskWords = new Map();
    for (const suggestion of suggestions) {
      if (!['gender', 'h_aspire'].includes(suggestion.field)) continue;
      if (!highRiskWords.has(suggestion.word_id)) {
        highRiskWords.set(suggestion.word_id, {
          word_id: suggestion.word_id,
          lemma: suggestion.lemma,
          pos_raw: suggestion.pos_raw,
          pos_label: suggestion.pos_label,
          sense_zh: suggestion.sense_zh,
          gender: suggestion.original,
          feminine_form: null,
          h_aspire: null,
          missing_fields: [],
        });
      }
      highRiskWords.get(suggestion.word_id).missing_fields.push(suggestion.field);
    }
    if (highRiskWords.size && llm && typeof llm.enrichWords === 'function') {
      try {
        const verified = await llm.enrichWords({ words: [...highRiskWords.values()], verify: true });
        for (const item of verified.data || []) {
          for (const [field, suggestion] of Object.entries(item.fields || {})) {
            if (suggestion && suggestion.status === 'suggested') {
              verification[`${item.word_id}:${field}`] = suggestion.value;
            }
          }
        }
      } catch (error) {
        logger?.warn('admin.import.enrich.verify_fail', {
          module: 'admin', message: '二次校验失败，敏感字段转 unknown',
          data: { batch_id: batch.id, error: String(error.message || error).slice(0, 160) },
        });
      }
    }

    const decisions = {};
    const unknownNotes = [];
    for (const suggestion of suggestions) {
      const key = `${suggestion.word_id}:${suggestion.field}`;
      const verified = Object.prototype.hasOwnProperty.call(verification, key) ? verification[key] : undefined;
      if (suggestion.field === 'h_aspire') {
        const rule = ruleHAspire(suggestion.lemma);
        if (rule !== null) {
          decisions[suggestion.id] = { action: 'accept', value: rule, source: 'admin' };
          verification[key] = rule;
        } else if (verified === suggestion.suggested_value && suggestion.status === 'suggested') {
          decisions[suggestion.id] = { action: 'accept', value: verified, source: 'ai_accepted' };
          verification[key] = verified;
        } else {
          unknownNotes.push({ word_id: suggestion.word_id, field: suggestion.field, reason: 'h_aspire_verification_mismatch' });
        }
      } else if (suggestion.field === 'gender') {
        const rule = ruleGenderFor(suggestion.lemma, content, suggestion.pos_raw);
        if (verified !== undefined && String(verified) === String(suggestion.suggested_value)) {
          decisions[suggestion.id] = 'accept';
        } else if (rule) {
          decisions[suggestion.id] = { action: 'accept', value: rule, source: 'admin' };
          verification[key] = rule;
        } else {
          unknownNotes.push({ word_id: suggestion.word_id, field: suggestion.field, reason: 'gender_verification_mismatch' });
        }
      } else if (suggestion.field === 'feminine_form') {
        // 阴性形式风险最高：只生成建议，绝不自动写入答案。
        unknownNotes.push({ word_id: suggestion.word_id, field: suggestion.field, reason: 'feminine_requires_manual_review' });
      } else if (suggestion.status === 'suggested' && suggestion.suggested_value !== null) {
        decisions[suggestion.id] = 'accept';
      }
    }

    let commit = { accepted: [], skipped: [], errors: [] };
    if (Object.keys(decisions).length) {
      commit = await commitEnrichment({ batch_id: preview.batch_id, decisions, _auto: true }, { adminId, ip });
    }
    for (const error of commit.errors || []) {
      unknownNotes.push({
        word_id: error.word_id, field: error.field,
        reason: `commit_failed:${error.error}`,
      });
    }

    // 终态：可选字段仍为 unknown 的只进 quality_notes/optional_missing；needs_review 只保留硬错误。
    const finalAt = nowIso();
    let needsReviewCount = 0;
    for (const row of rows) {
      const current = wordRow(row.id);
      const status = fieldStatusFor(current);
      const optional = optionalMissingFields({ ...current, field_status: JSON.stringify(status) });
      const notes = [];
      if (optional.length) notes.push({ code: 'optional_missing', fields: optional, note: '可选字段未知/缺失，不阻塞启用' });
      for (const item of unknownNotes.filter((note) => note.word_id === row.id)) {
        notes.push({ code: item.reason, field: item.field, note: '二次校验不一致，保留 unknown' });
      }
      const active = hardErrors(current).length ? 'needs_review' : 'active';
      if (active === 'needs_review') needsReviewCount += 1;
      db.prepare(`
        UPDATE word_senses SET
          review_status = ?, enrichment_status = ?, field_status = ?,
          optional_missing = ?, quality_notes = ?, ai_verification = ?, updated_at = ?
        WHERE id = ?
      `).run(
        active, active === 'active' ? 'complete' : 'needs_review',
        JSON.stringify(status), JSON.stringify(optional), JSON.stringify(notes),
        JSON.stringify({
          verified: Object.fromEntries(Object.entries(verification).filter(([key]) => key.startsWith(`${row.id}:`))),
          unknown: unknownNotes.filter((note) => note.word_id === row.id),
        }),
        finalAt, row.id,
      );
    }
    const conjugation = await autoConjugateBatch(batch.id, { adminId, ip });
    const progress = {
      words: rows.length,
      suggestions: suggestions.length,
      accepted: commit.accepted?.length || 0,
      failed_fields: unknownNotes.length,
      verification: Object.keys(verification).length,
      attempts: preview.attempts || 0,
      conjugation,
    };
    // 先落 ready_for_activation 终态，再视条件自动启用（activateImport 会把它推进到 active）。
    db.prepare(`
      UPDATE import_batches SET enrichment_state = 'ready_for_activation',
        ready_for_activation_at = ?, last_enrich_error = NULL, enrich_progress_json = ?
      WHERE id = ?
    `).run(finalAt, JSON.stringify(progress), batch.id);
    // 自动启用：补全完成且无硬错误时直接激活（x-v7 的手动启用改为默认自动化；
    // 有 needs_review 词条或设置关闭时保留 ready_for_activation 等待管理员处理）。
    const autoActivate = getSettings(db).auto_activate_import !== false;
    if (autoActivate && needsReviewCount === 0) {
      try {
        await activateImport(batch.id, { adminId, ip });
        progress.activation = 'auto';
        db.prepare('UPDATE import_batches SET enrich_progress_json = ? WHERE id = ?')
          .run(JSON.stringify(progress), batch.id);
      } catch (error) {
        progress.activation = `auto_failed:${String(error?.message || error).slice(0, 120)}`;
        db.prepare('UPDATE import_batches SET enrich_progress_json = ? WHERE id = ?')
          .run(JSON.stringify(progress), batch.id);
      }
    } else {
      progress.activation = needsReviewCount > 0 ? `deferred_needs_review:${needsReviewCount}` : 'manual';
      db.prepare('UPDATE import_batches SET enrich_progress_json = ? WHERE id = ?')
        .run(JSON.stringify(progress), batch.id);
    }
    hydrateContentFromDb(content, db);
    audit(adminId, 'import.enrich.complete', batch.id, progress, ip);
    logger?.info('admin.import.enrich.complete', {
      module: 'admin', message: '自动补全完成', data: { batch_id: batch.id, ...progress },
    });
    return { ok: true, state: 'ready_for_activation', progress };
  }

  function getImportBatch(id) {
    const row = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(String(id));
    if (!row) throw Object.assign(new Error('import_batch_not_found'), { status: 404 });
    const counts = db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN draft = 1 THEN 1 ELSE 0 END) AS drafts,
        SUM(CASE WHEN draft = 0 AND deleted_at IS NULL THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN review_status = 'needs_review' THEN 1 ELSE 0 END) AS needs_review,
        SUM(CASE WHEN COALESCE(optional_missing, '[]') <> '[]' THEN 1 ELSE 0 END) AS optional_missing
      FROM word_senses WHERE import_batch_id = ? AND deleted_at IS NULL
    `).get(String(id));
    return {
      batch: {
        ...row,
        lesson_numbers: (() => { try { return JSON.parse(row.lesson_numbers || '[]'); } catch { return []; } })(),
        progress: (() => { try { return JSON.parse(row.enrich_progress_json || 'null'); } catch { return null; } })(),
      },
      counts: {
        total: Number(counts.total || 0), drafts: Number(counts.drafts || 0),
        active: Number(counts.active || 0), needs_review: Number(counts.needs_review || 0),
        optional_missing: Number(counts.optional_missing || 0),
      },
      can_activate: ['ready_for_activation', 'failed'].includes(row.enrichment_state),
      can_activate_without_enrichment: row.enrichment_state === 'failed',
      can_reenrich: ['failed', 'ready_for_activation'].includes(row.enrichment_state),
    };
  }

  function activateImport(id, { adminId, ip } = {}) {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(String(id));
    if (!batch) throw Object.assign(new Error('import_batch_not_found'), { status: 404 });
    if (batch.enrichment_state === 'active') return { ok: true, already_active: true };
    if (!['ready_for_activation', 'failed'].includes(batch.enrichment_state)) {
      throw Object.assign(new Error(`import_not_ready:${batch.enrichment_state}`), { status: 409 });
    }
    const at = nowIso();
    withTransaction(db, () => {
      db.prepare(`
        UPDATE word_senses SET draft = 0, deleted_at = NULL, questions_stale = 0, updated_at = ?
        WHERE import_batch_id = ? AND deleted_at IS NULL
      `).run(at, batch.id);
      db.prepare("UPDATE import_batches SET enrichment_state = 'active', status = 'active' WHERE id = ?").run(batch.id);
      for (const lesson of new Set((() => { try { return JSON.parse(batch.lesson_numbers || '[]'); } catch { return []; } })())) {
        db.prepare('UPDATE lessons SET archived_at = NULL WHERE id = ?').run(Number(lesson));
        // 解锁规则收紧：激活导入不再解锁；由“前一课全部生词学完”自动解锁。
      }
    });
    hydrateContentFromDb(content, db);
    services.ensureLessonUnlocks?.(null);
    audit(adminId, 'import.activate', batch.id, {
      lessons: batch.lesson_numbers,
      skipped_ai: batch.enrichment_state === 'failed',
    }, ip);
    return { ok: true, state: 'active', batch_id: batch.id, skipped_ai: batch.enrichment_state === 'failed' };
  }

  function reEnrichImport(id, { adminId, ip } = {}) {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(String(id));
    if (!batch) throw Object.assign(new Error('import_batch_not_found'), { status: 404 });
    if (batch.enrichment_state === 'active') throw Object.assign(new Error('import_already_active'), { status: 409 });
    db.prepare(`
      UPDATE import_batches SET enrichment_state = 'parsed', last_enrich_error = NULL,
        ready_for_activation_at = NULL, enrich_progress_json = NULL WHERE id = ?
    `).run(batch.id);
    const queued = queueAutoEnrichment(batch.id, { adminId, ip, force: true });
    audit(adminId, 'import.enrich.retry', batch.id, queued, ip);
    return { ok: true, ...queued };
  }

  function resumeAutoEnrichment() {
    const rows = db.prepare(`
      SELECT id FROM import_batches WHERE enrichment_state IN ('parsed', 'enriching')
      ORDER BY created_at ASC LIMIT 20
    `).all();
    for (const row of rows) {
      if (!autoJobs.has(row.id)) {
        autoJobs.add(row.id);
        setImmediate(() => {
          runAutoEnrichment(row.id, {})
            .catch((error) => {
              db.prepare(`
                UPDATE import_batches SET enrichment_state = 'failed', last_enrich_error = ? WHERE id = ?
              `).run(String(error.message || error).slice(0, 800), row.id);
            })
            .finally(() => autoJobs.delete(row.id));
        });
      }
    }
    return { resumed: rows.length };
  }

  return {
    hasAdmin: () => adminCount() > 0,
    setup, login, logout, sessionInfo, stats, statsSnapshot, invalidateStats, statsCacheInfo,
    previewImport, commitImport, importHistory, updateWord, updateLesson, listWords,
    previewPossessive,
    listLessonWords, exportLessonWords, lessonDeleteImpact, createWord,
    archiveLesson, restoreLesson, archiveWord, restoreWord, batchWords,
    previewEnrichment, commitEnrichment, getEnrichmentBatch,
    queueAutoEnrichment, getImportBatch, activateImport, reEnrichImport, resumeAutoEnrichment,
    createSupplementaryVerb, deleteSupplementaryVerb, completeMissingConjugations, listAdminVerbs, conjugateVerb, updateVerbForms, listVerbForms, autoConjugateBatch,
    listSupplementaryNouns, createSupplementaryNoun, deleteSupplementaryNoun,
    unlockLesson, recompute, compareSeed, applySeed, audit,
    lessonLockImpact, lockLessonLearning, unlockLessonLearning, activityQuality,
  };
}

export const adminConstants = { BASE_PREPOSITIONS, MAX_CSV_BYTES, MAX_ROWS };
