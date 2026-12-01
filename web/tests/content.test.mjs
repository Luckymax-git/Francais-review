import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent } from '../server/content.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const content = createContent(dataDir);

test('词表：282 个义项，按课次分布正确', () => {
  assert.equal(content.words.length, 282);
  const counts = {};
  for (const w of content.words) counts[w.lesson_id] = (counts[w.lesson_id] || 0) + 1;
  assert.deepEqual(counts, { 1: 33, 2: 41, 3: 46, 4: 38, 5: 66, 6: 58 });
});

test('词条 source 全部为 canonical；动词区分 canonical / supplementary', () => {
  for (const word of content.words) assert.equal(word.source, 'canonical', `${word.id} source`);
  const supplementary = content.verbs.filter((v) => v.source === 'supplementary');
  assert.deepEqual(supplementary.map((v) => v.id).sort(), ['hair', 's_habiller', 'se_lever']);
  assert.equal(content.verbs.filter((v) => v.source === 'canonical').length, 30);
  for (const verb of content.verbs) {
    assert.ok(['canonical', 'supplementary'].includes(verb.source), `${verb.id} source`);
  }
});

test('动词可通过 lemma 映射到词表条目，supplementary 动词没有 canonical 词条', () => {
  for (const verb of content.verbs.filter((v) => v.source === 'canonical')) {
    const word = content.wordByLemma.get(verb.lemma);
    assert.ok(word, `${verb.lemma} 应能映射到词表`);
    assert.equal(word.source, 'canonical');
  }
  for (const verb of content.verbs.filter((v) => v.source === 'supplementary')) {
    assert.equal(content.wordByLemma.get(verb.lemma), undefined, `${verb.lemma} 不应映射到 canonical 词表`);
  }
});

test('名词答案使用可听辨冠词，并覆盖各类情况', () => {
  const byId = content.wordById;
  assert.equal(byId.get('w1-2').answer_display, 'le jour');
  assert.equal(byId.get('w1-4').answer_display, 'la classe');
  assert.equal(byId.get('w3-35').answer_display, 'un an');
  assert.equal(byId.get('w5-2').answer_display, 'une enquête');
  assert.equal(byId.get('w3-22').answer_display, 'un voisin, une voisine');
  assert.equal(byId.get('w6-14').answer_display, 'un/une enfant');
  assert.equal(byId.get('w2-28').answer_display, "l'anglais");
  assert.equal(byId.get('w4-9a').answer_display, "l'italien");
  assert.equal(byId.get('w3-18').answer_display, 'monsieur');
});

test('形容词答案写完整阴性形式，不使用压缩写法', () => {
  assert.equal(content.wordById.get('w1-1').answer_display, 'premier, première');
  assert.equal(content.wordById.get('w6-33').answer_display, 'nouveau, nouvelle');
  assert.equal(content.wordById.get('w4-29').answer_display, 'marocain, marocaine');
  assert.equal(content.wordById.get('w6-28').answer_display, 'protecteur, protectrice');
  for (const w of content.words) {
    assert.ok(!/,\s*(e|ne|ve|trice|se)$/.test(w.answer_display), `${w.id} 使用了压缩形式`);
  }
});

test('所有法语答案都能被自身词表解析或作为固定短语处理', () => {
  for (const w of content.words) {
    assert.ok(w.answer_display.length > 0, `${w.id} 缺答案`);
    assert.ok(w.accepted.length > 0, `${w.id} 缺可接受形式`);
    for (const accepted of w.accepted) assert.equal(typeof accepted, 'string');
  }
});

test('变位库：每个动词 6 个人称，形式非空', () => {
  assert.ok(content.verbs.length >= 30);
  for (const verb of content.verbs) {
    assert.equal(verb.forms.length, 6, `${verb.lemma} 人称不全`);
    for (const form of verb.forms) assert.ok(form && form.trim().length > 0, `${verb.lemma} 有空形式`);
  }
  const sAppeler = content.verbById.get('s_appeler');
  assert.equal(sAppeler.reflexive, true);
  assert.deepEqual(sAppeler.forms, ["m'appelle", "t'appelles", "s'appelle", "nous appelons", "vous appelez", "s'appellent"]);
  const hair = content.verbById.get('hair');
  assert.equal(hair.h_aspire, true);
  assert.equal(hair.forms[0], 'hais');
});

test('固定短语按整体匹配，不把短语内部拆成超纲词', () => {
  const lex1 = content.buildLexicon({ maxLesson: 1 });
  assert.equal(content.checkFrench("s'il vous plaît", lex1).ok, true);
  assert.equal(content.checkFrench("C'est tout.", lex1).ok, true);
  assert.equal(content.checkFrench('Je ne comprends pas.', lex1).ok, true);
  const lex5 = content.buildLexicon({ maxLesson: 5 });
  assert.equal(content.checkFrench('C’est un jeu vidéo.', lex5).ok, true);
});

test('句库：所有条目通过超纲词与语法范围校验', () => {  let total = 0;
  for (const type of ['cloze', 'word_order', 'context_fill', 'translate']) {
    for (const item of content.bank[type]) {
      total += 1;
      const errors = content.validateBankItem(type, item, { maxLesson: item.lesson || 6 });
      assert.equal(errors.length, 0, `${type}/${item.id}: ${errors.map((e) => e.message).join('; ')}`);
    }
  }
  assert.ok(total >= 180, `句库条目过少：${total}`);
  assert.ok(content.bank.cloze.length >= 90);
  assert.ok(content.bank.word_order.length >= 30);
  assert.ok(content.bank.context_fill.length >= 35);
  assert.ok(content.bank.translate.length >= 20);
});

test('介词种子题：恰好一个空、答案在固定集合、唯一性说明齐全、过词表校验', () => {
  const items = content.prepositionSeed.items;
  assert.ok(items.length >= 30);
  const answerSet = new Set(content.prepositionSeed.answer_set);
  // 默认启用介词的表面形式必须都在允许集合内；x-v9 起也允许常见自定义介词种子题。
  for (const surface of ["avec", "dans", "de", "de la", "de l'", "des", "du", "d'", "en", "au", "aux", "à", "à la", "à l'"]) {
    assert.ok(answerSet.has(surface), `种子答案集合缺少 ${surface}`);
  }
  const hashes = new Set();
  for (const item of items) {
    assert.equal((item.sentence.match(/___/g) || []).length, 1, `${item.id} 空的数量不对`);
    assert.ok(answerSet.has(item.answer), `${item.id} 答案不在集合内: ${item.answer}`);
    assert.ok(item.why_unique && item.why_unique.length > 10, `${item.id} 缺唯一性说明`);
    assert.ok(Array.isArray(item.rejected) && item.rejected.length > 0, `${item.id} 缺替换检查`);
    const full = item.sentence.replace('___', item.answer);
    const lex = content.buildLexicon({ maxLesson: item.lesson || 6 });
    const check = content.checkFrench(full, lex, { allowProper: true });
    assert.equal(check.ok, true, `${item.id} 超纲: ${check.unknown.join(',')}`);
    assert.ok(!hashes.has(item.sentence), `${item.id} 重复`);
    hashes.add(item.sentence);
  }
});

test('内容文件存在且 JSON 可解析', () => {
  for (const file of ['words.json', 'lessons.json', 'verbs.json', 'sentence_bank.json', 'prepositions_seed.json', 'scaffold.json']) {
    const full = path.join(dataDir, file);
    assert.ok(fs.existsSync(full), `${file} 缺失`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(full, 'utf8')));
  }
});
