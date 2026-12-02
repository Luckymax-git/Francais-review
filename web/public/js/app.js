/** 应用入口：引导数据、哈希路由、侧栏状态、调试抽屉。 */
import { get } from './api.js';
import { el, toast } from './ui.js';
import { initMobileBridge, openConnectionModal } from './mobile-bridge.js';
import {
  captureClientError, copyTextReliable, formatDiagnosticReport, installGlobalErrorHooks,
} from './error-log.js';
import { DebugConsole } from './debug.js';
import { DrillView } from './views/drill.js';
import { WordsView } from './views/words.js';
import { SprintView } from './views/sprint.js';
import { VerbsView } from './views/verbs.js';
import { ActivitiesView } from './views/activities.js';
import { SettingsView } from './views/settings.js';
import { ProgressView } from './views/progress.js';

const ROUTES = {
  drill: { view: DrillView, title: '97课速背', nav: 'drill' },
  words: { view: WordsView, title: '单词', nav: 'words' },
  sprint: { view: SprintView, title: '微冲刺', nav: 'sprint' },
  verbs: { view: VerbsView, title: '动词变位', nav: 'verbs' },
  activities: { view: ActivitiesView, title: '活动', nav: 'activities' },
  progress: { view: ProgressView, title: '进度', nav: 'progress' },
  settings: { view: SettingsView, title: '设置', nav: 'settings' },
};

const state = { bootstrap: null, route: 'drill', routeParam: null };
const cache = {};
let currentView = null;
let debug = null;
let debugEnabled = false;
let bootstrapping = false;

const ctx = {
  state,
  cache,
  get debug() { return debug; },
  get routeParam() { return state.routeParam; },
  refreshBootstrap,
  renderAll,
  navigate,
  onDebugChange,
};

function parseRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  const parts = hash.split('?')[0].split('/').filter(Boolean);
  const key = ROUTES[parts[0]] ? parts[0] : 'drill';
  return { key, param: parts[1] === 'session' ? (parts[2] || null) : (parts[1] || null) };
}

function navigate(route) {
  const target = ROUTES[route] ? route : 'drill';
  if (location.hash === `#/${target}`) {
    renderRoute();
    return;
  }
  location.hash = `#/${target}`;
}

function updateShell() {
  const bootstrap = state.bootstrap;
  if (!bootstrap) return;
  const dueBadge = document.getElementById('nav-due');
  const due = bootstrap.totals?.due || 0;
  if (dueBadge) {
    dueBadge.textContent = String(due);
    dueBadge.hidden = due <= 0;
  }
  const daily = bootstrap.daily || {};
  const newUsed = daily.new_used || 0;
  const newLimit = daily.new_limit || 1;
  const reviewUsed = daily.review_used || 0;
  const reviewLimit = daily.review_limit || 1;
  const newEl = document.getElementById('daily-new');
  const reviewEl = document.getElementById('daily-review');
  const newBar = document.getElementById('daily-bar-new');
  const reviewBar = document.getElementById('daily-bar-review');
  if (newEl) newEl.textContent = `${newUsed} / ${newLimit}`;
  if (reviewEl) reviewEl.textContent = `${reviewUsed} / ${reviewLimit}`;
  if (newBar) newBar.style.width = `${Math.min(100, Math.round((newUsed / newLimit) * 100))}%`;
  if (reviewBar) reviewBar.style.width = `${Math.min(100, Math.round((reviewUsed / reviewLimit) * 100))}%`;

  const brandSub = document.querySelector('.brand-text small');
  if (brandSub && Array.isArray(bootstrap.lessons) && bootstrap.lessons.length) {
    const maxLesson = Math.max(...bootstrap.lessons.map((lesson) => lesson.id));
    brandSub.textContent = `新经典法语 1 · 第 1–${maxLesson} 课`;
  }

  document.querySelectorAll('[data-nav]').forEach((link) => {
    link.classList.toggle('active', link.dataset.nav === state.route);
  });
}

async function loadBootstrap() {
  const { data } = await get('/api/bootstrap');
  state.bootstrap = data;
  return data;
}

async function refreshBootstrap({ silent = false } = {}) {
  if (bootstrapping) return;
  bootstrapping = true;
  try {
    await loadBootstrap();
    updateShell();
    if (!silent) renderRoute();
  } catch (error) {
    if (!silent) showBootError(error);
    else toast(error.message, { type: 'err' });
  } finally {
    bootstrapping = false;
  }
}

