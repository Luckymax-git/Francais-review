/**
 * 法语词典风格性数配合紧凑展示（纯展示用途，不影响判分与语音合成）：
 * - 形容词：chanteur, euse · premier, ère · compréhensif, ve · canadien, ne · français, e
 * - 同形词不重复：magnifique（而非 magnifique, magnifique）
 * - 成对名词：un(e) animateur, trice · un(e) étudiant, e
 * - 仅在不规则复数（非 +s）时可选附注 (pl. -aux)
 */
import { nfc } from './text.mjs';

function stripAccentsLower(s) {
  return nfc(String(s || '')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function commonPrefixLen(a, b) {
  const min = Math.min(a.length, b.length);
  let i = 0;
  while (i < min && a[i] === b[i]) i += 1;
  return i;
}

/**
 * 计算阴性形式相对于阳性词尾的紧凑后缀（例如 chanteur / chanteuse -> "euse"）。
 * 同形返回 null；词干过短无法简洁表达时返回完整阴性词。
 */
export function compactFeminineSuffix(mascRaw, femRaw) {
  const masc = nfc(String(mascRaw || '')).trim();
  const fem = nfc(String(femRaw || '')).trim();
  if (!masc || !fem) return null;
  if (masc.toLowerCase() === fem.toLowerCase()) return null;

  const mLow = masc.toLowerCase();
  const fLow = fem.toLowerCase();
  const mPlain = stripAccentsLower(masc);
  const fPlain = stripAccentsLower(fem);

  // 库内若已误存为不完整后缀片段（例如 "che"），直接返回它
  if (fem.length <= 4 && !fPlain.startsWith(mPlain.slice(0, 2))) {
    return fem;
  }

  // -teur -> -trice（animateur / animatrice）
  if (mPlain.endsWith('teur') && fPlain === `${mPlain.slice(0, -4)}trice`) {
    return fem.slice(-5);
  }
  // -eur -> -euse（chanteur / chanteuse）
  if (mPlain.endsWith('eur') && fPlain === `${mPlain.slice(0, -3)}euse`) {
    return fem.slice(-4);
  }
  // -er -> -ère（premier / première, étranger / étrangère, cher / chère）
  if (mPlain.endsWith('er') && fPlain === `${mPlain.slice(0, -2)}ere` && /ère$/i.test(fem)) {
    return fem.slice(-3);
  }
  // -f -> -ve（sportif / sportive, compréhensif / compréhensive）
  if (mPlain.endsWith('f') && fPlain === `${mPlain.slice(0, -1)}ve`) {
    return fem.slice(-2);
  }
  // -eux -> -euse（heureux / heureuse）
  if (mPlain.endsWith('eux') && fPlain === `${mPlain.slice(0, -3)}euse`) {
    return fem.slice(-4);
  }
  // -x -> -se（jaloux / jalouse 等）
  if (mPlain.endsWith('x') && fPlain === `${mPlain.slice(0, -1)}se`) {
    return fem.slice(-2);
  }
  // -eau -> -elle（nouveau / nouvelle 显示 elle；极短如 beau / belle 保留完整）
  if (mPlain.endsWith('eau') && fPlain === `${mPlain.slice(0, -3)}elle`) {
    return masc.length >= 6 ? fem.slice(-4) : fem;
  }
  // -c -> -che / -que（blanc / blanche -> che, public / publique -> que）
  if (mPlain.endsWith('c') && (fPlain === `${mPlain.slice(0, -1)}che` || fPlain === `${mPlain.slice(0, -1)}que`)) {
    return fem.slice(-3);
  }
  // 双写尾辅音 + e（bon / bonne -> ne, canadien / canadienne -> ne, chat / chatte -> te）
  if (masc.length >= 3 && fLow === `${mLow}${mLow.slice(-1)}e`) {
    return fem.slice(-2);
  }
  // 直接加 -e（étudiant / étudiante -> e, français / française -> e）
  if (fLow === `${mLow}e`) {
    return fem.slice(-1);
  }
  // 通用回落：公共前缀足够长时截取差异部分，否则完整显示
  const lcp = commonPrefixLen(mLow, fLow);
  const rest = fem.slice(lcp);
  if (lcp >= 3 && rest.length > 0 && rest.length <= 5) return rest;
  return fem;
}

/**
 * 仅对不规则复数返回紧凑提示（如 -aux / -x / messieurs）；规则 +s 返回 null。
 */
export function compactPluralSuffix(singRaw, plurRaw) {
  const sing = nfc(String(singRaw || '')).trim();
  const plur = nfc(String(plurRaw || '')).trim();
  if (!sing || !plur) return null;
  const sLow = sing.toLowerCase();
  const pLow = plur.toLowerCase();
  if (sLow === pLow) return null;
  if (pLow === `${sLow}s`) return null;
  // 词组/已含多个词时不强行压缩
  if (sing.includes(' ') || plur.includes(' ')) return null;
  if ((sLow.endsWith('al') || sLow.endsWith('ail')) && pLow.endsWith('aux')
    && pLow.slice(0, -3) === sLow.slice(0, sLow.endsWith('ail') ? -3 : -2)) {
    return `-${plur.slice(-3)}`;
  }
  if (pLow === `${sLow}x`) return '-x';
  return plur;
}

function appendIrregularPlural(display, word, includeIrregularPlural) {
  if (!includeIrregularPlural || !word) return display;
  const pl = compactPluralSuffix(word.lemma, word.plural_form);
  if (!pl) return display;
  if (display.includes(pl.replace(/^-/, ''))) return display;
  return `${display} (pl. ${pl})`;
}

/**
 * 将词条格式化为紧凑的词典式展示文本。
 * @param {object} word
 * @param {{includeIrregularPlural?:boolean}} opts
 */
export function formatCompactWordDisplay(word, { includeIrregularPlural = false } = {}) {
  if (!word) return '';
  const rawDisplay = nfc(String(word.answer_display || word.lemma || '')).trim();
  const lemma = nfc(String(word.lemma || '')).trim();
  const fem = nfc(String(word.feminine_form || '')).trim();
  const posRaw = String(word.pos_raw || '').trim();

  // 1. 先检查原展示中是否已包含成对带冠词名词：un X, une Y / le X, la Y
  const pairedNounMatch = rawDisplay.match(/^(un|le|du)\s+([^,]+?)\s*,\s*(une|la|de la)\s+(.+)$/i);
  if (pairedNounMatch) {
    const [, artM, mWord, , fWord] = pairedNounMatch;
    const prefix = artM.toLowerCase() === 'un' ? 'un(e)' : (artM.toLowerCase() === 'le' ? 'le/la' : `${artM}/${pairedNounMatch[3]}`);
    const suffix = compactFeminineSuffix(mWord.trim(), fem && fem !== 'che' ? fem : fWord.trim());
    const out = suffix ? `${prefix} ${mWord.trim()}, ${suffix}` : `${prefix} ${mWord.trim()}`;
    return appendIrregularPlural(out, word, includeIrregularPlural);
  }

  // 2. 非配对双性但存在 commas 的形容词/特殊多形展示（如 premier, première / tout, toute, tous, toutes）
  const parts = rawDisplay.split(/\s*,\s*/).filter(Boolean);
  if (parts.length === 2 && !parts[0].includes(' ') && !parts[1].includes(' ')) {
    const base = parts[0];
    const resolvedFem = (fem && !(base.toLowerCase() === 'blanc' && fem === 'che')) ? fem : parts[1];
    const suffix = compactFeminineSuffix(base, resolvedFem);
    const out = suffix ? `${base}, ${suffix}` : base;
    return appendIrregularPlural(out, word, includeIrregularPlural);
  }
  if (parts.length === 4 && parts[0].toLowerCase() === 'tout') {
    const suffix = compactFeminineSuffix(parts[0], parts[1]);
    return suffix ? `${parts[0]}, ${suffix} (pl. ${parts[2]}, ${parts[3]})` : rawDisplay;
  }

  // 3. 形容词且 answer_display 仅为阳性原形但数据库补齐了 feminine_form
  const isAdjLike = posRaw.startsWith('adj.') && !posRaw.startsWith('adj.poss.') && !posRaw.startsWith('adj.indéf.') && !posRaw.startsWith('adj.inv.');
  if (isAdjLike && fem && !rawDisplay.includes(',') && !rawDisplay.includes(' ')) {
    const suffix = compactFeminineSuffix(rawDisplay, fem);
    const out = suffix ? `${rawDisplay}, ${suffix}` : rawDisplay;
    return appendIrregularPlural(out, word, includeIrregularPlural);
  }

  return appendIrregularPlural(rawDisplay, word, includeIrregularPlural);
}
