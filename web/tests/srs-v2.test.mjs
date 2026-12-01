import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAnswer, introduce, INTERVALS_MS } from '../server/srs.mjs';
import { openDatabase, initializeContent, initializeXV1 } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { createTtsService } from '../server/tts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const WEB_ROOT = path.resolve(__dirname, '..');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function fresh(stage = 1, intervalIndex = 2) {
  return {
    word_id: 'w1',
    stage,
    sentence_ready: stage >= 2 ? 1 : 0,
    productive: 0,
    due_at: '2026-11-01T00:00:00.000Z',
    interval_index: intervalIndex,
    lapses: 0,
    introduced_at: '2026-11-01T00:00:00.000Z',
    introduced_on: '2026-11-01',
    correct_total: 0,
    stage_correct: 0,
    stage_types: [],
    stage_days: [],
    free_pass_days: [],
    last_answer_at: null,
  };
}

test('SRS v2：使用答案提示（hintUsed）严禁推进间隔，重置到 10 分钟', () => {
  const now = new Date('2026-11-10T10:00:00.000Z');
  const s = fresh(1, 3); // 原先在 4 天档位
  const res = applyAnswer(s, {
    correct: true,
    questionType: 'dictation',
    hintUsed: true,
    now,
    day: '2026-11-10',
    applySrs: true,
  });
  assert.equal(res.state.interval_index, 0);
  assert.equal(new Date(res.state.due_at).getTime(), now.getTime() + INTERVALS_MS[0]);
  assert.equal(res.state.stage, 1);
  assert.equal(res.state.stage_correct, 0);
});

test('SRS v2：答错分级衰减（重音小失误退 1 格，长期词折半回退）', () => {
  const now = new Date('2026-11-10T10:00:00.000Z');

  // 1. 重音小失误（interval_index=4 → 退到 3）
  const accentMiss = applyAnswer(fresh(2, 4), {
    correct: false,
    questionType: 'dictation',
    feedbackType: 'accent',
    now,
    day: '2026-11-10',
  });
  assert.equal(accentMiss.state.interval_index, 3);
  assert.equal(accentMiss.state.lapses, 1);

  // 2. 高稳定性词实质遗忘（interval_index=6 → 折半到 3，不归零）
  const deepLapse = applyAnswer(fresh(2, 6), {
    correct: false,
    questionType: 'dictation',
    feedbackType: 'wrong',
    now,
    day: '2026-11-10',
  });
  assert.equal(deepLapse.state.interval_index, 3);
  assert.equal(deepLapse.state.lapses, 1);

  // 3. 短期词答错（interval_index=2 → 回到 0）
  const shortLapse = applyAnswer(fresh(1, 2), {
    correct: false,
    questionType: 'dictation',
    feedbackType: 'wrong',
    now,
    day: '2026-11-10',
  });
  assert.equal(shortLapse.state.interval_index, 0);
});

test('SRS v2：effort 信号（hard 不前进 / easy 快进 2 格）与听写中文提示限制', () => {
  const now = new Date('2026-11-10T10:00:00.000Z');

  const hardRes = applyAnswer(fresh(1, 2), {
    correct: true, questionType: 'dictation', effort: 'hard', now, day: '2026-11-10',
  });
  assert.equal(hardRes.state.interval_index, 1);

  const easyRes = applyAnswer(fresh(1, 2), {
    correct: true, questionType: 'dictation', effort: 'easy', now, day: '2026-11-10',
  });
  assert.equal(easyRes.state.interval_index, 4);

  // audio_dictation 使用了中文提示 → 不计入 stage_types 推进阶段，但结构题补足仍可晋级
  const s1 = fresh(1, 1);
  const withZhHint = applyAnswer(s1, {
    correct: true, questionType: 'audio_dictation', zhHintUsed: true, now, day: '2026-11-10',
  }).state;
  assert.equal(withZhHint.stage, 1);
  assert.equal(withZhHint.stage_correct, 0);

  // 纯 audio_dictation + gender_article_drill → 成功晋级阶段 2
  const afterDrill = applyAnswer(s1, {
    correct: true, questionType: 'gender_article_drill', now, day: '2026-11-10',
  }).state;
  const promoted = applyAnswer(afterDrill, {
    correct: true, questionType: 'audio_dictation', zhHintUsed: false, now, day: '2026-11-10',
  }).state;
  assert.equal(promoted.stage, 2);
  assert.equal(promoted.sentence_ready, 1);
});

