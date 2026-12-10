import test from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  openDatabase, initializeContent, upsertSupplementaryNouns, applyCuratedSeed,
  initializeXV1, saveState, defaultState, getState,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { createRouter } from '../server/api.mjs';
import { auditFileList } from '../../scripts/git-preflight.mjs';
import { fetchAudioBlobWithRetry } from '../public/js/audio.js';
import {
  captureClientError, clearClientErrorLogs, formatDiagnosticReport, getClientErrorLogs, redactSensitive,
} from '../public/js/error-log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const publicDir = path.resolve(__dirname, '..', 'public');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function makeHarness({
  accessToken = '',
  corsOrigins = [],
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-auth-lan-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  const content = createContent(dataDir);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);

  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm });
  const admin = createAdminService({ db, content, services, logger, llm });
  const router = createRouter({
    services,
    admin,
    content,
    db,
    logger,
    llm,
    config: {
      version: '2.10.0',
      publicDir,
      dataDir: tmpDir,
      logDir: path.join(tmpDir, 'logs'),
      debugEnv: false,
      accessToken,
      corsOrigins,
    },
  });
  return {
    tmpDir,
    db,
    content,
    router,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function invokeRouter(router, {
  method = 'GET',
  url = '/api/health',
  headers = {},
  body = undefined,
  remoteAddress = '127.0.0.1',
} = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '192.168.1.50:8123', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
  req.socket = { remoteAddress, encrypted: false };
  req.destroy = () => {};

  const outHeaders = {};
  const chunks = [];
  let finished = false;
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) { outHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return outHeaders[String(k).toLowerCase()]; },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        outHeaders[String(k).toLowerCase()] = v;
      }
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      if (!finished) {
        finished = true;
        resolveDone();
      }
    },
  };

  const handlerPromise = router.handler(req, res);
  queueMicrotask(() => {
    if (body !== undefined) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      req.emit('data', Buffer.from(payload, 'utf8'));
    }
    req.emit('end');
  });

  await Promise.all([handlerPromise, donePromise]);
  const buffer = Buffer.concat(chunks);
  const text = buffer.toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.statusCode, headers: outHeaders, text, json, buffer };
}

test('局域网/自建鉴权与 CORS：APP_ACCESS_TOKEN 开启时拦截未授权请求并放行白名单源，且 /admin 仍锁死本地', async () => {
  const token = 'lan-token-xyz-9876543210';
  const lanOrigin = 'http://192.168.1.50:8123';
  const env = makeHarness({ accessToken: token, corsOrigins: [lanOrigin] });
  try {
    const health = await invokeRouter(env.router, { url: '/api/health', remoteAddress: '192.168.1.12' });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.auth_required, true);
    assert.ok(health.json.schema_version >= 21);

    const denied = await invokeRouter(env.router, { url: '/api/bootstrap', remoteAddress: '192.168.1.12' });
    assert.equal(denied.status, 401);
    assert.equal(denied.json.error, 'unauthorized');

    const wrong = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '192.168.1.12',
      headers: { 'X-App-Token': 'wrong-token' },
    });
    assert.equal(wrong.status, 401);

    const okHeader = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '192.168.1.12',
      headers: { 'X-App-Token': token, Origin: lanOrigin },
    });
    assert.equal(okHeader.status, 200);
    assert.equal(okHeader.headers['access-control-allow-origin'], lanOrigin);

    const okBearer = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '192.168.1.12',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okBearer.status, 200);

    const preflight = await invokeRouter(env.router, {
      method: 'OPTIONS',
      url: '/api/settings',
      remoteAddress: '192.168.1.12',
      headers: { Origin: lanOrigin },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], lanOrigin);

    const remoteSettings = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/settings',
      remoteAddress: '192.168.1.12',
      headers: {
        Origin: lanOrigin,
        'Content-Type': 'application/json',
        'X-App-Token': token,
        'X-Requested-With': 'francais-review',
      },
      body: { daily_sprint_goal: 5 },
    });
    assert.equal(remoteSettings.status, 200);
    assert.equal(remoteSettings.json.settings.daily_sprint_goal, 5);

    const remoteAdmin = await invokeRouter(env.router, {
      url: '/api/admin/session',
      remoteAddress: '192.168.1.12',
      headers: { 'X-App-Token': token },
    });
    assert.equal(remoteAdmin.status, 403);
    assert.equal(remoteAdmin.json.error, 'admin_local_only');
  } finally {
    env.close();
  }
});

test('本地无 APP_ACCESS_TOKEN 模式保持零回归，/api/health 标明 auth_required=false', async () => {
  const env = makeHarness({ accessToken: '' });
  try {
    const health = await invokeRouter(env.router, { url: '/api/health' });
    assert.equal(health.status, 200);
    assert.equal(health.json.auth_required, false);
    const boot = await invokeRouter(env.router, { url: '/api/bootstrap' });
    assert.equal(boot.status, 200);
  } finally {
    env.close();
  }
});

