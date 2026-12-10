/** DOM 小工具、图标、Toast、确认对话框。 */
import { captureClientError } from './error-log.js';
import { getConnectionConfig, setConnectionConfig } from './api.js';

const ICONS = {
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5z"/><path d="M4 5.5v16"/><path d="M8 7h8M8 11h6"/>',
  verbs: '<path d="M4 6h16M4 12h10M4 18h7"/><path d="M17 15l3 3-3 3"/>',
  activity: '<path d="M4 7h6v6H4zM14 11h6v6h-6z"/><path d="M10 10l4 1M14 14l-4-1"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5M12 15V3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5M12 3v12"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  bug: '<path d="M8 6h8M9 6a3 3 0 0 1 6 0"/><path d="M6 12h12M12 6v12"/><path d="M5 10a7 7 0 0 0 14 0v4a7 7 0 0 1-14 0z"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
};

export function icon(name, size = 20) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.info}</svg>`;
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined) continue;
    if (key === 'checked' || key === 'disabled' || key === 'selected') {
      node[key] = Boolean(value);
      continue;
    }
    if (value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'value') node.value = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function toast(message, { type = '', timeout = 3600 } = {}) {
  if (type === 'err') {
    captureClientError('toast', String(message || '未知错误'), {});
  }
  const root = document.getElementById('toast-root');
  if (!root) return;
  const node = el('div', { class: `toast ${type}`, role: 'status' }, message);
  root.append(node);
  const remove = () => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(6px)';
    setTimeout(() => node.remove(), 180);
  };
  node.addEventListener('click', remove);
  setTimeout(remove, timeout);
}

export function confirmDialog({
  title = '确认操作',
  body = '',
  confirmLabel = '确定',
  cancelLabel = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const titleId = `confirm-title-${Date.now().toString(36)}`;
    const dialog = el('dialog', { class: 'confirm-dialog', 'aria-labelledby': titleId },
      el('div', { class: 'confirm-inner' },
        el('h3', { id: titleId }, title),
        body ? el('p', { class: 'muted' }, body) : null,
        el('div', { class: 'confirm-actions' },
          el('button', { class: 'btn', type: 'button', onclick: () => { dialog.close(); resolve(false); } }, cancelLabel),
          el('button', {
            class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'button',
            onclick: () => { dialog.close(); resolve(true); },
          }, confirmLabel),
        ),
      ),
    );
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); dialog.close(); resolve(false); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function pageHead({ eyebrow, title, sub, actions }) {
  return el('header', { class: 'page-head' },
    eyebrow ? el('div', { class: 'eyebrow' }, eyebrow) : null,
    el('div', { class: 'page-head-row' },
      el('div', {},
        el('h1', { class: 'page-title' }, title),
        sub ? el('p', { class: 'page-sub' }, sub) : null,
      ),
      actions || null,
    ),
  );
}

export function emptyState({ icon: iconName = 'book', title, body, action }) {
  return el('div', { class: 'empty' },
    el('div', { class: 'empty-icon', html: icon(iconName, 34) }),
    el('h3', {}, title),
    body ? el('p', {}, body) : null,
    action || null,
  );
}

export function errorBox(error, onRetry) {
  return el('div', { class: 'error-box', role: 'alert' },
    el('h3', {}, '出了点问题'),
    el('p', {}, error?.message || '未知错误'),
    error?.requestId ? el('div', { class: 'request-id' }, `request_id: ${error.requestId}`) : null,
    onRetry ? el('button', { class: 'btn btn-sm', type: 'button', style: 'margin-top:12px', onclick: onRetry }, '重试') : null,
  );
}

export function skeletonPage() {
  return el('div', { class: 'loading-shell', 'aria-busy': 'true', 'aria-label': '正在加载' },
    el('div', { class: 'skeleton skeleton-title' }),
    el('div', { class: 'skeleton skeleton-card' }),
    el('div', { class: 'skeleton skeleton-line' }),
    el('div', { class: 'skeleton skeleton-line short' }),
  );
}

export function setBusy(button, busy, busyLabel = '处理中…') {
  if (!button) return;
  if (busy) {
    button.dataset.label = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.label) button.textContent = button.dataset.label;
  }
}

export function stageLabel(stage) {
  return { 0: '新词', 1: '识别', 2: '回忆' }[stage] ?? '新词';
}

export function layerBadge(layer) {
  if (layer === 1) return el('span', { class: 'badge badge-l1' }, 'L1 识别');
  if (layer === 2) return el('span', { class: 'badge badge-l2' }, 'L2 记忆');
  if (layer === 3) return el('span', { class: 'badge badge-l3' }, 'L3 产出');
  return el('span', { class: 'badge' }, '新词');
}

export function questionTypeLabel(type) {
  return {
    present: '新词学习',
    mcq_zh_fr: '中 → 法 · 四选一',
    mcq_fr_zh: '法 → 中 · 四选一',
    audio_mcq: '听音辨义',
    context_discover: '语境首遇',
    triage_mcq: '课后摸底',
    match_pairs: '词义快配',
    tile_spell: '词块拼词',
    dictation: '单词默写',
    audio_dictation: '听音默写',
    gender_article_drill: '性数与限定词',
    form_transform: '词形变化',
    contrast_pair: '最小对比辨析',
    cloze: '选词填空',
    word_order: '连词成句',
    context_fill: '语境填词',
    translate: '中翻法',
    free_write: '自由造句',
    sentence_conjugation: '语境变位',
    conjugation_type: '动词变位',
    verb_mcq: '变位快选',
  }[type] || type;
}

export function pct(value, total) {
  if (!total) return 0;
  return Math.max(0, Math.min(100, Math.round((value / total) * 100)));
}

/** 圆角自定义下拉框（x-v4）：替换浏览器默认 select，支持键盘和 aria。 */
export function createDropdown({
  value = '', options = [], onChange = () => {}, ariaLabel = '选择', className = '', disabled = false, id = '',
} = {}) {
  const menuId = `dd-menu-${Date.now().toString(36)}-${(createDropdown.__seq = (createDropdown.__seq || 0) + 1)}`;
  let current = value;
  let items = options.map((item) => ({ ...item }));
  let isOpen = false;
  let outsideHandler = null;

  const root = el('div', { class: `dd ${className}`.trim() });
  const valueNode = el('span', { class: 'dd-value' });
  const noteNode = el('span', { class: 'dd-note' });
  const trigger = el('button', {
    type: 'button', class: 'dd-trigger', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    'aria-controls': menuId, 'aria-label': ariaLabel, disabled,
  }, valueNode, noteNode, el('span', { class: 'dd-arrow', 'aria-hidden': 'true' }, '▾'));
  if (id) trigger.id = id;
  const menu = el('div', { class: 'dd-menu', id: menuId, role: 'listbox', tabindex: '-1', hidden: true });
  root.append(trigger, menu);

  function optionNode(item, index) {
    return el('button', {
      type: 'button', class: `dd-option ${item.value === current ? 'selected' : ''}`,
      role: 'option', 'aria-selected': String(item.value === current), tabindex: '-1',
      disabled: Boolean(item.disabled), 'data-value': item.value, 'data-index': String(index),
    },
    el('span', { class: 'dd-option-label' }, item.label ?? String(item.value)),
    item.note ? el('span', { class: 'dd-option-note' }, item.note) : null);
  }

  function currentItem() {
    return items.find((item) => item.value === current) || items[0] || { value: '', label: '' };
  }

  function syncTrigger() {
    const item = currentItem();
    valueNode.textContent = item.label ?? String(item.value ?? '');
    noteNode.textContent = item.triggerNote || '';
    noteNode.hidden = !item.triggerNote;
    trigger.classList.toggle('is-placeholder', !item.label);
  }

  function renderMenu() {
    menu.replaceChildren(...items.map(optionNode));
  }

  function close({ focusTrigger = false } = {}) {
    if (!isOpen) return;
    isOpen = false;
    menu.hidden = true;
    root.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (outsideHandler) {
      document.removeEventListener('pointerdown', outsideHandler, true);
      outsideHandler = null;
    }
    if (focusTrigger) trigger.focus({ preventScroll: true });
  }

  function focusOption(index) {
    const nodes = [...menu.querySelectorAll('.dd-option:not(:disabled)')];
    if (!nodes.length) return;
    const target = nodes[Math.max(0, Math.min(nodes.length - 1, index))];
    target.focus({ preventScroll: true });
  }

  function positionMenu() {
    menu.classList.remove('drop-up');
    if (window.matchMedia?.('(max-width: 767px)').matches) return;
    const rect = trigger.getBoundingClientRect();
    const menuHeight = Math.min(menu.scrollHeight || 240, 300);
    const below = window.innerHeight - rect.bottom;
    if (below < menuHeight + 18 && rect.top > below) menu.classList.add('drop-up');
  }

  function open({ focus = true } = {}) {
    if (disabled || isOpen) return;
    isOpen = true;
    menu.hidden = false;
    root.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(positionMenu);
    const selectedIndex = Math.max(0, items.findIndex((item) => item.value === current));
    if (focus) requestAnimationFrame(() => focusOption(selectedIndex));
    outsideHandler = (event) => {
      if (!root.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', outsideHandler, true);
  }

  function select(next, { emit = true, focusTrigger = true } = {}) {
    const item = items.find((entry) => entry.value === next);
    if (!item || item.disabled) return;
    const changed = current !== next;
    current = next;
    menu.querySelectorAll('.dd-option').forEach((node) => {
      const selected = node.dataset.value === String(next);
      node.classList.toggle('selected', selected);
      node.setAttribute('aria-selected', String(selected));
    });
    syncTrigger();
    close({ focusTrigger });
    if (changed && emit) onChange(next);
  }

  trigger.addEventListener('click', () => {
    if (isOpen) close({ focusTrigger: true });
    else open();
  });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) open({ focus: false });
      const selectedIndex = Math.max(0, items.findIndex((item) => item.value === current));
      focusOption(event.key === 'ArrowDown' ? selectedIndex + 1 : selectedIndex - 1);
    } else if (event.key === 'Escape') {
      close({ focusTrigger: true });
    }
  });
  menu.addEventListener('keydown', (event) => {
    const nodes = [...menu.querySelectorAll('.dd-option:not(:disabled)')];
    const index = nodes.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault(); focusOption(index + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault(); focusOption(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault(); focusOption(0);
    } else if (event.key === 'End') {
      event.preventDefault(); focusOption(nodes.length - 1);
    } else if (event.key === 'Escape') {
      event.preventDefault(); close({ focusTrigger: true });
    } else if (event.key === 'Tab') {
      close();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const node = document.activeElement;
      if (node?.classList?.contains('dd-option')) select(node.dataset.value);
    }
  });
  menu.addEventListener('click', (event) => {
    const node = event.target.closest('.dd-option');
    if (node && !node.disabled) select(node.dataset.value);
  });

  renderMenu();
  syncTrigger();

  return {
    node: root,
    focus() { trigger.focus({ preventScroll: true }); },
    getValue() { return current; },
    setValue(next, { emit = false } = {}) { select(next, { emit, focusTrigger: false }); },
    setOptions(next, nextValue = current) {
      items = (next || []).map((item) => ({ ...item }));
      current = items.some((item) => item.value === nextValue) ? nextValue : (items[0]?.value ?? '');
      renderMenu(); syncTrigger();
    },
    setDisabled(next) { trigger.disabled = Boolean(next); },
    close,
    destroy() { close(); root.remove(); },
  };
}

/** 轻量访问口令配置弹窗（可选，用于开启了 APP_ACCESS_TOKEN 的局域网或自建服务）。 */
export function openTokenModal({ reason = '', onSaved = null } = {}) {
  return new Promise((resolve) => {
    const conn = getConnectionConfig();
    const tokenInput = el('input', {
      type: 'password',
      class: 'text-input',
      autocomplete: 'off',
      placeholder: '若服务器开启了 APP_ACCESS_TOKEN 请在此填写口令',
      value: conn.token || '',
    });

    const dialog = el('dialog', { class: 'confirm-dialog', 'aria-label': '配置访问口令' },
      el('div', { class: 'confirm-inner' },
        el('h3', {}, '访问口令（可选）'),
        reason ? el('p', { class: 'small muted', style: 'margin-bottom:8px' }, reason) : null,
        el('p', { class: 'small muted', style: 'margin-bottom:10px' },
          '仅在服务开启 APP_ACCESS_TOKEN（例如局域网 ALLOW_LAN 访问或自建部署）时需要填写；本机默认模式留空即可。'),
        el('label', { class: 'small', style: 'display:flex;flex-direction:column;gap:6px' },
          el('strong', {}, '访问口令（APP_ACCESS_TOKEN）'),
          tokenInput,
        ),
        el('div', { class: 'confirm-actions', style: 'margin-top:16px' },
          el('button', {
            class: 'btn', type: 'button',
            onclick: () => {
              setConnectionConfig({ baseUrl: conn.baseUrl || '', token: '' });
              dialog.close();
              if (typeof onSaved === 'function') onSaved({ token: '' });
              resolve(null);
            },
          }, '清除口令'),
          el('button', {
            class: 'btn', type: 'button',
            onclick: () => { dialog.close(); resolve(null); },
          }, '取消'),
          el('button', {
            class: 'btn btn-primary', type: 'button',
            onclick: () => {
              const saved = setConnectionConfig({ baseUrl: conn.baseUrl || '', token: tokenInput.value });
              dialog.close();
              toast('访问口令已保存', { type: 'ok' });
              if (typeof onSaved === 'function') onSaved(saved);
              resolve(saved);
            },
          }, '保存口令'),
        ),
      ),
    );
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  });
}
