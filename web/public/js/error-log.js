/**
 * 客户端持久化错误日志环缓冲区（零外部依赖，自动脱敏，支持手机端诊断导出）。
 */

const LOG_STORAGE_KEY = 'fr_client_error_logs_v1';
const MAX_LOG_ENTRIES = 120;
const MAX_STORAGE_BYTES = 80 * 1024;
let hooksInstalled = false;

/**
 * 脱敏字符串或对象中的凭证、口令、API Key 等敏感字段。
 */
export function redactSensitive(value, depth = 0) {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value
      .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
      .replace(/sk-[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
      .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]')
      .replace(/([?&](?:token|key|secret)=)[^&\s]+/gi, '$1[REDACTED]')
      .replace(/(x-app-token\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
      .slice(0, 800);
  }
  if (depth >= 4) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactSensitive(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (/^(token|password|secret|authorization|x-app-token|api_key|apikey)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitive(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitive(String(value));
}

function getStorage() {
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function readStoredEntries() {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredEntries(entries) {
  const storage = getStorage();
  if (!storage) return;
  let trimmed = entries.slice(-MAX_LOG_ENTRIES);
  try {
    let serialized = JSON.stringify(trimmed);
    while (serialized.length > MAX_STORAGE_BYTES && trimmed.length > 1) {
      trimmed = trimmed.slice(Math.ceil(trimmed.length / 4));
      serialized = JSON.stringify(trimmed);
    }
    storage.setItem(LOG_STORAGE_KEY, serialized);
  } catch { /* 存储配额满时静默忽略 */ }
}

/**
 * 捕获一条客户端错误日志并持久化到 localStorage 环缓冲区（自动脱敏）。
 */
export function captureClientError(category, message, detail = {}, { level = 'ERROR' } = {}) {
  let route = '';
  try {
    if (typeof location !== 'undefined' && location?.hash) route = String(location.hash).slice(0, 80);
  } catch { /* ignore */ }

  const entry = {
    id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ts: new Date().toISOString(),
    level: String(level || 'ERROR').toUpperCase(),
    category: String(category || 'app').slice(0, 32),
    route,
    message: redactSensitive(String(message || '')),
    detail: redactSensitive(detail && typeof detail === 'object' ? detail : { raw: detail }),
  };

  const list = readStoredEntries();
  list.push(entry);
  writeStoredEntries(list);
  return entry;
}

/**
 * 读取已保存的客户端错误日志（按时间倒序，最新在前）。
 */
export function getClientErrorLogs() {
  return readStoredEntries().slice().reverse();
}

/**
 * 清空客户端持久化错误日志。
 */
export function clearClientErrorLogs() {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(LOG_STORAGE_KEY);
  } catch { /* ignore */ }
}

/**
 * 格式化可供用户一键复制/反馈的诊断文本报告（绝不包含访问口令或密钥）。
 */
export function formatDiagnosticReport({ webVersion = '', nativeVersion = '', baseUrl = '' } = {}) {
  const logs = getClientErrorLogs();
  const safeBaseUrl = redactSensitive(String(baseUrl || '').replace(/[?#].*$/, '') || '(同源本机)');
  let ua = 'unknown';
  let online = 'unknown';
  let viewport = 'unknown';
  try {
    if (typeof navigator !== 'undefined') {
      ua = navigator.userAgent || 'unknown';
      online = String(navigator.onLine);
    }
    if (typeof window !== 'undefined') {
      viewport = `${window.innerWidth}x${window.innerHeight}`;
    }
  } catch { /* ignore */ }

  const header = [
    '=== 法语复习 客户端诊断日志 ===',
    `导出时间: ${new Date().toISOString()}`,
    `前端版本: ${webVersion || '未知'} | 原生壳版本: ${nativeVersion || '网页端'}`,
    `云端地址: ${safeBaseUrl}`,
    `在线状态: ${online} | 视口: ${viewport}`,
    `UserAgent: ${ua}`,
    `错误条数: ${logs.length}`,
    '',
  ];

  if (!logs.length) {
    header.push('（暂无记录的错误日志）');
    return header.join('\n');
  }

  const lines = logs.slice(0, 40).map((item, idx) => {
    const detailStr = item.detail && Object.keys(item.detail).length
      ? ` | detail=${JSON.stringify(item.detail)}`
      : '';
    return `[${idx + 1}] ${item.ts} [${item.level}/${item.category}] (${item.route || '-'}) ${item.message}${detailStr}`;
  });
  return [...header, ...lines].join('\n');
}

/**
 * 兼容 Android WebView 的一键复制（优先 Clipboard API，降级 textarea + execCommand）。
 */
export async function copyTextReliable(text) {
  const content = String(text ?? '');
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(content);
      return true;
    }
  } catch { /* fallback to execCommand */ }
  if (typeof document === 'undefined' || !document.body) return false;
  const area = document.createElement('textarea');
  area.value = content;
  area.setAttribute('readonly', 'true');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

/**
 * 安装全局错误与未捕获 Promise 拒绝监听器（幂等，无 window 时安全跳过）。
 */
export function installGlobalErrorHooks() {
  if (hooksInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return false;
  }
  hooksInstalled = true;
  window.addEventListener('error', (event) => {
    captureClientError('runtime', event?.message || 'Unhandled error', {
      source: event?.filename || '',
      line: event?.lineno || 0,
      col: event?.colno || 0,
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    captureClientError('promise', reason?.message || String(reason || 'Unhandled rejection'), {
      name: reason?.name || '',
      code: reason?.code || '',
      status: reason?.status ?? null,
    });
  });
  return true;
}
