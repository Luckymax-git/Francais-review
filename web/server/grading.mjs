/**
 * 判分层：单词、动词变位、活动、自由造句本地校验。
 * 规则来自需求 2.3、2.4、3.2、4.6、5.2、7.4。
 */
import {
  comparisonKey, normalizeKey, nfc, stripAccents, tokenizeFrench, truncate,
} from './text.mjs';
import { splitCommaParts, sameMultiset } from './utils.mjs';
import {
  evaluateNounAnswer, isNounAnswerEntry,
} from './nouns.mjs';
import {
  isPossessiveEntry, possessiveContextStatus, possessiveNoteZh,
} from './possessive.mjs';
import { gradeMorphologyQuestion } from './morphology-questions.mjs';
import { gradeContrastPairQuestion } from './contrast-questions.mjs';
import { gradeMatchPairsQuestion, joinTileTexts } from './duolingo-questions.mjs';

const SUBJECT_PRONOUNS = ['je', 'j', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles'];
const SUBJECT_FOR_PERSON = {
  je: ['je', "j'"],
  tu: ['tu'],
  il: ['il', 'elle', 'on'],
  nous: ['nous'],
  vous: ['vous'],
  ils: ['ils', 'elles'],
};

const partsOf = splitCommaParts;

/**
 * 比较输入与可接受答案。
 * @returns {{correct:boolean, warning:string|null, accent:boolean, softC:boolean, reason:string|null}}
 */
export function matchAccepted(raw, accepted, { pair = false } = {}) {
  const rawKey = comparisonKey(raw);
  if (!rawKey) return { correct: false, warning: null, accent: false, softC: false, reason: 'empty' };
  const acceptedKeys = accepted.map((a) => comparisonKey(a)).filter(Boolean);
  if (acceptedKeys.includes(rawKey)) {
    // 规范化会去掉撇号后的空格；这里仅提示，不影响判定。
    const warning = /[’']\s/.test(nfc(raw))
      ? '法语省音后通常不加空格，例如 j’appelle。'
      : null;
    return { correct: true, warning, accent: false, softC: false, reason: null };
  }
  if (pair) {
    const rawParts = partsOf(rawKey);
    if (rawParts.length > 1 && acceptedKeys.some((a) => sameMultiset(rawParts, partsOf(a)))) {
      return { correct: true, warning: null, accent: false, softC: false, reason: null };
    }
  }
  for (const a of acceptedKeys) {
    if (stripAccents(rawKey) === stripAccents(a)) {
      return { correct: false, warning: null, accent: true, softC: false, reason: 'accent' };
    }
    if (rawKey.replace(/ç/g, 'c') === a.replace(/ç/g, 'c')) {
      return { correct: false, warning: null, accent: true, softC: true, reason: 'accent' };
    }
  }
  return { correct: false, warning: null, accent: false, softC: false, reason: 'mismatch' };
}

function nounForms(entry) {
  const forms = new Set([comparisonKey(entry.lemma)]);
  if (entry.feminine_form) forms.add(comparisonKey(entry.feminine_form));
  if (entry.plural_form) forms.add(comparisonKey(entry.plural_form));
  return forms;
}

function looksLikeMissingArticle(rawKey, entry) {
  if (!entry.pos_raw?.startsWith('n.')) return false;
  if (entry.article_mode === 'none') return false;
  return nounForms(entry).has(rawKey);
}

function looksLikeCompressedFeminine(rawKey, entry) {
  const expected = comparisonKey(entry.answer_display);
  if (!expected.includes(',')) return false;
  const rawParts = partsOf(rawKey);
  const expParts = partsOf(expected);
  if (rawParts.length !== 2 || expParts.length !== 2) return false;
  const [rawM, rawF] = rawParts;
  const [expM, expF] = expParts;
  if (rawM !== expM) return false;
  return rawF.length < expF.length && expF.toLowerCase().endsWith(rawF.toLowerCase());
}

function possessiveWrongHint(entry, expectedForm, rawKey) {
  const personIndex = Number(entry?.possessive_person) - 1;
  if (personIndex >= 0 && personIndex <= 2) {
    const masculine = ['mon', 'ton', 'son'][personIndex];
    const feminine = ['ma', 'ta', 'sa'][personIndex];
    if (expectedForm === masculine && rawKey === feminine) {
      return '阴性单数、元音或哑音 h 开头名词前用 mon/ton/son。';
    }
    if (expectedForm === feminine && rawKey === masculine) {
      return '阴性单数、辅音开头名词前用 ma/ta/sa；元音或哑音 h 开头才用 mon/ton/son。';
    }
  }
  if (rawKey.includes(' ')) return '只填主有形容词本身，不重复名词。';
  return '';
}

/**
 * 单词卡判分。
 * @param question 服务端生成的题目（含 type / options / expected / accepted / entry）
 * @param raw 学习者输入
 */
export function gradeWord(question, raw) {
  if (question.type === 'match_pairs') {
    return gradeMatchPairsQuestion(question, raw);
  }
  const normalizedRaw = question.type === 'tile_spell' && Array.isArray(raw) ? joinTileTexts(raw) : raw;
  const answer = truncate(normalizedRaw, 300);
  const entry = question.entry;
  const accepted = question.accepted || [entry?.answer_display || ''];
  const pair = question.pair === true;

  if (question.type === 'mcq_zh_fr'
    || question.type === 'mcq_fr_zh'
    || question.type === 'audio_mcq'
    || question.type === 'context_discover'
    || question.type === 'triage_mcq') {
    const rawKey = comparisonKey(answer);
    const correctKey = comparisonKey(question.correct_option);
    const correct = rawKey === correctKey;
    return {
      correct,
      feedback_type: correct ? 'correct' : 'wrong',
      message: correct ? '' : `正确答案是「${question.correct_option}」。`,
      expected: question.correct_option,
      warning: null,
    };
  }

  if (question.type === 'gender_article_drill' || question.type === 'form_transform') {
    return gradeMorphologyQuestion(question, answer);
  }
  if (question.type === 'contrast_pair') {
    return gradeContrastPairQuestion(question, raw);
  }

  const isDictation = question.type === 'dictation' || question.type === 'audio_dictation' || question.type === 'tile_spell';

  // x-v5：名词默写的接受集合按性、数、省音生成；定冠词与不定冠词都接受。
  if (isDictation && isNounAnswerEntry(entry)) {
    if (question.type === 'audio_dictation' && question.spoken_form) {
      const spokenKey = comparisonKey(question.spoken_form);
      const rawKey = comparisonKey(answer);
      if (rawKey === spokenKey) {
        return {
          correct: true,
          feedback_type: 'correct',
          message: '',
          expected: question.spoken_form,
          warning: null,
          note: entry.note || '',
          noun: {
            accepted: true,
            matched_variant: question.spoken_form,
            accepted_variants: [question.spoken_form],
            gender_correct: true,
            number_correct: true,
          },
        };
      }
    }
    const evaluated = evaluateNounAnswer(entry, answer);
    if (question.type === 'audio_dictation' && question.spoken_form && evaluated.correct) {
      return {
        correct: false,
        feedback_type: 'article',
        message: `音频朗读的是「${question.spoken_form}」，请按听到的冠词写出。`,
        expected: question.spoken_form,
        warning: null,
        note: entry.note || '',
        noun: { ...evaluated, accepted: false },
      };
    }
    const expected = question.expected_display || entry.answer_display || evaluated.expected || '';
    const noun = {
      accepted: evaluated.correct,
      matched_variant: evaluated.matched_variant,
      accepted_variants: evaluated.accepted_variants,
      gender_correct: evaluated.gender_correct,
      number_correct: evaluated.number_correct,
    };
    if (evaluated.correct) {
      const display = entry.answer_display || expected;
      const matchedKey = comparisonKey(evaluated.matched_variant || '');
      const alternative = display && matchedKey !== comparisonKey(display)
        ? `正确。${display} 也可以。`
        : '';
      return {
        correct: true,
        feedback_type: evaluated.feedback_type === 'spacing' ? 'spacing' : 'correct',
        message: evaluated.warning || alternative,
        expected,
        warning: evaluated.warning || null,
        note: entry.note || '',
        noun,
      };
    }
    return {
      correct: false,
      feedback_type: evaluated.feedback_type === 'empty' ? 'empty' : evaluated.feedback_type,
      message: evaluated.message,
      expected,
      warning: null,
      note: entry.note || '',
      noun,
    };
  }

  // x-v5：主有形容词必须有完整语境；题干只给语境，答案只填形式本身。
  if (isDictation && isPossessiveEntry(entry)) {
    const status = possessiveContextStatus(entry);
    const expectedForm = status.expected_form || entry.possessive_form || '';
    const possessive = {
      expected_form: expectedForm || null,
      context_provided: status.complete,
      accepted: false,
      prompt_context_zh: status.prompt_context_zh,
    };
    const rawKey = comparisonKey(answer);
    if (!status.complete || !expectedForm) {
      return {
        correct: false,
        feedback_type: 'context_missing',
        message: '该词条缺少主有语境，不能出主有形容词默写题。',
        expected: '',
        warning: null,
        note: '',
        possessive,
      };
    }
    if (!rawKey) {
      return {
        correct: false, feedback_type: 'empty', message: '还没有输入答案。', expected: expectedForm, possessive,
      };
    }
    const acceptedForms = [expectedForm];
    if (entry.prompt_noun) acceptedForms.push(`${expectedForm} ${entry.prompt_noun}`);
    const acceptedKeys = acceptedForms.map((value) => comparisonKey(value)).filter(Boolean);
    if (acceptedKeys.includes(rawKey)) {
      return {
        correct: true,
        feedback_type: 'correct',
        message: '',
        expected: expectedForm,
        warning: null,
        note: possessiveNoteZh(entry),
        possessive: { ...possessive, accepted: true },
      };
    }
    const accentHit = acceptedKeys.some((value) => stripAccents(rawKey) === stripAccents(value));
    if (accentHit) {
      return {
        correct: false,
        feedback_type: 'accent',
        message: '拼写接近，但重音或拼写符号不正确。',
        expected: expectedForm,
        warning: null,
        note: possessiveNoteZh(entry),
        possessive,
      };
    }
    return {
      correct: false,
      feedback_type: 'wrong',
      message: `正确答案是「${expectedForm}」。${possessiveWrongHint(entry, expectedForm, rawKey)}`,
      expected: expectedForm,
      warning: null,
      note: possessiveNoteZh(entry),
      possessive,
    };
  }

  const result = matchAccepted(answer, accepted, { pair });
  if (result.correct) {
    return {
      correct: true,
      feedback_type: result.warning ? 'spacing' : 'correct',
      message: result.warning || '',
      expected: question.expected_display || entry?.answer_display || '',
      warning: result.warning || null,
    };
  }

  const expected = question.expected_display || entry?.answer_display || accepted[0] || '';
  if (result.reason === 'empty') {
    return { correct: false, feedback_type: 'empty', message: '还没有输入答案。', expected };
  }
  if (result.reason === 'accent') {
    return {
      correct: false,
      feedback_type: 'accent',
      message: result.softC
        ? '拼写接近，但ç错了：ç 下面的软音符必须写出来。'
        : '拼写接近，但重音（é、è、ê、à、ç 等）不正确。重音错误也算错。',
      expected,
    };
  }
  const rawKey = comparisonKey(answer);
  if (looksLikeMissingArticle(rawKey, entry)) {
    return {
      correct: false,
      feedback_type: 'article',
      message: '名词答案要写出可听辨冠词，例如 le / la / un / une。',
      expected,
    };
  }
  if (looksLikeCompressedFeminine(rawKey, entry)) {
    return {
      correct: false,
      feedback_type: 'feminine',
      message: '阴性形式要写完整，不能只写词尾（如 grande，而不是 grande 的缩略）。',
      expected,
    };
  }
  return {
    correct: false,
    feedback_type: 'wrong',
    message: question.note ? `正确答案是「${expected}」。提示：${question.note}` : `正确答案是「${expected}」。`,
    expected,
  };
}

/** 去除自反代词，用于提示“别忘了自反代词”。 */
function stripReflexive(form) {
  return comparisonKey(form).replace(/^(m'|t'|s'|nous |vous |se )/, '');
}

/**
 * 动词变位判分（需求 3.2）。
 */
export function gradeVerb(question, raw) {
  const answer = truncate(raw, 200);
  const rawKey = comparisonKey(answer);
  const expectedKey = comparisonKey(question.expected);
  const accepted = [question.expected, ...(question.accepted || [])];
  const displaySubject = question.display_subject;

  if (!rawKey) return { correct: false, feedback_type: 'empty', message: '还没有输入答案。', expected: question.expected };

  // 把主语写进答案
  const subjectForms = SUBJECT_FOR_PERSON[question.person] || [];
  const startsWithSubject = subjectForms.some((s) => (
    rawKey === s
    || rawKey.startsWith(`${s} `)
    || rawKey.startsWith(`${s}'`)
    || (s === "j'" && rawKey.startsWith("j'"))
  ));
  if (!question.reflexive && startsWithSubject) {
    return {
      correct: false,
      feedback_type: 'subject',
      message: `只填谓语部分，不要重复主语。题干已经显示「${displaySubject}」。`,
      expected: question.expected,
    };
  }
  if (question.reflexive && rawKey === `${normalizeKey(displaySubject)} ${expectedKey}`) {
    return {
      correct: false,
      feedback_type: 'subject',
      message: `只填谓语部分，不要重复主语。题干已经显示「${displaySubject}」。`,
      expected: question.expected,
    };
  }
  if (question.reflexive && rawKey.endsWith(` ${expectedKey}`)) {
    return {
      correct: false,
      feedback_type: 'subject',
      message: `只填谓语部分，不要重复主语。题干已经显示「${displaySubject}」。`,
      expected: question.expected,
    };
  }

  const result = matchAccepted(answer, accepted);
  if (result.correct) {
    return {
      correct: true,
      feedback_type: result.warning ? 'spacing' : 'correct',
      message: result.warning || '',
      expected: question.expected,
    };
  }
  if (result.reason === 'accent') {
    return {
      correct: false,
      feedback_type: 'accent',
      message: result.softC ? 'ç 写错了：软音符必须保留。' : '重音或拼写不正确，请对照正确答案的重音符号。',
      expected: question.expected,
    };
  }
  if (question.reflexive && stripReflexive(answer) === stripReflexive(question.expected)) {
    return {
      correct: false,
      feedback_type: 'reflexive',
      message: '自反代词不能省略：答案必须包含 m’/t’/s’/nous/vous 等自反代词。',
      expected: question.expected,
    };
  }
  if (question.person === 'je' && !question.reflexive && /^j'|^j\s/.test(rawKey)) {
    return {
      correct: false,
      feedback_type: 'elision',
      message: '答案不含 j’，只填谓语部分；题干已经显示省音后的「j’」。',
      expected: question.expected,
    };
  }
  return {
    correct: false,
    feedback_type: 'wrong',
    message: `正确答案是「${question.expected}」。${question.note ? `提示：${question.note}` : ''}`,
    expected: question.expected,
  };
}

const CONTRACTED = new Set(['du', 'au', 'des', 'aux', 'de la', 'à la', 'de l\'', 'à l\'']);
const ELIDED = new Set(["d'", "de l'", "à l'"]);

function classifyPrepositionError(raw, expected) {
  const rawKey = comparisonKey(raw);
  const expKey = comparisonKey(expected);
  if (stripAccents(rawKey) === stripAccents(expKey)) return '重音';
  if (rawKey.replace(/ç/g, 'c') === expKey.replace(/ç/g, 'c')) return '重音';
  if (ELIDED.has(expKey) && ['de', 'à', 'd', 'a'].includes(rawKey)) return '省音';
  if (CONTRACTED.has(expKey) && ['de', 'à', 'd', 'a'].includes(rawKey)) return '缩合';
  if (['de', 'des'].includes(rawKey) && ['de', 'des'].includes(expKey)) return '缩合';
  if (['en', 'dans'].includes(rawKey) && ['en', 'dans'].includes(expKey)) return '语义';
  if (['à', 'en', 'dans'].includes(rawKey) && ['à', 'en', 'dans'].includes(expKey)) return '语义';
  return '语法';
}

export function gradeActivity(item, raw) {
  const answer = truncate(raw, 100);
  const rawKey = comparisonKey(answer);
  const expKey = comparisonKey(item.answer);
  if (rawKey === expKey) {
    return { correct: true, error_type: null, expected: item.answer, message: '' };
  }
  if (!rawKey) return { correct: false, error_type: '语法', expected: item.answer, message: '还没有填写介词。' };
  if (stripAccents(rawKey) === stripAccents(expKey)) {
    return { correct: false, error_type: '重音', expected: item.answer, message: '重音符号不正确。' };
  }
  return {
    correct: false,
    error_type: classifyPrepositionError(answer, item.answer),
    expected: item.answer,
    message: '',
  };
}

/**
 * 量词填空判分：
 * - 比较走 comparisonKey（基于 normalizeKey，剥离零宽字符、统一撇号/大小写/空格）；
 * - 只写量词（如 bol）算对；写正确性别冠词 + 量词（如 un bol）也算对；
 * - 写错性别冠词 + 量词（如 une bol）判错，并给出阴阳性反馈；
 * - 仅重音不同（如 boite vs boîte）判错并提示重音。
 */
export function gradeMeasureWord(item, raw, { gender = null } = {}) {
  const answer = truncate(raw, 100);
  const rawKey = comparisonKey(answer);
  const expKey = comparisonKey(item.answer);
  if (!rawKey) {
    return { correct: false, error_type: '语法', expected: item.answer, message: '还没有填写量词。' };
  }
  let resolvedGender = gender;
  if (!resolvedGender) {
    const m = String(item.sentence || '').match(/\b(un|une)\s+___/i);
    if (m) resolvedGender = m[1].toLowerCase() === 'une' ? 'f' : 'm';
  }
  const expectedArticle = resolvedGender === 'f' ? 'une' : resolvedGender === 'm' ? 'un' : null;
  const wrongArticles = resolvedGender === 'f' ? ['un', 'le'] : resolvedGender === 'm' ? ['une', 'la'] : [];
  const genderLabel = resolvedGender === 'f' ? '阴性' : '阳性';

  if (rawKey === expKey || (expectedArticle && rawKey === `${expectedArticle} ${expKey}`)) {
    return { correct: true, error_type: null, expected: item.answer, message: '' };
  }
  if (wrongArticles.some((art) => rawKey === `${art} ${expKey}` || stripAccents(rawKey) === stripAccents(`${art} ${expKey}`))) {
    return {
      correct: false,
      error_type: '阴阳性',
      expected: item.answer,
      message: `${item.answer} 是${genderLabel}，用 ${expectedArticle}（冠词已在句中给出，只填 ${item.answer} 即可）。`,
    };
  }
  if (
    stripAccents(rawKey) === stripAccents(expKey)
    || rawKey.replace(/ç/g, 'c') === expKey.replace(/ç/g, 'c')
    || (expectedArticle && stripAccents(rawKey) === stripAccents(`${expectedArticle} ${expKey}`))
  ) {
    return {
      correct: false,
      error_type: '重音',
      expected: item.answer,
      message: '拼写接近，但重音符号不正确（如 boîte 的 î 必须写出来）。',
    };
  }
  return {
    correct: false,
    error_type: '语义',
    expected: item.answer,
    message: '',
  };
}

/**
 * 自由造句本地校验（x-v3）：只检查非空、长度、标点/空白、复制题干和目标词提示。
 * 不判超纲、不限制词形；目标词是否命中由 target_used 与 LLM 共同判断。
 */
export function localFreeWriteCheck(text, entry, { maxLength = 200, extraTargetForms = [], promptText = '' } = {}) {
  const reasons = [];
  const raw = String(text || '');
  if (raw.trim().length > maxLength) reasons.push('too_long');
  const value = truncate(raw, maxLength);
  const key = comparisonKey(value);
  const punctuationOnly = Boolean(value.trim()) && /^[\p{P}\p{S}\s]+$/u.test(value);
  if (!key && !punctuationOnly) reasons.push('empty');
  if (punctuationOnly) reasons.push('punctuation_only');
  if (key && promptText && key === comparisonKey(promptText)) reasons.push('copied_prompt');
  const tokens = tokenizeFrench(value);

  const targetForms = new Set();
  if (entry) {
    targetForms.add(comparisonKey(entry.lemma));
    if (entry.feminine_form) targetForms.add(comparisonKey(entry.feminine_form));
    if (entry.plural_form) targetForms.add(comparisonKey(entry.plural_form));
    for (const a of entry.accepted || []) targetForms.add(comparisonKey(a.replace(/^(le|la|les|un|une|l')\s+/i, '')));
  }
  for (const form of extraTargetForms) targetForms.add(comparisonKey(form));
  const tokenKeys = tokens.map(comparisonKey);
  const targetUsed = entry?.kind === 'phrase'
    ? key.includes(comparisonKey(entry.lemma))
    : tokenKeys.some((t) => targetForms.has(t));

  return {
    ok: reasons.length === 0,
    reasons,
    target_used: targetUsed,
    unknown: [],
    normalized: key,
  };
}
