/** 调试抽屉：前端日志、SSE 实时日志、过滤/暂停/复制/下载。 */
import { el, createDropdown } from './ui.js';
import { newRequestId } from './api.js';

const LEVELS = ['ALL', 'DEBUG', 'INFO', 'WARN', 'ERROR'];

export class DebugConsole {
  constructor({ enabled = false, route = () => location.hash } = {}) {
    this.enabled = enabled;
    this.route = route;
    this.entries = [];
    this.seq = 0;
    this.lastEventId = 0;
    this.serverEnabled = false;
    this.connected = false;
    this.paused = false;
    this.autoscroll = true;
    this.filters = { level: 'ALL', module: 'ALL', q: '' };
    this.reconnectAttempt = 0;
    this.abort = null;
    this.retryTimer = null;
    this.modules = new Set();
    this.dropped = 0;
    this.verbose = false;
    this.maxEntries = 1000;
  }

  async init() {
    if (!this.enabled) return;
    this.buildDom();
    try {
      const res = await fetch('/api/debug/status', { headers: { 'X-Request-Id': newRequestId() } });
      if (res.ok) {
        const status = await res.json();
        this.serverEnabled = true;
        this.verbose = Boolean(status.verbose);
        this.setStatus('connecting');
        this.connect();
      } else {
        this.serverEnabled = false;
        this.setStatus('off');
      }
    } catch {
      this.serverEnabled = false;
      this.setStatus('off');
    }
    this.log('INFO', 'frontend.debug.enabled', { route: this.route(), server: this.serverEnabled }, 'debug');
  }

  buildDom() {
    this.launcher = el('button', {
      class: 'debug-launcher',
      type: 'button',
      'aria-label': '打开调试日志',
      'aria-expanded': 'false',
    },
    el('span', { class: 'dot', id: 'debug-dot' }),
    '调试');

    this.panel = el('section', {
      class: 'debug-panel',
      'aria-label': '调试日志面板',
      hidden: true,
    });

    this.statusEl = el('span', { class: 'debug-status' });
    this.head = el('div', { class: 'debug-head' },
      el('strong', {}, '调试日志'),
      this.statusEl,
      el('span', { style: 'flex:1' }),
      el('button', {
        class: 'btn btn-quiet btn-sm', type: 'button', 'aria-label': '关闭调试面板',
        onclick: () => this.toggle(false),
      }, '关闭'),
    );

    this.levelDropdown = createDropdown({
      value: 'ALL', options: LEVELS.map((level) => ({ value: level, label: level })),
      ariaLabel: '日志级别过滤',
      onChange: (value) => { this.filters.level = value; this.render(); },
    });
    this.moduleDropdown = createDropdown({
      value: 'ALL', options: [{ value: 'ALL', label: '全部模块' }],
      ariaLabel: '模块过滤',
      onChange: (value) => { this.filters.module = value; this.render(); },
    });
    this.searchInput = el('input', {
      type: 'search', placeholder: '搜索事件、消息或数据…', 'aria-label': '搜索日志',
    });
    this.searchInput.addEventListener('input', () => {
      this.filters.q = this.searchInput.value.trim().toLowerCase();
      this.render();
    });

    this.pauseBtn = el('button', { class: 'btn', type: 'button', 'aria-pressed': 'false' }, '暂停');
    this.pauseBtn.addEventListener('click', () => {
      this.paused = !this.paused;
      this.pauseBtn.setAttribute('aria-pressed', String(this.paused));
      this.pauseBtn.textContent = this.paused ? '继续' : '暂停';
      if (!this.paused) this.render();
    });
    const autoBtn = el('label', { class: 'switch', style: 'font-size:11.5px' },
      el('input', {
        type: 'checkbox', checked: true,
        onchange: (event) => { this.autoscroll = event.target.checked; },
      }),
      el('span', { class: 'switch-track' }),
      '自动滚动',
    );
    const clearBtn = el('button', { class: 'btn', type: 'button' }, '清空');
    clearBtn.addEventListener('click', () => { this.entries = []; this.render(); });
    const copyBtn = el('button', { class: 'btn', type: 'button' }, '复制');
    copyBtn.addEventListener('click', () => this.copy());
    const downloadBtn = el('button', { class: 'btn', type: 'button' }, '下载 JSONL');
    downloadBtn.addEventListener('click', () => this.download());
    const cleanBtn = el('button', { class: 'btn', type: 'button' }, '清理文件');
    cleanBtn.addEventListener('click', () => this.cleanFiles());

    this.tools = el('div', { class: 'debug-tools' },
      this.levelDropdown.node, this.moduleDropdown.node, this.searchInput,
    );
    this.buttons = el('div', { class: 'debug-buttons' },
      this.pauseBtn, autoBtn, clearBtn, copyBtn, downloadBtn, cleanBtn,
    );
    this.list = el('div', { class: 'debug-list', role: 'log', 'aria-live': 'off', 'aria-label': '日志内容' });
    this.foot = el('div', { class: 'debug-foot' });
    this.panel.append(this.head, this.tools, this.buttons, this.list, this.foot);

    this.launcher.addEventListener('click', () => this.toggle());
    document.getElementById('debug-root').append(this.launcher, this.panel);
    this.render();
  }

