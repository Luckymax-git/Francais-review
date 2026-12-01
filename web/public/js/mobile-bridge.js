/**
 * 移动端 / 云端桥接层：
 * - 服务器连接地址与访问口令可视化弹窗 + /api/health 连通性检测
 * - Capacitor 原生运行环境探测与 @capgo/capacitor-updater 双层自动更新（小更新热下载 zip / 大更新提示 APK）
 */
import { el, toast } from './ui.js';
import { getAuthHeaders, getConnectionConfig, resolveApiUrl, setConnectionConfig } from './api.js';

let cachedConfig = null;

export function isNativeApp() {
  try {
    return Boolean(typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.());
  } catch {
    return false;
  }
}

function getUpdaterPlugin() {
  try {
    return window?.Capacitor?.Plugins?.CapacitorUpdater || null;
  } catch {
    return null;
  }
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export async function loadMobileConfig() {
  if (cachedConfig) return cachedConfig;
  if (typeof fetch !== 'function') {
    cachedConfig = { webVersion: '2.10.0', nativeVersion: '1.0.0', minNativeVersion: '1.0.0', manifestUrl: '' };
    return cachedConfig;
  }
  try {
    const res = await fetch('./mobile-config.json', { cache: 'no-store' });
    if (res.ok) {
      cachedConfig = await res.json();
      return cachedConfig;
    }
  } catch { /* desktop web 环境下不存在 mobile-config.json，属正常 */ }
  cachedConfig = { webVersion: '2.10.0', nativeVersion: '1.0.0', minNativeVersion: '1.0.0', manifestUrl: '' };
  return cachedConfig;
}

export async function testServerHealth({ baseUrl = '', token = '' } = {}) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const healthUrl = cleanUrl ? `${cleanUrl}/api/health` : '/api/health';
  const healthRes = await fetch(healthUrl, { cache: 'no-store' });
  if (!healthRes.ok) throw new Error(`健康检查失败 (HTTP ${healthRes.status})`);
  const health = await healthRes.json();

  if (health.auth_required) {
    const bootUrl = cleanUrl ? `${cleanUrl}/api/bootstrap` : '/api/bootstrap';
    const headers = token ? { 'X-App-Token': String(token).trim() } : {};
    const bootRes = await fetch(bootUrl, { headers, cache: 'no-store' });
    if (bootRes.status === 401) throw new Error('服务器连通成功，但访问口令不正确');
    if (!bootRes.ok) throw new Error(`口令验证异常 (HTTP ${bootRes.status})`);
  }
  return health;
}

