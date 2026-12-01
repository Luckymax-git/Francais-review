/**
 * 规则派生结构化 L2 题型生成器（离线零 LLM，100% 确定性）：
 * 1. gender_article_drill：名词性数与限定词词块速配（un/une/le/la · ce/cet/cette · mon/ma/ton/ta/son/sa）
 * 2. form_transform：形容词性数配合 / 名词阴性及复数变形 / 动词微语境现在时变位
 */
import { comparisonKey, normalizeKey } from './text.mjs';
import { shuffle } from './utils.mjs';
import { isAdjPos } from './pos-schema.mjs';
import { elidesNoun, isLanguageEntry, isNounAnswerEntry } from './nouns.mjs';
import { isPossessiveEntry } from './possessive.mjs';
import { gradeVerb, matchAccepted } from './grading.mjs';

const POSSESSIVE_SLOTS = [
  { ownerZh: '我的', m: 'mon', f: 'ma', options: ['mon', 'ma', 'mes', 'ta'] },
  { ownerZh: '你的', m: 'ton', f: 'ta', options: ['ton', 'ta', 'tes', 'sa'] },
  { ownerZh: '他的 / 她的', m: 'son', f: 'sa', options: ['son', 'sa', 'ses', 'ma'] },
];

const GENDER_TAG_RE = /\s*[（(]\s*(?:阴性|阳性|阳\/阴性|阴\/阳性|阴阳同形|阴阳性)\s*[）)]/g;

/** 做题时隐藏词性标签里的阴/阳性提示，避免直接剧透冠词/配合答案。 */
export function redactGenderFromPosLabel(posLabel) {
  return String(posLabel || '').replace(GENDER_TAG_RE, '').replace(/\s+/g, ' ').trim();
}

export function canGenderArticleDrill(word) {
  if (!word || !isNounAnswerEntry(word)) return false;
  if (!['m', 'f'].includes(String(word.gender || ''))) return false;
  if (String(word.article_mode || '') === 'les') return false;
  if (isLanguageEntry(word)) return false;
  return true;
}

export function buildGenderArticleDrill(word, { rng = Math.random } = {}) {
  if (!canGenderArticleDrill(word)) return null;
  const lemma = String(word.lemma || '').trim();
  const gender = String(word.gender);
  const hUnknown = /^[hH]/.test(lemma) && (!word.h_aspire_state || word.h_aspire_state === 'unknown');
  const hAspire = word.h_aspire_state === 'true' || Boolean(word.h_aspire);
  const elide = elidesNoun(lemma, hAspire);

  const slots = [];
  // 1. 单数不定冠词（所有 m/f 名词通用，即使 h 状态未知也不歧义）
  slots.push({
    slot: 'indef',
    prompt: `一个「${word.sense_zh}」（单数不定冠词）`,
    sentence: `___ ${lemma}`,
    answer: gender === 'f' ? 'une' : 'un',
    options: ['un', 'une', 'des', 'les'],
    note: `${lemma} 为${gender === 'f' ? '阴性' : '阳性'}单数名词，不定冠词用 ${gender === 'f' ? 'une' : 'un'}。`,
  });

  if (!hUnknown) {
    // 2. 指示形容词 ce / cet / cette
    const demoAnswer = gender === 'f' ? 'cette' : (elide ? 'cet' : 'ce');
    const demoNote = gender === 'f'
      ? `${lemma} 是阴性单数名词，指示形容词用 cette。`
      : (elide
        ? `${lemma} 是阳性单数名词且以元音/哑音 h 开头，指示形容词用 cet。`
        : `${lemma} 是阳性单数名词${hAspire ? '（嘘音 h 不省音）' : ''}，指示形容词用 ce。`);
    slots.push({
      slot: 'demo',
      prompt: `这 / 那个「${word.sense_zh}」（指示形容词）`,
      sentence: `___ ${lemma}`,
      answer: demoAnswer,
      options: ['ce', 'cet', 'cette', 'ces'],
      note: demoNote,
    });

    // 3. 主有形容词 mon/ma · ton/ta · son/sa（重点考阴性元音/哑音 h 前变 mon/ton/son）
    const poss = POSSESSIVE_SLOTS[Math.floor(rng() * POSSESSIVE_SLOTS.length)];
    const possAnswer = (gender === 'm' || elide) ? poss.m : poss.f;
    const possNote = (gender === 'f' && elide)
      ? `${lemma} 虽为阴性，但以元音或哑音 h 开头，单数主有形容词改用 ${poss.m}。`
      : `${lemma} 为${gender === 'f' ? '阴性' : '阳性'}单数${hAspire ? '（嘘音 h 按辅音开头处理）' : ''}，用 ${possAnswer}。`;
    slots.push({
      slot: 'poss',
      prompt: `${poss.ownerZh}「${word.sense_zh}」（主有形容词）`,
      sentence: `___ ${lemma}`,
      answer: possAnswer,
      options: poss.options,
      note: possNote,
    });

    // 4. 非省音词额外支持定冠词 le / la
    if (!elide) {
      slots.push({
        slot: 'def',
        prompt: `「${word.sense_zh}」（单数定冠词）`,
        sentence: `___ ${lemma}`,
        answer: gender === 'f' ? 'la' : 'le',
        options: ['le', 'la', 'les', 'des'],
        note: `${lemma} 为${gender === 'f' ? '阴性' : '阳性'}单数名词，定冠词用 ${gender === 'f' ? 'la' : 'le'}。`,
      });
    }
  }

  const chosen = slots[Math.floor(rng() * slots.length)];
  const options = shuffle(chosen.options, rng);
  return {
    payload: {
      layer: 2,
      slot: chosen.slot,
      prompt: chosen.prompt,
      sentence: chosen.sentence,
      zh: word.sense_zh,
      options,
      pos_label: redactGenderFromPosLabel(word.pos_label) || '名词',
    },
    key: {
      type: 'gender_article_drill',
      word_id: word.id,
      entry: word,
      accepted: [chosen.answer],
      expected_display: chosen.answer,
      correct_option: chosen.answer,
      note: chosen.note,
    },
  };
}

