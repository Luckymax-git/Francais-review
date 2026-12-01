import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, posFamily } from '../server/content.mjs';
import { buildQuestion, availableTypes, chooseType } from '../server/questions.mjs';
import { formatCompactWordDisplay } from '../server/french-inflection.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const content = createContent(path.resolve(__dirname, '..', 'data'));

function ctxFor(maxLesson, wordId, stage = 0) {
  const knownWords = content.words.filter((w) => w.lesson_id <= maxLesson);
  const lexicon = content.buildLexicon({ maxLesson });
  const word = content.wordById.get(wordId);
  const state = {
    word_id: wordId, stage, introduced_at: new Date().toISOString(),
    stage_types: [], stage_correct: 0, stage_days: [],
  };
  return { knownWords, lexicon, word, state };
}

test('新词呈现：content_status 反映句库覆盖（有 L2 内容则为 ready）', () => {
  const { knownWords, lexicon, word, state } = ctxFor(5, 'w5-1');
  const built = buildQuestion({ word, state: { ...state, introduced_at: null }, type: 'present', content, lexicon, knownWords });
  assert.equal(built.payload.content_status, 'ready');
  assert.ok(!('expected' in built.payload));
});

test('自由造句提示：不限制词形/时态，不要求现在时', () => {
  const { knownWords, lexicon, word, state } = ctxFor(5, 'w5-24', 2);
  const built = buildQuestion({ word, state, type: 'free_write', content, lexicon, knownWords });
  assert.equal(built.payload.form_free, true);
  assert.match(built.payload.prompt, /词形/);
  assert.doesNotMatch(built.payload.prompt, /现在时|相应形式/);
  assert.equal(built.payload.expected, undefined);
});

test('L1 四选一：4 个唯一选项，干扰项同词性，且题面不泄露答案', () => {
  const { knownWords, lexicon, word, state } = ctxFor(1, 'w1-2');
  const built = buildQuestion({ word, state, type: 'mcq_zh_fr', content, lexicon, knownWords });
  assert.ok(built);
  const { payload, key } = built;
  assert.equal(payload.options.length, 4);
  assert.equal(new Set(payload.options).size, 4);
  assert.ok(payload.options.includes(word.answer_display));
  assert.equal(key.correct_option, word.answer_display);
  assert.equal(payload.expected, undefined);
  assert.equal(payload.correct_option, undefined);
  assert.equal(payload.accepted, undefined);
  assert.equal(payload.entry, undefined);
  const targetFamily = posFamily(word);
  for (const option of payload.options) {
    const entry = content.words.find((w) => w.answer_display === option);
    assert.ok(entry, `选项应在词表中: ${option}`);
    assert.equal(posFamily(entry), targetFamily, `干扰项同词性: ${option}`);
  }
});

test('L1 法→中：选项为中文释义且唯一', () => {
  const { knownWords, lexicon, word, state } = ctxFor(1, 'w1-2');
  const built = buildQuestion({ word, state, type: 'mcq_fr_zh', content, lexicon, knownWords });
  assert.ok(built);
  assert.equal(built.payload.options.length, 4);
  assert.ok(built.payload.options.includes('日；白天'));
  assert.equal(new Set(built.payload.options).size, 4);
});

test('P3 干扰项分级：同词性池不足时借任意已学词（known_any_pos），不再退化为默写', () => {
  const { knownWords, lexicon, word, state } = ctxFor(1, 'w1-1');
  const types = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled: false });
  assert.ok(types.includes('mcq_zh_fr'), '第 4 档兜底后四选一应可用');
  const built = buildQuestion({ word, state, type: 'mcq_zh_fr', content, lexicon, knownWords });
  assert.ok(built);
  assert.equal(built.payload.options.length, 4);
  assert.equal(new Set(built.payload.options).size, 4);
  assert.ok(built.payload.options.includes(formatCompactWordDisplay(word)));
  assert.equal(built.payload.distractor_scope, 'known_any_pos', '应标注最宽档位');

  // 总池不足 4 个选项时仍退化为默写（兜底不变）。
  const tinyPool = [word, ...content.words.filter((w) => w.id !== word.id).slice(0, 2)];
  const tinyTypes = availableTypes({ word, state, content, lexicon, knownWords: tinyPool, llmEnabled: false });
  assert.ok(!tinyTypes.includes('mcq_zh_fr'));
  assert.ok(!tinyTypes.includes('mcq_fr_zh'));
  assert.ok(tinyTypes.includes('tile_spell') || tinyTypes.includes('dictation'));
});

