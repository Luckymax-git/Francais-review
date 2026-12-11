/**
 * 零第三方依赖的代理感知 fetch 适配器。
 * - 自动读取环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY）
 * - 在 Windows 上自动检测系统代理（HKCU\...\Internet Settings 的 ProxyEnable / ProxyServer / ProxyOverride），
 *   解决本地代理工具仅开启系统代理而未注入终端环境变量时 Node 原生 fetch() 直连 Gemini 超时的问题。
 */
import http from 'node:http';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const REG_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

function normalizeProxyCandidate(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const candidate = /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.origin + (parsed.username || parsed.password ? '' : '');
  } catch {
    return null;
  }
}

function normalizeProxyCandidateWithAuth(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const candidate = /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeProxyOrigin(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    return new URL(proxyUrl).origin;
  } catch {
    return null;
  }
}

/**
 * 解析 Windows ProxyServer 注册表字符串（支持 "127.0.0.1:7900"、"http://..." 与 "http=...;https=..."）。
 */
export function parseWindowsProxyServer(rawServer, targetProtocol = 'https:') {
  const raw = String(rawServer || '').trim();
  if (!raw) return null;
  const proto = String(targetProtocol || 'https:').replace(/:$/, '').toLowerCase();

  if (raw.includes('=')) {
    const pairs = new Map();
    for (const part of raw.split(/[;\s]+/).filter(Boolean)) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const scheme = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (scheme && val) pairs.set(scheme, val);
    }
    const picked = pairs.get(proto) || (proto === 'https' ? pairs.get('http') : null);
    return picked ? normalizeProxyCandidateWithAuth(picked) : null;
  }

  return normalizeProxyCandidateWithAuth(raw);
}

/**
 * 判断目标主机是否应跳过代理（环回地址与 NO_PROXY / ProxyOverride 规则）。
 */
