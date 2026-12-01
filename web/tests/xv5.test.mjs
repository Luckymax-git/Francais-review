import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent } from '../server/content.mjs';
import {
  elidesNoun, evaluateNounAnswer, isNounAnswerEntry, nounAcceptedAnswers,
  nounFeedbackVariants, nounVariants,
} from '../server/nouns.mjs';
import {
  possessiveContextStatus, possessiveExpectedForm, possessivePromptZh,
  possessiveSeedFields,
} from '../server/possessive.mjs';
import { gradeWord } from '../server/grading.mjs';
import { availableTypes, buildQuestion } from '../server/questions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const content = createContent(path.resolve(__dirname, '..', 'data'));

function noun(overrides = {}) {
  return {
    id: 'w-test', kind: 'word', pos_raw: 'n.m.', lemma: 'vélo', gender: 'm',
    feminine_form: null, plural_form: 'vélos', h_aspire: false,
    article_mode: 'def', answer_display: 'le vélo', accepted: ['le vélo'],
    ...overrides,
  };
}

function dictation(entry, overrides = {}) {
  return {
    type: 'dictation', entry,
    accepted: isNounAnswerEntry(entry) ? nounAcceptedAnswers(entry) : (entry.accepted || []),
    expected_display: entry.answer_display,
    pair: entry.article_mode === 'pair' || Boolean(entry.feminine_form),
    ...overrides,
  };
}

function possessiveQuestion(entry) {
  const status = possessiveContextStatus(entry);
  return {
    type: 'dictation', entry,
    accepted: [status.expected_form],
    expected_display: status.expected_form,
    possessive: { expected_form: status.expected_form, context_provided: status.complete },
  };
}

function possessiveFields(short = {}) {
  return {
    possessive_person: short.person,
    possessor_number: short.owner,
    possessed_gender: short.gender,
    possessed_number: short.number,
    starts_with_vowel_or_mute_h: short.vowel ?? false,
    prompt_noun: short.noun ?? null,
  };
}

/* ------------------------------ 1. 名词冠词 ------------------------------ */

test('x-v5 名词冠词：定冠词与不定冠词都接受（阴阳单数）', () => {
  const velo = noun();
  assert.deepEqual(nounAcceptedAnswers(velo), ['le vélo', 'un vélo']);
  for (const answer of ['le vélo', 'un vélo', 'Le Vélo.']) {
    const result = evaluateNounAnswer(velo, answer);
    assert.equal(result.correct, true, answer);
    assert.equal(result.gender_correct, true);
    assert.equal(result.number_correct, true);
  }

  const table = noun({
    lemma: 'table', gender: 'f', plural_form: 'tables',
    answer_display: 'la table', accepted: ['la table'],
  });
  assert.deepEqual(nounAcceptedAnswers(table), ['la table', 'une table']);
  for (const answer of ['la table', 'une table']) {
    assert.equal(evaluateNounAnswer(table, answer).correct, true, answer);
  }
});

test('x-v5 名词冠词：元音/哑音 h 开头只接受 un/une，l’ 不作为性别答案', () => {
  const arbre = noun({
    lemma: 'arbre', gender: 'm', plural_form: 'arbres',
    article_mode: 'indef', answer_display: 'un arbre', accepted: ['un arbre'],
  });
  assert.deepEqual(nounAcceptedAnswers(arbre), ['un arbre']);
  assert.equal(elidesNoun('arbre'), true);
  assert.equal(evaluateNounAnswer(arbre, 'un arbre').correct, true);
  assert.equal(evaluateNounAnswer(arbre, 'le arbre').correct, false);
  assert.equal(evaluateNounAnswer(arbre, 'le arbre').feedback_type, 'elision');
  assert.equal(evaluateNounAnswer(arbre, "l'arbre").correct, false);
  assert.equal(evaluateNounAnswer(arbre, "l'arbre").feedback_type, 'article');

  const ecole = noun({
    lemma: 'école', gender: 'f', plural_form: 'écoles',
    article_mode: 'indef', answer_display: 'une école', accepted: ['une école'],
  });
  assert.deepEqual(nounAcceptedAnswers(ecole), ['une école']);
  assert.equal(evaluateNounAnswer(ecole, 'une école').correct, true);
  assert.equal(evaluateNounAnswer(ecole, 'la école').correct, false);
  assert.equal(evaluateNounAnswer(ecole, "l'école").correct, false);
});

