import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { openDatabase, initializeContent, initializeXV1, ensureWordOrder } from '../server/db.mjs';
import { createLogger } from '../server/logger.mjs';
import { createLLM } from '../server/llm.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createRouter } from '../server/api.mjs';
import { gradeMeasureWord } from '../server/grading.mjs';
import { MEASURE_WORDS, activityDef, createActivityRegistry } from '../server/activities.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(WEB_ROOT, 'data');

async function startTestServer({ llmEnv = {} } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-mw-test-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  initializeContent(db, content);
  ensureWordOrder(db);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const logger = createLogger({ debug: false });
  const secrets = createSecretStore({ db, dataDir: tmpDir, env: {} });
  const llm = createLLM({ db, logger, env: llmEnv, resolveKey: () => secrets.getApiKey() });
  const services = createServices({ content, db, logger, llm, secrets });
  const admin = createAdminService({ db, content, services, logger, llm });
  const router = createRouter({
    services, admin, content, db, logger, llm,
    config: { version: 'test', publicDir: path.join(WEB_ROOT, 'public'), debugEnv: false },
  });
  const server = http.createServer((req, res) => router.handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(urlPath, { method = 'GET', body, cookie = '' } = {}) {
    const headers = { 'X-Requested-With': 'francais-review' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json, setCookie: res.headers.get('set-cookie') || '' };
  }

  return {
    baseUrl, req, db, content, services,
    async close() {
      services.getActivities('prepositions').dispose();
      services.getActivities('measure-words').dispose();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('量词判分：纯量词、正确冠词+量词、性别错、重音错、零宽字符与空输入', () => {
  const bolItem = { sentence: "À midi au restaurant, je prends un ___ de riz.", answer: 'bol' };
  const boiteItem = { sentence: "J'ouvre une ___ de thon dans la cuisine.", answer: 'boîte' };

  assert.equal(gradeMeasureWord(bolItem, 'bol', { gender: 'm' }).correct, true);
  assert.equal(gradeMeasureWord(bolItem, 'un bol', { gender: 'm' }).correct, true);
  assert.equal(gradeMeasureWord(bolItem, 'bo\u00ADl', { gender: 'm' }).correct, true);
  assert.equal(gradeMeasureWord(boiteItem, 'boî\u200Bte', { gender: 'f' }).correct, true);
  assert.equal(gradeMeasureWord(boiteItem, 'une boîte', { gender: 'f' }).correct, true);

  const wrongGenderM = gradeMeasureWord(bolItem, 'une bol', { gender: 'm' });
  assert.equal(wrongGenderM.correct, false);
  assert.equal(wrongGenderM.error_type, '阴阳性');
  assert.match(wrongGenderM.message, /bol 是阳性，用 un/);

  const wrongGenderF = gradeMeasureWord(boiteItem, 'un boîte', { gender: 'f' });
  assert.equal(wrongGenderF.correct, false);
  assert.equal(wrongGenderF.error_type, '阴阳性');
  assert.match(wrongGenderF.message, /boîte 是阴性，用 une/);

  const wrongAccent = gradeMeasureWord(boiteItem, 'boite', { gender: 'f' });
  assert.equal(wrongAccent.correct, false);
  assert.equal(wrongAccent.error_type, '重音');

  const empty = gradeMeasureWord(bolItem, '   ', { gender: 'm' });
  assert.equal(empty.correct, false);
  assert.equal(empty.error_type, '语法');

  const semantic = gradeMeasureWord(bolItem, 'tasse', { gender: 'm' });
  assert.equal(semantic.correct, false);
  assert.equal(semantic.error_type, '语义');
});

test('量词种子题库：覆盖全部 13 个量词（含 part），默认权重和为 100，冠词性别一致', () => {
  assert.equal(MEASURE_WORDS.length, 13);
  assert.ok(MEASURE_WORDS.some((m) => m.key === 'part' && m.gender === 'f'));

  const def = activityDef('measure-words');
  const sum = def.defaults.reduce((acc, item) => acc + item.weight, 0);
  assert.equal(sum, 100);

  const seed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'measure_words_seed.json'), 'utf8'));
  assert.ok(seed.items.length >= 26);

  const genderByKey = new Map(MEASURE_WORDS.map((m) => [m.key, m.gender]));
  const countByKey = new Map();
  const seenIds = new Set();

  for (const item of seed.items) {
    assert.ok(!seenIds.has(item.id), `重复 id: ${item.id}`);
    seenIds.add(item.id);
    assert.equal((item.sentence.match(/___/g) || []).length, 1, `${item.id} 必须恰好一个空`);
    assert.ok(genderByKey.has(item.answer), `${item.id} 答案不在 13 个量词中: ${item.answer}`);
    const match = item.sentence.match(/\b(un|une)\s+___\s+(?:de\s+|d')/i);
    assert.ok(match, `${item.id} 句式须含 un/une ___ de/d': ${item.sentence}`);
    const expectedArt = genderByKey.get(item.answer) === 'f' ? 'une' : 'un';
    assert.equal(match[1].toLowerCase(), expectedArt, `${item.id} 冠词性别不匹配: ${item.sentence}`);
    assert.ok(item.zh && item.why_unique, `${item.id} 缺 zh 或 why_unique`);
    countByKey.set(item.answer, (countByKey.get(item.answer) || 0) + 1);
  }

  for (const m of MEASURE_WORDS) {
    assert.ok((countByKey.get(m.key) || 0) >= 2, `量词 ${m.key} 种子题不足 2 题`);
  }
});

test('多活动 API 与隔离：目录接口、量词无 Key 出题与判分、两活动隔离、管理端配置', async () => {
  const srv = await startTestServer();
  try {
    // 1. 目录接口返回两个活动及各自缓冲状态
    const listRes = await srv.req('/api/activities');
    assert.equal(listRes.status, 200);
    const ids = listRes.json.activities.map((a) => a.id);
    assert.deepEqual(ids, ['prepositions', 'measure-words']);
    const mwEntry = listRes.json.activities.find((a) => a.id === 'measure-words');
    assert.ok(mwEntry.buffer.ready_count >= 39);
    assert.ok(mwEntry.buffer.seed_available >= 39);

    // 2. 非法活动返回 404
    const badRes = await srv.req('/api/activities/unknown-act/pool');
    assert.equal(badRes.status, 404);

    // 3. 获取介词初始已出数，验证隔离
    const prepPoolBefore = await srv.req('/api/activities/prepositions/pool');
    assert.equal(prepPoolBefore.status, 200);
    const prepSeenBefore = prepPoolBefore.json.pool.seen;

    // 4. 量词出题（无 Key 走种子题）与判分
    const mwNext = await srv.req('/api/activities/measure-words/next', { method: 'POST', body: {} });
    assert.equal(mwNext.status, 200);
    assert.equal(mwNext.json.status, 'ready');
    assert.ok(mwNext.json.item.sentence.includes('___'));
    const row = srv.db.prepare('SELECT answer FROM activity_items WHERE id = ?').get(mwNext.json.item.id);
    const expectedAnswer = row.answer;
    const expectedGender = MEASURE_WORDS.find((m) => m.key === expectedAnswer).gender;
    const wrongArt = expectedGender === 'f' ? 'un' : 'une';

    // 性别错判错并给反馈
    const wrongGenderAns = await srv.req('/api/activities/measure-words/answer', {
      method: 'POST',
      body: { item_id: mwNext.json.item.id, answer: `${wrongArt} ${expectedAnswer}` },
    });
    assert.equal(wrongGenderAns.status, 200);
    assert.equal(wrongGenderAns.json.correct, false);
    assert.equal(wrongGenderAns.json.error_type, '阴阳性');
    assert.match(wrongGenderAns.json.explanation, new RegExp(expectedAnswer));

    // 纯量词判对
    const okAns = await srv.req('/api/activities/measure-words/answer', {
      method: 'POST',
      body: { item_id: mwNext.json.item.id, answer: expectedAnswer },
    });
    assert.equal(okAns.status, 200);
    assert.equal(okAns.json.correct, true);

    // 介词题库 seen 不受量词影响
    const prepPoolAfter = await srv.req('/api/activities/prepositions/pool');
    assert.equal(prepPoolAfter.json.pool.seen, prepSeenBefore);

    // 5. 管理员配置量词权重与重建缓冲
    const setup = await srv.req('/api/admin/setup', {
      method: 'POST', body: { username: 'admin', password: 'password123' },
    });
    assert.equal(setup.status, 200);
    const cookie = setup.setCookie.split(';')[0];

    const cfgRes = await srv.req('/api/admin/activities/measure-words/config', { cookie });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.config.activity_id, 'measure-words');
    assert.equal(cfgRes.json.config.allow_custom, false);
    assert.equal(cfgRes.json.config.prepositions.length, 13);

    const updated = cfgRes.json.config.prepositions.map((item, idx) => ({
      ...item,
      weight: idx === 0 ? 100 : 0,
      enabled: idx === 0,
    }));
    const putRes = await srv.req('/api/admin/activities/measure-words/config', {
      method: 'PUT', cookie, body: { prepositions: updated, apply_mode: 'next_batch' },
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.config.weights[updated[0].key], 100);

    const rebuildRes = await srv.req('/api/admin/activities/measure-words/rebuild', {
      method: 'POST', cookie, body: {},
    });
    assert.equal(rebuildRes.status, 200);
    assert.equal(rebuildRes.json.ok, true);
  } finally {
    await srv.close();
  }
});

test('量词生成校验：拒绝冠词性别不符与语义黑名单，接受合规生成题', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-mw-gen-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  initializeContent(db, content);
  ensureWordOrder(db);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const logger = createLogger({ debug: false });

  // 注入一个可控的 mock llm，返回 3 题：1 题性别错、1 题语义错、1 题完全合规（用 L4 已知词 couscous）
  const fakeLlm = {
    available: () => true,
    mode: () => 'live',
    async generatePrepositions() {
      return {
        items: [
          {
            // 冠词性别错：assiette 是阴性，句中写了 un
            sentence: "Ce soir, je veux un ___ de couscous et je parle avec mon ami.",
            answer: 'assiette',
            zh: '今晚我想要一盘古斯古斯，并且和我的朋友聊天。',
            target: 'assiette',
            frame_signature: 'assiette|couscous',
          },
          {
            // 句式缺少 de/d'
            sentence: "Ce soir, je veux une ___ et un film avec mon ami.",
            answer: 'assiette',
            zh: '今晚我想要一个盘子和一部电影，和我的朋友一起。',
            target: 'assiette',
            frame_signature: 'assiette|film',
          },
          {
            // 合规：une ___ de couscous，couscous 在 L4 词表中，9+ 词，含并列结构
            sentence: "Ce soir, je veux une ___ de couscous et je parle avec mon ami.",
            answer: 'assiette',
            zh: '今晚我想要一盘古斯古斯，并且和我的朋友聊天。',
            target: 'assiette',
            frame_signature: 'assiette|couscous',
          },
        ],
        cached: false, tokens: 100, promptTokens: 50, completionTokens: 50, latency: 10, ttfb: 5, attempts: 1, promptChars: 200,
      };
    },
    async explainPreposition() { return { text: 'ok', source: 'preset' }; },
  };

  const reg = createActivityRegistry({ db, content, logger, llm: fakeLlm, activityId: 'measure-words' });
  try {
    const knownIds = new Set(content.words.map((w) => w.id));
    reg.prefetch({ knownIds, force: true });
    await new Promise((r) => setTimeout(r, 80));
    const genRows = db.prepare(`
      SELECT * FROM activity_items WHERE activity_id = 'measure-words' AND source = 'llm' AND validation_status = 'validated'
    `).all();
    assert.equal(genRows.length, 1);
    assert.equal(genRows[0].answer, 'assiette');
    const rejRows = db.prepare(`
      SELECT reject_reason FROM activity_items WHERE activity_id = 'measure-words' AND validation_status = 'rejected'
    `).all();
    assert.ok(rejRows.some((r) => String(r.reject_reason).includes('measure_gender')));
    assert.ok(rejRows.some((r) => String(r.reject_reason).includes('measure_shape')));
  } finally {
    reg.dispose();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('前端契约：活动目录两张卡片、返回目录、管理端量词配置标签页', () => {
  const activities = fs.readFileSync(path.join(WEB_ROOT, 'public/js/views/activities.js'), 'utf8');
  assert.match(activities, /renderDirectory/);
  assert.match(activities, /backToDirectory/);
  assert.match(activities, /返回活动目录/);
  assert.match(activities, /measure-words/);
  assert.match(activities, /量词填空/);
  assert.match(activities, /可出题/);

  const weights = fs.readFileSync(path.join(WEB_ROOT, 'public/admin/weights.js'), 'utf8');
  assert.match(weights, /measure-words/);
  assert.match(weights, /量词填空/);
  assert.match(weights, /role:\s*'tablist'/);
});
