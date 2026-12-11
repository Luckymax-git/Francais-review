import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  parseWindowsProxyServer,
  shouldBypassProxy,
  readWindowsSystemProxy,
  resolveProxyForUrl,
  createProxyFetch,
} from '../server/proxy-fetch.mjs';

test('parseWindowsProxyServer 与 shouldBypassProxy 正确解析 Windows 代理与绕过规则', () => {
  assert.equal(parseWindowsProxyServer('127.0.0.1:7900', 'https:'), 'http://127.0.0.1:7900/');
  assert.equal(parseWindowsProxyServer('http://127.0.0.1:7900', 'https:'), 'http://127.0.0.1:7900/');
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7900;socks=127.0.0.1:7901', 'https:'),
    'http://127.0.0.1:7900/',
  );
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7900', 'http:'),
    'http://127.0.0.1:7897/',
  );
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:1080', 'https:'), null);

  assert.equal(shouldBypassProxy('127.0.0.1', ''), true);
  assert.equal(shouldBypassProxy('localhost', ''), true);
  assert.equal(shouldBypassProxy('::1', ''), true);
  assert.equal(shouldBypassProxy('intranet', '<local>'), true);
  assert.equal(shouldBypassProxy('generativelanguage.googleapis.com', '*.internal;<local>'), false);
  assert.equal(shouldBypassProxy('generativelanguage.googleapis.com', '*.googleapis.com'), true);

  const parsed = readWindowsSystemProxy({
    execFileSyncImpl: () => [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7900',
      '    ProxyOverride    REG_SZ    localhost;127.*;<local>',
    ].join('\r\n'),
  });
  assert.deepEqual(parsed, {
    enabled: true,
    server: '127.0.0.1:7900',
    override: 'localhost;127.*;<local>',
  });
});

test('resolveProxyForUrl 支持环境变量、Windows 系统代理、LLM_NO_SYSTEM_PROXY 与环回旁路', () => {
  const sysProxy = { enabled: true, server: '127.0.0.1:7900', override: '127.*;<local>' };

  // 1. 显式环境变量优先
  assert.equal(
    resolveProxyForUrl('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:8888' },
      platform: 'win32',
      systemProxy: sysProxy,
    }),
    'http://127.0.0.1:8888/',
  );

  // 2. 无环境变量时回退到 Windows 系统代理
  assert.equal(
    resolveProxyForUrl('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
      env: {},
      platform: 'win32',
      systemProxy: sysProxy,
    }),
    'http://127.0.0.1:7900/',
  );

  // 3. LLM_NO_SYSTEM_PROXY=1 禁止使用系统代理
  assert.equal(
    resolveProxyForUrl('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
      env: { LLM_NO_SYSTEM_PROXY: '1' },
      platform: 'win32',
      systemProxy: sysProxy,
    }),
    null,
  );

  // 4. 环回地址始终直连
  assert.equal(
    resolveProxyForUrl('http://127.0.0.1:8123/api/health', {
      env: { HTTP_PROXY: 'http://127.0.0.1:7900' },
      platform: 'win32',
      systemProxy: sysProxy,
    }),
    null,
  );
});

test('createProxyFetch 可通过本地 HTTP 代理转发 POST JSON、透传 AbortError，并在代理拒绝连接时回退直连', async () => {
  const received = [];
  const proxyServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, via: 'mock-proxy' }));
    });
  });

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();

  try {
    const pFetch = createProxyFetch({
      env: {},
      platform: 'win32',
      systemProxyReader: () => ({ enabled: true, server: `127.0.0.1:${port}`, override: '<local>' }),
    });
    assert.equal(
      pFetch.inspectProxy('https://generativelanguage.googleapis.com'),
      `http://127.0.0.1:${port}`,
    );

    const resp = await pFetch('http://example.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
      body: JSON.stringify({ hello: 'gemini' }),
    });
    assert.equal(resp.ok, true);
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.deepEqual(json, { ok: true, via: 'mock-proxy' });
    assert.equal(received.length, 1);
    assert.equal(received[0].url, 'http://example.invalid/v1/chat/completions');
    assert.equal(received[0].auth, 'Bearer test-key');
    assert.equal(received[0].body, JSON.stringify({ hello: 'gemini' }));

    // 预中止信号应立即抛 AbortError
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => pFetch('http://example.invalid/v1/models', { signal: ac.signal }),
      (err) => err?.name === 'AbortError',
    );
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }

  // 代理端口关闭后应自动降级到 fallbackFetch
  let fallbackCalled = false;
  const fallbackFetch = createProxyFetch({
    env: {},
    platform: 'win32',
    systemProxyReader: () => ({ enabled: true, server: `127.0.0.1:${port}`, override: '' }),
    fallbackFetch: async (url) => {
      fallbackCalled = true;
      return { ok: true, status: 200, text: async () => `direct:${url}`, json: async () => ({ direct: true }) };
    },
  });
  const res = await fallbackFetch('http://example.invalid/ping');
  assert.equal(fallbackCalled, true);
  assert.equal(res.status, 200);
});