test('会话编排：3 词微型交错、hintUsed 延迟复测、zh-hint 与 effort 调节接口', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-srsv2-'));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const tts = createTtsService({
    dataDir: tmpDir,
    webRoot: WEB_ROOT,
    synthesizeImpl: async ({ edgeFile }) => {
      fs.writeFileSync(edgeFile, Buffer.from('mock'));
      return { file: edgeFile, mime: 'audio/mpeg', provider: 'edge' };
    },
  });
  const services = createServices({ db, content, logger, llm, tts });

  try {
    // 1. new 模式（5 词）验证前 3 词连续呈现后才出 L1
    const start = services.startWords({ requestId: 't-interleave', mode: 'new', words: 5, capabilities: { tts: true } });
    const session = services.sessions.get(start.session_id);
    const firstThreeTypes = [];
    const ackedIds = [];
    for (let i = 0; i < 3; i += 1) {
      const q = services.nextWord(start.session_id, { requestId: `t-${i}` });
      firstThreeTypes.push(q.question.type);
      ackedIds.push(q.question.word_id);
      await services.answerWord({ session_id: start.session_id, question_id: q.question.question_id, ack: true }, { requestId: `t-${i}` });
    }
    assert.deepEqual(firstThreeTypes, ['present', 'present', 'present']);

    const fourth = services.nextWord(start.session_id, { requestId: 't-3' });
    assert.notEqual(fourth.question.type, 'present');
    assert.ok(ackedIds.includes(fourth.question.word_id));

    // 2. 用 reveal + answer 验证 hintUsed 不推进间隔，且安排了延迟复测
    const revealRes = services.revealWord(fourth.question.question_id, { requestId: 't-rev', sessionId: start.session_id });
    assert.ok(revealRes.hint_used);
    const ansHint = await services.answerWord({
      session_id: start.session_id,
      question_id: fourth.question.question_id,
      answer: revealRes.expected,
      revealed: true,
      response_ms: 2100,
    }, { requestId: 't-ans' });
    assert.equal(ansHint.correct, true);
    assert.equal(ansHint.srs.interval_index, 0);
    assert.equal(ansHint.can_adjust_effort, false, '看提示后不允许调 effort');
    const retest = session.queue.find((it, idx) => idx >= session.pointer && it.word_id === fourth.question.word_id && it.source === 'retry');
    assert.ok(retest, '看提示答对后应安排同会话无提示延迟复测');

    // 3. 下一题正常作答，验证 effort 接口可调节
    const fifth = services.nextWord(start.session_id, { requestId: 't-4' });
    const w5 = content.wordById.get(fifth.question.word_id);
    const rightAns = (fifth.question.type === 'mcq_fr_zh' || fifth.question.type === 'audio_mcq')
      ? w5.sense_zh : w5.answer_display;
    const ansClean = await services.answerWord({
      session_id: start.session_id,
      question_id: fifth.question.question_id,
      answer: rightAns,
      response_ms: 1500,
    }, { requestId: 't-ans2' });
    assert.equal(ansClean.correct, true);
    assert.equal(ansClean.can_adjust_effort, true);
    assert.ok(ansClean.feedback_audio?.text);

    const eff = services.recordEffort({
      session_id: start.session_id,
      attempt_id: ansClean.attempt_id,
      effort: 'hard',
    }, { requestId: 't-eff' });
    assert.equal(eff.ok, true);
    assert.equal(eff.effort, 'hard');
    const row = db.prepare('SELECT effort FROM question_attempts WHERE id = ?').get(ansClean.attempt_id);
    assert.equal(row.effort, 'hard');
  } finally {
    tts.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