  toggle(force) {
    const open = force === undefined ? this.panel.hidden : force;
    this.panel.hidden = !open;
    this.launcher.setAttribute('aria-expanded', String(open));
    if (open) this.render();
  }

  setStatus(status) {
    this.connected = status === 'live';
    const dot = document.getElementById('debug-dot');
    if (dot) dot.className = `dot ${status === 'live' ? 'live' : status === 'off' ? 'off' : ''}`;
    if (!this.statusEl) return;
    const labels = {
      live: '已连接',
      connecting: '连接中…',
      reconnecting: '重连中…',
      off: '后端调试未开启',
    };
    this.statusEl.textContent = labels[status] || status;
    this.updateFoot();
  }

  updateFoot() {
    if (!this.foot) return;
    const mode = this.verbose ? 'verbose：包含学习内容' : '脱敏模式';
    this.foot.textContent = `${this.entries.length} 条 · ${this.serverEnabled ? mode : '仅前端日志'} · ${this.connected ? 'SSE 已连接' : 'SSE 未连接'}`;
  }

  log(level, event, data = {}, module = 'frontend', message = '') {
    if (!this.enabled) return;
    const entry = {
      id: `local-${++this.seq}`,
      ts: new Date().toISOString(),
      level,
      event,
      module,
      message,
      data,
      request_id: data?.request_id || null,
    };
    this.append(entry);
    this.postToServer(entry);
  }

  routeChanged(to, from) {
    this.log('INFO', 'frontend.route', { route: to, from, duration_ms: null }, 'frontend');
  }

  append(entry) {
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    if (entry.module && !this.modules.has(entry.module)) {
      this.modules.add(entry.module);
      if (this.moduleDropdown) {
        this.moduleDropdown.setOptions([
          { value: 'ALL', label: '全部模块' },
          ...[...this.modules].sort().map((module) => ({ value: module, label: module })),
        ], this.filters.module);
      }
    }
    if (this.paused || !this.panel || this.panel.hidden) {
      this.updateFoot();
      return;
    }
    if (this.matches(entry)) this.appendLine(entry);
    this.updateFoot();
    if (this.autoscroll && this.list) this.list.scrollTop = this.list.scrollHeight;
  }

  matches(entry) {
    if (this.filters.level !== 'ALL' && entry.level !== this.filters.level) return false;
    if (this.filters.module !== 'ALL' && entry.module !== this.filters.module) return false;
    if (this.filters.q) {
      const haystack = `${entry.event} ${entry.message || ''} ${JSON.stringify(entry.data || {})}`.toLowerCase();
      if (!haystack.includes(this.filters.q)) return false;
    }
    return true;
  }

  appendLine(entry) {
    if (!this.list) return;
    const dataText = entry.data && Object.keys(entry.data).length
      ? ` ${JSON.stringify(entry.data).slice(0, 360)}`
      : '';
    const line = el('div', { class: `log-line ${entry.level}` },
      el('span', { class: 'ts' }, String(entry.ts || '').slice(11, 23)),
      el('span', { class: 'lvl' }, entry.level),
      el('span', { class: 'ev' }, entry.event || ''),
      entry.module ? el('span', { class: 'msg' }, `[${entry.module}]`) : null,
      entry.message ? el('span', { class: 'msg' }, entry.message) : null,
      dataText ? el('span', { class: 'msg' }, dataText) : null,
    );
    this.list.append(line);
    while (this.list.childElementCount > 700) this.list.removeChild(this.list.firstChild);
  }

