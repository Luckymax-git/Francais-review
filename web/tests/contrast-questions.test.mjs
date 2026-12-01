import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent } from '../server/content.mjs';
import {
  canContrastPair,
  buildContrastPair,
  buildPrepositionContrastPair,
  gradeContrastPairQuestion,
} from '../server/contrast-questions.mjs';
import { buildQuestion } from '../server/questions.mjs';
import { applyAnswer, L2_TYPES } from '../server/srs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const content = createContent(path.resolve(__dirname, '..', 'data'));

test('contrast_pair：阴阳性最小对生成、防剧透与双空判分', () => {
  const knownWords = content.words.filter((w) => w.lesson_id <= 5);
  const probleme = {
    id: 'test-probleme', lesson_id: 5, lemma: 'problème', kind: 'word',
    pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '问题', gender: 'm',
    article_mode: 'def', answer_display: 'le problème', accepted: ['le problème', 'un problème'],
    h_aspire: false, h_aspire_state: 'not_applicable',
  };
  assert.equal(canContrastPair(probleme, { knownWords, errorCategory: 'gender' }), true);

  const built = buildContrastPair({ word: probleme, knownWords, errorCategory: 'gender', rng: () => 0.1 });
  assert.ok(built);
  assert.equal(built.payload.type, 'contrast_pair');
  assert.equal(built.payload.layer, 2);
  assert.equal(built.payload.category, 'gender');
  assert.equal(built.payload.slots.length, 2);
  assert.equal(built.payload.gender, undefined);
  assert.ok(!/阴性|阳性/.test(built.payload.pos_label));

  const ansA = built.key.slots[0].expected;
  const ansB = built.key.slots[1].expected;
  const pass = gradeContrastPairQuestion(built.key, { a: ansA, b: ansB });
  assert.equal(pass.correct, true);
  assert.equal(pass.slot_results.every((r) => r.correct), true);

  const fail = gradeContrastPairQuestion(built.key, { a: ansA, b: ansA });
  assert.equal(fail.correct, false);
  assert.equal(fail.feedback_type, 'gender');
  assert.equal(fail.slot_results.some((r) => !r.correct), true);
});

test('contrast_pair：嘘音 h 与阴性元音主有形容词最小对，h 未知时不误判', () => {
  const knownWords = [
    { id: 'n-hotel', lemma: 'hôtel', kind: 'word', pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '旅馆', gender: 'm', h_aspire: false, h_aspire_state: 'false', article_mode: 'indef', answer_display: 'un hôtel' },
    { id: 'n-heros', lemma: 'héros', kind: 'word', pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '英雄', gender: 'm', h_aspire: true, h_aspire_state: 'true', article_mode: 'def', answer_display: 'le héros' },
    { id: 'n-ecole', lemma: 'école', kind: 'word', pos_raw: 'n.f.', pos_label: '名词（阴性）', sense_zh: '学校', gender: 'f', h_aspire: false, h_aspire_state: 'not_applicable', article_mode: 'indef', answer_display: 'une école' },
    { id: 'n-maison', lemma: 'maison', kind: 'word', pos_raw: 'n.f.', pos_label: '名词（阴性）', sense_zh: '房子', gender: 'f', h_aspire: false, h_aspire_state: 'not_applicable', article_mode: 'def', answer_display: 'la maison' },
  ];

  const herosBuilt = buildContrastPair({ word: knownWords[1], knownWords, errorCategory: 'elision', rng: () => 0.1 });
  assert.ok(herosBuilt);
  assert.equal(herosBuilt.payload.category, 'elision');
  const herosSlotIdx = herosBuilt.payload.slots.findIndex((s) => s.sentence.includes('héros'));
  const hotelSlotIdx = herosBuilt.payload.slots.findIndex((s) => s.sentence.includes('hôtel'));
  assert.equal(herosBuilt.key.slots[herosSlotIdx].expected, 'le');
  assert.equal(herosBuilt.key.slots[hotelSlotIdx].expected, "l'");

  const ecoleBuilt = buildContrastPair({ word: knownWords[2], knownWords, errorCategory: 'elision', rng: () => 0.1 });
  assert.ok(ecoleBuilt);
  const ecoleIdx = ecoleBuilt.payload.slots.findIndex((s) => s.sentence.includes('école'));
  const maisonIdx = ecoleBuilt.payload.slots.findIndex((s) => s.sentence.includes('maison'));
  assert.ok(['mon', 'ton', 'son'].includes(ecoleBuilt.key.slots[ecoleIdx].expected));
  assert.ok(['ma', 'ta', 'sa'].includes(ecoleBuilt.key.slots[maisonIdx].expected));

  const unknownH = { id: 'n-unk', lemma: 'hibou', kind: 'word', pos_raw: 'n.m.', sense_zh: '猫头鹰', gender: 'm', h_aspire_state: 'unknown', article_mode: 'def' };
  assert.equal(canContrastPair(unknownH, { knownWords, errorCategory: 'elision' }), false);
});

test('contrast_pair：重音最小对与介词最小对正常生成、判分并纳入 L2_TYPES', () => {
  assert.ok(L2_TYPES.includes('contrast_pair'));
  const ou = { id: 'w-ou', lesson_id: 2, lemma: 'où', kind: 'word', pos_raw: 'adv.', pos_label: '副词', sense_zh: '哪里' };
  const accentBuilt = buildQuestion({
    word: ou,
    state: { stage: 1, introduced_at: '2026-11-01T00:00:00Z' },
    type: 'contrast_pair',
    content,
    lexicon: content.buildLexicon({ maxLesson: 5 }),
    knownWords: content.words.filter((w) => w.lesson_id <= 5),
    contrastCategory: 'accent',
    rng: () => 0.1,
  });
  assert.ok(accentBuilt);
  assert.equal(accentBuilt.payload.category, 'accent');

  const prepBuilt = buildPrepositionContrastPair({ focusPreposition: 'à', rng: () => 0.1 });
  assert.equal(prepBuilt.payload.category, 'preposition');
  const prepOk = gradeContrastPairQuestion(prepBuilt.key, {
    a: prepBuilt.key.slots[0].expected,
    b: prepBuilt.key.slots[1].expected,
  });
  assert.equal(prepOk.correct, true);

  // 阶段 1：dictation + contrast_pair 可推进至阶段 2
  const s0 = {
    word_id: 'w1', stage: 1, known: 1, srs_enabled: 1, sentence_ready: 0, productive: 0,
    due_at: '2026-11-30T00:00:00Z', interval_index: 1, lapses: 0,
    introduced_at: '2026-11-20T00:00:00Z', introduced_on: '2026-11-20',
    correct_total: 2, stage_correct: 0, stage_types: [], stage_days: [], free_pass_days: [],
  };
  const step1 = applyAnswer(s0, { correct: true, questionType: 'contrast_pair', now: new Date('2026-11-30T10:00:00Z'), day: '2026-11-30' });
  assert.equal(step1.state.stage, 1);
  const step2 = applyAnswer(step1.state, { correct: true, questionType: 'dictation', now: new Date('2026-11-30T10:01:00Z'), day: '2026-11-30' });
  assert.equal(step2.state.stage, 2);
  assert.equal(step2.state.sentence_ready, 1);
});
