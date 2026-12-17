import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, setSetting } from '../server/db.mjs';
import { createLLM } from '../server/llm.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-llm-'));
const db = openDatabase(path.join(tmpDir, 'llm.db'));

function logger() {
  const entries = [];
  return {
    entries,
    debug: (...args) => entries.push(['DEBUG', ...args]),
    info: (...args) => entries.push(['INFO', ...args]),
    warn: (...args) => entries.push(['WARN', ...args]),
    error: (...args) => entries.push(['ERROR', ...args]),
  };
}

const okLocal = { ok: true, target_used: true, unknown: [], reasons: [] };
const badLocal = { ok: false, target_used: true, unknown: [], reasons: ['too_short'] };

test('无 key 时不可用，调用方可以降级', () => {
  const llm = createLLM({ db, logger: logger(), env: { LLM_DISABLED: '1' } });
  assert.equal(llm.available(), false);
  assert.equal(llm.mode(), 'off');
});

test('API Key 动态生效：设置页保存后无需重启', () => {
  let key = null;
  const llm = createLLM({
    db, logger: logger(), env: {},
    resolveKey: () => key,
  });
  assert.equal(llm.available(), false);
  assert.equal(llm.mode(), 'off');
  key = 'sk-dynamic-123456';
  assert.equal(llm.available(), true);
  assert.equal(llm.mode(), 'live');
  key = null;
  assert.equal(llm.available(), false);
  assert.equal(llm.mode(), 'off');
});

test('LLM_MOCK=1：模拟评分，边界与本地校验一致', async () => {
  const llm = createLLM({ db, logger: logger(), env: { LLM_MOCK: '1' } });
  assert.equal(llm.available(), true);
  assert.equal(llm.mode(), 'mock');
  const good = await llm.gradeFreeWrite({
    text: 'Je vais au parc avec mon voisin.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(good.mock, true);
  assert.equal(good.data.pass, true);
  assert.ok(good.data.score >= 80);
  assert.doesNotMatch(good.data.feedback_zh, /超纲/);
  assert.deepEqual(good.data.out_of_scope, []);

  const bad = await llm.gradeFreeWrite({
    text: 'Je vais au bidule.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: badLocal,
  });
  assert.equal(bad.data.pass, false);
  assert.match(bad.data.feedback_zh, /提交检查/);
});

test('真实模式：JSON 校验、缓存、重试', async () => {
  let calls = 0;
  const responses = [
    { choices: [{ message: { content: '这不是 JSON' }, finish_reason: 'stop' }], usage: { total_tokens: 10 } },
    {
      choices: [{
        message: {
          content: JSON.stringify({
            score: 88, pass: true,
            dimensions: { task: 28, grammar: 26, semantics: 18, naturalness: 16 },
            used_target: true, out_of_scope: [], errors: [], corrected: '', feedback_zh: '很好。',
          }),
        },
        finish_reason: 'stop',
      }],
      usage: { total_tokens: 20 },
    },
  ];
  const fetchImpl = async (url, options) => {
    calls += 1;
    assert.match(options.headers.Authorization, /^Bearer test-key$/);
    const body = responses[Math.min(calls - 1, responses.length - 1)];
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => '',
    };
  };
  const log = logger();
  const llm = createLLM({
    db, logger: log, fetchImpl,
    env: { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1', LLM_MODEL: 'test-model' },
  });
  assert.equal(llm.mode(), 'live');
  const result = await llm.gradeFreeWrite({
    text: 'Je vais au parc.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(result.data.score, 88);
  assert.equal(result.data.pass, true);
  assert.ok(calls >= 2, '第一次 JSON 解析失败后应重试');

  const cached = await llm.gradeFreeWrite({
    text: 'Je vais au parc.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(cached.cached, true);
  assert.equal(calls, 2, '缓存命中不应再请求');

  const logText = JSON.stringify(log.entries);
  assert.ok(!logText.includes('test-key'), '日志中不能出现 API key');
  assert.ok(logText.includes('prompt_version'), '日志应包含提示词版本');
});

test('本地结构性校验不通过时，LLM 判 pass 也不通过', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            score: 95, pass: true,
            dimensions: { task: 30, grammar: 28, semantics: 18, naturalness: 19 },
            used_target: true, errors: [], corrected: '', feedback_zh: '很好。',
          }),
        },
      }],
      usage: { total_tokens: 30 },
    }),
    text: async () => '',
  });
  const llm = createLLM({
    db, logger: logger(), fetchImpl,
    env: { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1' },
  });
  const result = await llm.gradeFreeWrite({
    text: 'Parc.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: badLocal,
  });
  assert.equal(result.data.pass, false);
  assert.ok(result.data.score <= 79);
});

