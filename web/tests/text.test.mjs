import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeKey, comparisonKey, stripAccents, tokenizeFrench, hashText, nfc,
} from '../server/text.mjs';

test('normalizeKey：大小写、撇号、空格、句末标点', () => {
  assert.equal(normalizeKey('  Le   Jour. '), 'le jour');
  assert.equal(normalizeKey('l’anglais'), "l'anglais");
  assert.equal(normalizeKey('j’ appelle'), "j'appelle");
  assert.equal(normalizeKey('Grande,'), 'grande');
});

test('normalizeKey：逗号、中文逗号、斜杠统一为分隔符', () => {
  assert.equal(normalizeKey('un acteur，une actrice'), 'un acteur, une actrice');
  assert.equal(normalizeKey('un acteur/une actrice'), 'un acteur, une actrice');
  assert.equal(normalizeKey('grand,e'), 'grand, e');
  assert.equal(normalizeKey('ne... pas'), 'ne pas');
});

test('comparisonKey：œ/oe、æ/ae 等价，重音仍保留', () => {
  assert.equal(comparisonKey('sœur'), comparisonKey('soeur'));
  assert.equal(comparisonKey('æ'), comparisonKey('ae'));
  assert.notEqual(comparisonKey('tres'), comparisonKey('très'));
});

test('stripAccents 保留 ç', () => {
  assert.equal(stripAccents('ça'), 'ça');
  assert.equal(stripAccents('garçon'), 'garçon');
  assert.equal(stripAccents('éèêë'), 'eeee');
  assert.equal(stripAccents('Noël'), 'Noel');
});

test('tokenizeFrench 拆分省音并保留连字符复合词', () => {
  assert.deepEqual(tokenizeFrench("l'école"), ['l', 'école']);
  assert.deepEqual(tokenizeFrench('rendez-vous'), ['rendez-vous']);
  assert.deepEqual(tokenizeFrench("C'est tout."), ['c', 'est', 'tout']);
});

test('NFC 与哈希稳定', () => {
  assert.equal(nfc('e\u0301'), 'é');
  assert.equal(hashText('parc'), hashText('parc'));
  assert.notEqual(hashText('parc'), hashText('parc '));
});

test('零宽/不可见字符不影响判分：软连字符、零宽空格混入答案视作相同', () => {
  // 用户实录案例：从网页复制的 ch­ère 含 U+00AD 软连字符，显示与 chère 完全一致。
  assert.equal(normalizeKey('cher,ch­ère'), normalizeKey('cher, chère'));
  assert.equal(comparisonKey('ch­ère'), comparisonKey('chère'));
  assert.equal(normalizeKey('voi​sin'), normalizeKey('voisin'));
  assert.equal(normalizeKey('﻿le vélo'), normalizeKey('le vélo'));
  // 可见连字符仍是真实字符，不得被剥离。
  assert.notEqual(normalizeKey('petite-fille'), normalizeKey('petitefille'));
});
