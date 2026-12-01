import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase, initializeContent, upsertSupplementaryNouns, initializeXV1,
  saveVerbState, getAllVerbStates, getVerbState, getAllStates,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { createConjugationService } from '../server/conjugation.mjs';
import { buildVerbContextSentence, isRegularFirstGroupSimple } from '../server/verb-sentences.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function makeEnv(prefix = 'm3b-verbs', { clock = new Date('2026-11-30T10:00:00.000Z') } = {}) {
  let currentNow = clock;
  const now = () => currentNow;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  const content = createContent(dataDir);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm, now });
  const conjugation = createConjugationService({ db, content, logger, now });
  return {
    tmpDir,
    dbPath,
    db,
    content,
    services,
    conjugation,
    setNow(d) { currentNow = d; },
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('v21 懒加载迁移：不预填全部动词人称，仅回填历史上实际练过的组合并设置 daily_sprint_goal=4', () => {
  const env = makeEnv('v21-lazy');
  try {
    // 初始全新库中 user_verb_state 必须为空（禁止 64*6=384 卡片爆炸）
    assert.equal(getAllVerbStates(env.db).size, 0);
    const boot = env.services.bootstrap();
    assert.equal(boot.settings.daily_sprint_goal, 4);

    // 模拟旧版已有 2 条作答历史，再重跑 v21 迁移
    env.db.prepare(`
      INSERT INTO conjugation_sessions (id, verb_ids_json, mode, questions_json, answers_json, created_at)
      VALUES ('old_s1', '["aller"]', 'sample', '[]', '[]', '2026-11-28T10:00:00.000Z'),
             ('old_s2', '["etre"]', 'sample', '[]', '[]', '2026-11-29T11:00:00.000Z')
    `).run();
    env.db.prepare(`
      INSERT INTO conjugation_answers (session_id, verb_id, person, answer, expected, correct, feedback_type, created_at)
      VALUES ('old_s1', 'aller', 'je', 'vais', 'vais', 1, 'correct', '2026-11-28T10:00:00.000Z'),
             ('old_s1', 'aller', 'je', 'vais', 'vais', 1, 'correct', '2026-11-29T10:00:00.000Z'),
             ('old_s2', 'etre', 'tu', 'es_bad', 'es', 0, 'wrong', '2026-11-29T11:00:00.000Z')
    `).run();

    env.db.exec('DELETE FROM schema_migrations WHERE version = 21; DROP TABLE user_verb_state; DROP TABLE micro_sprint_sessions;');
    env.db.close();

    const reopened = openDatabase(env.dbPath);
    const states = getAllVerbStates(reopened);
    assert.equal(states.size, 2, '只回填历史做过的 2 个 (verb_id, person) 组合');
    const allerJe = getVerbState(reopened, 'aller', 'je');
    const etreTu = getVerbState(reopened, 'etre', 'tu');
    assert.ok(allerJe && allerJe.reps === 2 && allerJe.stability_days > 1);
    assert.ok(etreTu && etreTu.lapses === 1 && etreTu.stability_days < allerJe.stability_days);
    reopened.close();
  } finally {
    env.close();
  }
});

test('规则第一组 -er 分类器精准保留拼写变化与自反动词', () => {
  assert.equal(isRegularFirstGroupSimple({ lemma: 'parler', verb_group: 1, reflexive: 0 }), true);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'aimer', verb_group: 1, reflexive: 0 }), true);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'manger', verb_group: 1, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'appeler', verb_group: 1, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'acheter', verb_group: 1, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'payer', verb_group: 1, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'voyager', verb_group: 1, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: "s'appeler", verb_group: 1, reflexive: 1 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'aller', verb_group: 3, reflexive: 0 }), false);
  assert.equal(isRegularFirstGroupSimple({ lemma: 'finir', verb_group: 2, reflexive: 0 }), false);
});

test('离线动词语境造句引擎覆盖全库动词，正确处理省音且零未知词', () => {
  const env = makeEnv('verb-sent');
  try {
    const verbs = env.db.prepare('SELECT * FROM verbs').all();
    assert.ok(verbs.length >= 30);
    for (const verb of verbs) {
      const formRow = env.db.prepare('SELECT form FROM verb_forms WHERE verb_id = ? AND person = ?').get(verb.id, 'je');
      if (!formRow) continue;
      const res = buildVerbContextSentence({
        verb,
        person: 'je',
        form: formRow.form,
        content: env.content,
        maxLesson: verb.lesson >= 99 ? 9 : Math.max(2, verb.lesson),
      });
      assert.ok(res && res.sentence.includes('___') && res.tts_text && res.zh, `动词 ${verb.lemma} 应生成语境句`);
      if (verb.lemma === 'aimer') assert.ok(res.sentence.startsWith("J'___"), 'aimer 应正确省音为 J’___');
      if (verb.lemma === 'haïr' || verb.lemma === "s'appeler") assert.ok(res.sentence.startsWith('Je ___'), `${verb.lemma} 不得错误省音`);
    }
  } finally {
    env.close();
  }
});

