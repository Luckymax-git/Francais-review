/** 法语软键盘 + 零冲突物理键盘重音快捷输入（e/→é, e\→è, a\→à, c/→ç, oe/→œ）。 */
import { el, icon } from './ui.js';
import { ACCENT_RULES, ALT_ACCENT_MAP, applyAccentShortcut } from './keyboard-rules.js';

export { ACCENT_RULES, ALT_ACCENT_MAP, applyAccentShortcut };

const LOWER = ['à', 'â', 'ä', 'ç', 'é', 'è', 'ê', 'ë', 'î', 'ï', 'ô', 'ö', 'ù', 'û', 'ü', 'ÿ', 'œ', 'æ', '’'];
const UPPER = ['À', 'Â', 'Ä', 'Ç', 'É', 'È', 'Ê', 'Ë', 'Î', 'Ï', 'Ô', 'Ö', 'Ù', 'Û', 'Ü', 'Ÿ', 'Œ', 'Æ'];
let counter = 0;

const SHORTCUT_STORAGE_KEY = 'fr_accent_shortcuts';

export function attachSoftKeyboard(input, { label = '法语字符', shortcutsEnabled = null, onShortcutsToggle = null } = {}) {
  counter += 1;
  const panelId = `soft-kbd-${counter}`;

  let shortcutsOn = (() => {
    if (typeof shortcutsEnabled === 'boolean') return shortcutsEnabled;
    try {
      const saved = localStorage.getItem(SHORTCUT_STORAGE_KEY);
      if (saved !== null) return saved === '1';
    } catch { /* ignore */ }
    return true;
  })();

  const panel = el('div', {
    class: 'soft-keyboard',
    id: panelId,
    role: 'group',
    'aria-label': '法语特殊字符键盘',
    hidden: true,
  });

  const toggle = el('button', {
    class: 'kbd-toggle',
    type: 'button',
    'aria-expanded': 'false',
    'aria-controls': panelId,
    title: '展开或收起法语虚拟重音键盘',
  },
  el('span', { html: icon('keyboard', 15), 'aria-hidden': 'true' }),
  el('span', {}, label === 'à ç é 字符' ? 'Clavier' : label));

  function insertAtCursor(text) {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.setRangeText(text, start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus({ preventScroll: true });
  }

  function backspace() {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    if (start !== end) {
      input.setRangeText('', start, end, 'end');
    } else if (start > 0) {
      input.setRangeText('', start - 1, start, 'end');
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus({ preventScroll: true });
  }

  function keyButton(char) {
    return el('button', {
      class: 'kbd-key',
      type: 'button',
      'aria-label': `插入 ${char}`,
      onclick: (event) => {
        event.preventDefault();
        insertAtCursor(char);
      },
    }, char);
  }

  function row(chars, extra) {
    return el('div', { class: 'kbd-row' }, ...chars.map(keyButton), extra || null);
  }

  const deleteKey = el('button', {
    class: 'kbd-key wide',
    type: 'button',
    'aria-label': '删除前一个字符',
    onclick: (event) => { event.preventDefault(); backspace(); },
  }, '⌫ 删除');

  panel.append(
    el('div', { class: 'kbd-label' }, '小写'),
    row(LOWER.slice(0, 15)),
    row(LOWER.slice(15), deleteKey),
    el('div', { class: 'kbd-label' }, '大写'),
    row(UPPER),
  );

  panel.addEventListener('pointerdown', (event) => {
    // 保持输入框焦点，避免移动端键盘收起。
    if (event.target !== panel) event.preventDefault();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      input.focus();
    }
  });

  function open() {
    panel.hidden = false;
    panel.classList.add('open');
    toggle.setAttribute('aria-expanded', 'true');
  }
  function close() {
    panel.hidden = true;
    panel.classList.remove('open');
    toggle.setAttribute('aria-expanded', 'false');
  }
  function togglePanel() {
    if (panel.hidden) open(); else close();
  }

  toggle.addEventListener('click', (event) => {
    event.preventDefault();
    togglePanel();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !panel.hidden) {
      event.preventDefault();
      close();
      return;
    }
    if (shortcutsOn && event.altKey && !event.ctrlKey && !event.metaKey) {
      const ch = ALT_ACCENT_MAP[event.key];
      if (ch) {
        event.preventDefault();
        insertAtCursor(ch);
      }
    }
  });

  let composing = false;
  let converting = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('input', () => {
    if (converting || !shortcutsOn || composing) return;
    const pos = input.selectionStart;
    if (pos === null || pos !== input.selectionEnd) return;
    const converted = applyAccentShortcut(input.value, pos);
    if (!converted) return;
    converting = true;
    input.value = converted.value;
    input.setSelectionRange(converted.cursor, converted.cursor);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    converting = false;
  });

  const shortcutToggle = el('button', {
    class: `kbd-toggle ${shortcutsOn ? 'active' : ''}`,
    type: 'button',
    'aria-pressed': String(shortcutsOn),
    title: '开启后可直接输入 e/→é、e\\→è、a\\→à、e^→ê、c/→ç、oe/→œ（或 Alt+e/a/u/c）',
    onclick: (event) => {
      event.preventDefault();
      shortcutsOn = !shortcutsOn;
      try { localStorage.setItem(SHORTCUT_STORAGE_KEY, shortcutsOn ? '1' : '0'); } catch { /* ignore */ }
      shortcutToggle.classList.toggle('active', shortcutsOn);
      shortcutToggle.setAttribute('aria-pressed', String(shortcutsOn));
      shortcutToggle.textContent = shortcutsOn ? '快捷重音：开' : '快捷重音：关';
      shortcutHint.hidden = !shortcutsOn;
      onShortcutsToggle?.(shortcutsOn);
      input.focus({ preventScroll: true });
    },
  }, shortcutsOn ? '快捷重音：开' : '快捷重音：关');

  const shortcutHint = el('div', { class: 'shortcut-hint tiny muted', hidden: !shortcutsOn },
    '快捷重音：e/→é  e\\→è  a\\→à  e^→ê  c/→ç  oe/→œ（或 Alt+e/a/u/c）· Alt+R 重播');

  return {
    toggle,
    shortcutToggle,
    shortcutHint,
    panel,
    open,
    close,
    insertAtCursor,
    get isOpen() { return !panel.hidden; },
  };
}
