/**
 * M2 · 字符级 Diff 高亮 + 主动重输确认（Type-to-Confirm）组件。
 * 纯算法部分无 DOM 依赖，可在浏览器与 Node `node:test` 下直接复用。
 */
import { el, icon } from './ui.js';
import { attachSoftKeyboard } from './keyboard.js';

const APOSTROPHES = /[\u2018\u2019\u201B\u02BC\u0060\u00B4]/g;
const INVISIBLES = /[\u00AD\u200B\u200C\u200D\uFEFF\u2060]/g;

const FRENCH_ATTRS = {
  lang: 'fr',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  autocomplete: 'off',
};

function stripAccentsPreserveCedilla(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u0326\u0328-\u036f]/g, '')
    .normalize('NFC');
}

function baseLetterKey(ch) {
  const s = stripAccentsPreserveCedilla(ch).toLowerCase();
  return s === 'ç' ? 'c' : s;
}

function isAccentDiff(a, b) {
  if (!a || !b) return false;
  const na = a.normalize('NFC');
  const nb = b.normalize('NFC');
  if (na.toLowerCase() === nb.toLowerCase()) return false;
  return baseLetterKey(na) === baseLetterKey(nb);
}

/**
 * 重输校验规范化：与服务端 comparisonKey 对齐（NFC、直撇号、小写、去标点、œ/oe 互通），
 * 严格保留所有法语重音符号与 ç。
 */
export function normalizeFrenchConfirm(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(INVISIBLES, '')
    .replace(APOSTROPHES, "'")
    .toLowerCase()
    .replace(/\u00a0/g, ' ')
    .replace(/[，､]/g, ',')
    .replace(/[／]/g, '/')
    .replace(/\s*[,/]\s*/g, ', ')
    .replace(/'\s+/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?,]+$/g, '')
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .trim();
}

export function matchesConfirmTarget(input, candidates = []) {
  const key = normalizeFrenchConfirm(input);
  if (!key) return false;
  return (candidates || []).some((cand) => {
    const cKey = normalizeFrenchConfirm(cand);
    return Boolean(cKey) && cKey === key;
  });
}

function editDistance(aChars, bChars) {
  const m = aChars.length;
  const n = bChars.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const ca = aChars[i - 1];
      const cb = bChars[j - 1];
      const cost = ca.toLowerCase() === cb.toLowerCase()
        ? 0
        : (isAccentDiff(ca, cb) ? 0.5 : 1.2);
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }
  return dp[m][n];
}

/** 从多个合法答案（如 le vélo / un vélo）中挑与用户输入编辑距离最近的一个做 Diff。 */
export function pickClosestTarget(actual, candidates = []) {
  const list = (candidates || []).map((c) => String(c || '').normalize('NFC').trim()).filter(Boolean);
  if (!list.length) return '';
  const actClean = String(actual || '').normalize('NFC').replace(APOSTROPHES, "'").trim();
  if (!actClean) return list[0];
  const aChars = Array.from(actClean);
  let best = list[0];
  let bestScore = Infinity;
  for (const cand of list) {
    const bChars = Array.from(cand.replace(APOSTROPHES, "'"));
    const score = editDistance(aChars, bChars);
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

function wordBaseKey(word) {
  return Array.from(String(word || '').normalize('NFC'))
    .map((ch) => baseLetterKey(ch))
    .join('');
}

function diffTokenChars(actualToken, expectedToken) {
  const a = Array.from(actualToken);
  const b = Array.from(expectedToken);
  const m = a.length;
  const n = b.length;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const ca = a[i - 1];
      const cb = b[j - 1];
      const subCost = ca.toLowerCase() === cb.toLowerCase()
        ? 0
        : (isAccentDiff(ca, cb) ? 0.5 : 1.2);
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + subCost,
      );
    }
  }

  const rawOps = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const ca = a[i - 1];
      const cb = b[j - 1];
      const same = ca.toLowerCase() === cb.toLowerCase();
      const accent = !same && isAccentDiff(ca, cb);
      const subCost = same ? 0 : (accent ? 0.5 : 1.2);
      if (Math.abs(dp[i][j] - (dp[i - 1][j - 1] + subCost)) < 1e-6) {
        if (same) rawOps.push({ op: 'equal', text: ca, expectedText: cb });
        else if (accent) rawOps.push({ op: 'accent', actual: ca, expected: cb });
        else {
          rawOps.push({ op: 'ins', text: cb });
          rawOps.push({ op: 'del', text: ca });
        }
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && Math.abs(dp[i][j] - (dp[i - 1][j] + 1)) < 1e-6) {
      rawOps.push({ op: 'del', text: a[i - 1] });
      i -= 1;
    } else if (j > 0) {
      rawOps.push({ op: 'ins', text: b[j - 1] });
      j -= 1;
    } else {
      break;
    }
  }
  rawOps.reverse();
  return rawOps;
}

