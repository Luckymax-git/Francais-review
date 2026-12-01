import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gradeWord, gradeVerb, gradeActivity, localFreeWriteCheck, matchAccepted,
} from '../server/grading.mjs';
import { comparisonKey } from '../server/text.mjs';

function entry(overrides = {}) {
  return {
    id: 'w-test',
    lemma: 'jour',
    pos_raw: 'n.m.',
    pos_label: '名词（阳性）',
    sense_zh: '日；白天',
    article_mode: 'def',
    answer_display: 'le jour',
    feminine_form: null,
    plural_form: 'jours',
    accepted: ['le jour'],
    note: '',
    kind: 'word',
    ...overrides,
  };
}

function wordQuestion(entryValue, overrides = {}) {
  return {
    type: 'dictation',
    entry: entryValue,
    accepted: entryValue.accepted,
    expected_display: entryValue.answer_display,
    pair: entryValue.article_mode === 'pair' || Boolean(entryValue.feminine_form),
    note: entryValue.note,
    ...overrides,
  };
}

test('名词：le/la 可听 + 完整答案 + 冠词提示', () => {
  const e = entry();
  assert.equal(gradeWord(wordQuestion(e), 'le jour').correct, true);
  assert.equal(gradeWord(wordQuestion(e), 'Le Jour.').correct, true);
  const missing = gradeWord(wordQuestion(e), 'jour');
  assert.equal(missing.correct, false);
  assert.equal(missing.feedback_type, 'article');
});

test('名词：元音开头用 un/une，不接受 l’', () => {
  const e = entry({
    lemma: 'arbre', article_mode: 'indef', answer_display: 'un arbre',
    accepted: ['un arbre'], plural_form: 'arbres',
  });
  assert.equal(gradeWord(wordQuestion(e), 'un arbre').correct, true);
  assert.equal(gradeWord(wordQuestion(e), "l'arbre").correct, false);
});

test('名词：成对阴阳性，逗号/斜杠/顺序都可接受', () => {
  const e = entry({
    lemma: 'acteur', article_mode: 'pair', gender: 'm', feminine_form: 'actrice',
    answer_display: 'un acteur, une actrice', accepted: ['un acteur, une actrice'],
  });
  for (const answer of [
    'un acteur, une actrice',
    'un acteur，une actrice',
    'un acteur/une actrice',
    'une actrice, un acteur',
    'un acteur, une actrice.',
  ]) {
    assert.equal(gradeWord(wordQuestion(e), answer).correct, true, answer);
  }
});

test('形容词：完整阴性形式，压缩写法不通过', () => {
  const e = entry({
    lemma: 'grand', pos_raw: 'adj.', article_mode: 'none', feminine_form: 'grande',
    answer_display: 'grand, grande', accepted: ['grand, grande'], article_mode: 'none',
  });
  const q = wordQuestion(e, { pair: true });
  assert.equal(gradeWord(q, 'grand, grande').correct, true);
  assert.equal(gradeWord(q, 'grande, grand').correct, true);
  const compressed = gradeWord(q, 'grand,e');
  assert.equal(compressed.correct, false);
  assert.equal(compressed.feedback_type, 'feminine');
});

test('重音与 ç 判错并给出提示', () => {
  const e = entry({ lemma: 'très', pos_raw: 'adv.', article_mode: 'none', answer_display: 'très', accepted: ['très'] });
  const accent = gradeWord(wordQuestion(e), 'tres');
  assert.equal(accent.correct, false);
  assert.equal(accent.feedback_type, 'accent');

  const c = entry({ lemma: 'ça va', kind: 'phrase', pos_raw: '', answer_display: 'Ça va ?', accepted: ['Ça va ?'] });
  const cedilla = gradeWord({ ...wordQuestion(c), expected_display: 'Ça va ?' }, 'ca va');
  assert.equal(cedilla.correct, false);
  assert.equal(cedilla.feedback_type, 'accent');
  assert.match(cedilla.message, /ç/);
});

test('œ/oe 都可接受，显示用 œ', () => {
  const e = entry({ lemma: 'sœur', article_mode: 'def', gender: 'f', answer_display: 'la sœur', accepted: ['la sœur'] });
  assert.equal(gradeWord(wordQuestion(e), 'la soeur').correct, true);
  assert.equal(gradeWord(wordQuestion(e), 'la sœur').correct, true);
});

test('省音后多空格可接受并提示', () => {
  const e = entry({ lemma: 'anglais', article_mode: 'def', answer_display: "l'anglais", accepted: ["l'anglais"] });
  const result = gradeWord(wordQuestion(e), "l' anglais");
  assert.equal(result.correct, true);
  assert.match(result.message, /省音/);
});

test('四选一判分只比较选项', () => {
  const e = entry();
  const q = {
    type: 'mcq_zh_fr', entry: e, accepted: e.accepted,
    expected_display: 'le jour', correct_option: 'le jour', options: ['le jour', 'la classe', 'le parc', 'la rue'],
  };
  assert.equal(gradeWord(q, 'le jour').correct, true);
  const wrong = gradeWord(q, 'la classe');
  assert.equal(wrong.correct, false);
  assert.match(wrong.message, /le jour/);
});

