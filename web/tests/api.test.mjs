import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-api-'));
const dbPath = path.join(tmpDir, 'app.db');
const logDir = path.join(tmpDir, 'logs');
const port = 18913 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
let server = null;

async function waitHealth(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('服务未启动');
}

async function startServer() {
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: WEB_ROOT,
    env: {
      ...process.env,
      APP_DB: dbPath,
      APP_PORT: String(port),
      APP_HOST: '127.0.0.1',
      APP_DEBUG: 'true',
      APP_LOG_DIR: logDir,
      APP_DISABLE_CURATED_SEED: '1',
      GEMINI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      LLM_API_KEY: '',
      OPENAI_API_KEY: '',
      APP_ACCESS_TOKEN: '',
      LLM_MOCK: '1',
    },
    stdio: 'ignore',
  });
  await waitHealth();
}

async function stopServer() {
  if (!server) return;
  const child = server;
  server = null;
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'test_req', 'X-Requested-With': 'francais-review' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${pathname} ${res.status}: ${text.slice(0, 300)}`);
  return { data, headers: res.headers };
}

before(async () => { await startServer(); });
after(async () => {
  await stopServer();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('健康检查与 x-v1 初始状态', async () => {
  const health = await api('/api/health');
  assert.equal(health.data.ok, true);
  const { data } = await api('/api/bootstrap');
  assert.equal(data.totals.words, 539); // 282 教材词 + 257 第 98 课补充名词
  assert.equal(data.totals.introduced, 158);
  assert.equal(data.totals.known, 158);
  assert.equal(data.totals.new_available, 124);
  assert.deepEqual(data.new_lessons, [5, 6]);
  for (const lesson of data.lessons) assert.equal(lesson.unlocked, true, `第 ${lesson.id} 课应开放`);
  for (const lesson of data.lessons.filter((l) => l.id <= 4)) {
    assert.equal(lesson.preset_known, true);
    assert.equal(lesson.progress, 100);
  }
  assert.equal(data.verb_pool.eligible, 17);
  assert.equal(data.verb_pool.excluded_supplementary, 0);
  assert.equal(data.verb_pool.excluded_no_word, 3);
  assert.equal(data.verb_pool.excluded_not_ready, 13);
  assert.equal(data.llm.mode, 'mock');
  assert.equal(data.llm.has_key, false);
  assert.ok(data.debug.server_enabled);
});

test('单词会话：新词配额 4/20，旧词练习补足，3 词微型交错后考 L1', async () => {
  const start = await api('/api/sessions/words/start', { method: 'POST', body: {} });
  assert.equal(start.data.total, 20);
  // x-v8：默认 20 题最多 4 个新词，旧词/练习至少 16 题，L3 至少 3 题。
  assert.equal(start.data.meta.new_count, 4);
  assert.ok(start.data.meta.old_count >= 16);
  assert.ok(start.data.meta.l3_count >= 3);
  assert.ok(start.data.meta.l1_count <= 2);
  assert.equal(start.data.meta.l3_quota, 3);
  assert.deepEqual(start.data.meta.new_lessons, [5, 6]);
  const sessionId = start.data.session_id;

  const wordsJson = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, 'data', 'words.json'), 'utf8'));
  const wordById = new Map(wordsJson.map((w) => [w.id, w]));

  // 新词排在复习/练习之后；先用“显示答案 + 提交”消化前面的旧词题（含看提示触发的延迟复测）。
  let first = null;
  for (let i = 0; i < 60; i += 1) {
    const next = await api('/api/sessions/words/next', { method: 'POST', body: { session_id: sessionId } });
    if (next.data.done) break;
    if (next.data.question.type === 'present') { first = next; break; }
    const q = next.data.question;
    const reveal = await api('/api/sessions/words/reveal', {
      method: 'POST', body: { session_id: sessionId, question_id: q.question_id },
    });
    const answered = await api('/api/sessions/words/answer', {
      method: 'POST',
      body: { session_id: sessionId, question_id: q.question_id, answer: reveal.data.expected, revealed: true },
    });
    assert.ok(answered.data.correct, `旧词题应可答对：${q.type}`);
    if (q.type === 'context_fill' || q.type === 'translate') {
      assert.equal(answered.data.srs.applied, false, '非到期 L3 练习不更新 SRS 间隔');
      assert.equal(answered.data.srs.plan_practice, true);
    }
  }
  assert.ok(first, '会话中应能遇到新词呈现');
  assert.equal(first.data.question.type, 'present');
  assert.ok([5, 6].includes(first.data.question.lesson_id));

  // M1 3 词微型交错：连续认识 3 个新词后才出 L1 测验。
  const presentedIds = [first.data.question.word_id];
  await api('/api/sessions/words/answer', {
    method: 'POST', body: { session_id: sessionId, question_id: first.data.question.question_id, ack: true },
  });
  for (let i = 0; i < 2; i += 1) {
    const p = await api('/api/sessions/words/next', { method: 'POST', body: { session_id: sessionId } });
    assert.equal(p.data.question.type, 'present');
    presentedIds.push(p.data.question.word_id);
    await api('/api/sessions/words/answer', {
      method: 'POST', body: { session_id: sessionId, question_id: p.data.question.question_id, ack: true },
    });
  }

  const quiz = await api('/api/sessions/words/next', { method: 'POST', body: { session_id: sessionId } });
  assert.ok(presentedIds.includes(quiz.data.question.word_id), '3 词呈现后应出同组新词的 L1');
  assert.ok(['mcq_zh_fr', 'mcq_fr_zh'].includes(quiz.data.question.type));
  const wEntry = wordById.get(quiz.data.question.word_id);
  const cleanAnswer = quiz.data.question.type === 'mcq_fr_zh'
    ? wEntry.sense_zh
    : (quiz.data.question.options?.find((o) => (wEntry.accepted || []).includes(o)) || wEntry.answer_display);
  const answer = await api('/api/sessions/words/answer', {
    method: 'POST',
    body: { session_id: sessionId, question_id: quiz.data.question.question_id, answer: cleanAnswer },
  });
  assert.equal(answer.data.correct, true);
  assert.equal(answer.data.srs.applied, true);
  assert.equal(answer.data.srs.stage_before, 0);
  assert.equal(answer.data.srs.stage_after, 0, '首次仅通过 1 种 L1，需经第 2 轮辨识再升阶段 1');
  assert.ok(answer.data.srs.due_at);

  // 继续完成快配板 + 第 2 轮 L1，验证该词升至阶段 1
  let promoted = false;
  for (let step = 0; step < 12; step += 1) {
    const nxt = await api('/api/sessions/words/next', { method: 'POST', body: { session_id: sessionId } });
    if (nxt.data.done || !nxt.data.question) break;
    const q = nxt.data.question;
    if (q.type === 'present') {
      await api('/api/sessions/words/answer', {
        method: 'POST', body: { session_id: sessionId, question_id: q.question_id, ack: true },
      });
      continue;
    }
    if (q.type === 'match_pairs') {
      await api('/api/sessions/words/answer', {
        method: 'POST',
        body: {
          session_id: sessionId,
          question_id: q.question_id,
          answer: { matches: q.left.map((item) => ({ left_id: item.pair_key, right_id: item.pair_key })), mistakes: 0 },
        },
      });
      continue;
    }
    const w2 = wordById.get(q.word_id);
    const ans2 = q.type === 'mcq_fr_zh'
      ? w2.sense_zh
      : (q.options?.find((o) => (w2.accepted || []).includes(o)) || q.options?.[0] || w2.answer_display);
    const res2 = await api('/api/sessions/words/answer', {
      method: 'POST',
      body: { session_id: sessionId, question_id: q.question_id, answer: ans2 },
    });
    if (q.word_id === wEntry.id && res2.data.srs.stage_after === 1) {
      promoted = true;
      break;
    }
  }
  assert.ok(promoted, '完成 2 种不同 L1 后应进入阶段 1');

  const { data } = await api('/api/bootstrap');
  assert.equal(data.totals.introduced, 161);
  assert.equal(data.progress.new_words_today, 3);
  assert.equal(data.daily.new_used, 3);
});

test('重启服务后进度仍在（SQLite 持久化）', async () => {
  await stopServer();
  await startServer();
  const { data } = await api('/api/bootstrap');
  assert.equal(data.totals.introduced, 161);
  assert.ok(data.totals.sentence_ready >= 158);
});

test('动词变位：只含 canonical + sentence_ready，排除补充动词', async () => {
  const start = await api('/api/sessions/verbs/start', { method: 'POST', body: {} });
  assert.equal(start.data.total, 18);
  assert.equal(start.data.verbs.length, 3);
  assert.equal(start.data.pool.excluded_supplementary, 0);
  const forbidden = new Set(['haïr', 'hair', 'se lever', 'se_lever', "s'habiller", 's_habiller']);
  for (const verb of start.data.verbs) {
    assert.ok(!forbidden.has(verb.lemma), `补充动词不得出现：${verb.lemma}`);
    assert.ok(!forbidden.has(verb.id), `补充动词不得出现：${verb.id}`);
    assert.equal(verb.source, 'canonical');
  }
  const pool = await api('/api/verbs/pool');
  assert.equal(pool.data.eligible, 17);
  assert.equal(pool.data.excluded_not_ready, 13);
  const next = await api('/api/sessions/verbs/next', { method: 'POST', body: { session_id: start.data.session_id } });
  assert.ok(next.data.question.prompt.includes('___'));
  const answer = await api('/api/sessions/verbs/answer', {
    method: 'POST',
    body: { session_id: start.data.session_id, question_id: next.data.question.question_id, answer: 'xx' },
  });
  assert.equal(answer.data.correct, false);
  assert.ok(answer.data.expected);
});

test('活动：不重复出题，错题解释与相似题，出完显示“题目还没出好”', async () => {
  const first = await api('/api/activities/prepositions/next', { method: 'POST', body: {} });
  assert.equal(first.data.status, 'ready', first.data.message || '');
  assert.ok(first.data.item.sentence.includes('___'));
  const second = await api('/api/activities/prepositions/next', { method: 'POST', body: {} });
  assert.equal(second.data.status, 'ready');
  assert.notEqual(second.data.item.id, first.data.item.id, '同一题不得重复出');

  const answer = await api('/api/activities/prepositions/answer', {
    method: 'POST', body: { item_id: second.data.item.id, answer: 'xxx' },
  });
  assert.equal(answer.data.correct, false);
  assert.ok(answer.data.expected);
  assert.ok(answer.data.explanation);
  assert.ok(Array.isArray(answer.data.similar));
  assert.ok(answer.data.similar.length <= 3);
  for (const item of answer.data.similar) {
    assert.notEqual(item.id, first.data.item.id);
    assert.notEqual(item.id, second.data.item.id);
  }

  // 把剩余未出题全部取出；之后不得复用旧题。
  const served = new Set([first.data.item.id, second.data.item.id, ...answer.data.similar.map((i) => i.id)]);
  for (let i = 0; i < 40; i += 1) {
    const next = await api('/api/activities/prepositions/next', { method: 'POST', body: {} });
    if (next.data.status !== 'ready') {
      assert.equal(next.data.status, 'empty');
      assert.equal(next.data.message, '题目还没出好');
      break;
    }
    assert.ok(!served.has(next.data.item.id), `重复出题：${next.data.item.id}`);
    served.add(next.data.item.id);
  }
  const empty = await api('/api/activities/prepositions/next', { method: 'POST', body: {} });
  assert.equal(empty.data.status, 'empty');
  assert.equal(empty.data.message, '题目还没出好');
  assert.ok(['llm_unavailable', 'generation_failed', 'all_seen', 'no_api_key', 'auth_error'].includes(empty.data.reason));
});

test('x-v9 活动缓冲接口与动词搜索接口', async () => {
  const buffer = await api('/api/activity/buffer');
  assert.equal(buffer.data.ok, true);
  assert.equal(buffer.data.buffer.target, 10);
  assert.equal(buffer.data.buffer.low_water, 5);
  assert.equal(buffer.data.buffer.batch_size, 10);
  assert.equal(buffer.data.buffer.max, 20);
  assert.ok(buffer.data.buffer.seed_available >= 0);
  assert.ok(buffer.data.buffer.seed_coverage.seed_total >= 10);
  assert.equal(buffer.data.buffer.seed_coverage.ok, true);

  const prefetch = await api('/api/activity/prefetch', { method: 'POST', body: {} });
  assert.equal(prefetch.data.ok, true);
  assert.ok(prefetch.data.buffer);
  assert.ok(['scheduled', 'in_flight', 'buffer_ok', 'full'].includes(prefetch.data.reason));

  const pool = await api('/api/activities/prepositions/pool');
  assert.equal(pool.data.pool.target_buffer, 10);
  assert.equal(pool.data.pool.low_watermark, 5);
  assert.equal(pool.data.pool.pool_max, 20);

  const french = await api('/api/conjugation/verbs?q=aller');
  assert.equal(french.data.status, 'all');
  assert.ok(french.data.verbs.some((verb) => verb.id === 'aller'));
  assert.ok(french.data.verbs.every((verb) => ['learned', 'unlearned'].includes(verb.status)));
  assert.ok(french.data.verbs.some((verb) => Boolean(verb.sense_zh)));

  const chinese = await api(`/api/conjugation/verbs?q=${encodeURIComponent('去')}`);
  assert.ok(chinese.data.verbs.some((verb) => verb.id === 'aller'));

  const lesson = await api(`/api/conjugation/verbs?q=${encodeURIComponent('第 5 课')}`);
  assert.ok(lesson.data.verbs.length > 0);
  assert.ok(lesson.data.verbs.every((verb) => Number(verb.lesson) === 5));

  const group = await api(`/api/conjugation/verbs?q=${encodeURIComponent('2e groupe')}`);
  assert.ok(group.data.verbs.length > 0);
  assert.ok(group.data.verbs.every((verb) => Number(verb.verb_group) === 2));

  const badStatus = await fetch(`${base}/api/conjugation/verbs?status=unknown`);
  assert.equal(badStatus.status, 400);
});

test('API Key：只存后端加密，不回显，不进日志和导出', async () => {
  const key = 'sk-test-api-key-123456789';
  const initial = await api('/api/llm/status');
  assert.equal(initial.data.llm.has_key, false);

  const saved = await api('/api/llm/key', { method: 'POST', body: { api_key: key } });
  assert.equal(saved.data.changed, true);
  assert.equal(saved.data.llm.has_key, true);
  assert.equal(saved.data.llm.key_source, 'settings');
  assert.ok(!JSON.stringify(saved.data).includes(key), '响应不得回显密钥');

  const db = new DatabaseSync(dbPath);
  const row = db.prepare("SELECT value FROM settings WHERE key = 'llm_api_key_enc'").get();
  const stored = JSON.parse(row.value);
  assert.ok(row && String(stored).startsWith('v1:'), '密钥应以 AES-GCM 密文存储');
  assert.ok(!String(stored).includes(key), '数据库中不得有明文密钥');
  db.close();

  const tested = await api('/api/llm/test', { method: 'POST', body: {} });
  assert.equal(tested.data.ok, true);

  const empty = await api('/api/llm/key', { method: 'POST', body: { api_key: '' } });
  assert.equal(empty.data.changed, false);
  assert.equal(empty.data.llm.has_key, true, '空输入不能清空已有 Key');

  const exported = await api('/api/export');
  const exportedText = JSON.stringify(exported.data);
  assert.ok(!exportedText.includes(key), '导出文件不得包含密钥');
  assert.ok(!exportedText.includes('llm_api_key'), '导出文件不得包含密钥字段');

  const logsResponse = await fetch(`${base}/api/debug/logs/download`);
  const logsText = await logsResponse.text();
  assert.ok(!logsText.includes(key), '日志不得包含密钥');
  assert.ok(!logsText.includes('sk-test-api-key'), '日志不得包含密钥片段');

  const removed = await api('/api/llm/key', { method: 'DELETE', body: { confirm: 'DELETE' } });
  assert.equal(removed.data.llm.has_key, false);
  const after = await api('/api/llm/status');
  assert.equal(after.data.llm.has_key, false);
});

test('API Key 保存兼容旧页面同源请求，拒绝跨源请求', async () => {
  const key = 'sk-fallback-123456789';
  const sameOrigin = await fetch(`${base}/api/llm/key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: base,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ api_key: key }),
  });
  assert.equal(sameOrigin.status, 200, '旧页面同源请求应可保存');
  const saved = await sameOrigin.json();
  assert.equal(saved.llm.has_key, true);

  const crossOrigin = await fetch(`${base}/api/llm/key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ api_key: 'sk-evil-123456789' }),
  });
  assert.equal(crossOrigin.status, 403, '跨源请求必须拒绝');

  await api('/api/llm/key', { method: 'DELETE', body: { confirm: 'DELETE' } });
});

test('前四课熟词复习开关：开启后进入复习队列，关闭后不进入', async () => {
  await api('/api/settings', { method: 'POST', body: { review_known_lessons: true } });
  const enabled = await api('/api/bootstrap');
  assert.equal(enabled.data.settings.review_known_lessons, true);
  assert.ok(enabled.data.totals.due >= 158, '熟词开启后应作为到期复习');
  const session = await api('/api/sessions/words/start', { method: 'POST', body: {} });
  assert.ok(session.data.meta.due_count > 0);
  assert.equal(session.data.meta.review_known_lessons, true);

  await api('/api/settings', { method: 'POST', body: { review_known_lessons: false } });
  const disabled = await api('/api/bootstrap');
  assert.equal(disabled.data.settings.review_known_lessons, false);
  assert.ok(disabled.data.totals.due < enabled.data.totals.due, '关闭熟词复习后不应再把熟词算作到期');
});

test('导出、导入与重置到 x-v1 初始状态', async () => {
  const exported = await api('/api/export');
  assert.ok(exported.data.tables.user_word_state.length >= 158);
  assert.ok(Array.isArray(exported.data.tables.activity_seen));

  const imported = await api('/api/import', { method: 'POST', body: exported.data });
  assert.ok(imported.data.totals.introduced >= 158);

  const reset = await api('/api/reset', { method: 'POST', body: { confirm: 'RESET' } });
  assert.equal(reset.data.totals.introduced, 158);
  assert.equal(reset.data.totals.known, 158);
  assert.equal(reset.data.totals.new_available, 124);
  assert.deepEqual(reset.data.new_lessons, [5, 6]);
  for (const lesson of reset.data.lessons) assert.equal(lesson.unlocked, true);
  assert.equal(reset.data.daily.new_used, 0);
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity_seen').get().n, 0);
  db.close();

  const bad = await fetch(`${base}/api/reset`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review' }, body: JSON.stringify({ confirm: 'no' }),
  });
  assert.equal(bad.status, 400);

  const crossSite = await fetch(`${base}/api/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: 'http://evil.example' },
    body: JSON.stringify({ confirm: 'RESET' }),
  });
  assert.equal(crossSite.status, 403);

  const wrongType = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'X-Requested-With': 'francais-review' },
    body: JSON.stringify({ daily_new_limit: 1 }),
  });
  assert.equal(wrongType.status, 415);
});

