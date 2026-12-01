import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent } from '../server/content.mjs';
import {
  canGenderArticleDrill, buildGenderArticleDrill,
  canFormTransform, buildFormTransform, gradeMorphologyQuestion,
} from '../server/morphology-questions.mjs';
import { availableTypes, buildQuestion } from '../server/questions.mjs';
import { L2_TYPES } from '../server/srs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const content = createContent(dataDir);

test('gender_article_drill：ce/cet/cette 与阴性元音前 mon/ton/son 规则严格正确', () => {
  const hotel = { id: 'n-hotel', lemma: 'hôtel', kind: 'word', pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '旅馆', gender: 'm', h_aspire: false, h_aspire_state: 'false' };
  const heros = { id: 'n-heros', lemma: 'héros', kind: 'word', pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '英雄', gender: 'm', h_aspire: true, h_aspire_state: 'true' };
  const ecole = { id: 'n-ecole', lemma: 'école', kind: 'word', pos_raw: 'n.f.', pos_label: '名词（阴性）', sense_zh: '学校', gender: 'f', h_aspire: false, h_aspire_state: 'not_applicable' };
  const unknownH = { id: 'n-hunk', lemma: 'hibou', kind: 'word', pos_raw: 'n.m.', pos_label: '名词（阳性）', sense_zh: '猫头鹰', gender: 'm', h_aspire: false, h_aspire_state: 'unknown' };

  // 收集多个随机样本验证 slot 规则
  const hotelDrills = Array.from({ length: 12 }, (_, i) => buildGenderArticleDrill(hotel, { rng: () => i / 12 }));
  const hotelDemo = hotelDrills.find((d) => d.payload.slot === 'demo');
  assert.equal(hotelDemo.key.correct_option, 'cet', '阳性哑音 h 开头用 cet');

  const herosDrills = Array.from({ length: 12 }, (_, i) => buildGenderArticleDrill(heros, { rng: () => i / 12 }));
  const herosDemo = herosDrills.find((d) => d.payload.slot === 'demo');
  assert.equal(herosDemo.key.correct_option, 'ce', '阳性嘘音 h 开头用 ce，不用 cet');

  const ecoleDrills = Array.from({ length: 12 }, (_, i) => buildGenderArticleDrill(ecole, { rng: () => i / 12 }));
  const ecolePoss = ecoleDrills.find((d) => d.payload.slot === 'poss');
  assert.ok(['mon', 'ton', 'son'].includes(ecolePoss.key.correct_option), '阴性元音开头名词主有形容词用 mon/ton/son');
  const ecoleDemo = ecoleDrills.find((d) => d.payload.slot === 'demo');
  assert.equal(ecoleDemo.key.correct_option, 'cette', '阴性单数指示形容词仍用 cette');

  // h 状态未知时只出 un/une，不擅自猜 cet/mon
  for (let i = 0; i < 6; i += 1) {
    const d = buildGenderArticleDrill(unknownH, { rng: () => i / 6 });
    assert.equal(d.payload.slot, 'indef');
    assert.equal(d.key.correct_option, 'un');
  }

  // 判分检查
  const gradeOk = gradeMorphologyQuestion(hotelDemo.key, 'cet');
  assert.equal(gradeOk.correct, true);
  const gradeBad = gradeMorphologyQuestion(hotelDemo.key, 'ce');
  assert.equal(gradeBad.correct, false);
  assert.equal(gradeBad.feedback_type, 'gender');
});

test('form_transform：形容词阴阳性/复数与动词微语境变位判分', () => {
  const joli = content.wordById.get('w3-28'); // joli, jolie
  assert.equal(canFormTransform(joli, content), true);
  const adjBuilt = buildFormTransform(joli, content, { rng: () => 0 });
  assert.ok(adjBuilt);
  assert.equal(gradeMorphologyQuestion(adjBuilt.key, adjBuilt.key.expected_display).correct, true);
  assert.equal(gradeMorphologyQuestion(adjBuilt.key, 'joli').correct, false);

  const parler = content.words.find((w) => w.lemma === 'parler' && w.pos_raw?.startsWith('v.'));
  assert.ok(parler);
  assert.equal(canFormTransform(parler, content), true);
  const verbBuilt = buildFormTransform(parler, content, { rng: () => 0 });
  assert.ok(verbBuilt);
  assert.equal(gradeMorphologyQuestion(verbBuilt.key, verbBuilt.key.expected_display).correct, true);
  // 重复写主语应提示不要重复主语
  const subjectDuplicated = `${verbBuilt.key.verbMeta.display_subject} ${verbBuilt.key.expected_display}`;
  const dupRes = gradeMorphologyQuestion(verbBuilt.key, subjectDuplicated);
  assert.equal(dupRes.correct, false);
  assert.equal(dupRes.feedback_type, 'subject');
});

