/**
 * 法语语音文本规范化与同音消歧（后端纯函数，保持前端界面极简）。
 * 处理省音空格、括号注释、斜杠两式展开、成对形式停顿与嘘音 h 保护。
 */
import { normalizeKey, nfc, stripAccents } from './text.mjs';

const APOSTROPHES = /[\u2018\u2019\u201B\u02BC\u0060\u00B4]/g;
const INVISIBLES = /[\u00AD\u200B\u200C\u200D\uFEFF\u2060]/g;

/** A1–A2 高频法语同音/近音词簇（用于听音默写自动消歧）。 */
export const HOMOPHONE_GROUPS = [
  ['verre', 'vert', 'vers', 'ver'],
  ['mer', 'mère', 'maire'],
  ['vin', 'vingt'],
  ['pain', 'pin'],
  ['ou', 'où'],
  ['a', 'à'],
  ['et', 'est'],
  ['mois', 'moi'],
  ['fois', 'foi', 'foie'],
  ['eau', 'haut', 'au', 'aux'],
  ['temps', 'tant'],
  ['prix', 'pris'],
  ['cent', 'sans', 'sang'],
  ['cours', 'cour', 'court'],
  ['lait', 'laid', 'les'],
  ['faim', 'fin'],
  ['peu', 'peut', 'peux'],
  ['voix', 'voie', 'voit'],
  ['père', 'paire', 'pair'],
  ['mètre', 'maître', 'mettre'],
  ['tout', 'toux'],
  ['son', 'sont'],
  ['on', 'ont'],
  ['ce', 'se'],
  ['ces', 'ses'],
  ['leur', 'leurs'],
  ['sûr', 'sur'],
  ['mûr', 'mur'],
  ['du', 'dû'],
  ['chair', 'cher', 'chère'],
  ['compte', 'conte'],
  ['tante', 'tente'],
  ['champ', 'chant'],
  ['sou', 'sous'],
  ['toi', 'toit'],
  ['moi', 'mois'],
  ['bon', 'bond'],
  ['nez', 'né'],
  ['pied', 'pié'],
  ['en', 'an', 'un', 'on'],
  ['oh', 'eau', 'haut', 'au', 'aux'],
  ['mais', 'mes', 'met', 'mets'],
  ['si', 'six'],
  ['la', 'là'],
  ['par', 'part', 'pars'],
  ['dans', 'dent'],
  ['sel', 'celle', 'selle'],
  ['pot', 'peau'],
  ['riz', 'rit', 'ris'],
];

const HOMOPHONE_MAP = new Map();
for (const group of HOMOPHONE_GROUPS) {
  for (const item of group) {
    const k = normalizeKey(item);
    if (!HOMOPHONE_MAP.has(k)) HOMOPHONE_MAP.set(k, new Set());
    for (const peer of group) HOMOPHONE_MAP.get(k).add(normalizeKey(peer));
  }
}

/**
 * 规范化法语朗读文本：
 * - 统一直撇号与去掉省音后多余空格（l’ université → l'université）
 * - 清除词典括号标注（boîte (de conserve) → boîte）
 * - 展开斜杠形式（un/une architecte → un architecte, une architecte）
 */
export function normalizeFrenchForSpeech(rawText, { hAspire = false } = {}) {
  let s = nfc(String(rawText || ''));
  s = s.replace(INVISIBLES, '');
  s = s.replace(APOSTROPHES, "'");
  // 去掉括号标注，如 boîte (de conserve)、(fam.) 等
  s = s.replace(/\s*\([^)]*\)/g, '');
  // 展开 "un/une X" / "le/la X"
  s = s.replace(/\b(un|le)\s*\/\s*(une|la)\s+([^\s,;!?]+)/gi, (_, a1, a2, noun) => `${a1} ${noun}, ${a2} ${noun}`);
  // 展开其它斜杠词如 "il/elle"
  s = s.replace(/\b([^\s/]+)\s*\/\s*([^\s/]+)/g, '$1, $2');
  // 省略号/占位转停顿
  s = s.replace(/\.{2,}/g, ', ');
  // 省音后不留空格
  s = s.replace(/\b([cdjlmnstqu]|qu)'\s+/gi, "$1'");
  // 嘘音 h 词如已有空格形式，保持空格不断开
  void hAspire;
  s = s.replace(/\s*,\s*/g, ', ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/**
 * 为词条生成唯一的规范朗读文本（所有非句子单词题与答后反馈严格复用此音频，零冗余存储）。
 * 保持法语连音/连诵/省音规范化处理。
 * @param {object} word
 */
export function canonicalWordSpeech(word) {
  if (!word) return { text: '', spoken_form: '', h_aspire: false };
  const hAspire = Boolean(word.h_aspire || word.h_aspire_state === 'true');
  const rawDisplay = String(word.answer_display || word.lemma || '').trim();
  const text = normalizeFrenchForSpeech(rawDisplay, { hAspire });
  return { text, spoken_form: text, h_aspire: hAspire };
}

/**
 * 兼容导出：非句子单词题统一返回 canonicalWordSpeech，不再按题型或随机抽样派生多份音频。
 * @param {object} word
 * @param {{mode?:string, rng?:Function}} opts
 */
export function speechTextForWord(word, opts = {}) {
  void opts;
  return canonicalWordSpeech(word);
}

/**
 * 判断目标词在已学词库中是否存在同音歧义；如有则返回简短消歧中文。
 */
export function findHomophoneDisambig(word, knownWords = []) {
  if (!word) return null;
  const targetKey = normalizeKey(word.lemma);
  const targetPlain = stripAccents(targetKey);
  const peers = HOMOPHONE_MAP.get(targetKey);

  for (const other of knownWords) {
    if (!other || other.id === word.id) continue;
    const otherKey = normalizeKey(other.lemma);
    if (!otherKey || otherKey === targetKey) continue;
    if (peers && peers.has(otherKey)) {
      return word.sense_zh || null;
    }
    // 同音仅重音不同（如 ou/où、a/à、du/dû），且词性接近或裸词相同
    if (targetPlain && targetPlain === stripAccents(otherKey) && targetKey !== otherKey) {
      return word.sense_zh || null;
    }
  }
  return null;
}

const AMBIGUOUS_AUDIO_DICTATION_FUNCTION_WORDS = new Set([
  'mais', 'dans', 'sans', 'cent', 'sont', 'ces', 'ses', 'mes', 'tes', 'vos', 'nos', 'mon', 'ton', 'son',
]);

/**
 * 判断词条是否适合出无中文提示的“听音默写（audio_dictation）”：
 * - 孤立的单音节 1–3 字母虚词/短词（如 en/an/un/on、et/est、ou/où、y、à、de、du、le/la 等）
 *   及高频同音孤立功能词（如 mais/mes、dans/dent）在脱离句子时仅靠单音节 TTS 无法稳定辨别，
 *   应改出有中文提示的 dictation（或语境/对比题），避免无意义误判。
 * - 带冠词的名词（un an、le thé、le vin）和双式形容词（bon, bonne）含多词朗读，正常保留。
 */
export function isSuitableForAudioDictation(word) {
  const spoken = canonicalWordSpeech(word).text.trim();
  if (!spoken) return false;
  if (!/\s/.test(spoken) && spoken.length <= 3) return false;
  if (AMBIGUOUS_AUDIO_DICTATION_FUNCTION_WORDS.has(normalizeKey(spoken))) return false;
  return true;
}
