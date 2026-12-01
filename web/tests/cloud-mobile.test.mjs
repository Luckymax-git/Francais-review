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
import { applyWebHotUpdate, compareSemver } from '../public/js/mobile-bridge.js';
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
  fetchImpl = null,
  mobileGithubRepo = 'demo/francais',
} = {}) {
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
      dataDir: tmpDir,
      logDir: path.join(tmpDir, 'logs'),
      debugEnv: false,
      accessToken,
      corsOrigins,
      fetchImpl,
      mobileGithubRepo,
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
  const buffer = Buffer.concat(chunks);
  const text = buffer.toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.statusCode, headers: outHeaders, text, json, buffer };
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
    assert.equal(zipBytes.includes(Buffer.from('mobile-config.json')), true, '热更 ZIP 必须包含 mobile-config.json 以便更新后识别最新 webVersion');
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

test('移动端 OTA 更新代理：代查 manifest、放行 ?token= 下载 ZIP，并在上游失败时返回结构化 502', async () => {
  const token = 'ota-secret-token-123';
  const fakeManifest = {
    webVersion: '2.10.5',
    nativeVersion: '1.0.0',
    minNativeVersion: '1.0.0',
    bundleUrl: 'https://github.com/demo/francais/releases/download/web-v2.10.5/web-bundle.zip',
  };
  const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  let failUpstream = false;

  const env = makeHarness({
    accessToken: token,
    mobileGithubRepo: 'demo/francais',
    fetchImpl: async (url) => {
      if (failUpstream) {
        return { ok: false, status: 404, async text() { return 'Not Found'; }, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
      if (String(url).endsWith('update-manifest.json')) {
        return { ok: true, status: 200, async text() { return JSON.stringify(fakeManifest); } };
      }
      if (String(url).endsWith('web-bundle.zip')) {
        return { ok: true, status: 200, async arrayBuffer() { return fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength); } };
      }
      return { ok: false, status: 500, async text() { return 'unexpected'; } };
    },
  });

  try {
    // 1. manifest 代理正常返回并附带 proxyBundlePath 与 CORS 头
    const mRes = await invokeRouter(env.router, {
      url: '/api/mobile/update-manifest?refresh=1',
      remoteAddress: '203.0.113.20',
      headers: { Origin: 'https://localhost', 'X-App-Token': token },
    });
    assert.equal(mRes.status, 200);
    assert.equal(mRes.json.webVersion, '2.10.5');
    assert.equal(mRes.json.proxyBundlePath, '/api/mobile/update-bundle');
    assert.equal(mRes.headers['access-control-allow-origin'], 'https://localhost');

    // 2. bundle 代理无口令返回 401，携带 ?token= 时放行返回 ZIP 字节
    const bDenied = await invokeRouter(env.router, {
      url: '/api/mobile/update-bundle',
      remoteAddress: '203.0.113.20',
    });
    assert.equal(bDenied.status, 401);

    const bOk = await invokeRouter(env.router, {
      url: `/api/mobile/update-bundle?token=${encodeURIComponent(token)}`,
      remoteAddress: '203.0.113.20',
    });
    assert.equal(bOk.status, 200);
    assert.equal(bOk.headers['content-type'], 'application/zip');
    assert.equal(bOk.buffer[0], 0x50);
    assert.equal(bOk.buffer[1], 0x4b);

    // 3. 上游 GitHub 404 时返回 502 结构化诊断错误（而非透传 404 导致误判）
    failUpstream = true;
    const errRes = await invokeRouter(env.router, {
      url: '/api/mobile/update-manifest?refresh=1',
      remoteAddress: '203.0.113.20',
      headers: { 'X-App-Token': token },
    });
    assert.equal(errRes.status, 502);
    assert.equal(errRes.json.error, 'update_manifest_fetch_failed');
    assert.equal(errRes.json.upstream_status, 404);
  } finally {
    env.close();
  }
});

test('服务端与前端客户端错误日志：自动脱敏密钥口令、支持上传持久化与上限截断', async () => {
  const token = 'client-log-token-999';
  const env = makeHarness({ accessToken: token });
  try {
    const postRes = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/client-logs',
      remoteAddress: '203.0.113.30',
      headers: {
        Origin: 'https://localhost',
        'Content-Type': 'application/json',
        'X-App-Token': token,
        'X-Requested-With': 'francais-review',
      },
      body: {
        entries: [{
          ts: '2026-12-01T12:00:00.000Z',
          level: 'ERROR',
          category: 'update',
          route: '#/settings',
          message: `Failed url https://example.com?token=secret123 key=${'AIza' + 'Z'.repeat(35)}`,
          detail: { token: 'should-hide', header: 'Bearer abcdefg12345' },
        }],
      },
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.json.ok, true);
    assert.equal(postRes.json.saved, 1);

    const getRes = await invokeRouter(env.router, {
      url: '/api/client-logs',
      remoteAddress: '203.0.113.30',
      headers: { 'X-App-Token': token },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.entries.length, 1);
    const saved = getRes.json.entries[0];
    assert.equal(saved.detail.token, '[REDACTED]');
    assert.ok(!saved.message.includes('secret123'));
    assert.ok(!saved.message.includes('AIza'));
    assert.ok(!saved.detail.header.includes('abcdefg12345'));
  } finally {
    env.close();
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

    captureClientError('update', `检查失败 ?token=my-secret-token sk-${'B'.repeat(24)}`, {
      token: 'secret',
      status: 502,
    });
    const logs = getClientErrorLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].category, 'update');
    assert.equal(logs[0].detail.token, '[REDACTED]');
    assert.ok(!logs[0].message.includes('my-secret-token'));
    assert.ok(!logs[0].message.includes('BBBBBBBB'));

    assert.equal(redactSensitive('Bearer xyz987'), 'Bearer [REDACTED]');

    const report = formatDiagnosticReport({
      webVersion: '2.10.0',
      nativeVersion: '1.0.0',
      baseUrl: 'https://francais-review-luckymax.fly.dev?token=should-strip',
    });
    assert.match(report, /法语复习 客户端诊断日志/);
    assert.match(report, /\[ERROR\/update\]/);
    assert.ok(!report.includes('should-strip'));

    clearClientErrorLogs();
    assert.equal(getClientErrorLogs().length, 0);
  } finally {
    if (origStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = origStorage;
  }
});