test('x-v5 名词冠词：h aspiré 接受 le/un 与 la/une', () => {
  const heros = noun({
    lemma: 'héros', gender: 'm', plural_form: 'héros', h_aspire: true,
    answer_display: 'le héros', accepted: ['le héros'],
  });
  assert.equal(elidesNoun('héros', true), false);
  assert.deepEqual(nounAcceptedAnswers(heros), ['le héros', 'un héros']);
  assert.equal(evaluateNounAnswer(heros, 'le héros').correct, true);
  assert.equal(evaluateNounAnswer(heros, 'un héros').correct, true);
  assert.equal(evaluateNounAnswer(heros, "l'héros").correct, false);
  assert.match(evaluateNounAnswer(heros, "l'héros").message, /h aspiré/);

  const hache = noun({
    lemma: 'hache', gender: 'f', plural_form: 'haches', h_aspire: true,
    answer_display: 'la hache', accepted: ['la hache'],
  });
  assert.equal(evaluateNounAnswer(hache, 'la hache').correct, true);
  assert.equal(evaluateNounAnswer(hache, 'une hache').correct, true);
});

test('x-v5 名词冠词：冠词性别/数错误判错并返回 gender_correct/number_correct', () => {
  const velo = noun();
  const gender = evaluateNounAnswer(velo, 'une vélo');
  assert.equal(gender.correct, false);
  assert.equal(gender.feedback_type, 'gender');
  assert.equal(gender.gender_correct, false);
  assert.match(gender.message, /阳性/);

  const number = evaluateNounAnswer(velo, 'un vélos');
  assert.equal(number.correct, false);
  assert.equal(number.feedback_type, 'number');
  assert.equal(number.number_correct, false);

  const pluralArticle = evaluateNounAnswer(velo, 'les vélo');
  assert.equal(pluralArticle.correct, false);
  assert.equal(pluralArticle.number_correct, false);

  const table = noun({
    lemma: 'table', gender: 'f', plural_form: 'tables',
    answer_display: 'la table', accepted: ['la table'],
  });
  assert.equal(evaluateNounAnswer(table, 'un table').gender_correct, false);
});

test('x-v5 名词冠词：阴阳两式接受同冠词类型，不接受混合冠词对', () => {
  const voisin = noun({
    lemma: 'voisin', gender: 'm', feminine_form: 'voisine', plural_form: 'voisins',
    article_mode: 'pair', answer_display: 'un voisin, une voisine', accepted: ['un voisin, une voisine'],
  });
  assert.deepEqual(nounAcceptedAnswers(voisin), ['un voisin, une voisine', 'le voisin, la voisine']);
  for (const answer of [
    'un voisin, une voisine',
    'le voisin, la voisine',
    'une voisine, un voisin',
    'la voisine, le voisin',
  ]) {
    assert.equal(evaluateNounAnswer(voisin, answer).correct, true, answer);
  }
  for (const answer of ['le voisin, une voisine', 'un voisin, la voisine', 'un voisin']) {
    assert.equal(evaluateNounAnswer(voisin, answer).correct, false, answer);
  }
});

test('x-v5 名词冠词：元音开头的阴阳两式只接受 un/une 配对', () => {
  const acteur = noun({
    lemma: 'acteur', gender: 'm', feminine_form: 'actrice',
    article_mode: 'pair', answer_display: 'un acteur, une actrice', accepted: ['un acteur, une actrice'],
  });
  assert.deepEqual(nounAcceptedAnswers(acteur), ['un acteur, une actrice']);
  assert.equal(evaluateNounAnswer(acteur, 'un acteur, une actrice').correct, true);
  assert.equal(evaluateNounAnswer(acteur, 'le acteur, la actrice').correct, false);
  assert.equal(evaluateNounAnswer(acteur, "l'acteur, l'actrice").correct, false);
  assert.equal(isNounAnswerEntry(acteur), true);
});