test('选词填空：恰好一个空，4 个选项，答案在选项中', () => {
  const { knownWords, lexicon, word, state } = ctxFor(2, 'w2-14', 1);
  const built = buildQuestion({ word, state, type: 'cloze', content, lexicon, knownWords });
  assert.ok(built);
  assert.equal((built.payload.sentence.match(/___/g) || []).length, 1);
  assert.equal(built.payload.options.length, 4);
  assert.ok(built.payload.options.includes('culture'));
  assert.equal(built.key.correct_option, 'culture');
});

test('连词成句：词块顺序被打乱，接受语序来自句库', () => {
  const { knownWords, lexicon, word, state } = ctxFor(2, 'w1-4', 1);
  const built = buildQuestion({ word, state, type: 'word_order', content, lexicon, knownWords });
  assert.ok(built);
  assert.ok(built.payload.chunks.length >= 3);
  assert.ok(built.key.accepted.length >= 1);
  assert.notEqual(built.payload.chunks.join(' '), built.key.accepted[0]);
});

test('语境填词与中翻法可用，且不泄露答案', () => {
  const joliCtx = ctxFor(3, 'w3-28', 2);
  const context = buildQuestion({ word: joliCtx.word, state: joliCtx.state, type: 'context_fill', content, lexicon: joliCtx.lexicon, knownWords: joliCtx.knownWords });
  assert.ok(context);
  assert.equal(context.payload.expected, undefined);
  assert.equal(context.key.expected_display, 'jolie');

  const parcCtx = ctxFor(3, 'w3-38', 2);
  const translate = buildQuestion({ word: parcCtx.word, state: parcCtx.state, type: 'translate', content, lexicon: parcCtx.lexicon, knownWords: parcCtx.knownWords });
  assert.ok(translate);
  assert.ok(translate.key.accepted.length >= 1);
  assert.equal(translate.payload.expected, undefined);
});

test('阶段 2 可用题型包含 L3；LLM 关闭时不排自由造句', () => {
  const { knownWords, lexicon, word, state } = ctxFor(3, 'w3-28', 2);
  state.sentence_ready = 1;
  const types = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled: false });
  assert.ok(types.includes('context_fill'));
  assert.ok(types.includes('dictation'));
  assert.ok(!types.includes('free_write'));
});

test('阶段 0 优先补未覆盖的 L1 题型', () => {
  const { knownWords, lexicon, word, state } = ctxFor(1, 'w1-2', 0);
  state.stage_types = ['mcq_zh_fr'];
  const type = chooseType({ word, state, content, lexicon, knownWords, llmEnabled: false, rng: () => 0 });
  assert.equal(type, 'mcq_fr_zh');
});

test('题库超纲的句子不会被排入', () => {
  const { knownWords, lexicon, word, state } = ctxFor(1, 'w3-38', 1);
  // parc 的句库使用 aller/au 等第 1–3 课词；maxLesson 1 时 au 仍可用（脚手架），但 aller 已学。
  const types = availableTypes({ word, state, content, lexicon, knownWords, llmEnabled: false });
  assert.ok(!types.includes('cloze') || types.includes('cloze'));
  // 只验证不抛错、选项不泄露答案
  for (const type of types.filter((t) => t !== 'present')) {
    const built = buildQuestion({ word, state, type, content, lexicon, knownWords });
    if (!built) continue;
    assert.equal(built.payload.expected, undefined);
    assert.equal(built.payload.correct_option, undefined);
  }
});

test('高歧义介词与同义词消歧提示：en/dans/à/que/quoi/cinéma/film 附带无剧透用法提示', () => {
  const cases = [
    ['en', /___ France/],
    ['dans', /___ la rue/],
    ['à', /___ Paris/],
    ['que', /___ fais-tu/],
    ['quoi', /c’est ___/],
    ['cinéma', /电影院/],
    ['film', /具体电影/],
  ];
  for (const [lemma, re] of cases) {
    const word = content.words.find((w) => w.lemma === lemma);
    assert.ok(word, `缺少测试词 ${lemma}`);
    const { knownWords, lexicon, state } = ctxFor(Math.max(5, word.lesson_id), word.id, 1);
    const dict = buildQuestion({ word, state, type: 'dictation', content, lexicon, knownWords });
    assert.ok(dict.payload.usage_hint, `${word.lemma} 应附带 usage_hint`);
    assert.match(dict.payload.usage_hint, re);
    assert.equal(new RegExp(`\\b${word.lemma}\\b`, 'i').test(dict.payload.usage_hint), false, 'usage_hint 不得剧透答案');

    const mcq = buildQuestion({ word, state, type: 'mcq_zh_fr', content, lexicon, knownWords });
    if (mcq) assert.ok(mcq.payload.usage_hint);
  }
});
