/**
 * 零法语省音/标点冲突的物理键盘法语音符转换纯规则（M3-A）。
 * 严禁占用撇号 (') 与逗号 (,)，确保 c'est / qu'il / l'école / quelqu'un / blanc, blanche 零误触发。
 */

export const ACCENT_RULES = [
  ['oe/', 'œ'], ['OE/', 'Œ'], ['Oe/', 'Œ'],
  ['e/', 'é'], ['E/', 'É'],
  ['e\\', 'è'], ['E\\', 'È'],
  ['e`', 'è'], ['E`', 'È'],
  ['e^', 'ê'], ['E^', 'Ê'],
  ['e"', 'ë'], ['E"', 'Ë'],
  ['a\\', 'à'], ['A\\', 'À'],
  ['a`', 'à'], ['A`', 'À'],
  ['a^', 'â'], ['A^', 'Â'],
  ['u\\', 'ù'], ['U\\', 'Ù'],
  ['u`', 'ù'], ['U`', 'Ù'],
  ['u^', 'û'], ['U^', 'Û'],
  ['u"', 'ü'], ['U"', 'Ü'],
  ['i^', 'î'], ['I^', 'Î'],
  ['i"', 'ï'], ['I"', 'Ï'],
  ['o^', 'ô'], ['O^', 'Ô'],
  ['c/', 'ç'], ['C/', 'Ç'],
];

export const ALT_ACCENT_MAP = {
  e: 'é',
  E: 'É',
  a: 'à',
  A: 'À',
  u: 'ù',
  U: 'Ù',
  c: 'ç',
  C: 'Ç',
};

export function applyAccentShortcut(value, cursorPos) {
  if (!value || typeof cursorPos !== 'number' || cursorPos <= 0) return null;
  const before = value.slice(0, cursorPos);
  for (const [seq, ch] of ACCENT_RULES) {
    if (before.endsWith(seq)) {
      const start = cursorPos - seq.length;
      const nextValue = value.slice(0, start) + ch + value.slice(cursorPos);
      return { value: nextValue, cursor: start + ch.length };
    }
  }
  return null;
}