test('audio.js fetchAudioBlobWithRetry：对 502/网络波动自动重试，对 401 立即失败', async () => {
  // 1. 瞬时 502 后第 2 次成功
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

  // 2. 瞬时网络中断后重试成功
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

  // 3. 401 鉴权错误绝不重试，第 1 次即抛出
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

test('applyWebHotUpdate：向 CapacitorUpdater.download 传递小写 64 位 SHA-256 checksum，并走云端代理 + ?token=', async () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origStorage = globalThis.localStorage;
  const store = new Map([
    ['fr_server_url', 'https://francais-review-luckymax.fly.dev'],
    ['fr_app_token', 'tok-ota-123'],
  ]);
  const downloadCalls = [];
  const setCalls = [];

  globalThis.localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  globalThis.document = { getElementById: () => null };
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorUpdater: {
          async download(opts) {
            downloadCalls.push(opts);
            return { id: 'bundle-2101', version: opts.version };
          },
          async set(opts) {
            setCalls.push(opts);
          },
        },
      },
    },
  };

  try {
    const fakeSha = 'A'.repeat(64);
    const out = await applyWebHotUpdate({
      webVersion: '2.10.1',
      proxyBundlePath: '/api/mobile/update-bundle',
      bundleUrl: 'https://github.com/Luckymax-git/Francais-review/releases/download/web-v2.10.1/web-bundle.zip',
      sha256: fakeSha,
    });
    assert.equal(out.applied, true);
    assert.equal(downloadCalls.length, 1);
    assert.equal(downloadCalls[0].url, 'https://francais-review-luckymax.fly.dev/api/mobile/update-bundle?token=tok-ota-123');
    assert.equal(downloadCalls[0].version, '2.10.1');
    assert.equal(downloadCalls[0].checksum, fakeSha.toLowerCase());
    assert.deepEqual(setCalls, [{ id: 'bundle-2101' }]);

    await assert.rejects(
      () => applyWebHotUpdate({
        webVersion: '2.10.1',
        proxyBundlePath: '/api/mobile/update-bundle',
      }),
      /SHA-256/,
    );
    assert.equal(downloadCalls.length, 1, '缺少 sha256 时不得调用 download()');
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origDocument === undefined) delete globalThis.document;
    else globalThis.document = origDocument;
    if (origStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = origStorage;
  }
});
