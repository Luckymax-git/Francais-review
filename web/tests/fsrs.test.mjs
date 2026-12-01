import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  retrievability,
  initFsrsState,
  updateFsrsState,
  classifyLatency,
  staggeredTriageDue,
  MAX_STABILITY_DAYS,
} from '../server/fsrs.mjs';
import { applyAnswer, INTERVALS_MS } from '../server/srs.mjs';
import { openDatabase, initializeContent, defaultState, saveState } from '../server/db.mjs';
import { createContent } from '../server/content.mjs';
import { fileURLToPath } from 'node:url';

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

test('FSRS 遗忘曲线、稳定性上限（180 天）与 minor accent 温和衰减', () => {
  assert.equal(retrievability(10, 0), 1);
  assert.ok(retrievability(10, 10) < 1 && retrievability(10, 10) > 0.7);
  assert.ok(retrievability(10, 30) < retrievability(10, 10));

  const now = new Date('2026-11-30T10:00:00.000Z');
  const highState = {
    word_id: 'w-high',
    stage: 2,
    introduced_at: '2026-01-01T00:00:00.000Z',
    stability_days: 150,
    difficulty: 2.0,
    reps: 10,
    lapses: 0,
    last_review_at: '2026-06-01T00:00:00.000Z',
  };
  const nextEasy = updateFsrsState({ state: highState, rating: 4, now, desiredRetention: 0.88 });
  assert.ok(nextEasy.stability_days <= MAX_STABILITY_DAYS, '稳定性应严格封顶 180 天');

  const accentSlip = updateFsrsState({
    state: { ...highState, stability_days: 10 },
    rating: 1,
    feedbackType: 'accent',
    now,
  });
  assert.ok(accentSlip.stability_days >= 1, '重音小失误不应直接归零回 10 分钟');
  assert.equal(accentSlip.lapses, 1);

  const hintRes = updateFsrsState({ state: highState, rating: 3, hintUsed: true, now });
  assert.equal(hintRes.interval_index, 0);
  assert.equal(new Date(hintRes.due_at).getTime(), now.getTime() + INTERVALS_MS[0]);
});

test('Migration v20 无损回填老数据并原样保留 due_at；legacy 双轨兼容', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-v20-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  const content = createContent(dataDir);
  initializeContent(db, content);
  const targetWordId = content.words[0].id;
  const dueFixed = '2026-12-12T08:00:00.000Z';
  try {
    const st = {
      ...defaultState(targetWordId),
      stage: 1,
      known: 1,
      srs_enabled: 1,
      interval_index: 4, // 7 天
      lapses: 2,
      correct_total: 5,
      introduced_at: '2026-10-01T00:00:00.000Z',
      introduced_on: '2026-10-01',
      last_answer_at: '2026-11-20T00:00:00.000Z',
      due_at: dueFixed,
      stability_days: null,
      difficulty: null,
    };
    saveState(db, st);
    db.prepare('UPDATE user_word_state SET stability_days = NULL, difficulty = NULL, reps = 0 WHERE word_id = ?').run(targetWordId);
    const v20Row = db.prepare('SELECT version FROM schema_migrations WHERE version = 20').get();
    assert.equal(v20Row.version, 20);
    const sEngine = db.prepare("SELECT value FROM settings WHERE key = 'srs_engine'").get();
    assert.equal(JSON.parse(sEngine.value), 'fsrs');
  } finally {
    db.close();
  }

  const db2 = openDatabase(dbPath);
  try {
    const row = db2.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(targetWordId);
    const backfilled = initFsrsState(row);
    assert.equal(backfilled.stability_days, 7);
    assert.equal(backfilled.difficulty, 6.6);
    assert.equal(row.due_at, dueFixed, '回填不得篡改已有 due_at');

    // legacy 与 fsrs 双轨验证
    const now = new Date('2026-11-30T10:00:00.000Z');
    const stBase = { ...row, stage_types: [], stage_days: [], free_pass_days: [] };
    const leg = applyAnswer({ ...stBase, interval_index: 2, stage: 1 }, {
      correct: true, questionType: 'dictation', now, day: '2026-11-30', engine: 'legacy',
    });
    assert.equal(leg.state.interval_index, 3);
    const fsrsRes = applyAnswer({ ...stBase, stability_days: 4, difficulty: 5, reps: 2, stage: 1 }, {
      correct: true, questionType: 'dictation', now, day: '2026-11-30', engine: 'fsrs',
    });
    assert.ok(fsrsRes.state.stability_days > 4);
    assert.equal(fsrsRes.state.last_question_type, 'dictation');
  } finally {
    db2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('抗噪耗时分级：切屏或 >25s 打断一律丢弃；按题型与字长归一化', () => {
  // 切屏 / 失焦：即使显示 1200ms 或 19000ms 也必须忽略
  assert.deepEqual(
    classifyLatency({ activeMs: 19000, latencyValid: false, questionType: 'mcq_fr_zh' }),
    { effort: 'normal', usedLatency: false },
  );
  // 离群 > 25s（微信回复/看书打断）：丢弃，不得判为 hard
  assert.deepEqual(
    classifyLatency({ activeMs: 42000, latencyValid: true, questionType: 'dictation', targetLength: 10 }),
    { effort: 'normal', usedLatency: false },
  );
  // 选择题秒答 vs 吃力
  assert.equal(classifyLatency({ activeMs: 2200, latencyValid: true, questionType: 'mcq_fr_zh' }).effort, 'easy');
  assert.equal(classifyLatency({ activeMs: 13000, latencyValid: true, questionType: 'mcq_fr_zh' }).effort, 'hard');

  // 长词默写（18 字符）在 6000ms 内不算慢，但短选择题 11500ms 算慢
  const longWordTyping = classifyLatency({ activeMs: 6000, latencyValid: true, questionType: 'dictation', targetLength: 18 });
  assert.notEqual(longWordTyping.effort, 'hard');
});

test('摸底错峰分布：fast 熟词均匀分散在 1.5–4.5 天内，防后天复习海啸', () => {
  const now = new Date('2026-11-30T10:00:00.000Z');
  const daysOffsets = [];
  for (let i = 0; i < 12; i += 1) {
    const due = new Date(staggeredTriageDue({ now, index: i, total: 12, tier: 'fast' }));
    const diffDays = (due.getTime() - now.getTime()) / 86400000;
    assert.ok(diffDays >= 1.5 && diffDays <= 4.5);
    daysOffsets.push(Math.round(diffDays * 10));
  }
  const uniqueBuckets = new Set(daysOffsets);
  assert.ok(uniqueBuckets.size >= 4, '应分散到至少 4 个不同时间档，避免同日爆发');
});