function diffWordTokens(aWords, bWords) {
  const m = aWords.length;
  const n = bWords.length;
  const WORD_DEL_COST = 1.5;
  const WORD_INS_COST = 1.5;

  const wordSubCost = (aw, bw) => {
    if (aw.toLowerCase() === bw.toLowerCase()) return 0;
    if (wordBaseKey(aw) === wordBaseKey(bw)) return 0.2;
    const dist = editDistance(Array.from(aw), Array.from(bw));
    const maxLen = Math.max(Array.from(aw).length, Array.from(bw).length, 1);
    return dist <= maxLen * 0.6 ? 0.5 + dist / maxLen : Infinity;
  };

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i * WORD_DEL_COST;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j * WORD_INS_COST;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const sub = dp[i - 1][j - 1] + wordSubCost(aWords[i - 1], bWords[j - 1]);
      dp[i][j] = Math.min(
        dp[i - 1][j] + WORD_DEL_COST,
        dp[i][j - 1] + WORD_INS_COST,
        sub,
      );
    }
  }

  const wordOps = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const subCost = wordSubCost(aWords[i - 1], bWords[j - 1]);
      if (Number.isFinite(subCost) && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + subCost)) < 1e-6) {
        wordOps.push({ kind: 'sub', aWord: aWords[i - 1], bWord: bWords[j - 1] });
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && Math.abs(dp[i][j] - (dp[i - 1][j] + WORD_DEL_COST)) < 1e-6) {
      wordOps.push({ kind: 'del', aWord: aWords[i - 1] });
      i -= 1;
    } else if (j > 0) {
      wordOps.push({ kind: 'ins', bWord: bWords[j - 1] });
      j -= 1;
    } else {
      break;
    }
  }
  wordOps.reverse();

  const rawOps = [];
  let hasA = false;
  let hasB = false;
  for (const step of wordOps) {
    if (step.kind === 'sub') {
      if (hasA && hasB) rawOps.push({ op: 'equal', text: ' ', expectedText: ' ' });
      else if (hasA) rawOps.push({ op: 'del', text: ' ' });
      else if (hasB) rawOps.push({ op: 'ins', text: ' ' });
      rawOps.push(...diffTokenChars(step.aWord, step.bWord));
      hasA = true;
      hasB = true;
    } else if (step.kind === 'del') {
      if (hasA) rawOps.push({ op: 'del', text: ' ' });
      rawOps.push({ op: 'del', text: step.aWord });
      hasA = true;
    } else if (step.kind === 'ins') {
      if (hasB) rawOps.push({ op: 'ins', text: ' ' });
      rawOps.push({ op: 'ins', text: step.bWord });
      hasB = true;
    }
  }
  return rawOps;
}

/**
 * 字符级 DP Diff（多词句子优先词边界对齐再做词内字符级对照）：
 * - equal：相同字符
 * - accent：基字母相同但重音/软音符不同（e ↔ é, c ↔ ç）
 * - del：用户输入多余/错打字符
 * - ins：用户漏打字符
 */
