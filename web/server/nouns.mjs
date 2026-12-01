/**
 * x-v5：名词冠词接受集合（需求第 1 节）。
 *
 * 判定目标改为“名词拼写 + 冠词性数一致 + 省音规则”：
 *  - 定冠词与不定冠词默认都接受；
 *  - 元音/哑音 h 开头只接受 un/une（l' 不作为考性别的答案）；
 *  - h aspiré 不省音，le/un、la/une 都接受；
 *  - 阴阳两式的名词接受同冠词类型的成对答案，不接受混合冠词对。
 *
 * 这里生成的是“接受集合”和“错因诊断”，不是单一标准答案字符串。
 */
import { comparisonKey, nfc, stripAccents } from './text.mjs';
import { createLruCache, safeJsonArray, sameMultiset, splitCommaParts } from './utils.mjs';
import { isNounPos } from './pos-schema.mjs';

const VOWEL_START = /^[aeiouàâäéèêëîïôöùûüÿœæ]/i;
const variantCache = createLruCache(2048);
const ARTICLE_INFO = {
  le: { type: 'def', gender: 'm', number: 'sg' },
  la: { type: 'def', gender: 'f', number: 'sg' },
  les: { type: 'def', gender: null, number: 'pl' },
  un: { type: 'indef', gender: 'm', number: 'sg' },
  une: { type: 'indef', gender: 'f', number: 'sg' },
  des: { type: 'indef', gender: null, number: 'pl' },
  // R-5：部分冠词与缩合冠词也是合法冠词（du temps / de la musique / au cinéma / aux vacances）。
  du: { type: 'part', gender: 'm', number: 'sg' },
  'de la': { type: 'part', gender: 'f', number: 'sg' },
  au: { type: 'contr', gender: 'm', number: 'sg' },
  aux: { type: 'contr', gender: null, number: 'pl' },
};

// R-7：数词前定冠词不省音（le huit、le onze），尽管以元音/h 开头。
const NUMERAL_NO_ELISION = new Set(['huit', 'onze', 'un', 'une', 'huitième', 'onzième']);

const asArray = safeJsonArray;

export function isNounEntry(entry) {
  return Boolean(entry)
    && String(entry.kind || '') === 'word'
    && isNounPos(entry.pos_raw);
}

/** 是否需要按“名词冠词规则”判分/生成变体（无冠词词条除外）。 */
export function isNounAnswerEntry(entry) {
  return isNounEntry(entry) && String(entry.article_mode || '') !== 'none';
}

export function isLanguageEntry(entry) {
  if (!entry) return false;
  if (entry.language === true) return true;
  return asArray(entry.grammar_tags).some((tag) => String(tag).toLowerCase() === 'languages');
}

/**
 * 是否以元音或哑音 h 开头（会触发省音）。
 * h aspiré 不省音；y 开头按辅音处理（le yoga）。
 */
export function elidesNoun(lemma, hAspire = false) {
  const text = nfc(String(lemma || '')).trim();
  if (!text) return false;
  if (NUMERAL_NO_ELISION.has(text.toLowerCase())) return false;
  if (hAspire) return false;
  if (/^h/i.test(text)) return true;
  return VOWEL_START.test(text);
}

function normalizeGender(value) {
  return ['m', 'f', 'epicene', 'both'].includes(value) ? value : null;
}

function inferArticleType(text) {
  const key = comparisonKey(text);
  if (!key) return null;
  if (key.startsWith("l'")) return 'def';
  const first = key.split(/[\s,]/)[0];
  if (['le', 'la', 'les'].includes(first)) return 'def';
  if (['un', 'une', 'des'].includes(first)) return 'indef';
  return null;
}

function inferNumber(text) {
  const key = comparisonKey(text);
  const first = key.split(/[\s,]/)[0];
  if (first === "l'" || key.startsWith("l'")) return 'sg';
  return ARTICLE_INFO[first]?.number || null;
}