test('LLM 认为没有使用目标词时，整体不通过（不限定词形）', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            score: 92, pass: true,
            dimensions: { task: 30, grammar: 28, semantics: 18, naturalness: 16 },
            used_target: false, errors: [], corrected: '', feedback_zh: '句子不错，但没看到目标词。',
          }),
        },
      }],
      usage: { total_tokens: 30 },
    }),
    text: async () => '',
  });
  const llm = createLLM({
    db, logger: logger(), fetchImpl,
    env: { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1' },
  });
  const result = await llm.gradeFreeWrite({
    text: 'Je vais au cinéma avec mon voisin.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: { ok: true, target_used: false, unknown: [], reasons: [] },
  });
  assert.equal(result.data.pass, false);
  assert.ok(result.data.score <= 79);
  assert.match(result.data.feedback_zh, /目标词/);
});

test('自由造句提示词：词形不限、不判断超纲', async () => {
  let requestBody = null;
  const fetchImpl = async (url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              score: 90, pass: true,
              dimensions: { task: 30, grammar: 27, semantics: 17, naturalness: 16 },
              used_target: true, errors: [], corrected: '', feedback_zh: '很好。',
            }),
          },
        }],
        usage: { total_tokens: 25 },
      }),
      text: async () => '',
    };
  };
  const llm = createLLM({
    db, logger: logger(), fetchImpl,
    env: { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1' },
  });
  const result = await llm.gradeFreeWrite({
    text: 'Je vais au parc avec mon voisin.',
    entry: { lemma: 'parc', sense_zh: '公园', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(result.data.pass, true);
  const system = requestBody.messages[0].content;
  assert.match(system, /任意词形/);
  assert.match(system, /不要判断“超纲”/);
  assert.doesNotMatch(system, /允许的词汇范围|无超纲词才算/);
  const user = requestBody.messages[1].content;
  assert.match(user, /词形不限/);
  assert.match(user, /其他词也不限/);
});

test('错误解释有预置降级文本', () => {
  const llm = createLLM({ db, logger: logger(), env: { LLM_DISABLED: '1' } });
  assert.match(llm.presetExplanation('缩合'), /du/);
  assert.match(llm.presetExplanation('省音'), /d’/);
  assert.match(llm.presetExplanation('重音'), /à/);
});

test('P4：超时按任务类拆分（interactive/enrich/batch），支持环境变量覆盖', () => {
  const base = createLLM({ db, logger: logger(), env: {} });
  assert.equal(base.limits.timeoutProfiles.interactive, 18000);
  assert.equal(base.limits.timeoutProfiles.enrich, 30000);
  assert.equal(base.limits.timeoutProfiles.batch, 90000);
  const custom = createLLM({
    db, logger: logger(),
    env: { LLM_TIMEOUT_INTERACTIVE_MS: '12000', LLM_TIMEOUT_ENRICH_MS: '45000', LLM_TIMEOUT_BATCH_MS: '120000' },
  });
  assert.equal(custom.limits.timeoutProfiles.interactive, 12000);
  assert.equal(custom.limits.timeoutProfiles.enrich, 45000);
  assert.equal(custom.limits.timeoutProfiles.batch, 120000);
});

test('默认切换为 Google Gemini 4 Hydrogen (gemini-4-hydrogen) 并支持 GEMINI_API_KEY 与 reasoning_effort=low 控制', async () => {
  let capturedUrl = null;
  let capturedBody = null;
  const fetchImpl = async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              score: 90, pass: true,
              dimensions: { task: 28, grammar: 27, semantics: 18, naturalness: 17 },
              used_target: true, out_of_scope: [], errors: [], corrected: '', feedback_zh: '不错。',
            }),
          },
          finish_reason: 'stop',
        }],
        usage: { total_tokens: 22 },
      }),
      text: async () => '',
    };
  };
  const llm = createLLM({
    db, logger: logger(), fetchImpl,
    env: { GEMINI_API_KEY: 'AIza-mock-gemini-key' },
  });
  assert.equal(llm.model, 'gemini-4-hydrogen');
  assert.equal(llm.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(llm.mode(), 'live');
  await llm.gradeFreeWrite({
    text: 'Je vais au cinéma demain.',
    entry: { lemma: 'cinéma', sense_zh: '电影院', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(capturedBody.model, 'gemini-4-hydrogen');
  assert.equal('temperature' in capturedBody, false, 'Gemini 4 不得携带自定义 temperature 参数以免触发 HTTP 400');
  assert.equal(capturedBody.reasoning_effort, 'low');
  assert.ok(capturedBody.max_tokens >= 1600, 'Gemini 4 需保留足够输出 token 防止思考阶段截断 JSON');
});

test('仅配置 DEEPSEEK_API_KEY 时可切换至 deepseek-chat 端点且不携带 reasoning_effort', async () => {
  let capturedUrl = null;
  let capturedBody = null;
  let capturedAuth = null;
  const fetchImpl = async (url, options) => {
    capturedUrl = url;
    capturedAuth = options.headers.Authorization;
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              score: 88, pass: true,
              dimensions: { task: 27, grammar: 26, semantics: 18, naturalness: 17 },
              used_target: true, out_of_scope: [], errors: [], corrected: '', feedback_zh: '回答准确。',
            }),
          },
          finish_reason: 'stop',
        }],
        usage: { total_tokens: 19 },
      }),
      text: async () => '',
    };
  };
  const llm = createLLM({
    db, logger: logger(), fetchImpl,
    env: { DEEPSEEK_API_KEY: 'sk-ds-only-test-key' },
  });
  assert.equal(llm.available(), true);
  assert.equal(llm.available('gemini'), false);
  assert.equal(llm.available('deepseek'), true);
  assert.equal(llm.visionAvailable(), false);
  assert.equal(llm.activeProvider(), 'deepseek');
  assert.equal(llm.model, 'deepseek-chat');

  await llm.gradeFreeWrite({
    text: 'Je vais au cinéma demain.',
    entry: { lemma: 'cinéma', sense_zh: '电影院', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(capturedUrl, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(capturedAuth, 'Bearer sk-ds-only-test-key');
  assert.equal(capturedBody.model, 'deepseek-chat');
  assert.equal(capturedBody.temperature, 0.2);
  assert.equal('reasoning_effort' in capturedBody, false);
});

test('双 Key 同时配置时支持 llm_provider 优先级切换，并在主通道失败时自动容灾切到备用通道', async () => {
  const localDb = openDatabase(path.join(tmpDir, 'llm-dual-failover.db'));
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, model: body.model });
    // 让 deepseek 请求失败，验证能自动切回 gemini
    if (url.includes('deepseek.com')) {
      return {
        ok: false,
        status: 503,
        text: async () => 'service unavailable',
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              score: 92, pass: true,
              dimensions: { task: 28, grammar: 28, semantics: 18, naturalness: 18 },
              used_target: true, out_of_scope: [], errors: [], corrected: '', feedback_zh: '切换备用通道成功。',
            }),
          },
          finish_reason: 'stop',
        }],
        usage: { total_tokens: 25 },
      }),
      text: async () => '',
    };
  };

  const llm = createLLM({
    db: localDb, logger: logger(), fetchImpl,
    resolveProviderKey: (p) => (p === 'gemini' ? 'AIza-dual-g' : p === 'deepseek' ? 'sk-dual-ds' : null),
  });

  // 默认 auto -> 优先 Gemini
  assert.equal(llm.activeProvider(), 'gemini');
  setSetting(localDb, 'llm_provider', 'deepseek');
  assert.equal(llm.activeProvider(), 'deepseek');
  assert.equal(llm.model, 'deepseek-chat');

  const res = await llm.gradeFreeWrite({
    text: 'Je vais au cinéma demain.',
    entry: { lemma: 'cinéma', sense_zh: '电影院', pos_label: '名词' },
    localCheck: okLocal,
  });
  assert.equal(res.available, true);
  assert.equal(res.data.score, 92);
  assert.ok(calls.length >= 2);
  assert.ok(calls[0].url.includes('deepseek.com'));
  assert.ok(calls.at(-1).url.includes('generativelanguage.googleapis.com'));
  assert.equal(calls.filter((c) => c.url.includes('generativelanguage.googleapis.com')).length, 1);
});

