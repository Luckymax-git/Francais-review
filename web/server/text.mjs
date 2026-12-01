/**
 * 法语文本规范化与比较工具（需求 7.4）。
 * 规范化不是“宽松判分”：重音和 ç 仍然区分对错，只统一排版差异。
 */

const APOSTROPHES = /[\u2018\u2019\u201B\u02BC\u0060\u00B4]/g;

export function nfc(value) {
  return String(value ?? '').normalize('NFC');
}

/** 规范化为比较用的键：NFC、直撇号、小写、合并空格、统一分隔符、去句末标点。 */
// 零宽/不可见字符：软连字符 U+00AD（网页词典常用于断词提示，复制即混入，
// 显示与普通字母完全相同）、零宽空格 U+200B、ZWNJ/ZWJ、BOM、词连接符 U+2060。
const INVISIBLES = /[\u00AD\u200B\u200C\u200D\uFEFF\u2060]/g;

export function normalizeKey(value, { finalPunctuation = true } = {}) {
  let s = nfc(value);
  s = s.replace(INVISIBLES, '');
  s = s.replace(APOSTROPHES, "'");
  s = s.toLowerCase();
  s = s.replace(/\u00a0/g, ' ');
  s = s.replace(/[，､]/g, ',');
  s = s.replace(/[／]/g, '/');
  // 分隔符统一为 ", "：grand,e / grand，e / grand / e 都视作同一分隔方式
  s = s.replace(/\s*[,/]\s*/g, ', ');
  // 省略号视作空格：ne... pas → ne pas
  s = s.replace(/\.{2,}/g, ' ');
  s = s.replace(/'\s+/g, "'");
  s = s.replace(/\s+/g, ' ').trim();
  if (finalPunctuation) s = s.replace(/[.!?,]+$/g, '').trim();
  return s;
}

/** 比较键：额外合并 œ/oe、æ/ae，使两种拼写都接受；显示仍用 œ/æ。 */
export function comparisonKey(value) {
  return normalizeKey(value)
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae');
}

/**
 * 去掉重音（保留 ç），用于判断“只错了重音”。
 * 注意：ç 的软音符是组合字符 U+0327，必须保留。
 */
export function stripAccents(value) {
  return nfc(value)
    .normalize('NFD')
    .replace(/[\u0300-\u0326\u0328-\u036f]/g, '')
    .normalize('NFC');
}

/** 去掉撇号与空格，用于识别“省音后多打了空格”一类排版差异。 */
export function looseKey(value) {
  return comparisonKey(value).replace(/['\s]/g, '');
}

export function hasTrailingPunctuation(value) {
  return /[.!?…]\s*$/.test(nfc(value));
}

/** 法语分词：保留连字符复合词，拆分省音（l'école → l + école）。 */
export function tokenizeFrench(text) {
  let s = nfc(text);
  s = s.replace(APOSTROPHES, "'");
  s = s.toLowerCase();
  s = s.replace(/[«»""„‟()[\]{}]/g, ' ');
  s = s.replace(/[.,;:!?…]/g, ' ');
  s = s.replace(/[–—]/g, ' ');
  return s
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((token) => token.split("'"))
    .map((token) => token.replace(/^[-]+|[-]+$/g, ''))
    .filter(Boolean);
}

export function hashText(text) {
  // FNV-1a 32 位，足够做去重与日志脱敏。
  let hash = 0x811c9dc5;
  const s = nfc(text);
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function truncate(value, max = 120) {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function maskAnswer(value) {
  const s = String(value ?? '');
  return { length: s.length, hash: hashText(s) };
}
