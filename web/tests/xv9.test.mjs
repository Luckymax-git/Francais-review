import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent, initializeXV1 } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createActivityRegistry } from '../server/activities.mjs';
import { createLLM } from '../server/llm.mjs';
import { seededShuffle, stableSeed } from '../server/activities.mjs';
import { createServices } from '../server/services.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const VALID_ITEMS = [
  {
    sentence: 'Je vais ___ parc avec mes amis parce que nous aimons la musique.',
    answer: 'au', zh: '我和朋友去公园，因为我们喜欢音乐。', target: 'parc',
    frame_signature: 'vais|au|parc',
  },
  {
    sentence: 'Nous parlons ___ la musique française avec les étudiants dans la classe.',
    answer: 'de', zh: '我们在教室里和学生们谈论法国音乐。', target: 'musique',
    frame_signature: 'parlons|de|musique',
  },
  {
    sentence: 'Elle cherche un cadeau ___ sa voisine parce qu elle aime beaucoup la musique.',
    answer: 'avec', zh: '她和女邻居一起找礼物，因为她很喜欢音乐。', target: 'voisine',
    frame_signature: 'cherche|avec|cadeau',
  },
  {
    sentence: 'Vous parlez ___ les étudiants mais vous voulez apprendre le chinois.',
    answer: 'avec', zh: '你们和学生们交谈，但你们想学中文。', target: 'étudiants',
    frame_signature: 'parlez|avec|étudiants',
  },
  {
    sentence: 'Je ne comprends pas ce voyage parce que je ne parle pas ___ la culture espagnole.',
    answer: 'de', zh: '我不理解这次旅行，因为我不谈论西班牙文化。', target: 'voyage',
    frame_signature: 'comprends|de|voyage',
  },
  {
    sentence: 'Nous cherchons un cadeau pour notre ami ___ la classe de français.',
    answer: 'dans', zh: '我们在法语教室里为朋友找礼物。', target: 'classe',
    frame_signature: 'cherchons|dans|cadeau',
  },
];