function addVariant(list, text, meta = {}) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  const key = comparisonKey(value);
  if (!key) return;
  if (list.some((item) => item.key === key)) return;
  list.push({
    text: value,
    key,
    article_type: meta.article_type ?? inferArticleType(value),
    gender: meta.gender ?? null,
    number: meta.number ?? inferNumber(value),
    pair: Boolean(meta.pair),
    display: Boolean(meta.display),
  });
}

function pairExpected(entry) {
  if (!entry?.feminine_form) return false;
  // 语言名称的阴性形式是“国籍”，不是本题考查的阴阳两式（un français = 一个法国人）。
  if (isLanguageEntry(entry)) return false;
  const gender = normalizeGender(entry.gender);
  if (String(entry.article_mode || '') === 'pair') return gender === 'm' && entry.feminine_form !== entry.lemma;
  return gender === 'm' && entry.feminine_form !== entry.lemma;
}

function variantCacheKey(entry) {
  const tags = asArray(entry.grammar_tags).join(',');
  const acc = asArray(entry.accepted).join('|');
  return [
    entry.kind || '', entry.pos_raw || '', entry.lemma || '', entry.gender || '',
    entry.feminine_form || '', entry.article_mode || '', entry.h_aspire ? '1' : '0',
    entry.h_aspire_state ?? '', entry.language ? '1' : '0', tags, entry.answer_display || '', acc,
  ].join('\u0001');
}

/**
 * 生成名词接受集合（带进程内源字段元组 LRU 缓存，消除对持久化缓存列的依赖）。
 * 每个变体含 text/key 与冠词类型、性、数信息；article_mode=none 返回空数组。
 */
