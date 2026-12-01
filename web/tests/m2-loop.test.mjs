import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase, initializeContent, initializeXV1, getSettings } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { scheduleRetryInQueue } from '../server/word-plan.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createTestEnv(fixedNow = new Date('2026-11-30T10:00:00.000Z')) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-m2-'));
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
  const services = createServices({ db, content, logger, llm, now: () => fixedNow });
  return {
    db, content, services,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('Migration v19 & type_to_confirm 设置项读写', () => {
  const env = createTestEnv();
  try {
    const cols = env.db.prepare("PRAGMA table_info('conjugation_answers')").all().map((c) => c.name);
    assert.ok(cols.includes('feedback_type'));
    assert.equal(getSettings(env.db).type_to_confirm, true);
    const updated = env.services.updateSettings({ type_to_confirm: false });
    assert.equal(updated.type_to_confirm, false);
    assert.equal(getSettings(env.db).type_to_confirm, false);
  } finally {
    env.cleanup();
  }
});

test('scheduleRetryInQueue：队尾不足 2 题自动插垫片隔开，绝不 0 间隔复考', () => {
  const spacers = [
    { id: 'sp-1', lesson_id: 1 },
    { id: 'sp-2', lesson_id: 2 },
    { id: 'sp-3', lesson_id: 3 },
  ];

  // 场景 1：队尾恰好最后一题答错（pointer === queue.length），自动补 2 个垫片后再放 retryItem
  const q1 = [{ word_id: 'w-err', lesson_id: 5, source: 'due' }];
  const res1 = scheduleRetryInQueue(q1, 1, { word_id: 'w-err', lesson_id: 5, source: 'retry' }, {
    minGap: 2, targetGap: 4, spacerCandidates: spacers,
  });
  assert.equal(res1.inserted, true);
  assert.equal(res1.spacersAdded, 2);
  assert.ok(res1.gap >= 2);
  assert.equal(q1[1].source, 'spacer');
  assert.equal(q1[2].source, 'spacer');
  assert.equal(q1[3].word_id, 'w-err');

  // 场景 2：剩余恰好 1 题，补 1 个垫片后放 retryItem
  const q2 = [{ word_id: 'w-err', lesson_id: 5 }, { word_id: 'w-other', lesson_id: 5 }];
  const res2 = scheduleRetryInQueue(q2, 1, { word_id: 'w-err', lesson_id: 5, source: 'retry' }, {
    minGap: 2, targetGap: 4, spacerCandidates: spacers,
  });
  assert.equal(res2.inserted, true);
  assert.equal(res2.spacersAdded, 1);
  assert.equal(q2[3].word_id, 'w-err');

  // 场景 3：无垫片可补且剩余不足 minGap，绝不 0 间隔插入
  const q3 = [{ word_id: 'w-err', lesson_id: 5 }];
  const res3 = scheduleRetryInQueue(q3, 1, { word_id: 'w-err', lesson_id: 5, source: 'retry' }, {
    minGap: 2, targetGap: 4, spacerCandidates: [],
  });
  assert.equal(res3.inserted, false);
  assert.equal(q3.length, 1);
});

test('progressReport().diagnostics：跨三栏目 14 天 5 大错因聚合与 Top 10 顽固词', () => {
  const env = createTestEnv(new Date('2026-11-30T10:00:00.000Z'));
  try {
    const nounWord = env.content.words.find((w) => w.pos_raw === 'n.m.' && w.lesson_id <= 4);
    const accentWord = env.content.words.find((w) => /[éèêàç]/.test(w.lemma) && w.lesson_id <= 4);
    assert.ok(nounWord && accentWord);

    // 写入单词错题（近 14 天内 + 15 天前过期错题）
    env.db.prepare(`
      INSERT INTO question_attempts (word_id, question_type, layer, correct, feedback_type, local_date, created_at)
      VALUES (?, 'dictation', 2, 0, 'gender', '2026-11-28', '2026-11-28T10:00:00Z'),
             (?, 'dictation', 2, 0, 'gender', '2026-11-29', '2026-11-29T10:00:00Z'),
             (?, 'dictation', 2, 0, 'gender', '2026-11-29', '2026-11-29T10:02:00Z'),
             (?, 'dictation', 2, 0, 'accent', '2026-11-27', '2026-11-27T10:00:00Z'),
             (?, 'dictation', 2, 0, 'wrong',  '2026-11-01', '2026-11-01T10:00:00Z')
    `).run(nounWord.id, nounWord.id, nounWord.id, accentWord.id, nounWord.id);

    // 写入动词变位错题（1 条人称错 + 1 条纯重音错）
    const verb = env.content.verbs[0];
    env.db.prepare(`
      INSERT INTO conjugation_sessions (id, verb_ids_json, mode, questions_json, answers_json, created_at)
      VALUES ('cs-diag', ?, 'sample', '[]', '[]', '2026-11-29T10:00:00Z')
    `).run(JSON.stringify([verb.id]));
    env.db.prepare(`
      INSERT INTO conjugation_answers (session_id, verb_id, person, answer, expected, correct, feedback_type, created_at)
      VALUES ('cs-diag', ?, 'nous', 'parlonsX', 'parlons', 0, 'wrong', '2026-11-29T10:00:00Z'),
             ('cs-diag', ?, 'vous', 'preferez', 'préférez', 0, 'accent', '2026-11-29T10:01:00Z')
    `).run(verb.id, verb.id);

    // 写入介词活动错题
    const prepItem = env.db.prepare("SELECT id FROM activity_items WHERE activity_id = 'prepositions' LIMIT 1").get();
    assert.ok(prepItem);
    env.db.prepare(`
      INSERT INTO activity_attempts (item_id, answer, normalized_answer, correct, error_type, local_date, created_at)
      VALUES (?, 'en', 'en', 0, '语义', '2026-11-29', '2026-11-29T10:00:00Z')
    `).run(prepItem.id);

    const report = env.services.progressReport();
    const d = report.diagnostics;
    assert.equal(d.window_days, 14);
    assert.equal(d.total_errors, 7); // 3 gender + 2 accent + 1 verb_person + 1 preposition (11-01 过期不计)
    const byKey = Object.fromEntries(d.categories.map((c) => [c.key, c.count]));
    assert.equal(byKey.gender, 3);
    assert.equal(byKey.accent, 2);
    assert.equal(byKey.verb_person, 1);
    assert.equal(byKey.preposition, 1);
    assert.equal(byKey.spelling, 0);

    assert.ok(d.stubborn_words.length >= 2);
    assert.equal(d.stubborn_words[0].word_id, nounWord.id);
    assert.equal(d.stubborn_words[0].top_error_category, 'gender');
  } finally {
    env.cleanup();
  }
});

test('mode: weakness 组卷：含 contrast_pair、未到期词走 practice 保护 SRS、不足 10 题自动兜底补足', async () => {
  const env = createTestEnv(new Date('2026-11-30T10:00:00.000Z'));
  try {
    // 准备 1 个未到期的错词 + 1 个已到期的错词 + 介词活动错题
    const words5 = env.content.words.filter((w) => w.lesson_id === 5 && w.pos_raw === 'n.m.');
    const notDueWord = words5[0];
    const dueWord = words5[1] || env.content.words.find((w) => w.lesson_id === 5 && w.id !== notDueWord.id);
    assert.ok(notDueWord && dueWord);

    env.db.prepare(`
      INSERT OR REPLACE INTO user_word_state (
        word_id, stage, known, srs_enabled, sentence_ready, productive,
        due_at, interval_index, lapses, introduced_at, introduced_on
      ) VALUES
        (?, 1, 1, 1, 0, 0, '2026-12-10T10:00:00.000Z', 3, 2, '2026-11-20T10:00:00Z', '2026-11-20'),
        (?, 1, 1, 1, 0, 0, '2026-11-29T10:00:00.000Z', 1, 1, '2026-11-20T10:00:00Z', '2026-11-20')
    `).run(notDueWord.id, dueWord.id);

    env.db.prepare(`
      INSERT INTO question_attempts (word_id, question_type, layer, correct, feedback_type, local_date, created_at)
      VALUES (?, 'dictation', 2, 0, 'gender', '2026-11-29', '2026-11-29T10:00:00Z'),
             (?, 'dictation', 2, 0, 'accent', '2026-11-29', '2026-11-29T10:05:00Z')
    `).run(notDueWord.id, dueWord.id);

    const prepItem = env.db.prepare("SELECT id FROM activity_items WHERE activity_id = 'prepositions' LIMIT 1").get();
    env.db.prepare(`
      INSERT INTO activity_attempts (item_id, answer, normalized_answer, correct, error_type, local_date, created_at)
      VALUES (?, 'en', 'en', 0, '语义', '2026-11-29', '2026-11-29T10:00:00Z')
    `).run(prepItem.id);

    const started = env.services.startWords({ requestId: 'req-weak', mode: 'weakness', words: 10 });
    assert.equal(started.done, false);
    assert.equal(started.total, 10, '不足 10 个错词时应自动用历史/阶段0-1/已学词兜底补足 10 题');
    assert.ok(started.meta.contrast_count >= 2, '弱点强化应包含 contrast_pair 最小对比辨析');

    // 验证未到期词在强化会话中答对不会提前推进原 SRS 间隔
    let foundNotDue = false;
    let foundContrast = false;
    for (let i = 0; i < 20; i += 1) {
      const next = env.services.nextWord(started.session_id, { requestId: `n-${i}` });
      if (next.done) break;
      const q = next.question;
      if (q.type === 'contrast_pair') {
        foundContrast = true;
        // 若为无词条介词 contrast_pair 也能完整判分
        if (!q.word_id) {
          const r = await env.services.answerWord({
            session_id: started.session_id,
            question_id: q.question_id,
            answer: { a: q.slots[0].options[0], b: q.slots[1].options[0] },
          }, { requestId: `a-${i}` });
          assert.equal(r.srs.plan_practice, true);
          continue;
        }
      }
      if (q.word_id === notDueWord.id) {
        foundNotDue = true;
        const ans = q.type === 'contrast_pair'
          ? { a: q.slots[0].options[0], b: q.slots[1].options[0] }
          : (q.options ? q.options[0] : notDueWord.answer_display);
        const r = await env.services.answerWord({
          session_id: started.session_id,
          question_id: q.question_id,
          answer: ans,
        }, { requestId: `a-${i}` });
        assert.equal(r.srs.plan_practice, true, '未到期词在错题强化中必须走 practice 保护原排期');
        const after = env.db.prepare('SELECT interval_index, due_at FROM user_word_state WHERE word_id = ?').get(notDueWord.id);
        assert.equal(after.interval_index, 3);
        assert.equal(after.due_at, '2026-12-10T10:00:00.000Z');
      } else {
        const ans = q.type === 'contrast_pair'
          ? { a: q.slots[0].options[0], b: q.slots[1].options[0] }
          : (q.options ? q.options[0] : (q.chunks ? q.chunks.join(' ') : 'test'));
        await env.services.answerWord({
          session_id: started.session_id,
          question_id: q.question_id,
          answer: ans,
        }, { requestId: `a-${i}` });
      }
    }
    assert.ok(foundContrast, '10 题强化应实际出到 contrast_pair');
    assert.ok(foundNotDue, '10 题强化应包含未到期错词');
  } finally {
    env.cleanup();
  }
});