test('x-v2 软目标：每日目标达到后仍可继续学习', async () => {
  await api('/api/settings', { method: 'POST', body: { daily_new_limit: 5 } });
  const start = await api('/api/sessions/words/start', { method: 'POST', body: {} });
  // 词数成为会话参数：默认 20 词；limit 是按词数推导的计分题硬上限（20 词混合 → 68）。
  assert.equal(start.data.meta.words_planned, 20);
  assert.equal(start.data.limit, 68);
  assert.ok(start.data.total <= start.data.limit);
  assert.ok(start.data.meta.new_count > 0);
  assert.equal(start.data.meta.daily_new_goal, 5);
  assert.equal(start.data.meta.goal_met, false);
  // 词数参数：显式 words 生效（P 词数会话）。
  const sized = await api('/api/sessions/words/start', { method: 'POST', body: { words: 6 } });
  assert.equal(sized.data.meta.words_planned, 6);
  assert.ok(sized.data.total <= 6, '混合按词排题：初始队列 ≤ 词数');
  await api('/api/settings', { method: 'POST', body: { daily_new_limit: 20 } });
});

test('x-v3 动词表与会话：已学习/未学习、三种模式、恢复、预习不写进度', async () => {
  const learnedResponse = await api('/api/conjugation/verbs?status=learned');
  const unlearnedResponse = await api('/api/conjugation/verbs?status=unlearned');
  assert.equal(learnedResponse.data.verbs.length, 17);
  assert.equal(unlearnedResponse.data.verbs.length, 16);
  const all = [...learnedResponse.data.verbs, ...unlearnedResponse.data.verbs];
  assert.ok(all.every((verb) => verb.learned === (learnedResponse.data.verbs.includes(verb))));
  assert.ok(['hair', 'se_lever', 's_habiller'].some((id) => all.some((verb) => verb.id === id)));
  assert.ok(all.filter((verb) => !['hair', 'se_lever', 's_habiller'].includes(verb.id)).every((verb) => verb.complete === true));
  assert.ok(all.every((verb) => ['learned', 'unlearned'].includes(verb.status)));
  assert.ok(all.every((verb) => [1, 2, 3, null].includes(verb.verb_group)));
  assert.ok(all.every((verb) => typeof verb.is_common === 'boolean'));
  assert.equal(learnedResponse.data.verbs.find((verb) => verb.id === 'aller').verb_group, 3);
  assert.equal(learnedResponse.data.verbs.find((verb) => verb.id === 'aller').is_common, true);

  const session = await api('/api/conjugation/sessions', {
    method: 'POST', body: { verb_ids: ['aller', 'etre', 'faire'], mode: 'sample' },
  });
  assert.equal(session.data.question_count, 18);
  assert.ok(session.data.first_question);
  assert.equal(session.data.first_question.expected, undefined);
  const wrong = await api(`/api/conjugation/sessions/${session.data.session_id}/answers`, {
    method: 'POST', body: { question_id: session.data.first_question.question_id, answer: 'xxx' },
  });
  assert.equal(wrong.data.correct, false);
  assert.ok(wrong.data.expected);
  assert.ok(wrong.data.next_question);
  const restored = await api(`/api/conjugation/sessions/${session.data.session_id}`);
  assert.equal(restored.data.answered, 1);
  assert.equal(restored.data.session_id, session.data.session_id);

  const sequential = await api('/api/conjugation/sessions', {
    method: 'POST', body: { verb_ids: ['aller', 'etre'], mode: 'sequential' },
  });
  assert.equal(sequential.data.question_count, 12);
  assert.equal(sequential.data.questions[0].lemma, 'aller');
  assert.equal(sequential.data.questions[0].person, 'je');
  assert.equal(sequential.data.questions[5].person, 'ils');
  assert.equal(sequential.data.questions[6].lemma, 'être');

  const shuffled = await api('/api/conjugation/sessions', {
    method: 'POST', body: { verb_ids: ['aller', 'etre', 'faire'], mode: 'shuffled' },
  });
  assert.equal(shuffled.data.question_count, 18);
  assert.equal(new Set(shuffled.data.questions.map((q) => `${q.lemma}:${q.person}`)).size, 18);

  const db = new DatabaseSync(dbPath);
  const word = db.prepare("SELECT id FROM word_senses WHERE lemma = 'concerner'").get();
  const beforeState = word ? db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(word.id) : null;
  db.close();
  const preview = await api('/api/conjugation/sessions', {
    method: 'POST', body: { verb_ids: ['concerner'], mode: 'sample' },
  });
  assert.equal(preview.data.question_count, 6);
  await api(`/api/conjugation/sessions/${preview.data.session_id}/answers`, {
    method: 'POST', body: { question_id: preview.data.first_question.question_id, answer: 'xxx' },
  });
  const db2 = new DatabaseSync(dbPath);
  const afterState = word ? db2.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(word.id) : null;
  db2.close();
  assert.deepEqual(afterState, beforeState, '未学习动词预习不得写学习进度');

  await assert.rejects(
    api('/api/conjugation/sessions', { method: 'POST', body: { verb_ids: [], mode: 'sample' } }),
    /400/,
  );
});