test('仅配置 DeepSeek 时听写手写照片批改应直接拒绝并提示需要 Gemini，而打字提交走 DeepSeek', async () => {
  const localDb = openDatabase(path.join(tmpDir, 'llm-vision-gate.db'));
  let calledUrl = null;
  const fetchImpl = async (url) => {
    calledUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              recognized_text: 'Bonjour.',
              score: 95,
              breakdown: { spelling: 40, accents: 20, grammar: 20, punctuation: 15 },
              sentences: [{ index: 1, expected: 'Bonjour.', actual: 'Bonjour.', correct: true, issues: [] }],
              overall_feedback_zh: '拼写基本正确。',
            }),
          },
          finish_reason: 'stop',
        }],
        usage: { total_tokens: 30 },
      }),
      text: async () => '',
    };
  };

  const llm = createLLM({
    db: localDb, logger: logger(), fetchImpl,
    resolveProviderKey: (p) => (p === 'deepseek' ? 'sk-only-ds' : null),
  });

  const photoRes = await llm.gradeDicteeSubmission({
    passageFr: 'Bonjour.',
    sentences: ['Bonjour.'],
    submissionType: 'photo',
    images: ['data:image/png;base64,iVBORw0KGgo='],
  });
  assert.equal(photoRes.available, false);
  assert.equal(photoRes.reason, 'gemini_key_required_for_photo');
  assert.equal(calledUrl, null);

  const typed = await llm.gradeDicteeSubmission({
    passageFr: 'Bonjour.',
    sentences: ['Bonjour.'],
    submissionType: 'text',
    typedText: 'Bonjour.',
  });
  assert.equal(typed.available, true);
  assert.equal(typed.provider, 'deepseek');
  assert.equal(typed.data.score, 95);
  assert.equal(calledUrl, 'https://api.deepseek.com/v1/chat/completions');
});

