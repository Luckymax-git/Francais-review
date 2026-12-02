/**
 * 启动入口：加载内容 → 打开 SQLite → 启动 HTTP 服务。
 * 默认只监听 127.0.0.1，单用户本地使用。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from './content.mjs';
import { openDatabase, initializeContent, upsertSupplementaryNouns, upsertLesson97Vocabulary, lockLesson98ForDrill, applyCuratedSeed, initializeXV1, ensureWordOrder, repairStageZero, recomputeUserProgress, getSettings } from './db.mjs';
import { createLogger } from './logger.mjs';
import { createLLM } from './llm.mjs';
import { createServices } from './services.mjs';
import { createSecretStore } from './secrets.mjs';
import { createAdminService } from './admin.mjs';
import { createRouter } from './api.mjs';
import { verifyRuntime } from './runtime-check.mjs';
import { createTtsService } from './tts.mjs';
import { createDrillService } from './drill.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');

let defaultMobileRepo = 'Luckymax-git/Francais-review';
try {
  const releaseMeta = JSON.parse(fs.readFileSync(path.resolve(WEB_ROOT, '..', 'mobile', 'release-meta.json'), 'utf8'));
  if (releaseMeta?.githubRepo && releaseMeta.githubRepo !== 'OWNER/REPO') defaultMobileRepo = String(releaseMeta.githubRepo).trim();
} catch { /* Docker 容器中可能仅包含 web/，回退默认仓库名 */ }

const config = {
  version: '2.10.0',
  host: process.env.APP_HOST || '127.0.0.1',
  port: Number(process.env.APP_PORT || 8123),
  dataDir: path.resolve(process.env.APP_DATA_DIR || path.join(WEB_ROOT, 'data')),
  publicDir: path.resolve(WEB_ROOT, 'public'),
  logDir: path.resolve(process.env.APP_LOG_DIR || path.join(WEB_ROOT, 'logs')),
  dbPath: path.resolve(process.env.APP_DB || path.join(WEB_ROOT, 'data', 'app.db')),
  timeZone: process.env.APP_TIMEZONE || 'Asia/Shanghai',
  accessToken: String(process.env.APP_ACCESS_TOKEN || '').trim(),
  corsOrigins: String(process.env.APP_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  mobileGithubRepo: String(process.env.MOBILE_GITHUB_REPO || defaultMobileRepo).trim(),
  debugEnv: process.env.APP_DEBUG === 'true' || process.env.APP_DEBUG === '1',
  verbose: process.env.APP_DEBUG_VERBOSE === 'true',
};

const runtime = verifyRuntime({ host: config.host, dataDir: config.dataDir, env: process.env });
if (!runtime.ok) {
  console.error(`启动检查未通过：${runtime.message}`);
  process.exit(1);
}

const content = createContent(config.dataDir);
const db = openDatabase(config.dbPath);
const contentInit = initializeContent(db, content);
upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
const curatedSeedPath = path.join(config.dataDir, 'curated_seed.json');
if (process.env.APP_DISABLE_CURATED_SEED !== '1' && fs.existsSync(curatedSeedPath)) {
  try {
    const curatedSeed = JSON.parse(fs.readFileSync(curatedSeedPath, 'utf8'));
    applyCuratedSeed(db, curatedSeed);
  } catch { /* ignore invalid optional curated_seed */ }
}
upsertLesson97Vocabulary(db, content.lesson97Seed);
lockLesson98ForDrill(db);
ensureWordOrder(db);
hydrateContentFromDb(content, db);
const initResult = initializeXV1(db, content);
const repairedStage = repairStageZero(db);
const progressSnapshot = recomputeUserProgress(db, {
  date: new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date()),
  goal: Number(getSettings(db).daily_new_limit) || 20,
});

const logger = createLogger({
  debug: config.debugEnv,
  verbose: config.verbose,
  logDir: config.logDir,
  timeZone: config.timeZone,
});

const secrets = createSecretStore({ db, dataDir: config.dataDir, env: process.env });
const llm = createLLM({
  db, logger, env: process.env, timeZone: config.timeZone,
  resolveKey: () => secrets.getApiKey(),
});
const tts = createTtsService({ dataDir: config.dataDir, webRoot: WEB_ROOT, logger, env: process.env });
const services = createServices({ content, db, logger, llm, secrets, tts, timeZone: config.timeZone });
const drill = createDrillService({ db, content, logger });
const admin = createAdminService({ db, content, services, logger, llm, timeZone: config.timeZone });
admin.resumeAutoEnrichment?.();
setImmediate(() => {
  admin.completeMissingConjugations?.({ limit: 20 }).catch((error) => {
    logger.warn('admin.verb.backfill.fail', { module: 'admin', data: { error: String(error.message || error) } });
  });
});
const router = createRouter({ services, admin, content, db, logger, llm, tts, drill, config });

const server = http.createServer((req, res) => {
  router.handler(req, res).catch((error) => {
    logger.error('error.unhandled', {
      module: 'server',
      message: error.message,
      data: { stack: String(error.stack || '').slice(0, 1200) },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'internal_error' }));
    } else {
      res.end();
    }
  });
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${config.port} 已被占用。请设置 APP_PORT 换一个端口，例如：APP_PORT=8124 npm start`);
  } else {
    console.error('服务器启动失败：', error);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const url = `http://${config.host}:${config.port}`;
  console.log('法语复习已启动');
  console.log(`  → ${url}`);
  console.log(`  数据：${config.dbPath}`);
  console.log(`  模式：${config.debugEnv ? '调试（APP_DEBUG=true）' : '普通'}；LLM：${llm.mode()}`);
  if (llm.mode() === 'mock') console.log('  注意：LLM_MOCK=1，AI 评分为模拟结果，仅用于演示/测试。');
  logger.info('server.start', {
    module: 'server',
    message: '服务启动',
    data: {
      port: config.port, host: config.host, tz: config.timeZone,
      words: content.words.length, llm: llm.mode(), debug: config.debugEnv,
      x_v1_initialized: initResult.applied, llm_key_source: secrets.status().source,
      content_seed: contentInit.reason,
    },
  });
});

const timer = setInterval(() => services.cleanupSessions(), 10 * 60 * 1000);
timer.unref();

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭…`);
  logger.info('server.stop', { module: 'server', message: signal });
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { tts.close(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  server.close(cleanup);
  setTimeout(cleanup, 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('error.unhandled', {
    module: 'server',
    message: 'unhandledRejection',
    data: { reason: String(reason?.message || reason).slice(0, 500) },
  });
});
process.on('uncaughtException', (error) => {
  logger.error('error.unhandled', {
    module: 'server',
    message: error.message,
    data: { stack: String(error.stack || '').slice(0, 1200) },
  });
});