function makeEnv({ llmFactory = null, markSeedsSeen = false, prefix = 'xv9' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const knownIds = new Set(
    db.prepare('SELECT word_id FROM user_word_state WHERE introduced_at IS NOT NULL').all().map((row) => row.word_id),
  );
  if (markSeedsSeen) {
    const insertSeen = db.prepare('INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at) VALUES (?, ?, ?)');
    for (const row of db.prepare("SELECT hash FROM activity_items WHERE source = 'seed'").all()) {
      insertSeen.run('local', row.hash, new Date().toISOString());
    }
  }
  const fake = llmFactory ? llmFactory(db) : null;
  const llm = fake || createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const registry = createActivityRegistry({ db, content, logger, llm });
  return {
    tmpDir, db, content, knownIds, registry, llm,
    lexicon: content.buildLexicon({ knownWordIds: knownIds }),
    close() {
      registry.dispose();
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

function makeFakeLLM(handler) {
  return () => {
    const calls = [];
    return {
      calls,
      available: () => true,
      mode: () => 'live',
      async generatePrepositions(args) {
        calls.push(args);
        return handler(args, calls.length - 1);
      },
      async explainPreposition() { return { text: '', source: 'preset' }; },
    };
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(30);
  }
  return predicate();
}

function generatedRows(env) {
  return env.db.prepare("SELECT * FROM activity_items WHERE source = 'llm' AND validation_status = 'validated'").all();
}

test('x-v9 缓冲参数：目标 10、低水位 5、每次 10、上限 20，种子覆盖启用介词', () => {
  const env = makeEnv({ prefix: 'buffer' });
  try {
    const row = env.db.prepare("SELECT * FROM activity_buffer WHERE activity_id = 'prepositions'").get();
    assert.equal(row.target, 10);
    assert.equal(row.low_water, 5);
    assert.equal(row.batch_size, 10);
    assert.equal(row.max, 20);
    const buffer = env.registry.buffer(env.lexicon);
    assert.equal(buffer.target, 10);
    assert.equal(buffer.low_water, 5);
    assert.equal(buffer.batch_size, 10);
    assert.equal(buffer.max, 20);
    assert.ok(buffer.seed_available >= 1);
    assert.ok(buffer.seed_coverage.seed_total >= 10);
    assert.equal(buffer.seed_coverage.ok, true, JSON.stringify(buffer.seed_coverage));
    assert.deepEqual(buffer.seed_coverage.gaps, []);
  } finally {
    env.close();
  }
});

test('x-v9 未配置 Key：种子题立即出题、不进入自动重试、耗尽后明确提示', async () => {
  const env = makeEnv({
    prefix: 'nokey',
    llmFactory: (db) => createLLM({ db, logger, env: { LLM_DISABLED: '1' } }),
  });
  try {
    const pool = await env.registry.pool({ knownIds: env.knownIds, requestId: 'nokey-pool' });
    assert.equal(pool.pool.generation_status, 'no_api_key');
    assert.equal(pool.pool.blocked_reason, 'no_api_key');
    assert.ok(pool.pool.ready_count > 0, '种子题应使活动立即可用');
    const served = await env.registry.next({ knownIds: env.knownIds, requestId: 'nokey-next' });
    assert.equal(served.status, 'ready');
    assert.equal(served.item.source, 'seed');
    assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM activity_generation_runs').get().n, 0, '无 Key 不得创建生成批次');
    const buffer = env.registry.buffer(env.lexicon);
    assert.equal(buffer.generation_status, 'no_api_key');
    // 把种子全部标记已出，之后应直接提示配置，而不是自动重试。
    const insertSeen = env.db.prepare('INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at) VALUES (?, ?, ?)');
    for (const row of env.db.prepare("SELECT hash FROM activity_items WHERE source = 'seed'").all()) {
      insertSeen.run('local', row.hash, new Date().toISOString());
    }
    const empty = await env.registry.next({ knownIds: env.knownIds, requestId: 'nokey-empty' });
    assert.equal(empty.status, 'empty');
    assert.equal(empty.reason, 'no_api_key');
    assert.match(empty.message, /未配置 API Key/);
  } finally {
    env.close();
  }
});

test('P5 确定性候选：同 seed 同洗牌结果；重试复用同一候选集', async () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `w-${String(i).padStart(3, '0')}` }));
  const a = seededShuffle(items, stableSeed('2026-11-16', '0', 'de', '10'));
  const b = seededShuffle(items, stableSeed('2026-11-16', '0', 'de', '10'));
  assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id), '同 seed 必须同结果');
  const c = seededShuffle(items, stableSeed('2026-11-16', '1', 'de', '10'));
  assert.notDeepEqual(a.map((x) => x.id), c.map((x) => x.id), '不同 seed 应不同顺序');
  assert.equal(new Set(a.map((x) => x.id)).size, 30, '洗牌不丢元素');
});

