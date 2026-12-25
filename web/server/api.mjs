/**
 * HTTP 路由层：静态文件、JSON API、SSE 调试日志。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { truncate } from './text.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function timingSafeMatch(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const text = await readBody(req, limit);
  if (!text) return {};
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw Object.assign(new Error('content_type_required'), { status: 415 });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('invalid_json'), { status: 400 });
  }
}

function clientIp(req) {
  return req.socket?.remoteAddress || '';
}

export function createRouter({ services, admin, content, db, logger, llm, tts = null, drill = null, dictee = null, articles = null, config }) {
  const publicRoot = path.resolve(config.publicDir);
  const keyActionTimes = new Map();

  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const index = part.indexOf('=');
      if (index === -1) continue;
      out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return out;
  }

  function adminSession(req) {
    return admin?.sessionInfo(parseCookies(req).admin_session || '');
  }

  function requireAdmin(req) {
    const session = adminSession(req);
    if (!session) throw Object.assign(new Error('admin_auth_required'), { status: 401 });
    return session;
  }

  function adminWriteAllowed(req) {
    if (!isLocal(req) || !sameOrigin(req)) return false;
    return req.headers['x-requested-with'] === 'francais-review';
  }

  function accessTokenRequired() {
    return Boolean(String(config?.accessToken || '').trim());
  }

  function extractTokenFromReq(req) {
    const headerToken = req.headers['x-app-token'];
    if (headerToken) return String(headerToken).trim();
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    return m ? m[1].trim() : '';
  }

  function verifyAccessToken(req) {
    const expected = String(config?.accessToken || '').trim();
    if (!expected) return true;
    return timingSafeMatch(expected, extractTokenFromReq(req));
  }

  function allowedCorsOrigins() {
    const configured = Array.isArray(config?.corsOrigins) ? config.corsOrigins.filter(Boolean) : [];
    return new Set(configured);
  }

  function resolveCorsOrigin(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) return null;
    const allowSet = allowedCorsOrigins();
    if (allowSet.has('*')) return origin;
    if (allowSet.has(origin)) return origin;
    return null;
  }

  function applyCorsHeaders(req, res) {
    const allowedOrigin = resolveCorsOrigin(req);
    if (!allowedOrigin) return;
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Token, Authorization, X-Request-Id, X-Requested-With');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-TTS-Engine, X-TTS-Cache');
  }

  function learnerWriteAllowed(req) {
    if (req.headers['x-requested-with'] !== 'francais-review') return false;
    if (accessTokenRequired()) {
      if (!verifyAccessToken(req)) return false;
      const origin = String(req.headers.origin || '').trim();
      if (!origin || sameOrigin(req) || resolveCorsOrigin(req)) return true;
      return false;
    }
    return isLocal(req) && sameOrigin(req);
  }

  function assertAdminCsrf(req) {
    if (!adminWriteAllowed(req)) throw Object.assign(new Error('csrf_required'), { status: 403 });
  }

  function sessionCookie(req, token, expires, clear = false) {
    const secure = req.socket?.encrypted ? '; Secure' : '';
    const maxAge = clear ? 0 : Math.max(0, Math.floor((new Date(expires).getTime() - Date.now()) / 1000));
    return `admin_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
  }

  function debugAllowed(req) {
    if (!LOCAL_ADDRESSES.has(clientIp(req))) return false;
    // 后端调试必须显式 APP_DEBUG=true；设置页开关只控制前端抽屉。
    return Boolean(config.debugEnv);
  }

  function isLocal(req) {
    return LOCAL_ADDRESSES.has(clientIp(req));
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function keyRequestAllowed(req) {
    if (!isLocal(req)) return false;
    if (!sameOrigin(req)) return false;
    // 新前端会带自定义头；旧页面仍可能命中浏览器缓存。
    // 同源 + Sec-Fetch-Site: same-origin 也放行，避免“刷新前保存失败”。
    if (req.headers['x-requested-with'] === 'francais-review') return true;
    const site = req.headers['sec-fetch-site'];
    return site === 'same-origin' || site === 'none' || site === undefined;
  }

  function keyRateLimited(action, max = 10, windowMs = 60_000) {
    const now = Date.now();
    const list = (keyActionTimes.get(action) || []).filter((t) => t > now - windowMs);
    if (list.length >= max) {
      keyActionTimes.set(action, list);
      return true;
    }
    list.push(now);
    keyActionTimes.set(action, list);
    return false;
  }

  async function serveStatic(req, res, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      sendText(res, 400, 'Bad request');
      return;
    }
    let relative = decoded.replace(/^\/+/, '');
    if (!relative) relative = 'index.html';
    const target = path.resolve(publicRoot, relative);
    if (!target.startsWith(publicRoot + path.sep) && target !== publicRoot) {
      sendText(res, 403, 'Forbidden');
      return;
    }
    let stat = await fsp.stat(target).catch(() => null);
    let file = target;
    if (!stat || stat.isDirectory()) {
      if (path.extname(relative)) {
        sendText(res, 404, 'Not found');
        return;
      }
      file = path.join(publicRoot, 'index.html');
      stat = await fsp.stat(file).catch(() => null);
      if (!stat) { sendText(res, 404, 'Not found'); return; }
    }
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  }

  function sseHandler(req, res, requestId) {
    if (!debugAllowed(req)) {
      sendJson(res, 404, { error: 'debug_disabled' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Request-Id': requestId,
    });
    res.write('retry: 3000\n\n');
    const lastId = Number(req.headers['last-event-id'] || 0);
    for (const entry of logger.getSince(lastId)) {
      res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry)}\n\n`);
    }
    let dropped = 0;
    const client = {
      send(entry) {
        if (res.writableLength > 512 * 1024) { dropped += 1; return; }
        res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry)}\n\n`);
      },
    };
    const unsubscribe = logger.subscribe(client);
    logger.info('debug.stream.connected', {
      module: 'debug', requestId, data: { client_id: crypto.randomUUID(), dropped },
    });
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      if (dropped > 0) {
        res.write(`: dropped=${dropped}\n\n`);
        dropped = 0;
      } else {
        res.write(': ping\n\n');
      }
      res.write('event: heartbeat\ndata: {}\n\n');
    }, 15000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      logger.info('debug.stream.disconnected', { module: 'debug', requestId, data: { reason: 'client_closed', dropped } });
    });
  }

  async function handleApi(req, res, url, requestId) {
    const { pathname } = url;
    const method = req.method || 'GET';
    const sessionId = req.headers['x-session-id'] || null;

    if (pathname.startsWith('/api/admin/')) {
      if (!isLocal(req)) throw Object.assign(new Error('admin_local_only'), { status: 403 });
      if (method === 'GET' && pathname === '/api/admin/session') {
        const session = adminSession(req);
        sendJson(res, 200, {
          authenticated: Boolean(session),
          has_admin: admin.hasAdmin(),
          setup_required: !admin.hasAdmin(),
          username: session?.username || null,
        });
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/setup') {
        assertAdminCsrf(req);
        const body = await readJson(req);
        const result = admin.setup({ username: body.username, password: body.password, ip: clientIp(req) });
        sendJson(res, 200, { ok: true, username: result.username }, {
          'Set-Cookie': sessionCookie(req, result.token, result.expires_at),
        });
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/login') {
        assertAdminCsrf(req);
        const body = await readJson(req);
        const result = admin.login({ username: body.username, password: body.password, ip: clientIp(req) });
        sendJson(res, 200, { ok: true, username: result.username }, {
          'Set-Cookie': sessionCookie(req, result.token, result.expires_at),
        });
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/logout') {
        admin.logout(parseCookies(req).admin_session, clientIp(req));
        sendJson(res, 200, { ok: true }, {
          'Set-Cookie': sessionCookie(req, '', new Date(0).toISOString(), true),
        });
        return true;
      }
      const session = requireAdmin(req);
      // 认证后的管理端非只读接口统一强制 CSRF/同源本机校验，避免逐路由漏写。
      if (method !== 'GET' && method !== 'HEAD' && pathname !== '/api/admin/seed/compare') {
        assertAdminCsrf(req);
      }
      if (method === 'GET' && pathname === '/api/admin/stats') {
        sendJson(res, 200, admin.stats());
        return true;
      }
      if (method === 'GET' && pathname === '/api/admin/stats/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const send = () => {
          if (res.writableEnded) return;
          try {
            res.write(`data: ${JSON.stringify(admin.statsSnapshot ? admin.statsSnapshot() : admin.stats())}\n\n`);
          } catch (error) {
            res.write(`event: error\ndata: ${JSON.stringify({ error: String(error.message) })}\n\n`);
          }
        };
        send();
        const timer = setInterval(send, 2000);
        timer.unref?.();
        req.on('close', () => clearInterval(timer));
        return true;
      }
      if (method === 'GET' && pathname === '/api/admin/imports') {
        sendJson(res, 200, { imports: admin.importHistory() });
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/imports/preview') {
        const body = await readJson(req, 6 * 1024 * 1024);
        const result = admin.previewImport({
          csv: body.csv, filename: body.filename || 'import.csv',
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/imports/commit') {
        const body = await readJson(req);
        const result = admin.commitImport({
          previewId: body.preview_id,
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      const importBatchMatch = pathname.match(/^\/api\/admin\/imports\/([^/]+)(?:\/(activate|re-enrich))?$/);
      if (importBatchMatch && !['preview', 'commit'].includes(importBatchMatch[1])) {
        const batchId = decodeURIComponent(importBatchMatch[1]);
        if (method === 'GET' && !importBatchMatch[2]) {
          sendJson(res, 200, admin.getImportBatch(batchId));
          return true;
        }
        if (method === 'POST' && importBatchMatch[2] === 'activate') {
          const body = await readJson(req);
          sendJson(res, 200, admin.activateImport(batchId, {
            adminId: session.admin_id, ip: clientIp(req),
          }));
          return true;
        }
        if (method === 'POST' && importBatchMatch[2] === 're-enrich') {
          await readJson(req);
          sendJson(res, 200, admin.reEnrichImport(batchId, {
            adminId: session.admin_id, ip: clientIp(req),
          }));
          return true;
        }
      }
      if (method === 'POST' && pathname === '/api/admin/verbs/complete-missing') {
        await readJson(req);
        const result = await admin.completeMissingConjugations({
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'GET' && pathname === '/api/admin/verbs') {
        sendJson(res, 200, { verbs: admin.listAdminVerbs() });
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/verbs') {
        const body = await readJson(req);
        const result = await admin.createSupplementaryVerb(body, {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 201, result);
        return true;
      }
      const adminVerbMatch = pathname.match(/^\/api\/admin\/verbs\/([^/]+)(?:\/(forms|conjugate))?$/);
      if (adminVerbMatch) {
        const verbId = decodeURIComponent(adminVerbMatch[1]);
        if (method === 'GET' && adminVerbMatch[2] === 'forms') {
          sendJson(res, 200, admin.listVerbForms(verbId));
          return true;
        }
        if (method === 'PATCH' && adminVerbMatch[2] === 'forms') {
          const body = await readJson(req);
          sendJson(res, 200, admin.updateVerbForms(verbId, {
            forms: body.forms, adminId: session.admin_id, ip: clientIp(req),
          }));
          return true;
        }
        if (method === 'POST' && adminVerbMatch[2] === 'conjugate') {
          await readJson(req);
          const result = await admin.conjugateVerb(verbId, {
            adminId: session.admin_id, ip: clientIp(req),
          });
          sendJson(res, result.ok ? 200 : 422, result);
          return true;
        }
        if (method === 'DELETE' && !adminVerbMatch[2]) {
          sendJson(res, 200, admin.deleteSupplementaryVerb(verbId, {
            adminId: session.admin_id, ip: clientIp(req),
          }));
          return true;
        }
      }
      if (method === 'GET' && pathname === '/api/admin/nouns') {
        sendJson(res, 200, admin.listSupplementaryNouns({
          category: url.searchParams.get('category') || '',
          q: url.searchParams.get('q') || '',
        }));
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/nouns') {
        const body = await readJson(req);
        sendJson(res, 201, admin.createSupplementaryNoun(body, {
          adminId: session.admin_id, ip: clientIp(req),
        }));
        return true;
      }
      const adminNounMatch = pathname.match(/^\/api\/admin\/nouns\/([^/]+)$/);
      if (adminNounMatch && method === 'DELETE') {
        const nounId = decodeURIComponent(adminNounMatch[1]);
        sendJson(res, 200, admin.deleteSupplementaryNoun(nounId, {
          adminId: session.admin_id, ip: clientIp(req),
        }));
        return true;
      }
      let activityConfigMatch = pathname.match(/^\/api\/admin\/activities\/([^/]+)\/config$/);
      const supportedAdminActivity = (id) => ['prepositions', 'preposition-cloze', 'measure-words'].includes(id);
      if (activityConfigMatch && !supportedAdminActivity(activityConfigMatch[1])) {
        sendJson(res, 404, { error: 'activity_not_found' });
        return true;
      }
      if (method === 'GET' && activityConfigMatch) {
        sendJson(res, 200, { config: services.activityConfig(activityConfigMatch[1]) });
        return true;
      }
      if (method === 'PUT' && activityConfigMatch) {
        const body = await readJson(req);
        const targetActivity = activityConfigMatch[1];
        const before = services.activityConfig(targetActivity);
        let config;
        try {
          config = services.saveActivityConfig(
            { prepositions: body.prepositions, answers: body.answers, weights: body.weights },
            {
              activityId: targetActivity,
              requestId, actor: session.username,
              applyMode: body.apply_mode === 'rebuild' ? 'rebuild' : 'next_batch',
            },
          );
        } catch (error) {
          if (/weight|preposition|surface/i.test(String(error.message))) error.status = 400;
          throw error;
        }
        admin.audit(session.admin_id, 'activity.ratio.update', config.activity_id || targetActivity, {
          old_prepositions: before.prepositions,
          new_prepositions: config.prepositions,
          old_weights: before.weights, new_weights: config.weights,
          apply_mode: body.apply_mode,
        }, clientIp(req));
        sendJson(res, 200, { ok: true, config });
        return true;
      }
      activityConfigMatch = pathname.match(/^\/api\/admin\/activities\/([^/]+)\/rebuild$/);
      if (method === 'POST' && activityConfigMatch && supportedAdminActivity(activityConfigMatch[1])) {
        const result = services.rebuildActivityBuffer({ activityId: activityConfigMatch[1], requestId });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      if (method === 'GET' && pathname === '/api/admin/activity/quality') {
        const activityId = url.searchParams.get('activity_id') || 'prepositions';
        sendJson(res, 200, { quality: admin.activityQuality(activityId) });
        return true;
      }
      let adminMatch = pathname.match(/^\/api\/admin\/words$/);
      if (method === 'GET' && adminMatch) {
        const status = url.searchParams.get('status') || 'needs_review';
        const scope = url.searchParams.get('scope');
        sendJson(res, 200, { words: admin.listWords({ status, limit: url.searchParams.get('limit'), scope }) });
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/([^/]+)\/possessive-preview$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req);
        const result = admin.previewPossessive(decodeURIComponent(adminMatch[1]), body, {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/batch$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req);
        const result = admin.batchWords(body, { adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/enrich\/preview$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req);
        const result = await admin.previewEnrichment(body, {
          adminId: session.admin_id, ip: clientIp(req), requestId,
        });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/enrich\/commit$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req);
        const result = await admin.commitEnrichment(body, {
          adminId: session.admin_id, ip: clientIp(req), requestId,
        });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/enrich\/batches\/([^/]+)$/);
      if (method === 'GET' && adminMatch) {
        const result = admin.getEnrichmentBatch(decodeURIComponent(adminMatch[1]), {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/([^/]+)\/restore$/);
      if (method === 'POST' && adminMatch) {
        const result = admin.restoreWord(decodeURIComponent(adminMatch[1]), {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/words\/([^/]+)$/);
      if (method === 'PATCH' && adminMatch) {
        const body = await readJson(req);
        const result = admin.updateWord(decodeURIComponent(adminMatch[1]), body, {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'DELETE' && adminMatch) {
        const result = admin.archiveWord(decodeURIComponent(adminMatch[1]), {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 200, result);
        return true;
      }
      // x-v8：学习锁（不是编辑锁/归档），只暂停新词、复习与变位排题。
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/lock-impact$/);
      if (method === 'GET' && adminMatch) {
        sendJson(res, 200, admin.lessonLockImpact(adminMatch[1]));
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/lock$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req).catch(() => ({}));
        const result = admin.lockLessonLearning(adminMatch[1], {
          reason: body.reason || '', actor: session.username,
        }, { adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/words\/impact$/);
      if (method === 'GET' && adminMatch) {
        const result = admin.lessonDeleteImpact(adminMatch[1]);
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/words\/export$/);
      if (method === 'GET' && adminMatch) {
        const result = admin.exportLessonWords(adminMatch[1], {
          format: url.searchParams.get('format') || 'csv',
          includeArchived: url.searchParams.get('include_archived') === '1',
        });
        sendText(res, 200, result.body, result.contentType, {
          'Content-Disposition': `attachment; filename="${result.filename}"`,
        });
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/words\/restore$/);
      if (method === 'POST' && adminMatch) {
        const result = admin.restoreLesson(adminMatch[1], { adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/words$/);
      if (method === 'GET' && adminMatch) {
        const query = Object.fromEntries(url.searchParams.entries());
        sendJson(res, 200, admin.listLessonWords(adminMatch[1], query));
        return true;
      }
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req);
        const result = admin.createWord(adminMatch[1], body, {
          adminId: session.admin_id, ip: clientIp(req),
        });
        sendJson(res, 201, result);
        return true;
      }
      if (method === 'DELETE' && adminMatch) {
        const body = await readJson(req).catch(() => ({}));
        const result = admin.archiveLesson(adminMatch[1], {
          confirmLesson: body.confirm_lesson,
          keepHistory: body.keep_history !== false,
        }, { adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)$/);
      if (method === 'PATCH' && adminMatch) {
        const body = await readJson(req);
        const result = admin.updateLesson(adminMatch[1], body, { adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      adminMatch = pathname.match(/^\/api\/admin\/lessons\/(\d+)\/unlock$/);
      if (method === 'POST' && adminMatch) {
        const body = await readJson(req).catch(() => ({}));
        // x-v8：scope=learning 解学习锁。课次解锁已收紧：唯一方式是前一课全部生词学完（自动解锁）。
        const row = db.prepare('SELECT learning_locked_at FROM lessons WHERE id = ?').get(Number(adminMatch[1]));
        const scope = body.scope || (row?.learning_locked_at ? 'learning' : 'course');
        if (scope === 'learning') {
          sendJson(res, 200, admin.unlockLessonLearning(adminMatch[1], {
            actor: session.username,
          }, { adminId: session.admin_id, ip: clientIp(req) }));
        } else {
          throw Object.assign(new Error('manual_unlock_disabled'), { status: 400 });
        }
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/recompute') {
        const result = admin.recompute({ adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/seed/compare') {
        const result = admin.compareSeed({ adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && pathname === '/api/admin/seed/apply') {
        const body = await readJson(req);
        if (body.confirm !== 'RESEED') throw Object.assign(new Error('confirm_required'), { status: 400 });
        const result = admin.applySeed({ adminId: session.admin_id, ip: clientIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }

    if (method === 'GET' && pathname === '/api/health') {
      let schemaVersion = 0;
      try {
        schemaVersion = Number(db?.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v || 0);
      } catch { schemaVersion = 0; }
      sendJson(res, 200, {
        ok: true,
        version: config.version,
        schema_version: schemaVersion,
        auth_required: accessTokenRequired(),
        time: new Date().toISOString(),
      });
      return true;
    }
    if (method === 'GET' && pathname === '/api/bootstrap') {
      sendJson(res, 200, services.bootstrap());
      return true;
    }
    if (method === 'GET' && pathname === '/api/progress') {
      sendJson(res, 200, services.progressReport());
      return true;
    }
    if (method === 'POST' && pathname === '/api/settings') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      const body = await readJson(req);
      const settings = services.updateSettings(body, { requestId });
      sendJson(res, 200, { settings });
      return true;
    }

    if (method === 'GET' && pathname === '/api/llm/status') {
      sendJson(res, 200, { llm: services.llmStatus() });
      return true;
    }
    if (method === 'POST' && pathname === '/api/llm/key') {
      if (!keyRequestAllowed(req)) throw Object.assign(new Error('csrf_or_local_required'), { status: 403 });
      if (keyRateLimited('save')) throw Object.assign(new Error('rate_limited'), { status: 429 });
      const body = await readJson(req);
      if (body.provider !== undefined && !['gemini', 'deepseek'].includes(body.provider)) {
        throw Object.assign(new Error('invalid_llm_provider'), { status: 400 });
      }
      const result = services.saveApiKey(body.api_key, { provider: body.provider || 'gemini', requestId });
      sendJson(res, 200, result);
      return true;
    }
    if (method === 'DELETE' && pathname === '/api/llm/key') {
      if (!keyRequestAllowed(req)) throw Object.assign(new Error('csrf_or_local_required'), { status: 403 });
      if (keyRateLimited('delete')) throw Object.assign(new Error('rate_limited'), { status: 429 });
      const body = await readJson(req).catch(() => ({}));
      if (body.confirm !== 'DELETE') throw Object.assign(new Error('confirm_required'), { status: 400 });
      if (body.provider !== undefined && !['gemini', 'deepseek'].includes(body.provider)) {
        throw Object.assign(new Error('invalid_llm_provider'), { status: 400 });
      }
      const result = services.deleteApiKey({ provider: body.provider || 'gemini', requestId });
      sendJson(res, 200, result);
      return true;
    }
    if (method === 'POST' && pathname === '/api/llm/test') {
      if (!keyRequestAllowed(req)) throw Object.assign(new Error('csrf_or_local_required'), { status: 403 });
      if (keyRateLimited('test', 10)) throw Object.assign(new Error('rate_limited'), { status: 429 });
      const body = await readJson(req).catch(() => ({}));
      if (body.provider !== undefined && body.provider !== null && !['gemini', 'deepseek'].includes(body.provider)) {
        throw Object.assign(new Error('invalid_llm_provider'), { status: 400 });
      }
      const result = await services.testApiKey({ provider: body.provider || null, requestId });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/verbs/pool') {
      sendJson(res, 200, services.verbPool());
      return true;
    }

    // 课程解锁规则收紧：POST /api/lessons/:id/unlock 已移除，
    // 唯一解锁方式是前一课全部生词学完（services.ensureLessonUnlocks 自动完成）。

    if (method === 'GET' && pathname === '/api/conjugation/verbs') {
      const q = String(url.searchParams.get('q') || '').trim();
      const status = url.searchParams.get('status') || (q ? 'all' : 'learned');
      if (!['learned', 'unlearned', 'all'].includes(status)) throw Object.assign(new Error('invalid_status'), { status: 400 });
      const verbs = services.conjugationVerbs({ status, q });
      sendJson(res, 200, { verbs, query: q, status, count: verbs.length });
      return true;
    }
    if (method === 'POST' && pathname === '/api/conjugation/sessions') {
      const body = await readJson(req);
      sendJson(res, 200, services.createConjugationSession(body, { requestId }));
      return true;
    }
    let conjugationMatch = pathname.match(/^\/api\/conjugation\/sessions\/([^/]+)$/);
    if (method === 'GET' && conjugationMatch) {
      sendJson(res, 200, services.getConjugationSession(decodeURIComponent(conjugationMatch[1]), { requestId }));
      return true;
    }
    conjugationMatch = pathname.match(/^\/api\/conjugation\/sessions\/([^/]+)\/answers$/);
    if (method === 'POST' && conjugationMatch) {
      const body = await readJson(req);
      sendJson(res, 200, services.answerConjugationSession(
        decodeURIComponent(conjugationMatch[1]), body, { requestId },
      ));
      return true;
    }

    if (method === 'GET' && pathname === '/api/sprint/active') {
      sendJson(res, 200, { active: services.getActiveSprint() });
      return true;
    }
    if (method === 'POST' && pathname === '/api/sprint/start') {
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, services.startSprint({ ...body, requestId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sprint/next') {
      const body = await readJson(req);
      sendJson(res, 200, services.nextSprintItem(body.sprint_id));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sprint/answer') {
      const body = await readJson(req);
      const result = await services.answerSprintItem({ ...body, requestId });
      sendJson(res, 200, result);
      return true;
    }
    if (method === 'POST' && pathname === '/api/sprint/abandon') {
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, services.abandonSprint(body.sprint_id));
      return true;
    }

    if (method === 'GET' && pathname === '/api/drill/catalog') {
      if (!drill) throw Object.assign(new Error('drill_unavailable'), { status: 503 });
      const rawLesson = url.searchParams.get('lesson_id');
      const lessonId = rawLesson === 'course' ? 'course' : (Number(rawLesson) || 98);
      sendJson(res, 200, drill.catalog({ lessonId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/drill/start') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!drill) throw Object.assign(new Error('drill_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      const rawLesson = body.lesson_id;
      const lessonId = rawLesson === 'course' ? 'course' : (Number(rawLesson) || 98);
      sendJson(res, 200, drill.startSession({
        lessonId,
        category: body.category || 'all',
        count: body.count ?? 12,
        onlyUncleared: body.only_uncleared !== false,
        wordIds: Array.isArray(body.word_ids) ? body.word_ids : null,
      }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/drill/next') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!drill) throw Object.assign(new Error('drill_unavailable'), { status: 503 });
      const body = await readJson(req);
      sendJson(res, 200, drill.nextQuestion(body.session_id));
      return true;
    }
    if (method === 'POST' && pathname === '/api/drill/answer') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!drill) throw Object.assign(new Error('drill_unavailable'), { status: 503 });
      const body = await readJson(req);
      sendJson(res, 200, drill.submitAnswer(body.session_id, {
        questionId: body.question_id,
        answer: body.answer,
      }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/drill/reset') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!drill) throw Object.assign(new Error('drill_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, drill.resetProgress({
        lessonId: Number(body.lesson_id) || 98,
        category: body.category || 'all',
      }));
      return true;
    }

    if (method === 'GET' && pathname === '/api/dictee/sessions') {
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      const limit = Number(url.searchParams.get('limit')) || 20;
      const category = url.searchParams.get('category') || null;
      sendJson(res, 200, dictee.listSessions({ limit, category }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/dictee/sessions') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      const voice = body.voice || services.bootstrap?.()?.settings?.tts_voice || 'denise';
      const created = await dictee.createSession({
        topic: body.topic || 'random',
        lengthPreset: body.length_preset || 'medium',
        voice,
        requestId,
      });
      sendJson(res, 200, created);
      return true;
    }
    const dicteeAudioMatch = pathname.match(/^\/api\/dictee\/sessions\/([^/]+)\/audio$/);
    if (dicteeAudioMatch && (method === 'GET' || method === 'HEAD')) {
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      const audioPath = dictee.getAudioPath(decodeURIComponent(dicteeAudioMatch[1]));
      const stat = await fsp.stat(audioPath);
      const total = stat.size;
      const rangeHeader = String(req.headers.range || '').trim();
      if (rangeHeader) {
        const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
        if (!m || (!m[1] && !m[2])) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return true;
        }
        let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
        let end = m[1] && m[2] ? Number(m[2]) : (total - 1);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return true;
        }
        end = Math.min(total - 1, end);
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': chunkLen,
          'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') { res.end(); return true; }
        const fh = await fsp.open(audioPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(chunkLen);
          await fh.read(buf, 0, chunkLen, start);
          res.end(buf);
        } finally {
          await fh.close();
        }
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Content-Length': total,
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') { res.end(); return true; }
      const fullBuf = await fsp.readFile(audioPath);
      res.end(fullBuf);
      return true;
    }
    const dicteeSubmitMatch = pathname.match(/^\/api\/dictee\/sessions\/([^/]+)\/submit$/);
    if (dicteeSubmitMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      const body = await readJson(req, 12 * 1024 * 1024);
      const graded = await dictee.submitAnswer(decodeURIComponent(dicteeSubmitMatch[1]), {
        submissionType: body.submission_type || 'photo',
        typedText: body.typed_text || '',
        images: Array.isArray(body.images) ? body.images : [],
        requestId,
      });
      sendJson(res, 200, graded);
      return true;
    }
    const dicteeResetMatch = pathname.match(/^\/api\/dictee\/sessions\/([^/]+)\/reset$/);
    if (dicteeResetMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      sendJson(res, 200, dictee.resetSession(decodeURIComponent(dicteeResetMatch[1])));
      return true;
    }
    const dicteeDetailMatch = pathname.match(/^\/api\/dictee\/sessions\/([^/]+)$/);
    if (dicteeDetailMatch && method === 'GET') {
      if (!dictee) throw Object.assign(new Error('dictee_unavailable'), { status: 503 });
      sendJson(res, 200, dictee.getSession(decodeURIComponent(dicteeDetailMatch[1])));
      return true;
    }

    if (method === 'GET' && pathname === '/api/articles') {
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      sendJson(res, 200, articles.listArticles());
      return true;
    }
    if (method === 'POST' && pathname === '/api/articles/ocr') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req, 12 * 1024 * 1024);
      sendJson(res, 200, await articles.ocrImages({
        images: Array.isArray(body.images) ? body.images : [],
        requestId,
      }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/articles') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req, 1024 * 1024);
      sendJson(res, 200, await articles.createArticle({
        title: body.title || '',
        lessonNo: body.lesson_no ?? null,
        rawText: body.raw_text || '',
        sectionsInput: Array.isArray(body.sections) ? body.sections : null,
        sourceType: body.source_type || 'text',
        requestId,
      }));
      return true;
    }
    const articleQuizAnswerMatch = pathname.match(/^\/api\/articles\/quiz\/([^/]+)\/answer$/);
    if (articleQuizAnswerMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req);
      sendJson(res, 200, await articles.submitQuizAnswer(decodeURIComponent(articleQuizAnswerMatch[1]), {
        questionId: body.question_id,
        answer: body.answer,
        requestId,
      }));
      return true;
    }
    const articleCollectMatch = pathname.match(/^\/api\/articles\/([^/]+)\/collect-vocab$/);
    if (articleCollectMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, articles.collectVocabToDrill(decodeURIComponent(articleCollectMatch[1]), {
        vocabIds: Array.isArray(body.vocab_ids) ? body.vocab_ids : [],
      }));
      return true;
    }
    const articleReEvalMatch = pathname.match(/^\/api\/articles\/([^/]+)\/re-evaluate$/);
    if (articleReEvalMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      sendJson(res, 200, articles.reEvaluateArticle(decodeURIComponent(articleReEvalMatch[1])));
      return true;
    }
    const articleQuizStartMatch = pathname.match(/^\/api\/articles\/([^/]+)\/quiz\/start$/);
    if (articleQuizStartMatch && method === 'POST') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, articles.startQuiz({
        articleId: decodeURIComponent(articleQuizStartMatch[1]),
        stage: Number(body.stage) || 1,
        sequence: Boolean(body.sequence),
        scope: body.scope || 'auto',
      }));
      return true;
    }
    const articleDetailMatch = pathname.match(/^\/api\/articles\/([^/]+)$/);
    if (articleDetailMatch && method === 'GET') {
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      sendJson(res, 200, articles.getArticle(decodeURIComponent(articleDetailMatch[1])));
      return true;
    }
    if (articleDetailMatch && method === 'PATCH') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, articles.updateArticle(decodeURIComponent(articleDetailMatch[1]), {
        title: body.title,
        lessonNo: body.lesson_no,
        pinnedSentences: body.pinned_sentences,
      }));
      return true;
    }
    if (articleDetailMatch && method === 'DELETE') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!articles) throw Object.assign(new Error('articles_unavailable'), { status: 503 });
      sendJson(res, 200, articles.deleteArticle(decodeURIComponent(articleDetailMatch[1])));
      return true;
    }

    if (method === 'POST' && pathname === '/api/sessions/words/start') {
      const body = await readJson(req).catch(() => ({}));
      const mode = ['new', 'review', 'mixed', 'weakness', 'triage'].includes(body.mode) ? body.mode : 'mixed';
      // 词数成为会话参数（5–100，非法/缺省由服务端回落默认词数）。
      const words = Number.isFinite(Number(body.words)) && Number(body.words) > 0
        ? Math.round(Number(body.words)) : null;
      const focusCategory = ['gender', 'elision', 'accent', 'spelling', 'verb_person', 'preposition'].includes(body.focus_category)
        ? body.focus_category : null;
      const scope = ['auto', 'course', 'l98'].includes(body.scope) ? body.scope : 'auto';
      const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim() : null;
      const lessonId = Number.isFinite(Number(body.lesson_id)) && Number(body.lesson_id) > 0
        ? Math.round(Number(body.lesson_id)) : null;
      const discover = Boolean(body.discover);
      sendJson(res, 200, services.startWords({
        requestId, mode, words, focusCategory, scope, category, lessonId, discover,
        capabilities: body.capabilities || {},
      }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/words/next') {
      const body = await readJson(req);
      sendJson(res, 200, services.nextWord(body.session_id, { requestId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/words/answer') {
      const body = await readJson(req);
      const result = await services.answerWord(body, { requestId });
      sendJson(res, 200, result);
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/words/reveal') {
      const body = await readJson(req);
      sendJson(res, 200, services.revealWord(body.question_id, { requestId, sessionId: body.session_id }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/words/zh-hint') {
      const body = await readJson(req);
      sendJson(res, 200, services.zhHintWord(body.question_id, { requestId, sessionId: body.session_id }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/words/effort') {
      const body = await readJson(req);
      sendJson(res, 200, services.recordEffort(body, { requestId }));
      return true;
    }

    if (method === 'GET' && pathname === '/api/tts/status') {
      sendJson(res, 200, tts ? tts.status() : { available: false });
      return true;
    }
    if (method === 'GET' && pathname === '/api/tts/audio') {
      if (!tts) throw Object.assign(new Error('tts_unavailable'), { status: 503 });
      const text = String(url.searchParams.get('text') || '');
      const voice = url.searchParams.get('voice') || services.bootstrap?.()?.settings?.tts_voice || 'denise';
      const tier = url.searchParams.get('tier') || 'normal';
      const scope = url.searchParams.get('scope') || null;
      const hAspire = url.searchParams.get('h_aspire') === '1';
      const result = await tts.synthesize({ text, voice, tier, scope, hAspire });
      const audioBytes = await fsp.readFile(result.file);
      res.writeHead(200, {
        'Content-Type': result.mime,
        'Content-Length': audioBytes.length,
        'X-TTS-Provider': result.provider,
        'X-TTS-Cached': result.cached ? '1' : '0',
        'Cache-Control': result.provider === 'edge' ? 'public, max-age=31536000, immutable' : 'no-store',
      });
      res.end(audioBytes);
      return true;
    }
    if (method === 'POST' && pathname === '/api/tts/prefetch') {
      if (!tts) {
        sendJson(res, 202, { ok: false, queued: 0 });
        return true;
      }
      const body = await readJson(req).catch(() => ({}));
      const voice = body.voice || 'denise';
      const queued = tts.prefetch(Array.isArray(body.items) ? body.items : [], { voice });
      sendJson(res, 202, { ok: true, queued });
      return true;
    }

    if (method === 'POST' && pathname === '/api/sessions/verbs/start') {
      sendJson(res, 200, services.startVerbs({ requestId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/verbs/next') {
      const body = await readJson(req);
      sendJson(res, 200, services.nextVerb(body.session_id, { requestId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/sessions/verbs/answer') {
      const body = await readJson(req);
      sendJson(res, 200, services.answerVerb(body, { requestId }));
      return true;
    }

    if (method === 'GET' && pathname === '/api/activity/buffer') {
      const activityId = url.searchParams.get('activity_id') || 'prepositions';
      sendJson(res, 200, { ok: true, buffer: services.activityBuffer(activityId) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/activity/prefetch') {
      const body = await readJson(req).catch(() => ({}));
      const activityId = body.activity_id || url.searchParams.get('activity_id') || 'prepositions';
      const result = services.activityPrefetch({ activityId, requestId });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }
    if (method === 'GET' && pathname === '/api/activities') {
      sendJson(res, 200, { activities: services.listActivities() });
      return true;
    }
    const activityMatch = pathname.match(/^\/api\/activities\/([^/]+)\/(pool|next|answer)$/);
    if (activityMatch) {
      const activityId = decodeURIComponent(activityMatch[1]);
      const action = activityMatch[2];
      if (method === 'GET' && action === 'pool') {
        const result = await services.activityPool({ activityId, requestId });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && action === 'next') {
        const body = await readJson(req).catch(() => ({}));
        const result = await services.activityNext({ activityId, requestId, sessionId: body.session_id });
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && action === 'answer') {
        const body = await readJson(req);
        const result = await services.activityAnswer({ ...body, activityId, requestId, sessionId: body.session_id });
        sendJson(res, 200, result);
        return true;
      }
    }

    if (method === 'GET' && pathname === '/api/export') {
      const payload = services.exportData();
      sendJson(res, 200, payload, { 'Content-Disposition': `attachment; filename="francais-backup-${new Date().toISOString().slice(0, 10)}.json"` });
      return true;
    }
    if (method === 'POST' && pathname === '/api/import') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      const body = await readJson(req, 20 * 1024 * 1024);
      sendJson(res, 200, services.importData(body, { requestId }));
      return true;
    }
    if (method === 'POST' && pathname === '/api/reset') {
      if (!learnerWriteAllowed(req)) throw Object.assign(new Error('forbidden'), { status: 403 });
      const body = await readJson(req);
      if (body.confirm !== 'RESET') {
        throw Object.assign(new Error('confirm_required'), { status: 400 });
      }
      sendJson(res, 200, services.resetData({ requestId }));
      return true;
    }

    if (method === 'GET' && pathname === '/api/debug/status') {
      if (!debugAllowed(req)) { sendJson(res, 404, { error: 'debug_disabled' }); return true; }
      sendJson(res, 200, {
        enabled: true,
        verbose: logger.isVerbose(),
        entries: logger.size(),
        clients: logger.clientCount(),
        log_file: logger.logFilePath(),
        llm: services.llmInfo(),
      });
      return true;
    }
    if (method === 'GET' && pathname === '/api/debug/logs/stream') {
      sseHandler(req, res, requestId);
      return true;
    }
    if (method === 'GET' && pathname === '/api/debug/logs/download') {
      if (!debugAllowed(req)) { sendJson(res, 404, { error: 'debug_disabled' }); return true; }
      const lines = logger.getEntries().map((e) => JSON.stringify(e)).join('\n');
      sendText(res, 200, `${lines}\n`, 'application/x-ndjson; charset=utf-8', {
        'Content-Disposition': 'attachment; filename="debug-log.jsonl"',
      });
      return true;
    }
    if (method === 'POST' && pathname === '/api/debug/logs/clean') {
      if (!debugAllowed(req)) { sendJson(res, 404, { error: 'debug_disabled' }); return true; }
      const removed = await logger.clearFiles();
      logger.info('debug.logs.clean', { module: 'debug', requestId, data: { removed } });
      sendJson(res, 200, { ok: true, removed });
      return true;
    }
    if (method === 'POST' && pathname === '/api/debug/client-log') {
      if (!debugAllowed(req)) { sendJson(res, 404, { error: 'debug_disabled' }); return true; }
      const body = await readJson(req);
      sendJson(res, 200, services.clientLog(body, { requestId }));
      return true;
    }

    return false;
  }

  async function handler(req, res) {
    const started = Date.now();
    const requestId = (req.headers['x-request-id'] && String(req.headers['x-request-id']).slice(0, 80))
      || `req_${crypto.randomUUID()}`;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    applyCorsHeaders(req, res);
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    try {
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        const authorized = !accessTokenRequired()
          || url.pathname === '/api/health'
          || verifyAccessToken(req);
        if (!authorized) {
          sendJson(res, 401, { error: 'unauthorized', auth_required: true, request_id: requestId });
          return;
        }
        const handled = await handleApi(req, res, url, requestId);
        if (!handled) sendJson(res, 404, { error: 'not_found' });
        logger.info('api.request', {
          module: 'api', requestId, route: url.pathname, durationMs: Date.now() - started,
          message: `${req.method} ${url.pathname}`, data: { status: res.statusCode },
        });
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (url.pathname === '/admin' || url.pathname === '/admin/' || url.pathname === '/admin/setup'
          || url.pathname === '/admin/words' || url.pathname === '/admin/imports'
          || url.pathname === '/admin/activities/preposition-cloze') {
          await serveStatic(req, res, '/admin/index.html');
          return;
        }
        await serveStatic(req, res, url.pathname);
        return;
      }
      sendText(res, 405, 'Method not allowed');
    } catch (error) {
      let status = error.status;
      if (!status) {
        const msg = String(error.message || '');
        if (msg === 'llm_timeout') status = 504;
        else if (msg === 'llm_rate_limited' || msg === 'llm_daily_limit') status = 429;
        else if (msg === 'llm_unavailable' || msg === 'llm_circuit_open') status = 503;
        else if (['llm_json_parse', 'llm_output_truncated', 'llm_schema_invalid', 'llm_failed'].includes(msg) || /^llm_http_/.test(msg)) status = 502;
        else status = 500;
      }
      const detail = truncate(String(error.detail || error.upstreamMessage || ''), 200);
      if (status >= 500) {
        logger.error('error.unhandled', {
          module: 'api', requestId, route: url.pathname,
          message: error.message,
          data: { error_type: error.name, status, ...(detail ? { detail } : {}), stack: truncate(error.stack || '', 1200) },
        });
      } else {
        logger.warn('api.error', {
          module: 'api', requestId, route: url.pathname,
          data: { error: error.message, status, ...(detail ? { detail } : {}) },
        });
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: error.message, ...(detail ? { detail } : {}), request_id: requestId });
      } else {
        res.end();
      }
    }
  }

  return { handler, debugAllowed };
}