test('x-v5 名词冠词：语言名称只接受定冠词，复数-only 接受 les/des', () => {
  const francais = noun({
    lemma: 'français', gender: 'm', feminine_form: 'française', article_mode: 'def', language: true,
    grammar_tags: ['articles', 'gender_number', 'languages'],
    answer_display: 'le français', accepted: ['le français'],
  });
  assert.deepEqual(nounAcceptedAnswers(francais), ['le français']);
  assert.equal(evaluateNounAnswer(francais, 'le français').correct, true);
  assert.equal(evaluateNounAnswer(francais, 'un français').correct, false);
  assert.equal(evaluateNounAnswer(francais, 'le français, la française').correct, false);
  assert.equal(evaluateNounAnswer(francais, 'le francais').feedback_type, 'accent');

  const loisirs = noun({
    lemma: 'loisirs', gender: 'm', plural_form: 'loisirs', article_mode: 'les',
    answer_display: 'les loisirs', accepted: ['les loisirs'],
  });
  assert.deepEqual(nounAcceptedAnswers(loisirs), ['les loisirs', 'des loisirs']);
  assert.equal(evaluateNounAnswer(loisirs, 'les loisirs').correct, true);
  assert.equal(evaluateNounAnswer(loisirs, 'des loisirs').correct, true);

  const bonjour = noun({
    lemma: 'bonjour', article_mode: 'none', answer_display: 'bonjour', accepted: ['bonjour'],
  });
  assert.equal(isNounAnswerEntry(bonjour), false);
  assert.deepEqual(nounAcceptedAnswers(bonjour), []);
});

test('x-v5 判分接口：名词返回 accepted/matched_variant/accepted_variants/gender_correct/number_correct', () => {
  const velo = noun();
  const q = dictation(velo);
  const correct = gradeWord(q, 'un vélo');
  assert.equal(correct.correct, true);
  assert.equal(correct.noun.accepted, true);
  assert.equal(correct.noun.matched_variant, 'un vélo');
  assert.deepEqual(correct.noun.accepted_variants, ['le vélo', 'un vélo']);
  assert.equal(correct.noun.gender_correct, true);
  assert.equal(correct.noun.number_correct, true);
  assert.match(correct.message, /le vélo 也可以/);

  const wrong = gradeWord(q, 'une vélo');
  assert.equal(wrong.correct, false);
  assert.equal(wrong.noun.accepted, false);
  assert.equal(wrong.noun.matched_variant, null);
  assert.deepEqual(wrong.noun.accepted_variants, ['le vélo', 'un vélo']);
  assert.equal(wrong.feedback_type, 'gender');
});

test('x-v5 名词变体不会把 un/une 简写当作正常反馈答案', () => {
  const journaliste = noun({
    lemma: 'journaliste', gender: null, plural_form: 'journalistes', article_mode: 'epicene',
    answer_display: 'un/une journaliste',
    accepted: ['un journaliste', 'une journaliste', 'un/une journaliste'],
  });
  const variants = nounVariants(journaliste);
  assert.ok(!variants.some((item) => item.text === 'un/une journaliste'));
  assert.equal(evaluateNounAnswer(journaliste, 'un/une journaliste').correct, false);
  assert.ok(nounFeedbackVariants(journaliste).every((item) => !item.includes('/')));
  assert.equal(evaluateNounAnswer(journaliste, 'le journaliste').correct, true);
  assert.equal(evaluateNounAnswer(journaliste, 'la journaliste').correct, true);

  const enfant = noun({
    lemma: 'enfant', gender: null, plural_form: 'enfants', article_mode: 'epicene',
    answer_display: 'un/une enfant',
    accepted: ['un enfant', 'une enfant', 'un/une enfant'],
  });
  assert.equal(evaluateNounAnswer(enfant, 'un enfant').correct, true);
  assert.equal(evaluateNounAnswer(enfant, 'une enfant').correct, true);
  assert.equal(evaluateNounAnswer(enfant, "l'enfant").correct, true);
  assert.equal(evaluateNounAnswer(enfant, 'le enfant').correct, false);
});

/* ------------------------------ 2. 主有形容词 ------------------------------ */

