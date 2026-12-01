import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import { buildWebBundle } from '../../scripts/build-web-bundle.mjs';
import { compareSemver } from '../public/js/mobile-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const publicDir = path.resolve(__dirname, '..', 'public');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function makeHarness({ accessToken = '', corsOrigins = [] } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-cloud-mobile-'));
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
  req.headers = { host: 'francais.fly.dev', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
  req.socket = { remoteAddress, encrypted: true };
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
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.statusCode, headers: outHeaders, text, json };
}

test('云端鉴权与 CORS：APP_ACCESS_TOKEN 开启时拦截未授权请求并放行 Capacitor 源，且 /admin 仍锁死本地', async () => {
  const token = 'cloud-token-xyz-9876543210';
  const env = makeHarness({ accessToken: token });
  try {
    // 1. /api/health 免口令且标明 auth_required=true
    const health = await invokeRouter(env.router, { url: '/api/health', remoteAddress: '203.0.113.10' });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.auth_required, true);
    assert.ok(health.json.schema_version >= 21);

    // 2. 无口令访问受保护接口返回 401
    const denied = await invokeRouter(env.router, { url: '/api/bootstrap', remoteAddress: '203.0.113.10' });
    assert.equal(denied.status, 401);
    assert.equal(denied.json.error, 'unauthorized');

    // 3. 错误口令返回 401
    const wrong = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '203.0.113.10',
      headers: { 'X-App-Token': 'wrong-token' },
    });
    assert.equal(wrong.status, 401);

    // 4. X-App-Token 与 Authorization Bearer 均可通过
    const okHeader = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '203.0.113.10',
      headers: { 'X-App-Token': token, Origin: 'https://localhost' },
    });
    assert.equal(okHeader.status, 200);
    assert.equal(okHeader.headers['access-control-allow-origin'], 'https://localhost');

    const okBearer = await invokeRouter(env.router, {
      url: '/api/bootstrap',
      remoteAddress: '203.0.113.10',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okBearer.status, 200);

    // 5. OPTIONS 预检返回 204 与 CORS 头
    const preflight = await invokeRouter(env.router, {
      method: 'OPTIONS',
      url: '/api/settings',
      remoteAddress: '203.0.113.10',
      headers: { Origin: 'capacitor://localhost' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'capacitor://localhost');

    // 6. 远端已鉴权用户允许更新学习设置，但依然禁止访问 /api/admin/*
    const remoteSettings = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/settings',
      remoteAddress: '203.0.113.10',
      headers: {
        Origin: 'https://localhost',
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
      remoteAddress: '203.0.113.10',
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
    // 写入一条已有词进度，确认不会被种子同步破坏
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

test('build-web-bundle 生成合法 ZIP 热更包与 SHA-256 清单，且 semver 比较正确', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-ota-'));
  try {
    const res = buildWebBundle({
      publicDir,
      outDir: tmpOut,
      webVersion: '2.11.0',
      meta: { nativeVersion: '1.0.0', minNativeVersion: '1.0.0', githubRepo: 'demo/francais' },
    });
    assert.equal(fs.existsSync(res.zipPath), true);
    assert.equal(fs.existsSync(res.manifestPath), true);
    const zipBytes = fs.readFileSync(res.zipPath);
    assert.equal(zipBytes[0], 0x50); // 'P'
    assert.equal(zipBytes[1], 0x4b); // 'K'
    const actualSha = crypto.createHash('sha256').update(zipBytes).digest('hex');
    assert.equal(res.manifest.sha256, actualSha);
    assert.equal(res.manifest.bundleUrl, 'https://github.com/demo/francais/releases/download/web-v2.11.0/web-bundle.zip');
    assert.ok(res.manifest.fileCount >= 10);

    assert.equal(compareSemver('2.11.0', '2.10.0'), 1);
    assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0', '1.1.0'), -1);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