test('testConnection 在收到 Google 400 数组 JSON 时解析 error_detail、脱敏密钥并给出中文诊断提示', async () => {
  const localDb = openDatabase(path.join(tmpDir, 'llm-err-detail.db'));
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    headers: { get: () => null },
    text: async () => JSON.stringify([{
      error: {
        code: 400,
        message: 'Please pass a valid API key (received AIzaSyDummySecret1234567890)',
        status: 'INVALID_ARGUMENT',
      },
    }]),
  });

  const llm = createLLM({
    db: localDb,
    logger: logger(),
    fetchImpl,
    resolveProviderKey: (p) => (p === 'gemini' ? 'AIza-dummy-invalid' : null),
  });

  const res = await llm.testConnection({ provider: 'gemini' });
  assert.equal(res.ok, false);
  assert.equal(res.error_type, 'llm_http_400');
  assert.ok(res.error_detail.includes('Please pass a valid API key'));
  assert.equal(res.error_detail.includes('AIzaSyDummySecret1234567890'), false, '返回给前端的 error_detail 必须脱敏密钥');
  assert.ok(res.error_detail.includes('[REDACTED]'));
  assert.ok(res.hint.includes('API Key 无效'));
});

test('safeJsonParse 容错提取前缀解释+代码围栏+尾部逗号+字符串未转义换行', async () => {
  const localDb = openDatabase(path.join(tmpDir, 'llm-json-repair.db'));
  let calls = 0;
  const wrappedPayload = [
    'Voici l’analyse demandée :',
    '```json',
    '{',
    '  "summary_zh": "第一行介绍',
    '第二行补充",',
    '  "sentences": [',
    '    {',
    '      "index": 1,',
    '      "zh": "你好。",',
    '      "vocab": [],',
    '      "grammar_points": [],',
    '    },',
    '  ],',
    '}',
    '```',
    'Esperant que cela vous aide.',
  ].join('\n');

  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: wrappedPayload }, finish_reason: 'stop' }],
        usage: { total_tokens: 40 },
      }),
      text: async () => '',
    };
  };

  const llm = createLLM({
    db: localDb,
    logger: logger(),
    fetchImpl,
    env: { GEMINI_API_KEY: 'AIza-mock-gemini' },
  });

  const res = await llm.analyzeArticleChunk({
    title: 'Test',
    chunkSentences: [{ index: 1, fr: 'Bonjour.' }],
  });
  assert.equal(calls, 1, '带围栏、尾逗号与换行的 JSON 应一次解析成功，无需重试');
  assert.equal(res.data.sentences[0].zh, '你好。');
  assert.ok(res.data.summary_zh.includes('第二行补充'));
});

