import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAnswer, introduce, INTERVALS_MS, nextDueLabel } from '../server/srs.mjs';

function fresh() {
  return {
    word_id: 'w1',
    stage: 0,
    sentence_ready: 0,
    productive: 0,
    due_at: null,
    interval_index: -1,
    lapses: 0,
    introduced_at: null,
    introduced_on: null,
    correct_total: 0,
    stage_correct: 0,
    stage_types: [],
    stage_days: [],
    free_pass_days: [],
    last_answer_at: null,
  };
}

let clock = new Date('2026-11-09T08:00:00+08:00');
function at(day) {
  return new Date(`2026-11-${String(day).padStart(2, '0')}T08:00:00+08:00`);
}

test('间隔序列符合 10 分钟 → 1 天 → 2 天 …', () => {
  assert.equal(INTERVALS_MS.length, 9);
  assert.equal(INTERVALS_MS[0], 10 * 60 * 1000);
  assert.equal(INTERVALS_MS[1], 24 * 60 * 60 * 1000);
  assert.equal(INTERVALS_MS[8], 120 * 24 * 60 * 60 * 1000);
});

test('首次回答：答对从 10 分钟开始，答错也回到 10 分钟并计 lapse', () => {
  const introduced = introduce(fresh(), { now: at(9), day: '2026-11-09' });
  assert.equal(introduced.interval_index, -1);

  const correct = applyAnswer(introduced, {
    correct: true, questionType: 'mcq_zh_fr', now: at(9), day: '2026-11-09', applySrs: true,
  });
  assert.equal(correct.state.interval_index, 0);
  assert.equal(new Date(correct.state.due_at).getTime(), at(9).getTime() + 10 * 60 * 1000);

  const wrong = applyAnswer(introduced, {
    correct: false, questionType: 'mcq_zh_fr', now: at(9), day: '2026-11-09', applySrs: true,
  });
  assert.equal(wrong.state.interval_index, 0);
  assert.equal(wrong.state.lapses, 1);
  assert.equal(new Date(wrong.state.due_at).getTime(), at(9).getTime() + 10 * 60 * 1000);
});

test('答对前进一格；答错回 10 分钟；间隔封顶', () => {
  let state = introduce(fresh(), { now: at(9), day: '2026-11-09' });
  for (let i = 0; i < 2; i += 1) {
    state = applyAnswer(state, { correct: true, questionType: 'dictation', now: at(9), day: '2026-11-09' }).state;
  }
  assert.equal(state.interval_index, 1);
  const wrong = applyAnswer(state, { correct: false, questionType: 'dictation', now: at(10), day: '2026-11-10' });
  assert.equal(wrong.state.interval_index, 0);
  assert.equal(wrong.state.lapses, 1);

  state = { ...state, interval_index: 8 };
  state = applyAnswer(state, { correct: true, questionType: 'translate', now: at(11), day: '2026-11-11' }).state;
  assert.equal(state.interval_index, 8);
});

test('同一会话变式题：applySrs=false 不改变间隔，但不重复推进阶段', () => {
  let state = introduce(fresh(), { now: at(9), day: '2026-11-09' });
  state = applyAnswer(state, { correct: true, questionType: 'mcq_zh_fr', now: at(9), day: '2026-11-09', applySrs: true }).state;
  const dueBefore = state.due_at;
  state = applyAnswer(state, { correct: true, questionType: 'mcq_fr_zh', now: at(9), day: '2026-11-09', applySrs: false }).state;
  assert.equal(state.due_at, dueBefore);
  assert.equal(state.stage, 1);
  assert.equal(state.stage_correct, 0);
});

test('阶段 0 → 1：需 2 次不同 L1 题型无提示答对后进入，同种题型不重复推进', () => {
  let state = introduce(fresh(), { now: at(9), day: '2026-11-09' });
  state = applyAnswer(state, { correct: true, questionType: 'mcq_fr_zh', now: at(9), day: '2026-11-09' }).state;
  assert.equal(state.stage, 0, '仅 1 种 L1 停留在阶段 0');
  assert.equal(state.stage_correct, 1);

  state = applyAnswer(state, { correct: true, questionType: 'mcq_zh_fr', now: at(9), day: '2026-11-09' }).state;
  assert.equal(state.stage, 1, '第 2 种不同 L1 后进入阶段 1');
  assert.equal(state.stage_correct, 0, '进入新阶段后计数重置');
  assert.equal(state.stage_types.length, 0);
});

test('阶段 1 → 2：2 次 L2 正确，含默写 + 另一种 L2，不要求跨天', () => {
  let state = introduce(fresh(), { now: at(9), day: '2026-11-09' });
  state = { ...state, stage: 1, stage_correct: 0, stage_types: [], stage_days: [] };
  state = applyAnswer(state, { correct: true, questionType: 'dictation', now: at(9), day: '2026-11-09' }).state;
  state = applyAnswer(state, { correct: true, questionType: 'cloze', now: at(9), day: '2026-11-09' }).state;
  assert.equal(state.stage, 2);
  assert.equal(state.sentence_ready, 1);
});

test('阶段 1 的答案提示不计入“无提示正确”', () => {
  let state = { ...fresh(), stage: 1 };
  state = applyAnswer(state, { correct: true, questionType: 'dictation', hintUsed: true, now: at(9), day: '2026-11-09' }).state;
  assert.equal(state.stage_correct, 0);
  assert.equal(state.stage_types.length, 0);
  assert.equal(state.stage, 1);
});

test('sentence_ready 一旦获得不会因答错撤销', () => {
  let state = { ...fresh(), stage: 2, sentence_ready: 1, stage_types: [], stage_days: [] };
  state = applyAnswer(state, { correct: false, questionType: 'translate', now: at(12), day: '2026-11-12' }).state;
  assert.equal(state.sentence_ready, 1);
  assert.equal(state.lapses, 1);
});

test('自由造句 2 次 ≥80 分 → productive（不要求跨天）', () => {
  let state = { ...fresh(), stage: 2, sentence_ready: 1 };
  state = applyAnswer(state, {
    correct: true, questionType: 'free_write', freeScore: 85, now: at(9), day: '2026-11-09',
  }).state;
  assert.equal(state.productive, 0);
  assert.equal(state.free_passes, 1);
  assert.deepEqual(state.free_pass_days, ['2026-11-09']);
  state = applyAnswer(state, {
    correct: true, questionType: 'free_write', freeScore: 70, now: at(9), day: '2026-11-09',
  }).state;
  assert.equal(state.productive, 0);
  assert.equal(state.free_passes, 1);
  state = applyAnswer(state, {
    correct: true, questionType: 'free_write', freeScore: 92, now: at(9), day: '2026-11-09',
  }).state;
  assert.equal(state.productive, 1);
  assert.equal(state.free_passes, 2);
});

test('nextDueLabel 输出可读文案', () => {
  const now = new Date('2026-11-09T08:00:00+08:00');
  assert.equal(nextDueLabel(new Date(now.getTime() + 10 * 60000).toISOString(), now), '10 分钟后');
  assert.equal(nextDueLabel(new Date(now.getTime() + 24 * 3600000).toISOString(), now), '1 天后');
  assert.equal(nextDueLabel(now.toISOString(), now), '现在到期');
});
