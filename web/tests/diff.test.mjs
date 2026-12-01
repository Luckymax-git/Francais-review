import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeFrenchConfirm,
  pickClosestTarget,
  diffChars,
  matchesConfirmTarget,
} from '../public/js/diff.js';

test('diffChars：准确识别法语重音与 ç 软音符差异', () => {
  const res = diffChars('ecole', 'école');
  assert.equal(res.accentCount, 1);
  assert.equal(res.delCount, 0);
  assert.equal(res.insCount, 0);
  assert.ok(res.ops.some((o) => o.op === 'accent' && o.actual === 'e' && o.expected === 'é'));
  assert.match(res.summary, /重音/);

  const cedilla = diffChars('francais', 'français');
  assert.equal(cedilla.accentCount, 1);
  assert.ok(cedilla.ops.some((o) => o.op === 'accent' && o.actual === 'c' && o.expected === 'ç'));
});

test('diffChars：NFD 组合重音自动转 NFC 不拆分字符', () => {
  const nfdInput = 'e\u0301cole';
  const res = diffChars(nfdInput, 'école');
  assert.equal(res.accentCount, 0);
  assert.equal(res.delCount, 0);
  assert.equal(res.insCount, 0);
  assert.equal(res.ops.length, 1);
  assert.equal(res.ops[0].op, 'equal');
});

test('diffChars：识别冠词多打/漏打字符', () => {
  const res = diffChars('une velo', 'un vélo');
  assert.equal(res.accentCount, 1);
  assert.ok(res.delCount >= 1);
  assert.ok(res.ops.some((o) => o.op === 'del' && o.text.includes('e')));
});

test('pickClosestTarget：名词多变体自动挑选编辑距离最近的目标', () => {
  const candidates = ['le vélo', 'un vélo'];
  assert.equal(pickClosestTarget('une velo', candidates), 'un vélo');
  assert.equal(pickClosestTarget('la velo', candidates), 'le vélo');
});

test('matchesConfirmTarget：重音与 ç 严格判对，撇号/大小写/œ/标点宽容', () => {
  assert.equal(matchesConfirmTarget('un vélo', ['le vélo', 'un vélo']), true);
  assert.equal(matchesConfirmTarget('Le Vélo.', ['le vélo', 'un vélo']), true);
  assert.equal(matchesConfirmTarget("l'école", ['l’école']), true);
  assert.equal(matchesConfirmTarget('soeur', ['sœur']), true);
  // 缺少重音或 ç 不可通过重输确认
  assert.equal(matchesConfirmTarget('un velo', ['le vélo', 'un vélo']), false);
  assert.equal(matchesConfirmTarget('francais', ['français']), false);
  assert.equal(normalizeFrenchConfirm(''), '');
});

test('diffChars：多词句子按词边界对齐且忽略句末标点与空格计数', () => {
  const res = diffChars('La rue est jolie', 'La rue est très jolie.');
  assert.equal(res.delCount, 0);
  assert.equal(res.insCount, 4, '仅统计漏词 très 的 4 个字母，不含空格和句末句号');
  assert.ok(res.ops.some((o) => o.op === 'ins' && o.text.includes('très')));
  assert.equal(res.ops.some((o) => o.text?.includes('.')), false, '句末句号不进入 Diff 对照');
  assert.equal(res.ops.some((o) => o.op === 'equal' && o.text.includes('est')), true, 'est 不应被拆开');
  assert.match(res.summary, /漏写 4 字/);
});
