import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateByWeights } from '../server/activities.mjs';
import { parseCsv } from '../server/admin.mjs';

test('活动权重：最大余数法分配 8 题', () => {
  assert.deepEqual(allocateByWeights({ de: 20, à: 20, en: 20, avec: 20, dans: 20 }, 8), {
    de: 2, à: 2, en: 2, avec: 1, dans: 1,
  });
  assert.deepEqual(allocateByWeights({ de: 50, à: 50, en: 0, avec: 0, dans: 0 }, 8), {
    de: 4, à: 4, en: 0, avec: 0, dans: 0,
  });
  assert.deepEqual(allocateByWeights({ de: 0, à: 100, en: 0, avec: 0, dans: 0 }, 8), {
    de: 0, à: 8, en: 0, avec: 0, dans: 0,
  });
  assert.equal(Object.values(allocateByWeights({ de: 10, à: 10, en: 10, avec: 10, dans: 10 }, 8)).reduce((a, b) => a + b, 0), 0);
});

test('Anki CSV：BOM、引号字段、字段内逗号和 CRLF', () => {
  const csv = '\uFEFF课次,课内序号,法语,词性,中文\r\n'
    + '7,1,"animateur, trice",n.m.,主持人\r\n'
    + '7,2,"nouveau, nouvelle",adj.,新的\r\n'
    + '"7","3","Ça va ?","","怎么样？"\r\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], ['课次', '课内序号', '法语', '词性', '中文']);
  assert.equal(rows[1][2], 'animateur, trice');
  assert.equal(rows[2][3], 'adj.');
  assert.equal(rows[3][2], 'Ça va ?');
});

test('Anki CSV：双引号转义和换行字段', () => {
  const rows = parseCsv('a,b,c\n1,"说 ""好""",3\n');
  assert.deepEqual(rows[1], ['1', '说 "好"', '3']);
});