  render() {
    if (!this.list) return;
    this.list.textContent = '';
    const visible = this.entries.filter((entry) => this.matches(entry)).slice(-600);
    if (!visible.length) {
      this.list.append(el('div', { class: 'debug-empty' },
        this.serverEnabled ? '等待日志…' : '后端调试未开启；这里只显示前端事件。'));
    } else {
      for (const entry of visible) this.appendLine(entry);
      if (this.autoscroll) this.list.scrollTop = this.list.scrollHeight;
    }
    this.updateFoot();
  }

  async postToServer(entry) {
    if (!this.serverEnabled) return;
    try {
      await fetch('/api/debug/client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': entry.request_id || newRequestId() },
        body: JSON.stringify({
          event: entry.event,
          level: entry.level,
          module: entry.module,
          message: entry.message,
          route: this.route(),
          request_id: entry.request_id,
          data: entry.data,
        }),
      });
    } catch { /* 日志失败不阻断业务 */ }
  }

  connect() {
    if (!this.serverEnabled || !this.enabled) return;
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    this.setStatus(this.reconnectAttempt ? 'reconnecting' : 'connecting');
    const headers = { Accept: 'text/event-stream' };
    if (this.lastEventId) headers['Last-Event-ID'] = String(this.lastEventId);
    fetch('/api/debug/logs/stream', { headers, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          if (response.status === 404) {
            this.serverEnabled = false;
            this.setStatus('off');
            return;
          }
          throw new Error(`SSE ${response.status}`);
        }
        this.reconnectAttempt = 0;
        this.setStatus('live');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const chunk = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            this.handleSseChunk(chunk);
          }
        }
        throw new Error('SSE closed');
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (!this.serverEnabled) return;
        this.setStatus('reconnecting');
        this.scheduleReconnect();
      });
  }

  handleSseChunk(chunk) {
    let id = null;
    let data = null;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('id:')) id = Number(line.slice(3).trim());
      else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        if (raw && raw !== '{}') {
          try { data = JSON.parse(raw); } catch { data = null; }
        }
      }
    }
    if (id) this.lastEventId = id;
    if (data) this.append(data);
  }

  scheduleReconnect() {
    clearTimeout(this.retryTimer);
    this.reconnectAttempt += 1;
    const delay = Math.min(30000, 1000 * (2 ** Math.min(this.reconnectAttempt - 1, 5)));
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  async copy() {
    const lines = this.entries.map((entry) => JSON.stringify(entry)).join('\n');
    try {
      await navigator.clipboard.writeText(lines);
      this.log('INFO', 'frontend.debug.copy', { count: this.entries.length }, 'debug');
    } catch {
      const area = document.createElement('textarea');
      area.value = lines;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  async download() {
    try {
      let blob;
      if (this.serverEnabled) {
        const res = await fetch('/api/debug/logs/download');
        if (res.ok) blob = await res.blob();
      }
      if (!blob) {
        blob = new Blob([`${this.entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`], { type: 'application/x-ndjson' });
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `debug-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jsonl`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { /* ignore */ }
  }

  async cleanFiles() {
    if (!this.serverEnabled) {
      this.log('WARN', 'frontend.debug.clean.failed', { reason: 'server_debug_off' }, 'debug');
      return;
    }
    try {
      const res = await fetch('/api/debug/logs/clean', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      this.log(res.ok ? 'INFO' : 'WARN', 'frontend.debug.clean', { removed: data.removed || 0 }, 'debug');
    } catch {
      this.log('WARN', 'frontend.debug.clean.failed', { reason: 'network' }, 'debug');
    }
  }

  dispose() {
    clearTimeout(this.retryTimer);
    this.abort?.abort();
    this.launcher?.remove();
    this.panel?.remove();
  }
}
