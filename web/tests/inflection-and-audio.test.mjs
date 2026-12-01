import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compactFeminineSuffix,
  compactPluralSuffix,
  formatCompactWordDisplay,
} from '../server/french-inflection.mjs';
import { canonicalWordSpeech, speechTextForWord } from '../server/french-speech.mjs';
import { cacheKeyFor } from '../server/tts.mjs';
import { buildQuestion } from '../server/questions.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { openDatabase } from '../server/db.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('性数紧凑后缀：遵循 chanteur, euse 与 un(e) animateur, trice 词典风格', () => {
  assert.equal(compactFeminineSuffix('chanteur', 'chanteuse'), 'euse');
  assert.equal(compactFeminineSuffix('animateur', 'animatrice'), 'trice');
  assert.equal(compactFeminineSuffix('premier', 'première'), 'ère');
  assert.equal(compactFeminineSuffix('compréhensif', 'compréhensive'), 've');
  assert.equal(compactFeminineSuffix('canadien', 'canadienne'), 'ne');
  assert.equal(compactFeminineSuffix('bon', 'bonne'), 'ne');
  assert.equal(compactFeminineSuffix('français', 'française'), 'e');
  assert.equal(compactFeminineSuffix('blanc', 'blanche'), 'che');
  assert.equal(compactFeminineSuffix('nouveau', 'nouvelle'), 'elle');
  assert.equal(compactFeminineSuffix('magnifique', 'magnifique'), null);

  assert.equal(compactPluralSuffix('travail', 'travaux'), '-aux');
  assert.equal(compactPluralSuffix('table', 'tables'), null);

  assert.equal(formatCompactWordDisplay({
    lemma: 'chanteur', pos_raw: 'n.', answer_display: 'chanteur, chanteuse', feminine_form: 'chanteuse',
  }), 'chanteur, euse');
  assert.equal(formatCompactWordDisplay({
    lemma: 'animateur', pos_raw: 'n.m.', answer_display: 'un animateur, une animatrice', feminine_form: 'animatrice',
  }), 'un(e) animateur, trice');
  assert.equal(formatCompactWordDisplay({
    lemma: 'étudiant', pos_raw: 'n.', answer_display: 'un étudiant, une étudiante', feminine_form: 'étudiante',
  }), 'un(e) étudiant, e');
  assert.equal(formatCompactWordDisplay({
    lemma: 'magnifique', pos_raw: 'adj.', answer_display: 'magnifique', feminine_form: 'magnifique',
  }), 'magnifique');
  assert.equal(formatCompactWordDisplay({
    lemma: 'travail', pos_raw: 'n.m.', answer_display: 'le travail', plural_form: 'travaux',
  }, { includeIrregularPlural: true }), 'le travail (pl. -aux)');
});

test('音频唯一复用：同一词条的所有非句子题产生完全相同的音频文本与缓存键', () => {
  const content = createContent(path.join(WEB_ROOT, 'data'));
  const knownWords = content.words.filter((w) => w.lesson_id <= 5);
  const lexicon = content.buildLexicon({ maxLesson: 5 });

  // 含阴阳性双式或可做多种非句子题的名词 + 形容词
  const noun = content.words.find((w) => w.lemma === 'étudiant') || knownWords.find((w) => w.gender === 'm');
  const epicene = {
    id: 'test-epi', lesson_id: 6, lemma: 'journaliste', kind: 'word', pos_raw: 'n.',
    pos_label: '名词', sense_zh: '记者', gender: 'epicene',
    answer_display: 'un/une journaliste', accepted: ['un journaliste', 'une journaliste'],
    h_aspire: false, h_aspire_state: 'false',
  };

  for (const target of [noun, epicene]) {
    const canon = canonicalWordSpeech(target);
    assert.ok(canon.text);
    const cacheKeys = new Set();
    for (const mode of ['present', 'mcq_fr_zh', 'mcq_zh_fr', 'audio_mcq', 'audio_dictation', 'dictation', 'gender_article_drill', 'tile_spell']) {
      const sp = speechTextForWord(target, { mode });
      assert.equal(sp.text, canon.text, `mode=${mode} 应严格复用唯一标准音频`);
      cacheKeys.add(cacheKeyFor({ voiceId: 'denise', tier: 'normal', text: sp.text }));
    }
    assert.equal(cacheKeys.size, 1, '非句子题只能产生 1 份音频缓存键');
  }

  // 验证 buildQuestion 生成的非句子题（present/audio_mcq/audio_dictation/mcq_fr_zh）全部共享同一个 audio.text
  const state = { word_id: noun.id, stage: 1, introduced_at: '2026-11-01T00:00:00Z' };
  const expectedText = canonicalWordSpeech(noun).text;
  for (const type of ['present', 'audio_mcq', 'audio_dictation', 'mcq_fr_zh']) {
    const q = buildQuestion({ word: noun, state, type, content, lexicon, knownWords });
    assert.ok(q?.payload?.audio?.text);
    assert.equal(q.payload.audio.text, expectedText, `${type} 应复用唯一单词音频`);
  }
});

test('迁移 v18：修复 blanc 的残缺阴性字段 che -> blanche', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-v18-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  try {
    db.prepare('DELETE FROM schema_migrations WHERE version = 18').run();
    db.prepare(`
      INSERT OR REPLACE INTO word_senses (
        id, lesson_id, lemma, kind, pos_raw, pos_label, sense_zh, gender,
        feminine_form, answer_display, accepted_json, grammar_tags, content_status, source, updated_at
      ) VALUES (
        'test-blanc', 5, 'blanc', 'word', 'adj.', '形容词', '白色的', 'none',
        'che', 'blanc, che', '["blanc","blanche"]', '[]', 'ready', 'canonical', '2026-11-01T00:00:00Z'
      )
    `).run();
  } finally {
    db.close();
  }

  const migrated = openDatabase(dbPath);
  try {
    const row = migrated.prepare("SELECT feminine_form, answer_display FROM word_senses WHERE id = 'test-blanc'").get();
    assert.equal(row.feminine_form, 'blanche');
    assert.equal(row.answer_display, 'blanc, blanche');
    const content = createContent(path.join(WEB_ROOT, 'data'));
    hydrateContentFromDb(content, migrated);
  } finally {
    migrated.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