export async function checkForAppUpdate({ silent = true } = {}) {
  const cfg = await loadMobileConfig();
  if (!cfg.manifestUrl || cfg.githubRepo === 'OWNER/REPO') {
    if (!silent) toast('尚未配置 GitHub Releases 更新仓库，请先在 mobile/release-meta.json 填写 githubRepo。');
    return { kind: 'unconfigured', cfg };
  }
  try {
    const res = await fetch(cfg.manifestUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();
    const minNative = manifest.minNativeVersion || cfg.minNativeVersion || '1.0.0';
    if (compareSemver(cfg.nativeVersion || '1.0.0', minNative) < 0) {
      return { kind: 'apk', manifest, cfg };
    }
    if (compareSemver(manifest.webVersion, cfg.webVersion || '0.0.0') > 0) {
      return { kind: 'web', manifest, cfg };
    }
    return { kind: 'up_to_date', manifest, cfg };
  } catch (error) {
    if (!silent) toast(`检查更新失败：${error.message}`, { type: 'err' });
    return { kind: 'error', error: error.message, cfg };
  }
}

export async function applyWebHotUpdate(manifest) {
  if (!manifest?.bundleUrl) throw new Error('缺少热更新包下载地址');
  const updater = getUpdaterPlugin();
  if (!updater) {
    toast('当前为桌面浏览器环境，请直接刷新页面或重启本地服务获取最新网页。');
    return { applied: false, reason: 'not_native' };
  }
  toast(`正在下载前端热更新 v${manifest.webVersion}…`, { timeout: 6000 });
  const downloaded = await updater.download({
    url: manifest.bundleUrl,
    version: String(manifest.webVersion || ''),
  });
  await updater.set({ id: downloaded.id });
  return { applied: true, bundle: downloaded };
}

export function openConnectionModal({ ctx = null, reason = '', onSaved = null } = {}) {
  const previousFocus = document.activeElement;
  const current = getConnectionConfig();
  const titleId = `conn-modal-${Date.now().toString(36)}`;

  const urlInput = el('input', {
    class: 'text-input',
    type: 'url',
    value: current.baseUrl,
    placeholder: '留空使用当前同源；手机端填 https://francais-review-luckymax.fly.dev',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  let urlEdited = false;
  urlInput.addEventListener('input', () => { urlEdited = true; });
  if (!current.baseUrl && isNativeApp()) {
    loadMobileConfig().then((cfg) => {
      if (!urlEdited && !urlInput.value && cfg?.defaultServerUrl && urlInput.isConnected) {
        urlInput.value = cfg.defaultServerUrl;
      }
    }).catch(() => {});
  }
  const tokenInput = el('input', {
    class: 'text-input',
    type: 'password',
    value: current.token,
    placeholder: '若服务器开启 APP_ACCESS_TOKEN 请在此填写口令',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const statusLine = el('div', { class: 'small muted', style: 'min-height:20px' }, '');

  const dialog = el('dialog', { class: 'confirm-dialog', 'aria-labelledby': titleId },
    el('div', { class: 'confirm-inner' },
      el('h3', { id: titleId }, '云端服务器与访问口令设置'),
      reason ? el('p', { class: 'small muted' }, reason) : null,
      el('div', { style: 'display:flex;flex-direction:column;gap:10px;margin:12px 0' },
        el('label', { class: 'small' }, el('strong', {}, '服务器地址（Base URL）'), urlInput),
        el('label', { class: 'small' }, el('strong', {}, '访问口令（APP_ACCESS_TOKEN）'), tokenInput),
        statusLine,
      ),
      el('div', { class: 'confirm-actions' },
        el('button', {
          class: 'btn', type: 'button',
          onclick: async () => {
            statusLine.textContent = '正在测试连接与唤醒云端服务…';
            try {
              const health = await testServerHealth({ baseUrl: urlInput.value, token: tokenInput.value });
              statusLine.textContent = `✓ 连接成功（v${health.version} · Schema v${health.schema_version ?? '?'}）`;
            } catch (err) {
              statusLine.textContent = `✗ ${err.message}`;
            }
          },
        }, '测试连接'),
        el('button', {
          class: 'btn', type: 'button',
          onclick: () => dialog.close(),
        }, '取消'),
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            setConnectionConfig({ baseUrl: urlInput.value, token: tokenInput.value });
            dialog.close();
            toast('服务器配置已保存，正在重连…', { type: 'ok' });
            if (onSaved) await onSaved();
            else if (ctx?.refreshBootstrap) await ctx.refreshBootstrap();
          },
        }, '保存并连接'),
      ),
    ),
  );

  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dialog.close(); });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}

export async function initMobileBridge(ctx) {
  const updater = getUpdaterPlugin();
  if (updater?.notifyAppReady) {
    updater.notifyAppReady().catch(() => {});
  }
  if (!isNativeApp()) return;
  const check = await checkForAppUpdate({ silent: true });
  if (check.kind === 'web') {
    toast(`发现界面热更新 v${check.manifest.webVersion}，可在「设置 → 云端连接与客户端更新」一键应用。`, { timeout: 6000 });
  } else if (check.kind === 'apk') {
    toast(`发现新版客户端 APK v${check.manifest.nativeVersion}，请前往「设置」下载安装。`, { type: 'ok', timeout: 7000 });
  }
}

export { getAuthHeaders, getConnectionConfig, resolveApiUrl, setConnectionConfig };