test('x-v9 生成：一次 10 题、部分成功逐步入库、只补剩余题位并记录运行指标', async () => {
  const fakeFactory = makeFakeLLM((args, index) => {
    if (index === 0) {
      return {
        items: VALID_ITEMS.slice(0, 3), promptTokens: 120, completionTokens: 70,
        latency: 900, ttfb: 220, attempts: 1, promptChars: 1500,
      };
    }
    return {
      items: VALID_ITEMS.slice(3, 5), promptTokens: 80, completionTokens: 40,
      latency: 700, ttfb: 180, attempts: 1, promptChars: 1400,
    };
  });
  const env = makeEnv({ llmFactory: fakeFactory, markSeedsSeen: true, prefix: 'partial' });
  try {
    const fake = env.llm;
    await env.registry.pool({ knownIds: env.knownIds, requestId: 'partial' });
    assert.equal(await waitFor(() => generatedRows(env).length >= 3), true, '应有部分题目入库');
    assert.equal(fake.calls[0].count, 10, '第一次应请求 10 题');
    assert.ok(fake.calls[1] && fake.calls[1].count > 0 && fake.calls[1].count < 10, '第二批只补失败题位');
    // P5：同一批次的多次尝试复用同一确定性候选集（缓存键得以命中）。
    const lemmas0 = fake.calls[0].context.candidates.map((c) => c.lemma);
    const lemmas1 = fake.calls[1].context.candidates.map((c) => c.lemma);
    assert.deepEqual(lemmas1, lemmas0, '重试不得更换候选集');
    assert.ok(fake.calls[0].context.candidates.length >= 30, '候选子集至少 30 个');
    assert.ok(fake.calls[0].context.candidates.length <= 50, '候选子集不超过 50 个');
    assert.ok(Array.isArray(fake.calls[0].context.recentFrames));
    assert.ok(fake.calls[0].context.recentSentences.length <= 3);
    const run = env.db.prepare('SELECT * FROM activity_generation_runs ORDER BY id DESC LIMIT 1').get();
    assert.ok(run, '应记录生成运行');
    assert.ok(['ok', 'partial'].includes(run.status));
    assert.ok(run.inserted >= 3);
    assert.ok(run.prompt_tokens > 0);
    assert.ok(run.latency_ms >= 0);
    const buffer = env.registry.buffer(env.lexicon);
    assert.ok(buffer.count >= 3);
    assert.ok(buffer.count <= 20, '缓冲不得超过上限');

    // 缓冲 ≥ 低水位时不应主动补题。
    if (buffer.count >= 5) {
      const callsBefore = fake.calls.length;
      await sleep(200);
      assert.equal(fake.calls.length, callsBefore, '缓冲 ≥5 时不重复补题');
    }
    // 取题后低于低水位应触发补题（不超过 1 个在飞批次）。
    while (env.registry.buffer(env.lexicon).count >= 5) {
      await env.registry.next({ knownIds: env.knownIds, requestId: 'drain' });
    }
    const callsAtLow = fake.calls.length;
    assert.equal(await waitFor(() => fake.calls.length > callsAtLow, 3000), true, '低于低水位应自动补题');
  } finally {
    env.close();
  }
});

test('x-v9 401/403：停止自动重试，显示权限错误，不重复请求', async () => {
  const fakeFactory = makeFakeLLM(() => {
    throw Object.assign(new Error('llm_http_401'), { status: 401, retryable: false });
  });
  const env = makeEnv({ llmFactory: fakeFactory, markSeedsSeen: true, prefix: 'auth' });
  try {
    const fake = env.llm;
    await env.registry.pool({ knownIds: env.knownIds, requestId: 'auth' });
    assert.equal(await waitFor(() => env.registry.buffer(env.lexicon).generation_status === 'auth_error'), true);
    assert.equal(fake.calls.length, 1, '401 不应继续重试');
    const run = env.db.prepare('SELECT * FROM activity_generation_runs ORDER BY id DESC LIMIT 1').get();
    assert.equal(run.status, 'auth_error');
    const empty = await env.registry.next({ knownIds: env.knownIds, requestId: 'auth-empty' });
    assert.equal(empty.status, 'empty');
    assert.equal(empty.reason, 'auth_error');
    assert.match(empty.message, /API Key 无效或无权限/);
    await sleep(300);
    assert.equal(fake.calls.length, 1, '权限错误不得自动重试');
    env.registry.resetGenerationBlock();
    assert.equal(env.registry.buffer(env.lexicon).generation_status, 'idle');
  } finally {
    env.close();
  }
});