function completeVerbEntry(word, content) {
  if (!word || !String(word.pos_raw || '').startsWith('v.')) return null;
  const list = content?.verbsByLemma?.get(normalizeKey(word.lemma)) || [];
  for (const verb of list) {
    if (Array.isArray(verb.forms) && verb.forms.length >= 6) return verb;
  }
  return null;
}

function verbDisplaySubject(verb, person, expected) {
  if (person.id !== 'je') return person.subject;
  if (verb.reflexive || verb.h_aspire) return 'je';
  if (/^h/i.test(String(verb.lemma || '')) && !verb.h_muet) return 'je';
  return /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(expected) ? 'j’' : 'je';
}

export function canFormTransform(word, content) {
  if (!word || isPossessiveEntry(word)) return false;
  const lemmaKey = comparisonKey(word.lemma);
  const hasFem = Boolean(
    word.feminine_form
    && (isAdjPos(word.pos_raw) || (isNounAnswerEntry(word) && word.gender === 'm'))
    && comparisonKey(word.feminine_form) !== lemmaKey,
  );
  const hasPlural = Boolean(
    word.plural_form
    && (isAdjPos(word.pos_raw) || isNounAnswerEntry(word))
    && comparisonKey(word.plural_form) !== lemmaKey,
  );
  if (hasFem || hasPlural) return true;
  return Boolean(completeVerbEntry(word, content));
}

