import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAccentShortcut } from '../public/js/keyboard-rules.js';

test('物理键盘音符快捷键：常用法语省音与逗号零误触发，且准确转换全部重音符号', () => {
  // 零误触发验证：c'est / qu'il / l'école / quelqu'un / j'ai / avec, / blanc,
  const safeInputs = [
    "c'est",
    "qu'il",
    "l'école",
    "quelqu'un",
    "j'ai",
    "avec, ",
    "blanc, ",
    "jusqu'à",
  ];
  for (const sample of safeInputs) {
    for (let pos = 1; pos <= sample.length; pos += 1) {
      assert.equal(
        applyAccentShortcut(sample, pos),
        null,
        `输入 "${sample}" 在光标 ${pos} 处不得触发重音替换`,
      );
    }
  }

  // 全量规则转换验证
  const cases = [
    ['cafe/', 5, 'café', 4],
    ['E/tudiant', 2, 'Étudiant', 1],
    ['fre\\re', 4, 'frère', 3],
    ['a\\ Paris', 2, 'à Paris', 1],
    ['ou\\', 3, 'où', 2],
    ['fe^te', 3, 'fête', 2],
    ['ma^t', 3, 'mât', 2],
    ['ho^tel', 3, 'hôtel', 2],
    ['garc/on', 5, 'garçon', 4],
    ['C/a va', 2, 'Ça va', 1],
    ['coe/ur', 4, 'cœur', 2],
    ['mai"s', 4, 'maïs', 3],
    ['noe"l', 4, 'noël', 3],
  ];
  for (const [input, pos, expectedVal, expectedCur] of cases) {
    const res = applyAccentShortcut(input, pos);
    assert.deepEqual(res, { value: expectedVal, cursor: expectedCur }, `规则失败: ${input}`);
  }
});
