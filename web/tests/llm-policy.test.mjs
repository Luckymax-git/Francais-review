/**
 * P6（改进.md）：LLM 策略单测——失败分类 + 交互/后台优先级信号量。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTIVITY_POLICY, CALL_KINDS, classifyFailure, createPrioritySemaphore, retryableHttpStatus,
} from '../server/llm-policy.mjs';

test('P6 失败分类：429/408/5xx/超时/坏JSON/坏schema 可重试；401/403/400 永不重试', () => {
  assert.equal(retryableHttpStatus(429), true);
  assert.equal(retryableHttpStatus(408), true);
  assert.equal(retryableHttpStatus(500), true);
  assert.equal(retryableHttpStatus(503), true);
  assert.equal(retryableHttpStatus(401), false);
  assert.equal(retryableHttpStatus(403), false);
  assert.equal(retryableHttpStatus(400), false);
  assert.equal(retryableHttpStatus(404), false);

  assert.deepEqual(classifyFailure({ type: 'http', status: 500 }), { retryable: true, retryAfterMs: 0 });
  assert.deepEqual(classifyFailure({ type: 'http', status: 401 }), { retryable: false, retryAfterMs: 0 });
  assert.equal(classifyFailure({ type: 'timeout' }).retryable, true);
  assert.equal(classifyFailure({ type: 'invalid_json' }).retryable, true);
  assert.equal(classifyFailure({ type: 'schema_mismatch' }).retryable, true);
  assert.deepEqual(classifyFailure({ type: 'rate_limited', retryAfterMs: 2500 }), { retryable: true, retryAfterMs: 2500 });
  assert.equal(classifyFailure({ type: 'budget' }).retryable, false);
  assert.equal(classifyFailure({ type: 'circuit' }).retryable, false);
  assert.equal(classifyFailure({}).retryable, false);
});

test('P6 优先级信号量：interactive 可占满；background 最多 1 个且需 interactive 空闲', async () => {
  const sem = createPrioritySemaphore({ total: 3, backgroundMax: 1, idleMs: 30 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // interactive ×3 占满全部名额。
  for (let i = 0; i < 3; i += 1) await sem.acquire('interactive');
  assert.deepEqual(sem.stats().in_flight, 3);

  // background 排队：interactive 刚活动过，idle 门禁未过，不启动。
  let bgStarted = false;
  const bgPromise = (async () => {
    await sem.acquire('activity');
    bgStarted = true;
  })();
  await sleep(5);
  assert.equal(bgStarted, false, 'idle 未过，background 不应启动');

  // 释放 1 个 interactive（释放也算活动）：短期内仍不放行。
  sem.release('interactive');
  await sleep(5);
  assert.equal(bgStarted, false, '释放后 idleMs 内仍应等待');

  // idle 到期（自动 pump）：background 占位启动。
  await Promise.race([bgPromise, sleep(200).then(() => { throw new Error('background 未在 idle 后启动'); })]);
  assert.equal(bgStarted, true);
  assert.deepEqual(sem.stats().background_in_flight, 1);

  // 再释放一个名额后，后台占用中 interactive 仍可立即进入（不被后台阻塞）。
  sem.release('interactive');
  await sem.acquire('interactive');
  assert.deepEqual(sem.stats().in_flight, 3);
  assert.deepEqual(sem.stats().background_in_flight, 1);
  sem.release('interactive');
  sem.release('interactive');
  sem.release('activity');
  sem.release('interactive');
  assert.deepEqual(sem.stats().in_flight, 0);
});

test('P6 优先级信号量：等待中的 interactive 插队到 background 之前', async () => {
  const sem = createPrioritySemaphore({ total: 2, backgroundMax: 1, idleMs: 30 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sem.acquire('interactive');
  await sem.acquire('interactive'); // 占满
  const events = [];

  // background 先排队，interactive 后排队。
  const bg = sem.acquire('enrich').then(() => events.push('bg'));
  const it = sem.acquire('interactive').then(() => events.push('it'));

  await sleep(5);
  assert.deepEqual(events, [], '无空闲名额，都不应启动');

  // 释放 1 个：pump 先服务 interactive 等待者；background 仍受 idle 门禁。
  sem.release('interactive');
  await sleep(5);
  assert.deepEqual(events, ['it'], 'interactive 应立即放行');
  // idle 过期后释放第二个名额，background 才能真正启动。
  await sleep(60);
  sem.release('interactive');
  await bg;
  assert.deepEqual(events, ['it', 'bg'], 'interactive 先于先到的 background');
  sem.release('interactive');
  sem.release('interactive');
  sem.release('enrich');
});

test('P6 活动策略常量：来自 llm-policy 唯一来源', () => {
  assert.deepEqual(CALL_KINDS, ['interactive', 'enrich', 'activity']);
  assert.equal(ACTIVITY_POLICY.MAX_BATCH_ATTEMPTS, 3);
  assert.equal(ACTIVITY_POLICY.SLOW_BATCH_MS, 20_000);
  assert.ok(Array.isArray(ACTIVITY_POLICY.RETRY_DELAYS) && ACTIVITY_POLICY.RETRY_DELAYS[0] === 0);
});

test('P6 回归：activities.mjs 不再残留策略常量的裸引用（防 SLOW_BATCH_MS 未定义类错误）', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'server', 'activities.mjs'), 'utf8');
  for (const name of ['SLOW_BATCH_MS', 'MAX_BATCH_ATTEMPTS', 'RETRY_DELAYS']) {
    const bare = new RegExp(`(?<![A-Za-z_.])${name}(?![A-Za-z_])`);
    assert.equal(bare.test(source), false, `activities.mjs 存在裸引用 ${name}，应使用 ACTIVITY_POLICY.${name}`);
  }
});