test('finish_reason=length 截断时自动扩容 max_tokens 并抛出 llm_output_truncated，DeepSeek 上限钳位 8192', async () => {
  const localDb = openDatabase(path.join(tmpDir, 'llm-trunc.db'));
  const observedMaxTokens = [];
  const fetchGeminiTrunc = async (_url, opts) => {
    observedMaxTokens.push(JSON.parse(opts.body).max_tokens);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '{"summary_zh":"x","sentences":[{"index":1,' }, finish_reason: 'length' }],
        usage: { total_tokens: 50 },
      }),
      text: async () => '',
    };
  };

  const geminiLlm = createLLM({
    db: localDb,
    logger: logger(),
    fetchImpl: fetchGeminiTrunc,
    env: { GEMINI_API_KEY: 'AIza-mock-gemini' },
  });

  await assert.rejects(
    () => geminiLlm.analyzeArticleChunk({
      title: 'Long',
      chunkSentences: [{ index: 1, fr: 'Bonjour.' }],
    }),
    (err) => err.message === 'llm_output_truncated' && String(err.detail || '').includes('finish_reason=length'),
  );
  assert.equal(observedMaxTokens.length, 2);
  assert.equal(observedMaxTokens[0], 12000);
  assert.equal(observedMaxTokens[1], 16384, 'length 截断重试时应自动放大 max_tokens');

  let deepseekMaxTokens = 0;
  const fetchDeepseekOk = async (_url, opts) => {
    deepseekMaxTokens = JSON.parse(opts.body).max_tokens;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '{"summary_zh":"ok","sentences":[{"index":1,"zh":"你好。"}]}' }, finish_reason: 'stop' }],
        usage: { total_tokens: 20 },
      }),
      text: async () => '',
    };
  };

  const dsLlm = createLLM({
    db: localDb,
    logger: logger(),
    fetchImpl: fetchDeepseekOk,
    resolveProviderKey: (p) => (p === 'deepseek' ? 'sk-ds-key' : null),
  });
  await dsLlm.analyzeArticleChunk({
    title: 'DS',
    chunkSentences: [{ index: 1, fr: 'Bonjour.' }],
  });
  assert.equal(deepseekMaxTokens, 8192, 'DeepSeek 端点的 max_tokens 不得超过 8192 上限');
});
