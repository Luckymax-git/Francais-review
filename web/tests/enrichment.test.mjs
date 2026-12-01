import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { createLLM } from '../server/llm.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-enrich-'));
const db = openDatabase(path.join(tmpDir, 'enrich.db'));

const WORDS = [{
  word_id: 'w-test-1', lemma: 'tableau', pos_raw: 'n.', pos_label: '名词',
  sense_zh: '画；板', gender: null, feminine_form: null, plural_form: 'tableaux',
  h_aspire: false, article_mode: null, entry_type: 'word', missing_fields: ['gender'],
}];

const VALID = {
  words: [{
    word_id: 'w-test-1',
    fields: { gender: { value: 'm', confidence: 0.9, reason: 'tableau 是阳性', status: 'suggested' } },
  }],
};

function logger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function response({ status = 200, content = '', headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    json: async () => ({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { total_tokens: 12 },
    }),
    text: async () => (typeof content === 'string' ? content : ''),
  };
}

function realLLM(fetchImpl, extraEnv = {}) {
  db.exec('DELETE FROM llm_cache');
  return createLLM({
    db,
    logger: logger(),
    fetchImpl,
    env: {
      LLM_API_KEY: 'test-key',
      LLM_BASE_URL: 'http://example.invalid/v1',
      LLM_MODEL: 'test-model',
      LLM_ENRICH_RETRY_DELAYS: '0,0,0',
      ...extraEnv,
    },
  });
}

test('x-v6 补全：LLM mock 返回可审核建议', async () => {
  const llm = createLLM({ db, logger: logger(), env: { LLM_MOCK: '1' } });
  assert.equal(llm.available(), true);
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(result.available, true);
  assert.equal(result.mock, true);
  assert.equal(result.data[0].word_id, 'w-test-1');
  assert.equal(result.data[0].fields.gender.value, 'm');
  assert.equal(result.data[0].fields.gender.status, 'suggested');
  assert.equal(result.data[0].fields.gender.confidence > 0, true);
});

test('x-v6 补全：5xx 自动重试后成功，不标失败', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    if (calls === 1) return response({ status: 500, content: 'server error' });
    return response({ content: JSON.stringify(VALID) });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 2);
  assert.equal(result.available, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.error, undefined);
  assert.equal(result.data[0].fields.gender.value, 'm');
});

test('x-v6 补全：超时自动重试后成功', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return response({ content: JSON.stringify(VALID) });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.error, undefined);
});

test('x-v6 补全：非法 JSON / schema 不匹配会自动重试，最多 4 次尝试', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    if (calls === 1) return response({ content: '不是 JSON' });
    if (calls === 2) return response({ content: '{"words":[{"fields":{}}]}' });
    return response({ content: JSON.stringify(VALID) });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 3);
  assert.equal(result.attempts, 3);
  assert.equal(result.data[0].fields.gender.value, 'm');
});

test('x-v6 补全：4 次尝试都失败后返回 retryable 失败', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    return response({ status: 500, content: 'still failing' });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 4, '首次 + 3 次重试');
  assert.equal(result.available, true);
  assert.equal(result.error, 'llm_http_500');
  assert.equal(result.attempts, 4);
  assert.equal(result.retryable, true);
});

test('x-v6 补全：401 不重试，直接返回权限错误', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    return response({ status: 401, content: 'unauthorized' });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 1, '401 不应重试');
  assert.equal(result.error, 'llm_http_401');
  assert.equal(result.attempts, 1);
  assert.equal(result.retryable, false);
});

test('x-v6 补全：400 不重试', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    return response({ status: 400, content: 'bad request' });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 1);
  assert.equal(result.error, 'llm_http_400');
  assert.equal(result.retryable, false);
});

test('x-v6 补全：429 遵守 Retry-After 后重试成功', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    if (calls === 1) return response({ status: 429, content: 'rate limit', headers: { 'Retry-After': '0' } });
    return response({ content: JSON.stringify(VALID) });
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.error, undefined);
});

test('x-v6 补全：无 Key 时不重试，返回未配置', async () => {
  let calls = 0;
  const llm = createLLM({
    db, logger: logger(),
    fetchImpl: async () => { calls += 1; return response({ content: JSON.stringify(VALID) }); },
    env: { LLM_ENRICH_RETRY_DELAYS: '0,0,0' },
  });
  const result = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 0);
  assert.equal(result.available, false);
  assert.equal(result.error, 'llm_not_configured');
});

test('x-v6 补全：相同词条命中缓存，不重复请求', async () => {
  let calls = 0;
  const llm = realLLM(async () => {
    calls += 1;
    return response({ content: JSON.stringify(VALID) });
  });
  const first = await llm.enrichWords({ words: WORDS });
  const second = await llm.enrichWords({ words: WORDS });
  assert.equal(calls, 1);
  assert.equal(first.error, undefined);
  assert.equal(second.cached, true);
});