export function nounVariants(entry) {
  if (!isNounAnswerEntry(entry)) return [];
  const cacheKey = variantCacheKey(entry);
  const hit = variantCache.get(cacheKey);
  if (hit) return hit.map((item) => ({ ...item }));

  const variants = [];
  const finalize = () => {
    variantCache.set(cacheKey, variants);
    return variants.map((item) => ({ ...item }));
  };

  const mode = String(entry.article_mode || '');
  const gender = normalizeGender(entry.gender);
  const lemma = String(entry.lemma || '').trim();
  const feminine = String(entry.feminine_form || '').trim();
  const display = String(entry.answer_display || '').trim();
  const language = isLanguageEntry(entry);
  const hState = entry.h_aspire_state
    || (/^[hH]/.test(lemma) ? (entry.h_aspire ? 'true' : 'unknown') : 'not_applicable');
  const hMute = hState === 'false';
  const elide = elidesNoun(lemma, Boolean(entry.h_aspire));
  const addDisplay = () => {
    if (!display) return;
    // 展示形式 un/une X 只用于提示，不是可接受答案。
    if (display.includes('/')) return;
    // 已知性别的元音开头名词不使用定冠词作为考性别的答案；语言名称例外（在 language 分支处理）。
    if (!language && gender && elide && inferArticleType(display) === 'def') return;
    addVariant(variants, display, {
      article_type: inferArticleType(display),
      gender: null,
      number: inferNumber(display),
      display: true,
    });
  };

  if (mode === 'les') {
    addVariant(variants, `les ${lemma}`, { article_type: 'def', gender: null, number: 'pl' });
    addVariant(variants, `des ${lemma}`, { article_type: 'indef', gender: null, number: 'pl' });
    addDisplay();
    return finalize();
  }

  if (language) {
    if (gender) {
      const definite = elide ? `l'${lemma}` : `${gender === 'f' ? 'la' : 'le'} ${lemma}`;
      addVariant(variants, definite, { article_type: 'def', gender, number: 'sg' });
    }
    addDisplay();
    return finalize();
  }

  if (mode === 'epicene' || gender === 'epicene' || gender === 'both') {
    addVariant(variants, `un ${lemma}`, { article_type: 'indef', gender: 'm', number: 'sg' });
    addVariant(variants, `une ${lemma}`, { article_type: 'indef', gender: 'f', number: 'sg' });
    // R-8：h 开头且 h 状态未确认时，不擅自加 l'X（可能是 h aspiré）。
    const hUnknown = /^h/i.test(lemma) && hState === 'unknown';
    if (elide && !hUnknown) {
      // 阴阳同形词没有“用 l' 回避性别”的问题；l'enfant / l'architecte 是合法形式。
      addVariant(variants, `l'${lemma}`, { article_type: 'def', gender: null, number: 'sg' });
    } else {
      addVariant(variants, `le ${lemma}`, { article_type: 'def', gender: 'm', number: 'sg' });
      addVariant(variants, `la ${lemma}`, { article_type: 'def', gender: 'f', number: 'sg' });
    }
    addDisplay();
    return finalize();
  }

  if (pairExpected(entry) && gender) {
    const feminineElide = elidesNoun(feminine, Boolean(entry.h_aspire) && /^h/i.test(feminine));
    addVariant(variants, `un ${lemma}, une ${feminine}`, {
      article_type: 'indef', gender: null, number: 'sg', pair: true,
    });
    if (!elide && !feminineElide) {
      addVariant(variants, `le ${lemma}, la ${feminine}`, {
        article_type: 'def', gender: null, number: 'sg', pair: true,
      });
    }
    if (hMute) {
      addVariant(variants, `l'${lemma}`, { article_type: 'def', gender: null, number: 'sg' });
      // R-4：阴性形式同样需要省音形式（l'habitant / l'habitante）。
      if (feminine && elidesNoun(feminine, false)) {
        addVariant(variants, `l'${feminine}`, { article_type: 'def', gender: null, number: 'sg' });
      }
    }
    addDisplay();
    return finalize();
  }

  if (gender) {
    if (!elide) {
      addVariant(variants, `${gender === 'f' ? 'la' : 'le'} ${lemma}`, {
        article_type: 'def', gender, number: 'sg',
      });
    }
    // 明确确认的哑音 h：l'habitant 是正确法语，即使本题仍以 un/une 为主。
    if (hMute) {
      addVariant(variants, `l'${lemma}`, { article_type: 'def', gender: null, number: 'sg' });
    }
    addVariant(variants, `${gender === 'f' ? 'une' : 'un'} ${lemma}`, {
      article_type: 'indef', gender, number: 'sg',
    });
    addDisplay();
    return finalize();
  }

  // 性别未知（例如待审核的导入词条）：退回原有 accepted，不擅自猜性别。
  for (const accepted of asArray(entry.accepted)) {
    addVariant(variants, accepted, {
      article_type: inferArticleType(accepted),
      gender: null,
      number: inferNumber(accepted),
    });
  }
  addDisplay();
  return finalize();
}

export function variantCacheStats() {
  return { size: variantCache.size };
}

/** 判分接受的完整字符串集合（含 un/une 同形简写等）。 */
export function nounAcceptedAnswers(entry) {
  return nounVariants(entry).map((item) => item.text);
}

/** 反馈里展示的答案变体（去掉 un/une journaliste 这类元写法）。 */
export function nounFeedbackVariants(entry) {
  return [...new Set(nounVariants(entry)
    .filter((item) => !item.text.includes('/'))
    .map((item) => item.text))];
}

/** 目标的数：复数-only 词条按复数考，其余按单数考。 */
export function nounTargetNumber(entry) {
  return String(entry?.article_mode || '') === 'les' ? 'pl' : 'sg';
}

/** 该词条允许的冠词类型。 */
export function nounAllowedArticleTypes(entry) {
  const types = new Set(nounVariants(entry)
    .map((item) => item.article_type)
    .filter((type) => type === 'def' || type === 'indef'));
  return types;
}