export function shouldBypassProxy(hostname, noProxyList = '') {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost')) {
    return true;
  }

  const tokens = String(noProxyList || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  for (const token of tokens) {
    if (token === '*') return true;
    if (token === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const noPort = token.replace(/:\d+$/, '');
    if (noPort.startsWith('*.')) {
      const domain = noPort.slice(2);
      if (domain && (host === domain || host.endsWith(`.${domain}`))) return true;
    } else if (noPort.startsWith('.')) {
      const domain = noPort.slice(1);
      if (domain && (host === domain || host.endsWith(`.${domain}`))) return true;
    } else if (host === noPort || host.endsWith(`.${noPort}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 读取 Windows 系统 Internet Settings 中的代理配置（只读，失败时静默降级为未开启）。
 */
export function readWindowsSystemProxy({ execFileSyncImpl = execFileSync } = {}) {
  try {
    const stdout = execFileSyncImpl('reg', ['query', REG_INTERNET_SETTINGS], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    });
    const enableMatch = String(stdout || '').match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const enabled = enableMatch ? parseInt(enableMatch[1], 16) !== 0 : false;
    const serverMatch = String(stdout || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    const server = serverMatch ? serverMatch[1].trim() : '';
    const overrideMatch = String(stdout || '').match(/ProxyOverride\s+REG_SZ\s+(.+)/i);
    const override = overrideMatch ? overrideMatch[1].trim() : '';
    return { enabled, server, override };
  } catch {
    return { enabled: false, server: '', override: '' };
  }
}

/**
 * 解析目标 URL 应当使用的 HTTP 代理 URL；直连返回 null。
 */
export function resolveProxyForUrl(targetUrl, {
  env = process.env,
  platform = process.platform,
  systemProxy = null,
} = {}) {
  let u;
  try {
    u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const noProxyCombined = [
    env?.NO_PROXY,
    env?.no_proxy,
    platform === 'win32' && env?.LLM_NO_SYSTEM_PROXY !== '1' ? systemProxy?.override : '',
  ].filter(Boolean).join(',');

  if (shouldBypassProxy(u.hostname, noProxyCombined)) return null;

  const envCandidates = u.protocol === 'https:'
    ? [env?.HTTPS_PROXY, env?.https_proxy, env?.ALL_PROXY, env?.all_proxy]
    : [env?.HTTP_PROXY, env?.http_proxy, env?.ALL_PROXY, env?.all_proxy];

  for (const cand of envCandidates) {
    const normalized = normalizeProxyCandidateWithAuth(cand);
    if (normalized) return normalized;
  }

  if (platform === 'win32' && env?.LLM_NO_SYSTEM_PROXY !== '1' && systemProxy?.enabled && systemProxy?.server) {
    return parseWindowsProxyServer(systemProxy.server, u.protocol);
  }

  return null;
}

function decodeBody(buf, encodingHeader) {
  const enc = String(encodingHeader || '').trim().toLowerCase();
  if (!buf.length || !enc || enc === 'identity') return buf;
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch { /* fall through with raw buffer */ }
  return buf;
}

function buildFetchResponse({ status, statusText, headersObj, bodyBuf }) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(headersObj || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item));
    } else if (v !== undefined) {
      headers.set(k, String(v));
    }
  }
  const decoded = decodeBody(bodyBuf, headers.get('content-encoding'));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusText || '',
    headers,
    async arrayBuffer() {
      return decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
    },
    async text() {
      return decoded.toString('utf8');
    },
    async json() {
      return JSON.parse(decoded.toString('utf8'));
    },
  };
}

function makeAbortError() {
  return Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
}

function sendViaHttpProxy(targetUrl, proxyUrlString, options = {}) {
  const proxyUrl = new URL(proxyUrlString);
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  const method = String(options.method || 'GET').toUpperCase();
  const headers = {};
  const inHeaders = new Headers(options.headers || {});
  inHeaders.forEach((v, k) => { headers[k] = v; });
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
    headers['accept-encoding'] = 'identity';
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'connection')) {
    headers.connection = 'close';
  }

  let bodyBuf = null;
  if (options.body !== undefined && options.body !== null) {
    bodyBuf = Buffer.isBuffer(options.body)
      ? options.body
      : (options.body instanceof Uint8Array
        ? Buffer.from(options.body.buffer, options.body.byteOffset, options.body.byteLength)
        : Buffer.from(String(options.body), 'utf8'));
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.length);
    }
  }

  const proxyAuth = (proxyUrl.username || proxyUrl.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
    : null;

  return new Promise((resolve, reject) => {
    const signal = options.signal || null;
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }

    let settled = false;
    let connectReq = null;
    let tlsSocket = null;
    let upstreamReq = null;

    const cleanup = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    };

    const fail = (err, { isProxyConnError = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isProxyConnError && err) err._proxyConnectionError = true;
      reject(err);
    };

    const onAbort = () => {
      try { connectReq?.destroy(); } catch { /* ignore */ }
      try { tlsSocket?.destroy(); } catch { /* ignore */ }
      try { upstreamReq?.destroy(); } catch { /* ignore */ }
      fail(makeAbortError());
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const finishUpstream = (req) => {
      upstreamReq = req;
      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(buildFetchResponse({
            status: res.statusCode || 502,
            statusText: res.statusMessage || '',
            headersObj: res.headers,
            bodyBuf: Buffer.concat(chunks),
          }));
        });
        res.on('error', (err) => fail(err));
      });
      req.on('error', (err) => fail(err));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    };

    if (targetUrl.protocol === 'http:') {
      if (proxyAuth && !Object.keys(headers).some((k) => k.toLowerCase() === 'proxy-authorization')) {
        headers['proxy-authorization'] = proxyAuth;
      }
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) {
        headers.host = targetUrl.host;
      }
      const req = http.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method,
        path: targetUrl.href,
        headers,
        agent: false,
      });
      req.on('error', (err) => {
        const code = err?.code || '';
        const isConnErr = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code);
        fail(err, { isProxyConnError: isConnErr });
      });
      finishUpstream(req);
      return;
    }

    // HTTPS 目标走 HTTP CONNECT 隧道 + TLS
    const targetPort = Number(targetUrl.port) || 443;
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const connectHeaders = { Host: authority };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

    connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      agent: false,
    });

    connectReq.on('connect', (proxyRes, socket) => {
      if (settled) {
        try { socket.destroy(); } catch { /* ignore */ }
        return;
      }
      if (proxyRes.statusCode !== 200) {
        try { socket.destroy(); } catch { /* ignore */ }
        fail(new Error(`proxy_connect_${proxyRes.statusCode}`), { isProxyConnError: true });
        return;
      }
      tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket.on('error', (err) => fail(err));

      tlsSocket.once('secureConnect', () => {
        if (settled) {
          try { tlsSocket.destroy(); } catch { /* ignore */ }
          return;
        }
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) {
          headers.host = targetUrl.host;
        }
        const tlsAgent = new http.Agent({ keepAlive: false });
        tlsAgent.createConnection = () => tlsSocket;
        const req = http.request({
          host: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
          method,
          headers,
          agent: tlsAgent,
        });
        finishUpstream(req);
      });
    });

    connectReq.on('error', (err) => {
      const code = err?.code || '';
      const isConnErr = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code);
      fail(err, { isProxyConnError: isConnErr });
    });

    connectReq.end();
  });
}

/**
 * 创建具备系统代理与环境变量代理感知能力的 fetch() 函数。
 */
export function createProxyFetch({
  env = process.env,
  platform = process.platform,
  fallbackFetch = globalThis.fetch,
  logger = null,
  systemProxyReader = null,
  cacheMs = 15_000,
} = {}) {
  const readSysProxy = systemProxyReader || (() => readWindowsSystemProxy());
  let cachedSys = null;
  let cachedAt = 0;

  function getSystemProxy() {
    if (platform !== 'win32' || env?.LLM_NO_SYSTEM_PROXY === '1') return null;
    const now = Date.now();
    if (!cachedSys || (now - cachedAt) >= cacheMs) {
      cachedSys = readSysProxy();
      cachedAt = now;
    }
    return cachedSys;
  }

  function resolveFor(url) {
    return resolveProxyForUrl(url, { env, platform, systemProxy: getSystemProxy() });
  }

  async function proxyFetch(url, options = {}) {
    let targetUrl;
    try {
      targetUrl = url instanceof URL ? url : new URL(String(url));
    } catch {
      return fallbackFetch(url, options);
    }

    const proxyUrl = resolveFor(targetUrl);
    if (!proxyUrl) {
      return fallbackFetch(url, options);
    }

    try {
      return await sendViaHttpProxy(targetUrl, proxyUrl, options);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      if (err?._proxyConnectionError) {
        logger?.warn?.('llm.proxy.fallback_direct', {
          module: 'llm',
          data: { proxy: sanitizeProxyOrigin(proxyUrl), error: String(err.message || err.code || 'proxy_error') },
        });
        return fallbackFetch(url, options);
      }
      throw err;
    }
  }

  proxyFetch.inspectProxy = (sampleUrl) => sanitizeProxyOrigin(resolveFor(sampleUrl));
  proxyFetch.resolveProxyForUrl = resolveFor;
  return proxyFetch;
}

export { normalizeProxyCandidate };