export function buildFormTransform(word, content, { rng = Math.random } = {}) {
  if (!word || isPossessiveEntry(word)) return null;
  const lemmaKey = comparisonKey(word.lemma);
  const tasks = [];

  if (
    word.feminine_form
    && (isAdjPos(word.pos_raw) || (isNounAnswerEntry(word) && word.gender === 'm'))
    && comparisonKey(word.feminine_form) !== lemmaKey
  ) {
    if (isAdjPos(word.pos_raw)) {
      tasks.push({
        kind: 'adj_fem',
        sentence: 'C’est une chose ___ .',
        zh: `将形容词「${word.lemma}」（${word.sense_zh}）变为阴性单数`,
        lemma: word.lemma,
        target_desc: '阴性单数',
        expected: word.feminine_form,
        accepted: [word.feminine_form],
        note: `${word.lemma} 的阴性单数形式是 ${word.feminine_form}。`,
      });
    } else {
      tasks.push({
        kind: 'noun_fem',
        sentence: `un ${word.lemma} → une ___`,
        zh: `写出「${word.sense_zh}」对应的阴性名词形式`,
        lemma: word.lemma,
        target_desc: '阴性形式',
        expected: word.feminine_form,
        accepted: [word.feminine_form],
        note: `une ${word.feminine_form}`,
      });
    }
  }

  if (
    word.plural_form
    && (isAdjPos(word.pos_raw) || isNounAnswerEntry(word))
    && comparisonKey(word.plural_form) !== lemmaKey
  ) {
    if (isAdjPos(word.pos_raw)) {
      tasks.push({
        kind: 'adj_pl',
        sentence: 'Ce sont des livres ___ .',
        zh: `将形容词「${word.lemma}」（${word.sense_zh}）变为阳性复数`,
        lemma: word.lemma,
        target_desc: '阳性复数',
        expected: word.plural_form,
        accepted: [word.plural_form],
        note: `${word.lemma} 的阳性复数形式是 ${word.plural_form}。`,
      });
    } else {
      tasks.push({
        kind: 'noun_pl',
        sentence: 'des ___',
        zh: `写出「${word.lemma}」（${word.sense_zh}）的复数形式`,
        lemma: word.lemma,
        target_desc: '复数形式',
        expected: word.plural_form,
        accepted: [word.plural_form],
        note: `des ${word.plural_form}`,
      });
    }
  }

  const verb = completeVerbEntry(word, content);
  if (verb && Array.isArray(content?.persons) && content.persons.length >= 6) {
    const idx = Math.floor(rng() * Math.min(6, content.persons.length));
    const person = content.persons[idx];
    const expected = verb.forms[idx];
    if (person && expected) {
      const displaySubject = verbDisplaySubject(verb, person, expected);
      tasks.push({
        kind: 'verb_present',
        sentence: `${displaySubject} ___`,
        zh: `「${word.sense_zh}」（${person.label} · 直陈式现在时）`,
        lemma: word.lemma,
        target_desc: `${person.label} · 现在时`,
        expected,
        accepted: [expected],
        note: verb.note || `${displaySubject}${displaySubject.endsWith('’') ? '' : ' '}${expected}`,
        verbMeta: {
          expected,
          accepted: [expected],
          person: person.id,
          reflexive: Boolean(verb.reflexive),
          display_subject: displaySubject,
          note: verb.note || '',
        },
      });
    }
  }

  if (!tasks.length) return null;
  const chosen = tasks[Math.floor(rng() * tasks.length)];
  return {
    payload: {
      layer: 2,
      kind: chosen.kind,
      prompt: chosen.sentence,
      sentence: chosen.sentence,
      lemma: chosen.lemma,
      target_desc: chosen.target_desc,
      zh: chosen.zh,
      pos_label: word.pos_label,
      reflexive: Boolean(chosen.verbMeta?.reflexive),
    },
    key: {
      type: 'form_transform',
      word_id: word.id,
      entry: word,
      accepted: chosen.accepted,
      expected_display: chosen.expected,
      note: chosen.note,
      verbMeta: chosen.verbMeta || null,
    },
  };
}

export function gradeMorphologyQuestion(question, raw) {
  if (question.type === 'gender_article_drill') {
    const rawKey = comparisonKey(raw);
    const correctKey = comparisonKey(question.correct_option || question.expected_display);
    const correct = Boolean(rawKey) && rawKey === correctKey;
    return {
      correct,
      feedback_type: correct ? 'correct' : 'gender',
      message: correct ? '' : (question.note || `正确答案是「${question.correct_option || question.expected_display}」。`),
      expected: question.correct_option || question.expected_display,
      warning: null,
    };
  }
  if (question.type === 'form_transform' && question.verbMeta) {
    return gradeVerb(question.verbMeta, raw);
  }
  const accepted = question.accepted || [question.expected_display || ''];
  const res = matchAccepted(raw, accepted);
  if (res.correct) {
    return {
      correct: true,
      feedback_type: res.warning ? 'spacing' : 'correct',
      message: res.warning || '',
      expected: question.expected_display,
      warning: res.warning || null,
    };
  }
  if (res.reason === 'empty') {
    return { correct: false, feedback_type: 'empty', message: '还没有输入答案。', expected: question.expected_display };
  }
  if (res.reason === 'accent') {
    return {
      correct: false,
      feedback_type: 'accent',
      message: res.softC ? '拼写接近，但 ç 下面的软音符必须写出来。' : '拼写接近，但重音符号不正确。',
      expected: question.expected_display,
    };
  }
  return {
    correct: false,
    feedback_type: 'wrong',
    message: `正确答案是「${question.expected_display}」。${question.note || ''}`,
    expected: question.expected_display,
  };
}