test('x-v5 主有形容词：形式对应表全部覆盖', () => {
  const rows = [
    [{ person: '1', owner: 'sg', gender: 'm', number: 'sg' }, 'mon'],
    [{ person: '1', owner: 'sg', gender: 'f', number: 'sg', vowel: false }, 'ma'],
    [{ person: '1', owner: 'sg', gender: 'f', number: 'sg', vowel: true }, 'mon'],
    [{ person: '1', owner: 'sg', gender: 'none', number: 'pl' }, 'mes'],
    [{ person: '2', owner: 'sg', gender: 'm', number: 'sg' }, 'ton'],
    [{ person: '2', owner: 'sg', gender: 'f', number: 'sg', vowel: false }, 'ta'],
    [{ person: '2', owner: 'sg', gender: 'f', number: 'sg', vowel: true }, 'ton'],
    [{ person: '2', owner: 'sg', gender: 'none', number: 'pl' }, 'tes'],
    [{ person: '3', owner: 'sg', gender: 'm', number: 'sg' }, 'son'],
    [{ person: '3', owner: 'sg', gender: 'f', number: 'sg', vowel: false }, 'sa'],
    [{ person: '3', owner: 'sg', gender: 'f', number: 'sg', vowel: true }, 'son'],
    [{ person: '3', owner: 'sg', gender: 'none', number: 'pl' }, 'ses'],
    [{ person: '1', owner: 'pl', gender: 'none', number: 'sg' }, 'notre'],
    [{ person: '1', owner: 'pl', gender: 'none', number: 'pl' }, 'nos'],
    [{ person: '2', owner: 'pl', gender: 'none', number: 'sg' }, 'votre'],
    [{ person: '2', owner: 'pl', gender: 'none', number: 'pl' }, 'vos'],
    [{ person: '3', owner: 'pl', gender: 'none', number: 'sg' }, 'leur'],
    [{ person: '3', owner: 'pl', gender: 'none', number: 'pl' }, 'leurs'],
  ];
  for (const [short, expected] of rows) {
    assert.equal(possessiveExpectedForm(possessiveFields(short)), expected, JSON.stringify(short));
  }
});

test('x-v5 主有形容词：题干必须带语境且不泄露 mon/ma/mes', () => {
  assert.equal(
    possessivePromptZh(possessiveFields({ person: '1', owner: 'sg', gender: 'm', number: 'sg' })),
    '我的 + 阳性单数名词',
  );
  assert.equal(
    possessivePromptZh(possessiveFields({ person: '1', owner: 'sg', gender: 'f', number: 'sg', vowel: true })),
    '我的 + 阴性单数、元音/哑音 h 开头名词',
  );
  assert.equal(
    possessivePromptZh(possessiveFields({ person: '1', owner: 'sg', gender: 'none', number: 'pl' })),
    '我的 + 复数名词',
  );
  assert.equal(
    possessivePromptZh(possessiveFields({ person: '1', owner: 'pl', gender: 'none', number: 'sg' })),
    '我们的 + 单数名词',
  );
  assert.equal(
    possessivePromptZh(possessiveFields({
      person: '1', owner: 'sg', gender: 'f', number: 'sg', vowel: true, noun: 'amie',
    })),
    '我的 + amie（阴性单数，元音/哑音 h 开头）',
  );
  const prompt = possessivePromptZh(possessiveFields({ person: '1', owner: 'sg', gender: 'm', number: 'sg' }));
  assert.doesNotMatch(prompt, /\b(mon|ma|mes)\b/);
});

test('x-v5 主有形容词：缺语境进入不完整状态，缺 mon/ton/son 元音信息也拦截', () => {
  const empty = possessiveContextStatus({ pos_raw: 'adj.poss.', lemma: 'mon' });
  assert.equal(empty.complete, false);
  assert.ok(empty.context_missing.includes('possessive_person'));
  assert.ok(empty.context_missing.includes('possessor_number'));
  assert.ok(empty.context_missing.includes('possessed_number'));

  const missingVowel = possessiveContextStatus({
    pos_raw: 'adj.poss.', lemma: 'mon',
    possessive_person: '1', possessor_number: 'sg',
    possessed_gender: 'f', possessed_number: 'sg',
    possessive_form: 'mon',
  });
  assert.equal(missingVowel.complete, false);
  assert.deepEqual(missingVowel.context_missing, ['starts_with_vowel_or_mute_h']);

  const complete = possessiveContextStatus({ pos_raw: 'adj.poss.', lemma: 'mon', ...possessiveSeedFields('mon') });
  assert.equal(complete.complete, true);
  assert.equal(complete.expected_form, 'mon');
});

test('x-v5 主有形容词：判分返回 expected_form/context_provided/accepted', () => {
  const word = { ...content.wordById.get('w6-16') };
  const q = possessiveQuestion(word);
  const correct = gradeWord(q, 'mes');
  assert.equal(correct.correct, true);
  assert.equal(correct.possessive.expected_form, 'mes');
  assert.equal(correct.possessive.context_provided, true);
  assert.equal(correct.possessive.accepted, true);

  const wrong = gradeWord(q, 'mon');
  assert.equal(wrong.correct, false);
  assert.equal(wrong.possessive.expected_form, 'mes');
  assert.equal(wrong.possessive.accepted, false);

  const misread = { ...content.wordById.get('w2-22') };
  assert.equal(gradeWord(possessiveQuestion(misread), 'ma').correct, false);
});

