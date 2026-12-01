/**
 * 结构化日志 + 内存环形缓冲 + 实时推送（需求第 9 节）。
 * 默认关闭；关闭时不写文件、不产生 DEBUG 输出。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

const LEVELS = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };
const MASK_KEYS = new Set(['expected', 'actual', 'normalized_answer', 'answer_text']);
const SECRET_KEY = /api[_-]?key|apikey|authorization|cookie|password|secret|access[_-]?token|refresh[_-]?token|database_url|encrypted/i;

function offsetFor(timeZone) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    const match = part?.value?.match(/GMT([+-]\d{2}:\d{2})/);
    return match ? match[1] : '+00:00';
  } catch {
    return '+00:00';
  }
}

function timestamp(timeZone) {
  const date = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}.${String(date.getMilliseconds()).padStart(3, '0')}${offsetFor(timeZone)}`;
}

function sanitize(value, { verbose, depth = 0 } = {}) {
  if (depth > 6) return '[deep]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}…[truncated]` : value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, { verbose, depth: depth + 1 }));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) { out[key] = '[redacted]'; continue; }
    if (!verbose && MASK_KEYS.has(key) && typeof val === 'string') {
      out[key] = `[masked:${val.length}]`;
      continue;
    }
    out[key] = sanitize(val, { verbose, depth: depth + 1 });
  }
  return out;
}

export function createLogger({ debug = false, verbose = false, logDir, timeZone = 'Asia/Shanghai', maxEntries = 1000 } = {}) {
  const entries = [];
  const clients = new Set();
  let nextId = 1;
  let fileQueue = Promise.resolve();
  const logFilePath = () => path.join(logDir, `app-${new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date())}.jsonl`);

  async function cleanupFiles() {
    if (!logDir) return;
    try {
      const files = (await fsp.readdir(logDir))
        .filter((name) => /^app-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .map((name) => ({ name, full: path.join(logDir, name) }));
      const stats = [];
      for (const file of files) {
        const stat = await fsp.stat(file.full).catch(() => null);
        if (stat) stats.push({ ...file, ...stat });
      }
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      for (const file of stats) {
        if (file.mtimeMs < cutoff) await fsp.unlink(file.full).catch(() => {});
      }
      let total = stats.filter((f) => f.mtimeMs >= cutoff).reduce((sum, f) => sum + f.size, 0);
      const remaining = stats.filter((f) => f.mtimeMs >= cutoff).sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const file of remaining) {
        if (total <= 100 * 1024 * 1024) break;
        await fsp.unlink(file.full).catch(() => {});
        total -= file.size;
      }
    } catch { /* 日志失败不影响业务 */ }
  }

  if (debug) cleanupFiles();

  async function clearFiles() {
    if (!logDir) return 0;
    let removed = 0;
    try {
      const files = (await fsp.readdir(logDir)).filter((name) => /^app-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
      for (const name of files) {
        await fsp.unlink(path.join(logDir, name)).catch(() => {});
        removed += 1;
      }
    } catch { /* ignore */ }
    return removed;
  }

  function shouldWrite(level) {
    return debug || LEVELS[level] >= LEVELS.WARN;
  }

  function push(entry) {
    entries.push(entry);
    if (entries.length > maxEntries) entries.shift();
  }

  function publish(entry) {
    for (const client of [...clients]) {
      try {
        client.send(entry);
      } catch {
        clients.delete(client);
      }
    }
  }

  function log(level, event, { module = 'app', message = '', requestId = null, sessionId = null, route = null, durationMs = null, data = {} } = {}) {
    if (!shouldWrite(level)) return null;
    const entry = {
      id: nextId += 1,
      ts: timestamp(timeZone),
      level,
      event,
      request_id: requestId,
      session_id: sessionId,
      route,
      module,
      message,
      duration_ms: durationMs,
      data: sanitize(data, { verbose }),
    };
    const json = JSON.stringify(entry);
    if (json.length > 16 * 1024) {
      entry.data = { truncated: true, original_size: json.length };
    }
    push(entry);
    publish(entry);

    if (debug) {
      const line = `${JSON.stringify(entry)}\n`;
      process.stdout.write(line);
      if (logDir) {
        fileQueue = fileQueue
          .then(() => fsp.mkdir(logDir, { recursive: true }))
          .then(() => fsp.appendFile(logFilePath(), line, 'utf8'))
          .catch(() => { /* file failure degrades to stdout */ });
      }
    }
    return entry;
  }

  return {
    debug: (event, opts) => log('DEBUG', event, opts),
    info: (event, opts) => log('INFO', event, opts),
    warn: (event, opts) => log('WARN', event, opts),
    error: (event, opts) => log('ERROR', event, opts),
    log,
    isDebug: () => debug,
    isVerbose: () => verbose,
    getSince: (id) => entries.filter((e) => e.id > Number(id || 0)),
    getEntries: () => [...entries],
    subscribe(send) {
      const client = { send };
      clients.add(client);
      return () => clients.delete(client);
    },
    clientCount: () => clients.size,
    logFilePath,
    cleanupFiles,
    clearFiles,
    async flush() { await fileQueue; },
    size: () => entries.length,
  };
}