test('Stage 1 解锁覆盖：第 98 课所有补充名词均拥有 ≥2 种 L2 题型', () => {
  const suppItems = content.supplementaryNounsSeed?.items || [];
  assert.ok(suppItems.length >= 200);
  const sample = suppItems.slice(0, 50).map((item) => ({
    ...item,
    kind: 'word',
    pos_raw: item.gender === 'f' ? 'n.f.' : 'n.m.',
    pos_label: item.gender === 'f' ? '名词（阴性）' : '名词（阳性）',
  }));
  const knownWords = [...content.words, ...sample];
  const lexicon = content.buildLexicon({ maxLesson: 6 });

  for (const noun of sample) {
    const types = availableTypes({
      word: noun,
      state: { stage: 1, introduced_at: '2026-11-01T00:00:00Z' },
      content,
      lexicon,
      knownWords,
      llmEnabled: false,
      ttsEnabled: false,
    });
    const l2 = types.filter((t) => L2_TYPES.includes(t));
    assert.ok(l2.length >= 2, `${noun.lemma} 至少应有 2 种 L2 题型（实际: ${l2.join(',')}）`);
    assert.ok(l2.includes('dictation'));
    assert.ok(l2.includes('gender_article_drill'));
  }

  // 主有形容词不进入 form_transform
  const mon = content.words.find((w) => w.pos_raw?.startsWith('adj.poss.'));
  if (mon) {
    assert.equal(canFormTransform(mon, content), false);
    assert.equal(canGenderArticleDrill(mon), false);
  }
});

test('音频题泄露防护：mcq_zh_fr 和 dictation 题面不带 audio；audio_mcq 不带答案', () => {
  const knownWords = content.words.filter((w) => w.lesson_id <= 5);
  const lexicon = content.buildLexicon({ maxLesson: 5 });
  const word = content.wordById.get('w5-1');
  const state = { word_id: word.id, stage: 1, introduced_at: '2026-11-01T00:00:00Z' };

  const mcq = buildQuestion({ word, state, type: 'mcq_zh_fr', content, lexicon, knownWords });
  assert.equal(mcq.payload.audio, undefined);

  const dict = buildQuestion({ word, state, type: 'dictation', content, lexicon, knownWords });
  assert.equal(dict.payload.audio, undefined);

  const audioMcq = buildQuestion({ word, state, type: 'audio_mcq', content, lexicon, knownWords });
  assert.ok(audioMcq.payload.audio?.text);
  assert.equal(audioMcq.payload.word.lemma, undefined);
  assert.equal(audioMcq.payload.expected, undefined);
});

test('防剧透：性数速配及各测验题型不泄露名词阴/阳性提示，新词呈现保留', () => {
  const knownWords = content.words.filter((w) => w.lesson_id <= 5);
  const lexicon = content.buildLexicon({ maxLesson: 5 });
  const confiture = {
    id: 'test-confiture',
    lesson_id: 8,
    lemma: 'confiture',
    kind: 'word',
    pos_raw: 'n.f.',
    pos_label: '名词（阴性）',
    sense_zh: '果酱',
    gender: 'f',
    article_mode: 'def',
    answer_display: 'la confiture',
    accepted: ['la confiture', 'une confiture'],
    h_aspire: false,
    h_aspire_state: 'not_applicable',
  };
  const state = { word_id: confiture.id, stage: 1, introduced_at: '2026-11-01T00:00:00Z' };

  const present = buildQuestion({ word: confiture, state, type: 'present', content, lexicon, knownWords });
  assert.equal(present.payload.pos_label, '名词（阴性）');

  const drill = buildQuestion({ word: confiture, state, type: 'gender_article_drill', content, lexicon, knownWords });
  assert.equal(drill.payload.pos_label, '名词');
  assert.equal(drill.payload.word.pos_label, '名词');
  assert.ok(!/阴性|阳性/.test(JSON.stringify(drill.payload)));

  for (const t of ['dictation', 'audio_dictation', 'mcq_zh_fr', 'audio_mcq']) {
    const q = buildQuestion({ word: confiture, state, type: t, content, lexicon, knownWords });
    assert.ok(q, `${t} 应能生成题面`);
    assert.equal(q.payload.pos_label, '名词', `${t} pos_label 不应暴露阴阳性`);
    assert.equal(q.payload.word.pos_label, '名词', `${t} word.pos_label 不应暴露阴阳性`);
    if (q.payload.answer_hint) {
      assert.ok(!/阴性|阳性/.test(q.payload.answer_hint), `${t} answer_hint 不应暴露阴阳性`);
    }
  }
});