test('smart_due FSRS 优先级、2人称采样、学习锁隔离与单词状态零污染', () => {
  const env = makeEnv('smart-due', { clock: new Date('2026-11-30T10:00:00.000Z') });
  try {
    // 插入两张已到期卡片：一张稳定性极低(更紧迫)，一张稳定性较高
    saveVerbState(env.db, {
      verb_id: 'parler',
      person: 'nous',
      stability_days: 1.0,
      difficulty: 6.0,
      reps: 1,
      lapses: 1,
      correct_streak: 0,
      due_at: '2026-11-28T00:00:00.000Z',
      last_review_at: '2026-11-25T00:00:00.000Z',
    });
    saveVerbState(env.db, {
      verb_id: 'aller',
      person: 'je',
      stability_days: 8.0,
      difficulty: 4.0,
      reps: 4,
      lapses: 0,
      correct_streak: 4,
      due_at: '2026-11-29T23:00:00.000Z',
      last_review_at: '2026-11-29T00:00:00.000Z',
    });

    // 学习锁 L2 后，parler（L2）不得进入智能推荐
    env.db.prepare("UPDATE lessons SET learning_locked_at = '2026-11-30T00:00:00.000Z' WHERE id = 2").run();
    const lockedRes = env.conjugation.pickSmartDueQuestions({ limit: 6, newVerbCap: 2 });
    assert.ok(lockedRes.questions.every((q) => q.lesson !== 2), '锁定课次的动词不得入队');

    // 解锁 L2，确认 parler::nous（遗忘率最高/R最低）排第 1
    env.db.prepare('UPDATE lessons SET learning_locked_at = NULL WHERE id = 2').run();
    const picked = env.conjugation.pickSmartDueQuestions({ limit: 8, newVerbCap: 2 });
    assert.equal(picked.questions[0].verb_id, 'parler');
    assert.equal(picked.questions[0].person, 'nous');
    assert.equal(picked.questions[1].verb_id, 'aller');

    // 检查简单规则动词只采样代表性人称（je / nous）而非 ту/vous 等全 6 人称爆炸
    const simpleOnly = env.conjugation.pickSmartDueQuestions({
      limit: 10,
      verbIds: ['parler'],
      newVerbCap: 6,
      allowPracticeFallback: false,
    });
    for (const q of simpleOnly.questions) {
      assert.ok(['je', 'nous'].includes(q.person), `简单规则动词仅采样代表性人称，收到: ${q.person}`);
    }

    // 创建 smart_due 会话并作答，确认写入 user_verb_state 且绝对不动 user_word_state
    const wordStateBefore = new Map(
      [...getAllStates(env.db).entries()].map(([id, st]) => [id, JSON.stringify(st)]),
    );
    const session = env.conjugation.createSession({ mode: 'smart_due', limit: 4 });
    assert.equal(session.mode, 'smart_due');
    assert.ok(session.first_question.sentence, 'smart_due 默认带语境句');

    const ansRes = env.conjugation.answerSession(session.session_id, {
      question_id: session.first_question.question_id,
      answer: 'parlons',
      active_ms: 2100,
    });
    assert.equal(ansRes.correct, true);
    assert.ok(ansRes.verb_srs && ansRes.verb_srs.stability_days > 1.0, '应更新动词 FSRS 稳定性');

    const updatedParler = getVerbState(env.db, 'parler', 'nous');
    assert.equal(updatedParler.reps, 2);
    assert.ok(Date.parse(updatedParler.due_at) > Date.parse('2026-11-30T10:00:00.000Z'));

    const wordStateAfter = getAllStates(env.db);
    assert.equal(wordStateAfter.size, wordStateBefore.size, '不得修改 user_word_state 数量');
    for (const [id, json] of wordStateBefore.entries()) {
      assert.equal(JSON.stringify(wordStateAfter.get(id)), json, `单词 ${id} 的 SRS 状态不得被动词作答篡改`);
    }
  } finally {
    env.close();
  }
});