test('动词：非自反 je 省音由题干显示，答案不含 j’', () => {
  const base = {
    expected: 'appelle', accepted: [], person: 'je', reflexive: false,
    display_subject: 'j’', note: '',
  };
  assert.equal(gradeVerb(base, 'appelle').correct, true);
  const subject = gradeVerb(base, "j'appelle");
  assert.equal(subject.correct, false);
  assert.equal(subject.feedback_type, 'subject');
});

test('动词：h aspiré 不省音，写主语提示只填谓语', () => {
  const base = {
    expected: 'hais', accepted: [], person: 'je', reflexive: false,
    display_subject: 'je', note: '',
  };
  assert.equal(gradeVerb(base, 'hais').correct, true);
  const subject = gradeVerb(base, "j'hais");
  assert.equal(subject.correct, false);
  assert.equal(subject.feedback_type, 'subject');
});

test('动词：自反代词不可省略', () => {
  const je = {
    expected: "m'appelle", accepted: [], person: 'je', reflexive: true,
    display_subject: 'je', note: '',
  };
  assert.equal(gradeVerb(je, "m'appelle").correct, true);
  const missing = gradeVerb(je, 'appelle');
  assert.equal(missing.correct, false);
  assert.equal(missing.feedback_type, 'reflexive');

  const nous = {
    expected: 'nous levons', accepted: [], person: 'nous', reflexive: true,
    display_subject: 'nous', note: '',
  };
  assert.equal(gradeVerb(nous, 'nous levons').correct, true);
  assert.equal(gradeVerb(nous, 'levons').feedback_type, 'reflexive');

  const ils = {
    expected: "s'appellent", accepted: [], person: 'ils', reflexive: true,
    display_subject: 'ils / elles', note: '',
  };
  assert.equal(gradeVerb(ils, "s'appellent").correct, true);
});

test('动词：重音错误判错', () => {
  const q = {
    expected: 'êtes', accepted: [], person: 'vous', reflexive: false,
    display_subject: 'vous', note: '',
  };
  const result = gradeVerb(q, 'etes');
  assert.equal(result.correct, false);
  assert.equal(result.feedback_type, 'accent');
});

test('介词：缩合、省音、语义、语法错误分类', () => {
  const item = { answer: 'au' };
  assert.equal(gradeActivity(item, 'au').correct, true);
  assert.equal(gradeActivity(item, 'a').error_type, '缩合');
  assert.equal(gradeActivity(item, 'de').error_type, '缩合');
  assert.equal(gradeActivity({ answer: "à l'" }, 'à').error_type, '省音');
  assert.equal(gradeActivity({ answer: 'en' }, 'dans').error_type, '语义');
  assert.equal(gradeActivity({ answer: 'en' }, 'xyz').error_type, '语法');
});

test('matchAccepted：成对答案按集合比较', () => {
  const result = matchAccepted('une actrice, un acteur', ['un acteur, une actrice'], { pair: true });
  assert.equal(result.correct, true);
  assert.equal(matchAccepted('un acteur', ['un acteur, une actrice'], { pair: true }).correct, false);
});

test('自由造句本地校验：只查结构，不判断超纲，也不限定目标词词形', () => {
  const entryValue = entry({ id: 'w3-38', lemma: 'parc', answer_display: 'le parc', accepted: ['le parc'], plural_form: 'parcs' });
  const ignored = {
    lexicon: {},
    checkFrench: () => { throw new Error('自由造句不应再调用词表校验'); },
  };
  const good = localFreeWriteCheck('Je vais au parc avec mon voisin.', entryValue, ignored);
  assert.equal(good.ok, true);
  assert.equal(good.target_used, true);
  assert.deepEqual(good.reasons, []);
  assert.deepEqual(good.unknown, []);

  // 超纲词（cinéma/voisin）不再导致失败。
  const outOfScope = localFreeWriteCheck('Je vais au cinéma avec mon voisin.', entryValue, ignored);
  assert.equal(outOfScope.ok, true);
  assert.equal(outOfScope.target_used, false);
  assert.deepEqual(outOfScope.reasons, []);

  // 词形变化不算缺失：复数 parcs 也可识别。
  const plural = localFreeWriteCheck('Les parcs sont grands.', entryValue, ignored);
  assert.equal(plural.ok, true);
  assert.equal(plural.target_used, true);

  const short = localFreeWriteCheck('parc', entryValue, ignored);
  assert.equal(short.ok, true, 'x-v3 不再用最少词数拒绝');
  const punctuation = localFreeWriteCheck('...', entryValue, ignored);
  assert.equal(punctuation.ok, false);
  assert.ok(punctuation.reasons.includes('punctuation_only'));
  const empty = localFreeWriteCheck('   ', entryValue, ignored);
  assert.equal(empty.ok, false);
  assert.ok(empty.reasons.includes('empty'));
  const copied = localFreeWriteCheck('请用「公园」（parc）写一句法语，描述一个场景。', entryValue, {
    ...ignored, promptText: '请用「公园」（parc）写一句法语，描述一个场景。',
  });
  assert.equal(copied.ok, false);
  assert.ok(copied.reasons.includes('copied_prompt'));
});