export function diffChars(actualRaw, expectedRaw) {
  const normalizeForDiff = (raw) => String(raw ?? '')
    .normalize('NFC')
    .replace(APOSTROPHES, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?。！？]+$/g, '')
    .trim();
  const actual = normalizeForDiff(actualRaw);
  const expected = normalizeForDiff(expectedRaw);

  const aWords = actual ? actual.split(' ').filter(Boolean) : [];
  const bWords = expected ? expected.split(' ').filter(Boolean) : [];
  const rawOps = (aWords.length > 1 || bWords.length > 1) && aWords.length > 0 && bWords.length > 0
    ? diffWordTokens(aWords, bWords)
    : diffTokenChars(actual, expected);

  // 合并连续同类型片段（accent 保留单字以清晰对照）
  const ops = [];
  for (const item of rawOps) {
    const prev = ops[ops.length - 1];
    if (prev && prev.op === item.op && ['equal', 'del', 'ins'].includes(item.op)) {
      prev.text += item.text;
      if (item.expectedText !== undefined) prev.expectedText = (prev.expectedText || '') + item.expectedText;
    } else {
      ops.push({ ...item });
    }
  }

  const nonSpaceLen = (s) => Array.from(String(s || '')).filter((ch) => !/\s/.test(ch)).length;
  const accentDiffs = ops.filter((o) => o.op === 'accent');
  const delCount = ops.filter((o) => o.op === 'del').reduce((s, o) => s + nonSpaceLen(o.text), 0);
  const insCount = ops.filter((o) => o.op === 'ins').reduce((s, o) => s + nonSpaceLen(o.text), 0);

  let summary = '';
  if (accentDiffs.length && delCount === 0 && insCount === 0) {
    const pairs = accentDiffs.slice(0, 3).map((d) => `${d.actual} → ${d.expected}`).join('、');
    summary = `重音/软音符差异 ${accentDiffs.length} 处：${pairs}`;
  } else if (delCount || insCount || accentDiffs.length) {
    const parts = [];
    if (accentDiffs.length) parts.push(`重音 ${accentDiffs.length} 处（${accentDiffs.slice(0, 2).map((d) => `${d.actual}→${d.expected}`).join('、')}）`);
    if (delCount) parts.push(`多打/错打 ${delCount} 字`);
    if (insCount) parts.push(`漏写 ${insCount} 字`);
    summary = `差异对照：${parts.join(' · ')}`;
  }

  return {
    actual,
    expected,
    ops,
    accentCount: accentDiffs.length,
    delCount,
    insCount,
    summary,
  };
}

/** 渲染双行直观字符级 Diff 卡片。 */
export function renderDiffView({ actual, expected, acceptedVariants = [] } = {}) {
  const candidates = [expected, ...(Array.isArray(acceptedVariants) ? acceptedVariants : [])].filter(Boolean);
  const target = pickClosestTarget(actual, candidates) || expected || '';
  const diff = diffChars(actual, target);
  if (!diff.actual && !diff.expected) return null;

  const actualLine = el('div', { class: 'diff-tokens', lang: 'fr' });
  const expectedLine = el('div', { class: 'diff-tokens', lang: 'fr' });

  for (const op of diff.ops) {
    if (op.op === 'equal') {
      actualLine.append(el('span', { class: 'diff-eq' }, op.text));
      expectedLine.append(el('span', { class: 'diff-eq' }, op.expectedText || op.text));
    } else if (op.op === 'accent') {
      actualLine.append(el('span', { class: 'diff-accent-bad', title: `应为 ${op.expected}` }, op.actual));
      expectedLine.append(el('span', { class: 'diff-accent-ok', title: `正确重音 ${op.expected}` }, op.expected));
    } else if (op.op === 'del') {
      actualLine.append(el('span', { class: 'diff-del' }, op.text));
    } else if (op.op === 'ins') {
      expectedLine.append(el('span', { class: 'diff-ins' }, op.text));
    }
  }

  return el('div', { class: 'diff-box', role: 'region', 'aria-label': '拼写差异对比' },
    diff.summary ? el('div', { class: 'diff-summary' }, diff.summary) : null,
    el('div', { class: 'diff-row' },
      el('span', { class: 'diff-label' }, '你的输入'),
      diff.actual ? actualLine : el('span', { class: 'muted small' }, '（空）'),
    ),
    el('div', { class: 'diff-row' },
      el('span', { class: 'diff-label' }, '对照写法'),
      expectedLine,
    ),
  );
}