function showBootError(error) {
  captureClientError('boot', error?.message || '无法加载应用', {
    code: error?.code || '',
    status: error?.status ?? 0,
    request_id: error?.requestId || '',
  });
  const main = document.getElementById('main');
  main.replaceChildren(el('div', { class: 'page' },
    el('div', { class: 'error-box', role: 'alert' },
      el('h3', {}, error?.code === 'unauthorized' ? '需要验证云端访问口令' : '无法加载应用'),
      el('p', {}, error?.message || '请确认本地或云端服务已启动。'),
      error?.requestId ? el('div', { class: 'request-id' }, `request_id: ${error.requestId}`) : null,
      el('div', { class: 'row', style: 'margin-top:14px;gap:10px;flex-wrap:wrap' },
        el('button', { class: 'btn btn-primary', type: 'button', onclick: () => boot() }, '重试连接'),
        el('button', {
          class: 'btn', type: 'button',
          onclick: () => openConnectionModal({
            ctx,
            reason: error?.message || '',
            onSaved: () => boot(),
          }),
        }, '配置云端服务器 / 口令'),
        el('button', {
          class: 'btn', type: 'button',
          onclick: async () => {
            const ok = await copyTextReliable(formatDiagnosticReport());
            toast(ok ? '已复制诊断日志到剪贴板' : '复制失败，请检查剪贴板权限', { type: ok ? 'ok' : 'err' });
          },
        }, '复制错误日志'),
      ),
    ),
  ));
}

function teardownView() {
  if (currentView?.unmount) currentView.unmount();
  currentView = null;
}

async function renderRoute() {
  if (!state.bootstrap) return;
  const parsed = parseRoute();
  const route = parsed.key;
  const changed = route !== state.route || parsed.param !== state.routeParam;
  state.route = route;
  state.routeParam = parsed.param;
  const config = ROUTES[route];
  document.title = `${config.title} · 法语复习`;
  updateShell();
  teardownView();
  const main = document.getElementById('main');
  main.replaceChildren();
  debug?.routeChanged(`#/${route}${parsed.param ? `/${parsed.param}` : ''}`, changed ? 'hash' : 'initial');
  const view = new config.view(ctx);
  currentView = view;
  try {
    await view.mount(main);
  } catch (error) {
    debug?.log('ERROR', 'frontend.view.error', { message: error.message, route }, 'frontend');
    main.replaceChildren(el('div', { class: 'error-box', role: 'alert' },
      el('h3', {}, '页面渲染失败'),
      el('p', {}, error.message),
    ));
  }
  if (changed) {
    main.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  }
}

function renderAll() {
  teardownView();
  renderRoute();
  updateShell();
}

async function initDebug() {
  const urlDebug = new URLSearchParams(location.search).get('debug') === '1';
  const settingDebug = Boolean(state.bootstrap?.settings?.debug_enabled);
  const shouldEnable = urlDebug || settingDebug;
  if (shouldEnable && !debug) {
    debug = new DebugConsole({ enabled: true, route: () => location.hash });
    await debug.init();
    debugEnabled = true;
  } else if (!shouldEnable && debug) {
    debug.dispose();
    debug = null;
    debugEnabled = false;
  }
}

function onDebugChange(enabled) {
  if (enabled && !debug) {
    initDebug().catch(() => {});
  } else if (!enabled && debug) {
    debug.dispose();
    debug = null;
    debugEnabled = false;
  }
}

async function boot() {
  try {
    await loadBootstrap();
    updateShell();
    await initDebug();
    const parsed = parseRoute();
    state.route = parsed.key;
    state.routeParam = parsed.param;
    renderRoute();
    initMobileBridge(ctx).catch(() => {});
  } catch (error) {
    showBootError(error);
  }
}

window.addEventListener('hashchange', () => renderRoute());
window.addEventListener('error', (event) => {
  debug?.log('ERROR', 'frontend.error', {
    message: event.message,
    source: event.filename,
    line: event.lineno,
  }, 'frontend');
});
window.addEventListener('unhandledrejection', (event) => {
  debug?.log('ERROR', 'frontend.unhandledrejection', {
    message: String(event.reason?.message || event.reason),
  }, 'frontend');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.bootstrap) {
    // 回到页面时刷新侧栏统计，不打断当前题目。
    refreshBootstrap({ silent: true }).catch(() => {});
  }
});

installGlobalErrorHooks();
boot();