test('applyCuratedSeed 幂等导入 L7+/L98/L99 纯净种子且绝不覆盖已有学习状态', () => {
  const curatedPath = path.join(dataDir, 'curated_seed.json');
  assert.equal(fs.existsSync(curatedPath), true, '应已存在脱敏种子 web/data/curated_seed.json');
  const seed = JSON.parse(fs.readFileSync(curatedPath, 'utf8'));

  const env = makeHarness();
  try {
    const w1 = env.content.words[0];
    const st = defaultState(w1.id);
    st.stage = 2;
    st.known = 1;
    st.srs_enabled = 1;
    st.stability_days = 18;
    saveState(env.db, st);

    const first = applyCuratedSeed(env.db, seed);
    assert.equal(first.applied, true);
    assert.ok(first.words > 0, '空库应成功导入 curated L7+ 词条');

    const second = applyCuratedSeed(env.db, seed);
    assert.equal(second.words, 0, '二次导入必须幂等，不重复插入');
    assert.equal(second.lessons, 0);

    const afterState = getState(env.db, w1.id);
    assert.equal(afterState.stage, 2);
    assert.equal(afterState.stability_days, 18);
  } finally {
    env.close();
  }
});

test('git-preflight 准确拦截敏感数据库、备份、密钥、大文件与真实 Token，同时放行正常代码', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-preflight-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'web', 'data'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'web', 'data', 'app.db'), 'sqlite-dummy');
    fs.writeFileSync(path.join(tmpDir, 'web', 'data', 'app.db.backup-123'), 'backup');
    fs.writeFileSync(path.join(tmpDir, 'web', 'data', '.master.key'), 'secret');
    fs.writeFileSync(path.join(tmpDir, 'big.bin'), Buffer.alloc(1024 * 600, 1));
    fs.writeFileSync(path.join(tmpDir, 'leak.js'), 'const k = "ghp_1234567890abcdefghij123456";\n');
    fs.writeFileSync(path.join(tmpDir, 'leak-gemini.js'), `const g = "${'AIza' + 'X'.repeat(35)}";\n`);
    fs.writeFileSync(path.join(tmpDir, 'clean.js'), 'export const ok = 1;\n');

    const blocked = auditFileList(
      ['web/data/app.db', 'web/data/app.db.backup-123', 'web/data/.master.key', 'big.bin', 'leak.js', 'leak-gemini.js'],
      { rootDir: tmpDir, maxBytes: 512 * 1024 },
    );
    assert.equal(blocked.ok, false);
    assert.ok(blocked.issues.some((i) => i.file === 'web/data/app.db' && i.kind === 'forbidden_path'));
    assert.ok(blocked.issues.some((i) => i.file === 'web/data/app.db.backup-123' && i.kind === 'forbidden_path'));
    assert.ok(blocked.issues.some((i) => i.file === 'web/data/.master.key' && i.kind === 'forbidden_path'));
    assert.ok(blocked.issues.some((i) => i.file === 'big.bin' && i.kind === 'oversized'));
    assert.ok(blocked.issues.some((i) => i.file === 'leak.js' && i.kind === 'secret_leak'));
    assert.ok(blocked.issues.some((i) => i.file === 'leak-gemini.js' && i.kind === 'secret_leak'));

    const clean = auditFileList(['clean.js'], { rootDir: tmpDir });
    assert.equal(clean.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('error-log.js：localStorage 环缓冲捕获、脱敏、诊断报告格式化与清空', () => {
  const origStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  try {
    clearClientErrorLogs();
    assert.equal(getClientErrorLogs().length, 0);

    captureClientError('api', `请求失败 ?token=my-secret-token sk-${'B'.repeat(24)}`, {
      token: 'secret',
      status: 502,
    });
    const logs = getClientErrorLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].category, 'api');
    assert.equal(logs[0].detail.token, '[REDACTED]');
    assert.ok(!logs[0].message.includes('my-secret-token'));
    assert.ok(!logs[0].message.includes('BBBBBBBB'));

    assert.equal(redactSensitive('Bearer xyz987'), 'Bearer [REDACTED]');

    const report = formatDiagnosticReport({
      webVersion: '2.10.0',
      nativeVersion: '',
      baseUrl: 'http://192.168.1.50:8123?token=should-strip',
    });
    assert.match(report, /法语复习 客户端诊断日志/);
    assert.match(report, /\[ERROR\/api\]/);
    assert.ok(!report.includes('should-strip'));

    clearClientErrorLogs();
    assert.equal(getClientErrorLogs().length, 0);
  } finally {
    if (origStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = origStorage;
  }
});

test('audio.js fetchAudioBlobWithRetry：对 502/网络波动自动重试，对 401 立即失败', async () => {
  let calls1 = 0;
  const blob1 = await fetchAudioBlobWithRetry('https://example.com/tts?1', {
    retryDelaysMs: [5, 5],
    fetchImpl: async () => {
      calls1 += 1;
      if (calls1 === 1) return { ok: false, status: 502 };
      return { ok: true, status: 200, async blob() { return { size: 128, type: 'audio/mpeg' }; } };
    },
  });
  assert.equal(calls1, 2);
  assert.equal(blob1.size, 128);

  let calls2 = 0;
  const blob2 = await fetchAudioBlobWithRetry('https://example.com/tts?2', {
    retryDelaysMs: [5, 5],
    fetchImpl: async () => {
      calls2 += 1;
      if (calls2 === 1) throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, async blob() { return { size: 64, type: 'audio/mpeg' }; } };
    },
  });
  assert.equal(calls2, 2);
  assert.equal(blob2.size, 64);

  let calls3 = 0;
  await assert.rejects(
    () => fetchAudioBlobWithRetry('https://example.com/tts?3', {
      retryDelaysMs: [5, 5],
      fetchImpl: async () => {
        calls3 += 1;
        return { ok: false, status: 401 };
      },
    }),
    (err) => err?.status === 401 && err?.attempts === 1,
  );
  assert.equal(calls3, 1);
});