test('管理员：setup、登录、CSV 导入第 7 课、权重与看板', async () => {
  const initial = await fetch(`${base}/api/admin/session`);
  const initialData = await initial.json();
  assert.equal(initialData.setup_required, true);

  const setup = await fetch(`${base}/api/admin/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review' },
    body: JSON.stringify({ username: 'admin', password: 'testpass123' }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get('set-cookie').split(';')[0];

  const stats = await fetch(`${base}/api/admin/stats`, { headers: { Cookie: cookie } });
  assert.equal(stats.status, 200);
  const statsData = await stats.json();
  assert.ok(statsData.progress.total_learned >= 158);

  // x-v5：主有形容词语境补全与预览；缺语境/形式不一致时拒绝写入。
  const possessiveList = await fetch(`${base}/api/admin/words?scope=possessive`, { headers: { Cookie: cookie } });
  assert.equal(possessiveList.status, 200);
  const possessiveWords = (await possessiveList.json()).words;
  assert.equal(possessiveWords.length, 6);
  const monWord = possessiveWords.find((word) => word.lemma === 'mon');
  assert.ok(monWord?.possessive?.complete);
  assert.match(monWord.possessive.prompt_context_zh, /^我的 \+ /);
  const possessivePreviewResponse = await fetch(`${base}/api/admin/words/${encodeURIComponent(monWord.id)}/possessive-preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ possessed_gender: 'f', starts_with_vowel_or_mute_h: false }),
  });
  assert.equal(possessivePreviewResponse.status, 200);
  const previewData = await possessivePreviewResponse.json();
  assert.equal(previewData.expected_form, 'ma');
  assert.equal(previewData.matches_lemma, false);
  const badPossessive = await fetch(`${base}/api/admin/words/${encodeURIComponent(monWord.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ possessed_gender: 'f', starts_with_vowel_or_mute_h: false }),
  });
  assert.equal(badPossessive.status, 400);
  assert.match((await badPossessive.json()).error, /possessive_form_mismatch:ma/);
  const goodPossessive = await fetch(`${base}/api/admin/words/${encodeURIComponent(monWord.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ possessed_gender: 'f', starts_with_vowel_or_mute_h: true }),
  });
  assert.equal(goodPossessive.status, 200);
  const updatedPossessive = await goodPossessive.json();
  assert.equal(updatedPossessive.possessive.complete, true);
  assert.equal(updatedPossessive.possessive.expected_form, 'mon');

  const badWeights = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ weights: { de: 10, à: 10, en: 10, avec: 10, dans: 10 }, apply_mode: 'next_batch' }),
  });
  assert.equal(badWeights.status, 400);
  const weights = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ weights: { de: 50, à: 50, en: 0, avec: 0, dans: 0 }, apply_mode: 'next_batch' }),
  });
  assert.equal(weights.status, 200);
  const weightsData = await weights.json();
  assert.equal(weightsData.config.weights.de, 50);

  const configResponse = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    headers: { Cookie: cookie },
  });
  const configData = (await configResponse.json()).config;
  assert.equal(configData.prepositions.length, 5);
  const dynamic = configData.prepositions
    .filter((item) => item.key !== 'dans')
    .map((item) => ({ ...item, weight: 25 }));
  dynamic.push({ key: 'sur', label: 'sur', surface_forms: ['sur'], weight: 0, enabled: true, builtin: false, sort_order: 6 });
  const dynamicResponse = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ prepositions: dynamic, apply_mode: 'next_batch' }),
  });
  assert.equal(dynamicResponse.status, 200);
  const dynamicData = (await dynamicResponse.json()).config;
  assert.deepEqual(dynamicData.prepositions.map((item) => item.key), ['de', 'à', 'en', 'avec', 'sur']);
  assert.equal(dynamicData.weights.dans, undefined);
  assert.equal(dynamicData.weights.sur, 0);
  const badDelete = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ prepositions: [], apply_mode: 'next_batch' }),
  });
  assert.equal(badDelete.status, 400);

  // x-v4：逐项权重，不自动改动其他项；总和错误返回具体原因。
  const v4Rows = dynamicData.prepositions.map((item) => ({
    ...item,
    enabled: ['de', 'à', 'sur'].includes(item.key),
    weight: item.key === 'de' ? 40 : item.key === 'à' ? 30 : item.key === 'sur' ? 30 : 0,
  }));
  const v4Response = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ prepositions: v4Rows, apply_mode: 'next_batch' }),
  });
  assert.equal(v4Response.status, 200);
  const v4Data = (await v4Response.json()).config;
  assert.equal(v4Data.weights.de, 40);
  assert.equal(v4Data.weights['à'], 30);
  assert.equal(v4Data.weights.sur, 30);
  assert.equal(v4Data.weights.en, undefined);
  const badSum = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ prepositions: v4Rows.map((item) => ({ ...item, weight: item.enabled ? 20 : 0 })), apply_mode: 'next_batch' }),
  });
  assert.equal(badSum.status, 400);
  const badSumBody = await badSum.json();
  assert.match(badSumBody.error, /weights_must_sum_100:60/);
  const badWeight = await fetch(`${base}/api/admin/activities/prepositions/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ prepositions: v4Rows.map((item) => ({ ...item, weight: item.key === 'de' ? -1 : item.weight })), apply_mode: 'next_batch' }),
  });
  assert.equal(badWeight.status, 400);
  assert.match((await badWeight.json()).error, /invalid_weight:de/);

  const dbCheck = new DatabaseSync(dbPath);
  const adminHash = dbCheck.prepare("SELECT password_hash, password_salt FROM admin_users WHERE username = 'admin'").get();
  assert.match(adminHash.password_hash, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(adminHash.password_salt, '');
  assert.ok(dbCheck.prepare("SELECT seed_hash FROM seed_state WHERE id = 'words_json'").get()?.seed_hash);
  dbCheck.close();

  // 让第 5、6 课全部“已首次学习”，验证连续解锁。
  const db = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const words = db.prepare('SELECT id FROM word_senses WHERE lesson_id IN (5,6)').all();
  const upsert = db.prepare(`
    INSERT INTO user_word_state (word_id, stage, known, srs_enabled, sentence_ready, productive, interval_index, lapses,
      introduced_at, introduced_on, correct_total, stage_correct, stage_types, stage_days, free_pass_days, updated_at)
    VALUES (?, 1, 1, 1, 0, 0, 0, 0, ?, ?, 0, 0, '[]', '[]', '[]', ?)
    ON CONFLICT(word_id) DO UPDATE SET introduced_at = excluded.introduced_at, introduced_on = excluded.introduced_on
  `);
  for (const word of words) upsert.run(word.id, now, today, now);
  db.close();

  const csv = '课次,课内序号,法语,词性,中文\n'
    + '7,1,"animateur, trice",n.m.,主持人\n'
    + '7,2,"nouveau, nouvelle",adj.,新的\n'
    + '7,3,travailler,v.i.,工作\n'
    + '7,4,"Ça va ?",,怎么样？\n';
  const previewResponse = await fetch(`${base}/api/admin/imports/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ filename: 'lesson7.csv', csv }),
  });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.can_commit, true);
  assert.deepEqual(preview.lesson_numbers, [7]);
  assert.equal(preview.errors, 0);

  const commitResponse = await fetch(`${base}/api/admin/imports/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ preview_id: preview.preview_id, unlock: false }),
  });
  assert.equal(commitResponse.status, 200);
  const commit = await commitResponse.json();
  assert.equal(commit.inserted, 4);
  assert.equal(commit.enrichment_state, 'parsed');
  assert.equal(commit.draft, true);

  // x-v7：补全完成前是草稿，学习端不可见；管理员启用后才进入学习范围。
  let batchData = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`${base}/api/admin/imports/${encodeURIComponent(commit.batch_id)}`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    batchData = await res.json();
    if (batchData.batch.enrichment_state === 'active') break;
    if (!['parsed', 'enriching'].includes(batchData.batch.enrichment_state)) {
      // ready_for_activation 是自动启用前的瞬时态，继续等到 active。
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(batchData.batch.enrichment_state, 'active', '自动补全完成后自动启用');
  assert.equal(batchData.counts.drafts, 0);
  assert.equal(batchData.can_activate, false);
  // 解锁规则收紧：导入/激活都不解锁。本测试环境中第 5、6 课已学完，
  // 第 7 课的解锁只可能来自“前一课全部生词学完”的自动规则（unlocked=true 属预期），
  // 导入路径不写 unlocked 的断言在 xv8 测试（commit 后 unlocked=0）中覆盖。

  const activateResponse = await fetch(`${base}/api/admin/imports/${encodeURIComponent(commit.batch_id)}/activate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ unlock: true }),
  });
  assert.equal(activateResponse.status, 200);

  const { data } = await api('/api/bootstrap');
  const lesson7 = data.lessons.find((lesson) => lesson.id === 7);
  assert.ok(lesson7, '应自动创建第 7 课');
  assert.equal(lesson7.unlocked, true, '第 5、6 课学完后应连续解锁第 7 课');
  assert.equal(lesson7.word_count, 4);
  assert.ok(data.new_lessons.includes(7));
  const start = await api('/api/sessions/words/start', { method: 'POST', body: {} });
  assert.deepEqual(start.data.meta.new_lessons, [7], '当前只剩第 7 课可学新词');

  const duplicateResponse = await fetch(`${base}/api/admin/imports/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie },
    body: JSON.stringify({ filename: 'lesson7.csv', csv }),
  });
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.inserted, 0, '重复导入不应新增词条');
  assert.equal(duplicate.updated, 4);

  // x-v6：课次词库查看/编辑/新增/软删除/恢复/归档/导出/AI 补全。
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review', Cookie: cookie };
  const listResponse = await fetch(`${base}/api/admin/lessons/7/words?page=1&page_size=10&q=anim`, { headers: { Cookie: cookie } });
  assert.equal(listResponse.status, 200);
  const lessonWords = await listResponse.json();
  assert.equal(lessonWords.total, 1);
  assert.equal(lessonWords.words[0].lemma, 'animateur');
  assert.equal(lessonWords.words[0].feminine_form, 'animatrice');

  const addResponse = await fetch(`${base}/api/admin/lessons/7/words`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ lemma: 'tableau', pos_raw: 'n.', sense_zh: '画；板', in_lesson_order: 5 }),
  });
  assert.equal(addResponse.status, 201);
  const addedWord = await addResponse.json();
  assert.equal(addedWord.lemma, 'tableau');
  assert.equal(addedWord.gender, 'unknown');
  assert.ok(addedWord.missing_fields.includes('gender'));

  const impactResponse = await fetch(`${base}/api/admin/lessons/7/words/impact`, { headers: { Cookie: cookie } });
  assert.equal(impactResponse.status, 200);
  const impact = await impactResponse.json();
  assert.equal(impact.total, 5);
  assert.equal(impact.active, 5);

  const enrichResponse = await fetch(`${base}/api/admin/words/enrich/preview`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ lesson_id: 7 }),
  });
  assert.equal(enrichResponse.status, 200);
  const enrichment = await enrichResponse.json();
  assert.equal(enrichment.available, true);
  assert.ok(enrichment.suggestions.length >= 1);
  const genderSuggestion = enrichment.suggestions.find((item) => item.word_id === addedWord.id && item.field === 'gender');
  assert.ok(genderSuggestion, '应给缺失性别的名词生成建议');
  const decisions = { [genderSuggestion.id]: 'accept' };
  const commitEnrich = await fetch(`${base}/api/admin/words/enrich/commit`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ batch_id: enrichment.batch_id, decisions }),
  });
  assert.equal(commitEnrich.status, 200);
  const enriched = await commitEnrich.json();
  assert.equal(enriched.accepted_count, 1);
  const afterEnrich = await fetch(`${base}/api/admin/lessons/7/words?q=tableau`, { headers: { Cookie: cookie } });
  const afterEnrichData = await afterEnrich.json();
  assert.equal(afterEnrichData.words[0].gender, 'm');
  assert.equal(afterEnrichData.words[0].field_sources.gender, 'ai_accepted');

  const patchResponse = await fetch(`${base}/api/admin/words/${encodeURIComponent(addedWord.id)}`, {
    method: 'PATCH', headers: adminHeaders,
    body: JSON.stringify({ sense_zh: '黑板；画', review_status: 'ready' }),
  });
  assert.equal(patchResponse.status, 200);
  const patched = await patchResponse.json();
  assert.equal(patched.word.sense_zh, '黑板；画');

  const exportResponse = await fetch(`${base}/api/admin/lessons/7/words/export?format=csv`, { headers: { Cookie: cookie } });
  assert.equal(exportResponse.status, 200);
  assert.match(exportResponse.headers.get('content-disposition') || '', /lesson-7-words\.csv/);
  assert.match(await exportResponse.text(), /课次,课内序号,法语,词性,中文/);

  const deleteWordResponse = await fetch(`${base}/api/admin/words/${encodeURIComponent(addedWord.id)}`, {
    method: 'DELETE', headers: adminHeaders,
  });
  assert.equal(deleteWordResponse.status, 200);
  const archivedWords = await (await fetch(`${base}/api/admin/lessons/7/words?archived=1`, { headers: { Cookie: cookie } })).json();
  assert.ok(archivedWords.words.some((word) => word.id === addedWord.id));
  const restoreWordResponse = await fetch(`${base}/api/admin/words/${encodeURIComponent(addedWord.id)}/restore`, {
    method: 'POST', headers: adminHeaders, body: '{}',
  });
  assert.equal(restoreWordResponse.status, 200);

  const archiveLessonResponse = await fetch(`${base}/api/admin/lessons/7/words`, {
    method: 'DELETE', headers: adminHeaders, body: JSON.stringify({ confirm_lesson: '7', keep_history: true }),
  });
  assert.equal(archiveLessonResponse.status, 200);
  const archivedLessonData = await archiveLessonResponse.json();
  assert.equal(archivedLessonData.history_kept, true);
  const afterArchiveBootstrap = await api('/api/bootstrap');
  assert.equal(afterArchiveBootstrap.data.lessons.find((lesson) => lesson.id === 7).word_count, 0);
  const restoreLessonResponse = await fetch(`${base}/api/admin/lessons/7/words/restore`, {
    method: 'POST', headers: adminHeaders, body: '{}',
  });
  assert.equal(restoreLessonResponse.status, 200);
  const afterRestoreBootstrap = await api('/api/bootstrap');
  assert.equal(afterRestoreBootstrap.data.lessons.find((lesson) => lesson.id === 7).word_count, 5);

  // x-v7：补充动词可由管理员新增，AI 写入现在时，并进入已学习动词表。
  const supplementResponse = await fetch(`${base}/api/admin/verbs`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ lemma: 'prendre', verb_group: 3, sense_zh: '拿；乘坐', auto_conjugate: true }),
  });
  assert.equal(supplementResponse.status, 201);
  const supplement = await supplementResponse.json();
  assert.equal(supplement.ok, true);
  assert.equal(supplement.conjugated.ok, true);
  const formsResponse = await fetch(`${base}/api/admin/verbs/${encodeURIComponent(supplement.verb.id)}/forms`, { headers: { Cookie: cookie } });
  assert.equal(formsResponse.status, 200);
  const forms = await formsResponse.json();
  assert.equal(forms.forms.length, 6);
  assert.equal(forms.forms[0].form, 'prends');
  const verbsResponse = await fetch(`${base}/api/admin/verbs`, { headers: { Cookie: cookie } });
  const verbsData = await verbsResponse.json();
  assert.ok(verbsData.verbs.some((verb) => verb.lemma === 'prendre' && verb.supplementary && verb.forms_count === 6));

  // x-v8：学习锁 API、上锁影响预览、解锁范围与活动质量统计。
  const lockImpactResponse = await fetch(`${base}/api/admin/lessons/7/lock-impact`, { headers: { Cookie: cookie } });
  assert.equal(lockImpactResponse.status, 200);
  const lockImpact = await lockImpactResponse.json();
  assert.equal(lockImpact.impact.words, 5);
  assert.equal(typeof lockImpact.impact.due_today, 'number');
  assert.ok(lockImpact.impact.stage_distribution);
  assert.ok(lockImpact.impact.active_sessions);
  assert.match(lockImpact.warning, /今日复习会减少/);

  const lockResponse = await fetch(`${base}/api/admin/lessons/7/lock`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ reason: 'API 测试上锁' }),
  });
  assert.equal(lockResponse.status, 200);
  const lockData = await lockResponse.json();
  assert.equal(lockData.learning_locked, true);
  assert.match(lockData.warning, /今日复习会减少/);
  const lockedBootstrap = await api('/api/bootstrap');
  const lockedLesson = lockedBootstrap.data.lessons.find((lesson) => lesson.id === 7);
  assert.equal(lockedLesson.learning_locked, true);
  assert.equal(lockedLesson.learning_lock_reason, 'API 测试上锁');
  assert.ok(lockedBootstrap.data.learning_locked_lessons.some((lesson) => lesson.id === 7));
  const lockedStart = await api('/api/sessions/words/start', { method: 'POST', body: {} });
  assert.ok(!lockedStart.data.meta.new_lessons.includes(7));
  assert.ok(lockedStart.data.meta.locked_lessons.some((lesson) => lesson.id === 7));

  // 解锁规则收紧：手动解锁课次（scope=course）返回 400，不再作为旁路。
  const courseUnlockResponse = await fetch(`${base}/api/admin/lessons/7/unlock`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ scope: 'course' }),
  });
  assert.equal(courseUnlockResponse.status, 400);
  assert.equal((await courseUnlockResponse.json()).error, 'manual_unlock_disabled');
  const stillLocked = await api('/api/bootstrap');
  assert.equal(stillLocked.data.lessons.find((lesson) => lesson.id === 7).learning_locked, true);
  // 课程 PATCH 也不允许改 unlocked。
  const patchUnlockResponse = await fetch(`${base}/api/admin/lessons/7`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ unlocked: true }),
  });
  assert.equal(patchUnlockResponse.status, 400);
  // scope=learning 才解除学习锁。
  const unlockLearningResponse = await fetch(`${base}/api/admin/lessons/7/unlock`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ scope: 'learning' }),
  });
  assert.equal(unlockLearningResponse.status, 200);
  const unlockLearningData = await unlockLearningResponse.json();
  assert.equal(unlockLearningData.learning_locked, false);
  const afterUnlockBootstrap = await api('/api/bootstrap');
  assert.equal(afterUnlockBootstrap.data.lessons.find((lesson) => lesson.id === 7).learning_locked, false);
  assert.ok(afterUnlockBootstrap.data.new_lessons.includes(7));

  const qualityResponse = await fetch(`${base}/api/admin/activity/quality`, { headers: { Cookie: cookie } });
  assert.equal(qualityResponse.status, 200);
  const quality = (await qualityResponse.json()).quality;
  assert.equal(quality.targets.min_words, 8);
  assert.equal(quality.targets.similarity_threshold, 0.75);
  assert.ok(Array.isArray(quality.recent_items));
  assert.equal(quality.buffer.target, 10);
  assert.equal(quality.buffer.low_water, 5);
  assert.equal(quality.buffer.max, 20);
  assert.ok(quality.generation);
  assert.ok(Array.isArray(quality.generation.recent_runs));
  assert.ok(quality.seed_coverage.seed_total >= 10);

  const statsAfterLock = await (await fetch(`${base}/api/admin/stats`, { headers: { Cookie: cookie } })).json();
  assert.ok(statsAfterLock.word_plan);
  assert.equal(statsAfterLock.word_plan.target.new_max, 4);
  assert.ok(statsAfterLock.activity_quality);
  assert.ok(statsAfterLock.content_gap);
});

test('调试端点默认只在调试模式开放，并返回状态', async () => {
  const status = await api('/api/debug/status');
  assert.equal(status.data.enabled, true);
  assert.equal(status.data.verbose, false);
  assert.ok(status.data.log_file);
  const stream = await fetch(`${base}/api/debug/logs/stream`, { headers: { Accept: 'text/event-stream' } });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') || '', /text\/event-stream/);
  const reader = stream.body.getReader();
  const first = await reader.read();
  assert.ok(first.value.length > 0);
  await reader.cancel();
  const clean = await api('/api/debug/logs/clean', { method: 'POST', body: {} });
  assert.equal(clean.data.ok, true);
});