/**
 * 主动重输确认（Type-to-Confirm）：
 * 答错后必须手打一遍正确法语形式（或点「跳过本题」），才解锁下一题按钮。
 */
export function createTypeToConfirm({
  expected,
  acceptedVariants = [],
  ctx = null,
  onConfirm = () => {},
  onSkip = () => {},
  onShortcutsToggle = null,
} = {}) {
  const candidates = [...new Set([expected, ...(Array.isArray(acceptedVariants) ? acceptedVariants : [])].filter(Boolean))];
  let confirmed = false;

  const statusBadge = el('span', { class: 'badge badge-partial' }, '请手打一遍以确认记忆');
  const input = el('input', {
    class: 'answer-input confirm-retype-input',
    type: 'text',
    placeholder: `对照上方输入正确写法（${expected}）…`,
    ...FRENCH_ATTRS,
    'aria-label': '重输正确法语形式以继续',
  });

  const confirmBtn = el('button', {
    class: 'btn btn-primary btn-sm',
    type: 'button',
    disabled: true,
    onclick: () => tryConfirm(),
  }, '确认');

  const skipBtn = el('button', {
    class: 'btn btn-quiet btn-sm confirm-skip-btn',
    type: 'button',
    onclick: () => {
      if (confirmed) return;
      confirmed = true;
      input.disabled = true;
      confirmBtn.disabled = true;
      skipBtn.disabled = true;
      statusBadge.className = 'badge';
      statusBadge.textContent = '已跳过重输';
      onSkip();
    },
  }, '跳过本题');

  const shortcutsSetting = ctx?.state?.bootstrap?.settings?.accent_shortcuts;
  const kbd = attachSoftKeyboard(input, {
    label: 'é 法语字符',
    shortcutsEnabled: typeof shortcutsSetting === 'boolean' ? shortcutsSetting : null,
    onShortcutsToggle,
  });

  function tryConfirm() {
    if (confirmed) return;
    if (!matchesConfirmTarget(input.value, candidates)) {
      input.classList.add('wrong-shake');
      setTimeout(() => input.classList.remove('wrong-shake'), 320);
      statusBadge.className = 'badge badge-bad';
      statusBadge.textContent = '还差一点，注意冠词与重音';
      return;
    }
    confirmed = true;
    input.disabled = true;
    confirmBtn.disabled = true;
    skipBtn.disabled = true;
    statusBadge.className = 'badge badge-ok';
    statusBadge.innerHTML = `${icon('check', 14)} 已纠正巩固`;
    onConfirm(input.value);
  }

  input.addEventListener('input', () => {
    if (confirmed) return;
    const hit = matchesConfirmTarget(input.value, candidates);
    confirmBtn.disabled = !hit;
    if (hit) {
      statusBadge.className = 'badge badge-ok';
      statusBadge.textContent = '拼写正确 · 按 Enter 解锁下一题';
    } else {
      statusBadge.className = 'badge badge-partial';
      statusBadge.textContent = '请手打一遍以确认记忆';
    }
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      tryConfirm();
    }
  });

  if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
    setTimeout(() => {
      if (input.isConnected && !confirmed) input.focus({ preventScroll: true });
    }, 60);
  }

  const node = el('div', { class: 'confirm-retype', role: 'group', 'aria-label': '错题重输确认' },
    el('div', { class: 'confirm-retype-head' },
      el('strong', { class: 'small' }, '主动拼写巩固'),
      statusBadge,
    ),
    el('div', { class: 'confirm-retype-row' }, input, confirmBtn, skipBtn),
    el('div', { class: 'input-tools' }, kbd.toggle, kbd.shortcutToggle),
    kbd.shortcutHint,
    kbd.panel,
  );

  return { node, input };
}