test('x-v9 提示词瘦身：仅候选子集、5 个字段、10 题请求、缓存生效', async () => {
  let requestBody = null;
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls += 1;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              items: [{
                sentence: VALID_ITEMS[0].sentence, answer: 'au', zh: VALID_ITEMS[0].zh,
                target: 'parc', frame_signature: 'vais|au|parc',
              }],
            }),
          },
        }],
        usage: { total_tokens: 180, prompt_tokens: 120, completion_tokens: 60 },
      }),
      text: async () => '',
    };
  };
  const llm = createLLM({
    db: openDatabase(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xv9-prompt-')), 'llm.db')),
    logger,
    fetchImpl,
    env: { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1' },
  });
  const candidates = Array.from({ length: 40 }, (_, index) => ({
    lemma: `mot${index}`, pos: index % 2 ? 'noun' : 'verb', lesson: (index % 4) + 1,
  }));
  const args = {
    count: 10,
    answerSet: ['de', 'au', 'avec', 'dans', 'en'],
    targetPrepositions: ['de', 'de', 'au', 'au', 'avec', 'avec', 'dans', 'dans', 'en', 'en'],
    context: {
      candidates,
      grammarScope: ['present', 'articles', 'prepositions'],
      recentSentences: ['Je vais au parc.'],
      recentFrames: ['vais|à|parc'],
    },
    cacheScope: { candidate_ids: candidates.map((c) => c.lemma) },
    requestId: 'prompt',
  };
  const first = await llm.generatePrepositions(args);
  assert.equal(first.cached, false);
  assert.equal(first.items.length, 1);
  assert.ok(first.promptChars > 0);
  const system = requestBody.messages[0].content;
  const user = requestBody.messages[1].content;
  assert.match(system, /候选词/);
  assert.doesNotMatch(system, /完整已知词汇/);
  assert.match(system, /frame_signature/);
  assert.doesNotMatch(system, /"why_unique"\s*:/);
  assert.match(user, /候选实词/);
  assert.match(user, /mot0/);
  assert.ok(user.includes('mot39'));
  assert.ok(requestBody.max_tokens <= 2200);
  const second = await llm.generatePrepositions(args);
  assert.equal(second.cached, true);
  assert.equal(calls, 1, '相同提示词版本/候选子集应命中缓存');
});

test('x-v9 动词搜索：法语、中文、课次、组别与状态', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xv9-verbs-'));
  const db = openDatabase(path.join(tmpDir, 'a.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const services = createServices({
    db, content, logger,
    llm: createLLM({ db, logger, env: { LLM_MOCK: '1' } }),
  });
  try {
    const french = services.conjugationVerbs({ status: 'all', q: 'aller' });
    assert.ok(french.some((verb) => verb.id === 'aller'));
    assert.ok(french.every((verb) => ['learned', 'unlearned'].includes(verb.status)));
    assert.ok(french.some((verb) => verb.sense_zh), '搜索结果应包含中文释义');

    const chinese = services.conjugationVerbs({ status: 'all', q: '去' });
    assert.ok(chinese.some((verb) => verb.id === 'aller'));

    const lessonFive = services.conjugationVerbs({ status: 'all', q: '第 5 课' });
    assert.ok(lessonFive.length >= 1);
    assert.ok(lessonFive.every((verb) => Number(verb.lesson) === 5));

    const lessonNumber = services.conjugationVerbs({ status: 'all', q: '5' });
    assert.deepEqual(lessonNumber.map((verb) => verb.id).sort(), lessonFive.map((verb) => verb.id).sort());

    const groupTwo = services.conjugationVerbs({ status: 'all', q: '2e groupe' });
    assert.ok(groupTwo.length >= 1);
    assert.ok(groupTwo.every((verb) => Number(verb.verb_group) === 2));

    const empty = services.conjugationVerbs({ status: 'all', q: 'zzzz-没有这个动词' });
    assert.deepEqual(empty, []);
  } finally {
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('x-v9 前端契约：搜索框/防抖/缓冲文案/无 Key 配置入口', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const verbs = read('public/js/views/verbs.js');
  assert.match(verbs, /verb-search-row/);
  assert.match(verbs, /conjugation\.search/);
  assert.match(verbs, /searchTimer\s*=\s*setTimeout\([^]*?200\)/);
  assert.match(verbs, /没有找到匹配动词/);
  assert.match(verbs, /event\.key === 'Escape'/);
  assert.match(verbs, /performSearch/);
  const activities = read('public/js/views/activities.js');
  assert.match(activities, /补题失败，正在自动重试/);
  assert.match(activities, /去设置页配置/);
  assert.match(activities, /target_buffer \?\? 10/);
  const css = read('public/css/app.css');
  assert.match(css, /\.verb-search-row/);
  assert.match(css, /@media \(max-width: 560px\)[^]*?\.verb-search-row/);
});
