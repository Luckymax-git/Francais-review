import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  splitFrenchIntoTiles,
  joinTileTexts,
  buildTileSpell,
  buildMatchPairs,
  gradeMatchPairsQuestion,
} from '../server/duolingo-questions.mjs';
import { gradeWord } from '../server/grading.mjs';
import { newWordL2Type } from '../server/questions.mjs';
import { openDatabase, initializeContent, initializeXV1 } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-duo-'));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(path.join(WEB_ROOT, 'data'));
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const logger = {
    debug() {}, info() {}, warn() {}, error() {},
    isDebug() { return false; }, isVerbose() { return false; },
  };
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm });
  return {
    db, content, services,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('tile_spell 切块无损拼接与反性冠词干扰', () => {
  for (const phrase of ['la confiture', "l'école", 'un étudiant', 'compréhensif', 'bon', "l'horreur", 's’il vous plaît'.replace('’', "'")]) {
    const tiles = splitFrenchIntoTiles(phrase);
    assert.ok(tiles.length >= 2, `${phrase} 至少拆出 2 块（实际 ${tiles.length}）`);
    assert.equal(joinTileTexts(tiles), phrase, `${phrase} 应无损拼回原文`);
  }

  const confiture = {
    id: 'w-conf', lesson_id: 8, lemma: 'confiture', kind: 'word', pos_raw: 'n.f.',
    pos_label: '名词（阴性）', sense_zh: '果酱', gender: 'f', article_mode: 'def',
    answer_display: 'la confiture', accepted: ['la confiture', 'une confiture'],
    h_aspire: false, h_aspire_state: 'not_applicable',
  };
  const built = buildTileSpell(confiture, []);
  assert.ok(built);
  assert.equal(built.payload.pos_label, '名词', 'tile_spell 不得泄露出阴性提示');
  assert.ok(built.payload.tiles.some((t) => t.label === 'le'), '应掺入反性冠词 le 作干扰块');

  // 支持词块数组提交 & 键盘字符串提交
  const orderedTexts = splitFrenchIntoTiles('la confiture').map((t) => t.text);
  const resTiles = gradeWord(built.key, orderedTexts);
  assert.equal(resTiles.correct, true);
  const resText = gradeWord(built.key, 'une confiture');
  assert.equal(resText.correct, true);
  const resWrongGender = gradeWord(built.key, ['le ', 'con', 'fi', 'ture']);
  assert.equal(resWrongGender.correct, false);
});

test('match_pairs 多词快配板构建与判分', () => {
  const content = createContent(path.join(WEB_ROOT, 'data'));
  const l5 = content.words.filter((w) => w.lesson_id === 5);
  const batch = l5.slice(0, 3);
  const built = buildMatchPairs(batch, l5.slice(3));
  assert.ok(built);
  assert.ok(built.payload.pair_count >= 4 && built.payload.pair_count <= 5);
  assert.equal(built.payload.left.length, built.payload.pair_count);
  assert.equal(built.payload.right.length, built.payload.pair_count);

  const perfect = gradeMatchPairsQuestion(built.key, {
    matches: built.key.pairs.map((p) => ({ left_id: p.id, right_id: p.id })),
    mistakes: 0,
  });
  assert.equal(perfect.correct, true);

  const slipped = gradeMatchPairsQuestion(built.key, {
    matches: built.key.pairs.map((p) => ({ left_id: p.id, right_id: p.id })),
    mistakes: 1,
    wrong_word_ids: [built.key.pairs[0].id],
  });
  assert.equal(slipped.correct, false);
  assert.equal(slipped.feedback_type, 'match_mistakes');
});

test('newWordL2Type 首次学新词不出纯手打盲拼', () => {
  const content = createContent(path.join(WEB_ROOT, 'data'));
  const lexicon = content.buildLexicon({ maxLesson: 8 });
  for (const w of content.words.filter((x) => x.lesson_id >= 5 && x.lesson_id <= 8).slice(0, 40)) {
    const picked = newWordL2Type({ word: w, state: { stage: 0 }, content, lexicon, ttsEnabled: true });
    if (picked) {
      assert.ok(
        ['tile_spell', 'gender_article_drill', 'cloze', 'word_order'].includes(picked.type),
        `新词收尾禁止直接考盲拼，实际返回 ${picked.type}`,
      );
    }
  }
});

test('类 Duolingo 新词 5 步漏斗：present × 3 → 顺向/听音 → match_pairs → 反向选词 → 轻产出（无盲拼）', async () => {
  const env = createTestEnv();
  try {
    const start = env.services.startWords({ requestId: 'duo-start', mode: 'new', words: 5 });
    const session = env.services.sessions.get(start.session_id);
    const seenSources = [];
    const seenTypes = [];

    const answerFor = (q, word) => {
      if (q.type === 'match_pairs') {
        const pairs = env.services.sessions.get(start.session_id);
        void pairs;
        return {
          matches: q.left.map((item) => ({ left_id: item.pair_key, right_id: item.pair_key })),
          mistakes: 0,
        };
      }
      if (q.type === 'mcq_fr_zh' || q.type === 'audio_mcq') return word.sense_zh;
      if (q.type === 'mcq_zh_fr') return q.options.find((o) => (word.accepted || []).includes(o)) || q.options[0];
      if (q.type === 'gender_article_drill') {
        const isF = word.gender === 'f';
        if (q.options.includes(isF ? 'une' : 'un')) return isF ? 'une' : 'un';
        if (q.options.includes(isF ? 'la' : 'le')) return isF ? 'la' : 'le';
        if (q.options.includes(isF ? 'cette' : 'ce')) return isF ? 'cette' : 'ce';
        return q.options[0];
      }
      if (q.type === 'tile_spell') return word.answer_display || word.lemma;
      if (q.type === 'cloze') return q.options[0];
      return word.answer_display || word.lemma;
    };

    for (let step = 0; step < 30; step += 1) {
      const next = env.services.nextWord(start.session_id, { requestId: `duo-${step}` });
      if (next.done) break;
      const itemBefore = session.queue[session.pointer - 1];
      seenSources.push(itemBefore?.source || 'unknown');
      seenTypes.push(next.question.type);
      const q = next.question;
      if (q.type === 'present') {
        await env.services.answerWord({
          session_id: start.session_id, question_id: q.question_id, ack: true,
        }, { requestId: `duo-ans-${step}` });
        continue;
      }
      const w = env.content.wordById.get(q.word_id);
      const ans = answerFor(q, w);
      await env.services.answerWord({
        session_id: start.session_id, question_id: q.question_id, answer: ans,
      }, { requestId: `duo-ans-${step}` });
    }

    assert.ok(seenTypes.includes('match_pairs'), `新词会话应包含 match_pairs 快配板（实际: ${seenTypes.join(',')}）`);
    assert.ok(seenSources.includes('new_quiz_1'), '应经过第一轮辨识');
    assert.ok(seenSources.includes('new_quiz_2'), '应经过第二轮反向辨识');
    assert.ok(!seenTypes.includes('dictation'), '首次学新词不得直接出现纯手打 dictation');
    assert.ok(!seenTypes.includes('audio_dictation'), '首次学新词不得直接出现纯手打 audio_dictation');
    assert.ok(!seenTypes.includes('form_transform'), '首次学新词不得直接出现手打 form_transform');
  } finally {
    env.cleanup();
  }
});

test('新词漏斗在 new_quiz_1/new_quiz_2/new_l2 故意答错触发 retry 与 spacer 时仍不出盲拼', async () => {
  const env = createTestEnv();
  try {
    const start = env.services.startWords({ requestId: 'duo-retry-start', mode: 'new', words: 4 });
    const session = env.services.sessions.get(start.session_id);
    const seenTypes = [];
    const intentionallyMissed = new Set();

    for (let step = 0; step < 60; step += 1) {
      const next = env.services.nextWord(start.session_id, { requestId: `duo-r-${step}` });
      if (next.done) break;
      const itemBefore = session.queue[session.pointer - 1];
      const q = next.question;
      seenTypes.push(q.type);
      if (q.type === 'present') {
        await env.services.answerWord({
          session_id: start.session_id, question_id: q.question_id, ack: true,
        }, { requestId: `duo-r-ans-${step}` });
        continue;
      }
      if (q.type === 'match_pairs') {
        await env.services.answerWord({
          session_id: start.session_id,
          question_id: q.question_id,
          answer: { matches: q.left.map((item) => ({ left_id: item.pair_key, right_id: item.pair_key })), mistakes: 0 },
        }, { requestId: `duo-r-ans-${step}` });
        continue;
      }

      const w = env.content.wordById.get(q.word_id);
      const srcKey = `${itemBefore?.source || 'unknown'}:${q.word_id}`;
      const forceWrong = ['new_quiz_1', 'new_quiz_2', 'new_l2'].includes(itemBefore?.source)
        && !intentionallyMissed.has(srcKey);
      let ans;
      if (forceWrong) {
        intentionallyMissed.add(srcKey);
        if (q.type === 'mcq_fr_zh' || q.type === 'audio_mcq') {
          ans = q.options.find((o) => o !== w.sense_zh) || '__wrong__';
        } else if (q.type === 'mcq_zh_fr') {
          ans = q.options.find((o) => !(w.accepted || []).includes(o)) || '__wrong__';
        } else {
          ans = '__wrong_answer__';
        }
      } else if (q.type === 'mcq_fr_zh' || q.type === 'audio_mcq') {
        ans = w.sense_zh;
      } else if (q.type === 'mcq_zh_fr') {
        ans = q.options.find((o) => (w.accepted || []).includes(o)) || q.options[0];
      } else if (q.type === 'gender_article_drill') {
        const isF = w.gender === 'f';
        if (q.options.includes(isF ? 'une' : 'un')) ans = isF ? 'une' : 'un';
        else if (q.options.includes(isF ? 'la' : 'le')) ans = isF ? 'la' : 'le';
        else if (q.options.includes(isF ? 'cette' : 'ce')) ans = isF ? 'cette' : 'ce';
        else ans = q.options[0];
      } else if (q.type === 'cloze') {
        ans = q.options.find((o) => (w.accepted || []).includes(o) || o === w.lemma || o === w.answer_display) || q.options[0];
      } else {
        ans = w.answer_display || w.lemma;
      }
      await env.services.answerWord({
        session_id: start.session_id, question_id: q.question_id, answer: ans,
      }, { requestId: `duo-r-ans-${step}` });
    }

    assert.ok(seenTypes.length >= 10, `应完成多轮新词与重试题（实际 ${seenTypes.length}）`);
    assert.ok(!seenTypes.includes('dictation'), `新词重试与垫片中不得出现 dictation（实际: ${seenTypes.join(',')}）`);
    assert.ok(!seenTypes.includes('audio_dictation'), `新词重试与垫片中不得出现 audio_dictation（实际: ${seenTypes.join(',')}）`);
    assert.ok(!seenTypes.includes('form_transform'), `新词重试与垫片中不得出现 form_transform（实际: ${seenTypes.join(',')}）`);
  } finally {
    env.cleanup();
  }
});
