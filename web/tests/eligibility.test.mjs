/**
 * P1：resolveWordEligibility 纯函数与不变量测试（改进.md）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWordEligibility, isKnownForActivities, planLayersFor } from '../server/eligibility.mjs';

const NOW = new Date('2026-11-16T12:00:00.000Z');
const lesson = (overrides = {}) => ({
  id: 5, unlocked: true, learning_locked: false, archived: false, ...overrides,
});
const word = (overrides = {}) => ({
  id: 'w5-1', lesson_id: 5, source: 'canonical', ...overrides,
});
const state = (overrides = {}) => ({
  introduced_at: null, known: 0, srs_enabled: 0, stage: 0, due_at: null, ...overrides,
});
const settings = { review_known_lessons: false };

test('P1 不变量：同一时刻一个词最多属于一个队列', () => {
  const cases = [
    [word(), lesson(), state(), settings],                                     // 新词
    [word(), lesson(), state({ introduced_at: NOW.toISOString(), srs_enabled: 1, stage: 1, due_at: '2020-01-01T00:00:00.000Z' }), settings], // 到期复习
    [word(), lesson(), state({ introduced_at: NOW.toISOString(), stage: 1, due_at: '2999-01-01T00:00:00.000Z' }), settings],               // 非到期练习
    [word(), lesson({ learning_locked: true }), state({ introduced_at: NOW.toISOString(), known: 1 }), settings],                          // 上锁课
    [word({ source: 'supplementary' }), lesson(), state({ introduced_at: NOW.toISOString() }), settings],                                  // 补充动词
  ];
  for (const [w, l, s, cfg] of cases) {
    const result = resolveWordEligibility(w, l, s, cfg, NOW);
    assert.ok(['new', 'review', 'practice', 'none'].includes(result.queue));
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
    assert.equal(typeof result.knownForActivities, 'boolean');
  }
});

test('P1：新词——开放课（≥5）未学过的词 queue=new', () => {
  const result = resolveWordEligibility(word(), lesson(), state(), settings, NOW);
  assert.equal(result.queue, 'new');
  assert.deepEqual(result.layers, [1]);
  assert.equal(result.knownForActivities, false);
});

test('P1：上锁课 queue=none 但已学词仍算活动词汇（x-v8 规则固化）', () => {
  const result = resolveWordEligibility(
    word(), lesson({ learning_locked: true }),
    state({ introduced_at: NOW.toISOString(), known: 1 }),
    settings, NOW,
  );
  assert.equal(result.queue, 'none');
  assert.equal(result.reason, 'locked_lesson');
  assert.equal(result.knownForActivities, true);
});

test('P1：未解锁/归档课/补充动词/草稿态一律 none', () => {
  assert.equal(resolveWordEligibility(word(), lesson({ unlocked: false }), state(), settings, NOW).queue, 'none');
  assert.equal(resolveWordEligibility(word(), lesson({ archived: true }), state(), settings, NOW).queue, 'none');
  assert.equal(resolveWordEligibility(word({ source: 'supplementary' }), lesson(), state({ introduced_at: NOW.toISOString() }), settings, NOW).queue, 'none');
});

test('P1：到期复习与练习的判定', () => {
  const due = resolveWordEligibility(
    word(), lesson(),
    state({ introduced_at: '2026-11-01T00:00:00.000Z', srs_enabled: 1, stage: 2, due_at: '2026-11-15T00:00:00.000Z' }),
    settings, NOW,
  );
  assert.equal(due.queue, 'review');
  assert.deepEqual(due.layers, [3, 2]);

  const notDue = resolveWordEligibility(
    word(), lesson(),
    state({ introduced_at: '2026-11-01T00:00:00.000Z', srs_enabled: 1, stage: 1, due_at: '2999-01-01T00:00:00.000Z' }),
    settings, NOW,
  );
  assert.equal(notDue.queue, 'practice');
  assert.deepEqual(notDue.layers, [2, 1]);

  // 阶段 0 刚学的词：不到期时不出题。
  const stageZero = resolveWordEligibility(
    word(), lesson(),
    state({ introduced_at: '2026-11-01T00:00:00.000Z', srs_enabled: 1, stage: 0, due_at: '2999-01-01T00:00:00.000Z' }),
    settings, NOW,
  );
  assert.equal(stageZero.queue, 'none');
  assert.equal(stageZero.reason, 'stage_zero');
});

test('P1：预设熟词课（1-4）——review_known_lessons 关闭时不到期复习，但练习仍可用', () => {
  const w = word({ lesson_id: 3 });
  const l = lesson({ id: 3 });
  const s = state({ introduced_at: '2026-01-01T00:00:00.000Z', known: 1, stage: 2 });
  const off = resolveWordEligibility(w, l, s, { review_known_lessons: false }, NOW);
  assert.equal(off.queue, 'practice'); // 不因关闭复习设置被排除出练习池
  const on = resolveWordEligibility(w, l, s, { review_known_lessons: true }, NOW);
  assert.equal(on.queue, 'review'); // 开启后预设熟词无 due_at 视为到期
});

test('P1：第 1-4 课没有新词概念', () => {
  const result = resolveWordEligibility(word({ lesson_id: 4 }), lesson({ id: 4 }), state(), settings, NOW);
  assert.equal(result.queue, 'none');
  assert.equal(result.reason, 'preset_lesson_no_new');
});

test('P1：层级函数与 known 口径', () => {
  assert.deepEqual(planLayersFor(0), [1]);
  assert.deepEqual(planLayersFor(1), [2, 1]);
  assert.deepEqual(planLayersFor(2), [3, 2]);
  assert.equal(isKnownForActivities({ known: 1, introduced_at: null }), true);
  assert.equal(isKnownForActivities({ known: 0, introduced_at: '2026-01-01' }), true);
  assert.equal(isKnownForActivities({ known: 0, introduced_at: null }), false);
});