test('x-v5 出题：主有形容词有语境才出带语境的默写题，且不泄露答案', () => {
  const word = content.wordById.get('w6-16');
  assert.equal(word.pos_raw, 'adj.poss.');
  const knownWords = content.words.filter((w) => w.lesson_id <= 6);
  const lexicon = content.buildLexicon({ maxLesson: 6 });
  const state = {
    word_id: word.id, stage: 1, introduced_at: '2026-01-01T00:00:00.000Z',
    stage_types: [], stage_correct: 0, stage_days: [],
  };
  const types = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled: false });
  assert.ok(types.includes('dictation'));
  assert.ok(!types.includes('mcq_zh_fr'), '不能用“我的→mon/ma/mes”的无语境四选一');

  const built = buildQuestion({ word, state, type: 'dictation', content, lexicon, knownWords });
  assert.ok(built);
  assert.equal(built.payload.prompt, '我的 + 复数名词');
  assert.equal(built.payload.expected, undefined);
  assert.equal(built.payload.expected_display, undefined, '题干不得泄露答案形式');
  assert.equal(built.payload.word.lemma, undefined, '响应里的 word 不得带 lemma');
  assert.equal(built.payload.possessive_context.answer_hint, '只填主有形容词本身，不重复名词。');
  assert.equal(built.key.expected_display, 'mes');
  assert.equal(built.key.possessive.expected_form, 'mes');
});

test('x-v5 出题：缺语境的主有词条不出默写题，buildQuestion 直接拒绝', () => {
  const source = content.wordById.get('w6-16');
  const broken = {
    ...source,
    possessive_person: null, possessor_number: null, possessed_gender: null,
    possessed_number: null, starts_with_vowel_or_mute_h: null, possessive_form: null,
  };
  const knownWords = content.words.filter((w) => w.lesson_id <= 6);
  const lexicon = content.buildLexicon({ maxLesson: 6 });
  const state = {
    word_id: broken.id, stage: 1, introduced_at: '2026-01-01T00:00:00.000Z',
    stage_types: [], stage_correct: 0, stage_days: [],
  };
  const types = availableTypes({ word: broken, state, content, lexicon, knownWords, llmEnabled: false });
  assert.ok(!types.includes('dictation'));
  assert.ok(!types.includes('mcq_zh_fr'));
  assert.equal(buildQuestion({ word: broken, state, type: 'dictation', content, lexicon, knownWords }), null);
});

test('x-v5 出题：名词默写题干不泄露答案，并给出冠词提示', () => {
  const word = content.wordById.get('w5-15');
  const knownWords = content.words.filter((w) => w.lesson_id <= 6);
  const lexicon = content.buildLexicon({ maxLesson: 6 });
  const state = {
    word_id: word.id, stage: 1, introduced_at: '2026-01-01T00:00:00.000Z',
    stage_types: [], stage_correct: 0, stage_days: [],
  };
  const built = buildQuestion({ word, state, type: 'dictation', content, lexicon, knownWords });
  assert.ok(built);
  assert.equal(built.payload.expected, undefined);
  assert.equal(built.payload.expected_display, undefined);
  assert.equal(built.payload.correct_option, undefined);
  assert.equal(built.payload.word.lemma, undefined);
  assert.match(built.payload.article_hint, /定冠词或不定冠词/);
  assert.deepEqual(built.key.accepted, ['le vélo', 'un vélo']);
});

test('x-v5 数据：规范词表里的主有词条都有完整语境', () => {
  const possessives = content.words.filter((w) => w.pos_raw === 'adj.poss.');
  assert.equal(possessives.length, 6);
  for (const word of possessives) {
    const status = possessiveContextStatus(word);
    assert.equal(status.complete, true, `${word.lemma} 缺语境`);
    assert.equal(status.expected_form, word.lemma);
  }
});

test('x-v5 数据：名词缓存接受集合覆盖定冠词/不定冠词', () => {
  const velo = content.wordById.get('w5-15');
  assert.deepEqual(velo.accepted_article_variants, ['le vélo', 'un vélo']);
  const anglais = content.wordById.get('w2-28');
  assert.deepEqual(anglais.accepted_article_variants, ["l'anglais"]);
  const enfant = content.wordById.get('w6-14');
  assert.ok(enfant.accepted_article_variants.includes('un enfant'));
  assert.ok(enfant.accepted_article_variants.includes('une enfant'));
});