export function nounArticleHint(entry) {
  if (!isNounAnswerEntry(entry)) return '';
  const mode = String(entry.article_mode || '');
  if (mode === 'les') return '仅复数名词按词形本身出题；les/des 都可接受。';
  if (isLanguageEntry(entry)) return '语言名称用定冠词（le/la/l’），不要用 un/une。';
  const types = nounAllowedArticleTypes(entry);
  const pair = nounVariants(entry).some((item) => item.pair);
  if (pair) {
    return types.has('def')
      ? '阴阳两式都要写；成对使用同一种冠词（le/la 或 un/une），不能混用。'
      : '阴阳两式都要写；元音或哑音 h 开头用 un/une，不用 l’。';
  }
  if (types.has('def') && types.has('indef')) {
    return '定冠词或不定冠词都算对，只要冠词与名词的性、数一致。';
  }
  if (types.has('indef')) return '元音或哑音 h 开头用 un/une；l’ 不作为考阴阳性的答案。';
  return '';
}

const splitParts = splitCommaParts;

function parseArticle(part) {
  const text = String(part || '').trim();
  const spaced = text.match(/^(de la|le|la|les|un|une|des|du|au|aux)\s+(.+)$/);
  if (spaced) {
    const info = ARTICLE_INFO[spaced[1]];
    return {
      article: spaced[1], type: info.type, gender: info.gender, number: info.number, rest: spaced[2].trim(),
    };
  }
  const elided = text.match(/^l['’]\s*(.+)$/);
  if (elided) {
    return {
      article: "l'", type: 'def', gender: null, number: 'sg', rest: elided[1].trim(),
    };
  }
  const partElided = text.match(/^de l['’]\s*(.+)$/i);
  if (partElided) {
    return {
      article: "de l'", type: 'part', gender: null, number: 'sg', rest: partElided[1].trim(),
    };
  }
  return null;
}

function matchNounForm(entry, rest) {
  const key = comparisonKey(rest);
  if (!key) return { matched: false };
  const targetNumber = nounTargetNumber(entry);
  if (key === comparisonKey(entry.lemma)) {
    return {
      matched: true, gender: normalizeGender(entry.gender), number: targetNumber, form: 'lemma',
    };
  }
  if (entry.feminine_form && key === comparisonKey(entry.feminine_form)) {
    return { matched: true, gender: 'f', number: 'sg', form: 'feminine' };
  }
  if (entry.plural_form && key === comparisonKey(entry.plural_form)) {
    // 复数形与单数同形时（temps/fois），按词条目标数处理，避免把“un temps”判成复数。
    const plural = comparisonKey(entry.plural_form) === comparisonKey(entry.lemma) ? targetNumber : 'pl';
    return { matched: true, gender: normalizeGender(entry.gender), number: plural, form: 'plural' };
  }
  return { matched: false };
}

function analyzePart(entry, part) {
  const article = parseArticle(part);
  if (!article) {
    const form = matchNounForm(entry, part);
    return {
      article: null, article_type: null, article_gender: null, article_number: null,
      rest: part, ...form, gender_correct: null, number_correct: null,
    };
  }
  const form = matchNounForm(entry, article.rest);
  const targetNumber = nounTargetNumber(entry);
  const genderCorrect = article.gender && form.gender ? article.gender === form.gender : null;
  const numberCorrect = article.number && form.number
    ? article.number === form.number && form.number === targetNumber
    : null;
  return {
    article: article.article,
    article_type: article.type,
    article_gender: article.gender,
    article_number: article.number,
    rest: article.rest,
    ...form,
    gender_correct: genderCorrect,
    number_correct: numberCorrect,
  };
}

function genderText(gender) {
  if (gender === 'm') return '阳性';
  if (gender === 'f') return '阴性';
  return '';
}

function genderMessage(entry, analysis) {
  const noun = analysis.rest || entry.lemma;
  if (['epicene', 'both'].includes(String(analysis.gender || ''))) {
    return `${noun} 是阴阳同形词：le/la/un/une 都可以，取决于所指对象；不能只按一种性别判断。`;
  }
  const label = genderText(analysis.gender);
  const expected = analysis.gender === 'f' ? 'une/la' : 'un/le';
  const actual = analysis.article_gender === 'f' ? 'une/la' : 'un/le';
  return `冠词性别不匹配：${noun} 是${label}，应用 ${expected}，不是 ${actual}。`;
}

function numberMessage(entry, analysis) {
  const target = nounTargetNumber(entry);
  const targetText = target === 'pl' ? '复数' : '单数';
  const nounNumber = analysis.number === 'pl' ? '复数' : analysis.number === 'sg' ? '单数' : null;
  if (nounNumber && nounNumber !== targetText) {
    return `该词条按${targetText}考，不要写${nounNumber}形式。`;
  }
  if (analysis.article_number && analysis.article_number !== target) {
    return `冠词与名词的单复数不一致：${analysis.rest} 是${targetText}，冠词也要用${targetText}。`;
  }
  return '冠词与名词的单复数不一致。';
}

function elisionMessage(entry, analysis) {
  const lemma = entry.lemma;
  if (isLanguageEntry(entry)) return `${lemma} 以元音或哑音 h 开头，定冠词要省音：l’${lemma}。`;
  const indefinite = normalizeGender(entry.gender) === 'f' ? 'une' : 'un';
  const hState = entry.h_aspire_state
    || (/^[hH]/.test(lemma) ? (entry.h_aspire ? 'true' : 'unknown') : 'not_applicable');
  // R-6：与接受集合对齐——已确认哑音 h 时 l'X 本身合法，只是听写以 un/une 为主。
  const elideNote = hState === 'false'
    ? `l’${lemma} 是正确的定冠词形式，但本题用 ${indefinite} ${lemma} 考性数，请写 ${indefinite} ${lemma}。`
    : `定冠词要省音（l’${lemma}），本题请用 ${indefinite} ${lemma}。`;
  return `${lemma} 以元音或哑音 h 开头，不能写 ${analysis.article} ${lemma}；${elideNote}`;
}

function articleTypeMessage(entry) {
  if (isLanguageEntry(entry)) {
    const indefinite = normalizeGender(entry.gender) === 'f' ? 'une' : 'un';
    const meaning = entry.lemma === 'français' ? '一个法国人' : '一个国籍者';
    return `语言名称用定冠词 le/la/l’；${indefinite} ${entry.lemma} 会变成“${meaning}”。`;
  }
  return '冠词类型与该词条的考法不符，请对照参考答案。';
}

function lElisionMessage(entry) {
  const lemma = String(entry.lemma || '');
  // R-6：统一按 h_aspire_state 三态判断，不再只看布尔。
  const hState = entry.h_aspire_state
    || (/^[hH]/.test(lemma) ? (entry.h_aspire ? 'true' : 'unknown') : 'not_applicable');
  const indefinite = normalizeGender(entry.gender) === 'f' ? 'une' : 'un';
  const definite = normalizeGender(entry.gender) === 'f' ? 'la' : 'le';
  if (hState === 'true') {
    return `h aspiré 不省音：写 ${definite} ${lemma} 或 ${indefinite} ${lemma}，不要写 l’。`;
  }
  if (!elidesNoun(lemma, hState === 'true')) {
    return `l’ 只用于元音或哑音 h 开头的名词；${lemma} 不是，请用 le/la/un/une。`;
  }
  return `元音或哑音 h 开头的名词请用 ${indefinite} ${lemma}；单数定冠词 l’${lemma} 是合法形式，但本题用 ${indefinite} 考性数。`;
}

function pairShapeMessage(entry) {
  if (entry.feminine_form) {
    return `阴阳两式的名词要同时写出阳性形式和阴性形式，例如 un ${entry.lemma}, une ${entry.feminine_form}。`;
  }
  return '阴阳两式的名词要同时写出阳性和阴性形式。';
}

function genericMessage(entry) {
  return `拼写或冠词形式不正确，请对照参考答案「${entry.answer_display || entry.lemma}」。`;
}

function diagnoseSingle(entry, rawKey) {
  const analysis = analyzePart(entry, rawKey);
  if (!analysis.article) {
    if (analysis.matched) {
      return {
        feedback_type: 'article',
        message: '名词答案要写出可听辨冠词，例如 le / la / un / une。',
        gender_correct: analysis.gender_correct,
        number_correct: analysis.number_correct,
      };
    }
    return { feedback_type: 'wrong', message: genericMessage(entry) };
  }
  if (analysis.article === "l'") {
    return {
      feedback_type: 'article',
      message: lElisionMessage(entry),
      gender_correct: null,
      number_correct: analysis.number_correct,
    };
  }
  if (analysis.matched) {
    if (analysis.gender_correct === false) {
      return {
        feedback_type: 'gender',
        message: genderMessage(entry, analysis),
        gender_correct: false,
        number_correct: analysis.number_correct,
      };
    }
    if (analysis.number_correct === false) {
      return {
        feedback_type: 'number',
        message: numberMessage(entry, analysis),
        gender_correct: analysis.gender_correct,
        number_correct: false,
      };
    }
    const elide = elidesNoun(entry.lemma, Boolean(entry.h_aspire));
    if (analysis.article_type === 'def' && elide && analysis.article !== "l'") {
      return {
        feedback_type: 'elision',
        message: elisionMessage(entry, analysis),
        gender_correct: analysis.gender_correct,
        number_correct: analysis.number_correct,
      };
    }
    const allowed = nounAllowedArticleTypes(entry);
    if (allowed.size && !allowed.has(analysis.article_type)) {
      return {
        feedback_type: 'article',
        message: articleTypeMessage(entry),
        gender_correct: analysis.gender_correct,
        number_correct: analysis.number_correct,
      };
    }
  }
  return { feedback_type: 'wrong', message: genericMessage(entry) };
}

function diagnosePair(entry, rawKey) {
  const parts = splitParts(rawKey);
  if (parts.length !== 2) {
    return { feedback_type: 'pair', message: pairShapeMessage(entry) };
  }
  const analyses = parts.map((part) => analyzePart(entry, part));
  if (analyses.some((item) => !item.matched)) {
    return { feedback_type: 'wrong', message: genericMessage(entry) };
  }
  const forms = new Set(analyses.map((item) => item.form));
  if (forms.size < 2) {
    return { feedback_type: 'pair', message: pairShapeMessage(entry) };
  }
  const types = new Set(analyses.map((item) => item.article_type).filter(Boolean));
  if (types.size > 1) {
    return {
      feedback_type: 'pair',
      message: '成对答案要使用同一种冠词：要么都用 le/la，要么都用 un/une，不能混用。',
    };
  }
  if (analyses.some((item) => item.article === "l'")) {
    return {
      feedback_type: 'article',
      message: '元音或哑音 h 开头的阴阳两式成对答案用 un …, une …；l’ 单独一个形式不区分阴阳性。',
    };
  }
  if (types.has('def') && (elidesNoun(entry.lemma, Boolean(entry.h_aspire))
    || (entry.feminine_form && elidesNoun(entry.feminine_form, Boolean(entry.h_aspire) && /^h/i.test(entry.feminine))))) {
    return {
      feedback_type: 'elision',
      message: '元音或哑音 h 开头的阴阳两式成对答案用 un …, une …；定冠词会省音，不用于判断阴阳性。',
    };
  }
  const genderBad = analyses.filter((item) => item.gender_correct === false);
  if (genderBad.length) {
    return {
      feedback_type: 'gender',
      gender_correct: false,
      number_correct: analyses.every((item) => item.number_correct !== false),
      message: `冠词性别与名词不一致：${genderBad.map((item) => `${item.rest} 应为 ${item.gender === 'f' ? 'une/la' : 'un/le'}`).join('；')}。`,
    };
  }
  if (analyses.some((item) => item.number_correct === false)) {
    return {
      feedback_type: 'number',
      gender_correct: analyses.every((item) => item.gender_correct !== false),
      number_correct: false,
      message: '成对答案的冠词与名词单复数不一致。',
    };
  }
  return { feedback_type: 'wrong', message: genericMessage(entry) };
}

/**
 * 判分词条的名词默写答案。
 * @returns {{
 *   applicable:boolean, correct:boolean, matched_variant:string|null,
 *   accepted_variants:string[], gender_correct:boolean|null, number_correct:boolean|null,
 *   expected:string, feedback_type:string, message:string, warning:string|null, reason:string|null
 * }}
 */
export function evaluateNounAnswer(entry, raw) {
  const variants = nounVariants(entry);
  const acceptedVariants = nounFeedbackVariants(entry);
  const expected = String(entry.answer_display || variants[0]?.text || '');
  const base = {
    applicable: true,
    correct: false,
    matched_variant: null,
    accepted_variants: acceptedVariants,
    gender_correct: null,
    number_correct: null,
    expected,
    feedback_type: 'wrong',
    message: '',
    warning: null,
    reason: null,
  };
  const rawKey = comparisonKey(raw);
  if (!rawKey) {
    return { ...base, feedback_type: 'empty', reason: 'empty', message: '还没有输入答案。' };
  }
  if (!variants.length) {
    return { ...base, feedback_type: 'wrong', message: genericMessage(entry) };
  }

  const exact = variants.find((item) => item.key === rawKey);
  if (exact) {
    const warning = /[’']\s/.test(nfc(raw)) ? '法语省音后通常不加空格，例如 j’appelle。' : null;
    return {
      ...base,
      correct: true,
      matched_variant: exact.text,
      gender_correct: exact.pair || exact.gender ? true : null,
      number_correct: exact.number ? true : null,
      feedback_type: warning ? 'spacing' : 'correct',
      warning,
    };
  }

  if (pairExpected(entry)) {
    const parts = splitParts(rawKey);
    for (const variant of variants.filter((item) => item.pair)) {
      if (sameMultiset(parts, splitParts(variant.key))) {
        return {
          ...base,
          correct: true,
          matched_variant: variant.text,
          gender_correct: true,
          number_correct: true,
          feedback_type: 'correct',
        };
      }
    }
  }

  // R-5：部分冠词/缩合冠词 + 正确名词 → 判对（du temps / de la musique / au cinéma / de l'eau）。
  const partial = analyzePart(entry, rawKey);
  if ((partial.article_type === 'part' || partial.article_type === 'contr')
    && partial.matched && partial.gender_correct !== false && partial.number_correct !== false) {
    return {
      ...base,
      correct: true,
      matched_variant: nfc(String(raw || '')).trim(),
      gender_correct: null,
      number_correct: partial.number_correct,
      feedback_type: 'correct',
      message: `${nfc(String(raw || '')).trim()} 正确：部分冠词/缩合冠词与名词搭配一致，也算对。`,
    };
  }

  for (const variant of variants) {
    if (stripAccents(rawKey) === stripAccents(variant.key)) {
      return {
        ...base,
        feedback_type: 'accent',
        reason: 'accent',
        message: '拼写接近，但重音（é、è、ê、à、ç 等）不正确。重音错误也算错。',
      };
    }
    if (rawKey.replace(/ç/g, 'c') === variant.key.replace(/ç/g, 'c')) {
      return {
        ...base,
        feedback_type: 'accent',
        reason: 'accent',
        message: '拼写接近，但ç错了：ç 下面的软音符必须写出来。',
      };
    }
  }

  if (pairExpected(entry)) {
    const parts = splitParts(rawKey);
    for (const variant of variants.filter((item) => item.pair)) {
      const variantParts = splitParts(variant.key);
      if (sameMultiset(parts.map(stripAccents), variantParts.map(stripAccents))) {
        return { ...base, feedback_type: 'accent', reason: 'accent', message: '拼写接近，但重音不正确。' };
      }
    }
    const diagnosis = diagnosePair(entry, rawKey);
    return { ...base, ...diagnosis };
  }

  const diagnosis = diagnoseSingle(entry, rawKey);
  return { ...base, ...diagnosis };
}
