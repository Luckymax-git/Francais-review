#!/usr/bin/env node
/**
 * 内容校验：词条答案格式、句库超纲词、干扰项、语法范围、介词题唯一性字段。
 * 运行：npm run validate
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, posFamily, answerShape } from '../server/content.mjs';
import { normalizeKey } from '../server/text.mjs';
import { isNounAnswerEntry, nounAcceptedAnswers } from '../server/nouns.mjs';
import { isPossessiveEntry, possessiveContextStatus } from '../server/possessive.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const content = createContent(dataDir);
const problems = [];
const warnings = [];

function fail(message) {
  problems.push(message);
}

function warn(message) {
  warnings.push(message);
}

// ---- 1. 词条答案格式 ----
const compressed = /,\s*(e|ne|ve|trice|se|ère)\s*$/;
for (const w of content.words) {
  if (w.source !== 'canonical') fail(`[词条] ${w.id} ${w.lemma}: source 必须为 canonical`);
  if (compressed.test(w.answer_display) && !w.answer_display.includes('une ')) {
    fail(`[词条] ${w.id} ${w.lemma}: 使用了压缩阴性形式 "${w.answer_display}"`);
  }
  if (w.pos_raw.startsWith('n.')) {
    const okPrefixes = ['le ', 'la ', "l'", 'un ', 'une ', 'un/', 'les '];
    if (w.article_mode !== 'none' && !okPrefixes.some((p) => w.answer_display.startsWith(p))) {
      fail(`[词条] ${w.id} ${w.lemma}: 名词答案缺少可听辨冠词 "${w.answer_display}"`);
    }
  }
  if (w.answer_display.includes("l' ")) fail(`[词条] ${w.id}: l' 后不应有空格`);
  if (!w.sense_zh) fail(`[词条] ${w.id}: 缺中文释义`);
  if (isNounAnswerEntry(w)) {
    const variants = nounAcceptedAnswers(w);
    if (!variants.length) fail(`[词条] ${w.id} ${w.lemma}: 名词接受集合为空`);
  }
  if (isPossessiveEntry(w)) {
    const status = possessiveContextStatus(w);
    if (!status.context_complete) {
      warn(`[主有] ${w.id} ${w.lemma}: 语境不完整（${status.context_missing.join('、')}），不会出默写题`);
    } else if (normalizeKey(status.expected_form) !== normalizeKey(w.lemma)) {
      fail(`[主有] ${w.id} ${w.lemma}: 语境推导形式 ${status.expected_form} 与词条不一致`);
    } else if (!status.complete) {
      warn(`[主有] ${w.id} ${w.lemma}: 缓存形式与语境不一致，保存后会自动修正`);
    }
  }
}

// ---- 2. 句库 ----
const seenSentences = new Map();
for (const type of ['cloze', 'word_order', 'context_fill', 'translate']) {
  const items = content.bank[type] || [];
  for (const item of items) {
    const errors = content.validateBankItem(type, item, { maxLesson: item.lesson || 6 });
    for (const e of errors) fail(`[${type}] ${item.id}: ${e.message}`);

    if (type === 'cloze') {
      const opts = [item.answer, ...(item.distractors || [])];
      if (new Set(opts.map((o) => normalizeKey(String(o)))).size !== 4) {
        fail(`[cloze] ${item.id}: 选项不是 4 个互不相同的答案`);
      }
      const sentenceKey = normalizeKey(item.sentence);
      const prev = seenSentences.get(sentenceKey);
      if (prev && prev.answer === normalizeKey(item.answer)) {
        fail(`[cloze] ${item.id}: 与 ${prev.id} 的句子和答案都重复`);
      } else if (prev) {
        warn(`[cloze] ${item.id}: 与 ${prev.id} 共用句式 "${item.sentence}"（答案不同）`);
      }
      seenSentences.set(sentenceKey, { id: item.id, answer: normalizeKey(item.answer) });
    }

    if (type === 'word_order') {
      const joined = (item.chunks || []).join(' ');
      const target = content.wordById.get(item.word_id);
      if (target && !content.checkFrench(joined, content.buildLexicon({ maxLesson: item.lesson })).ok) {
        // 已在 validateBankItem 报告
      }
      for (const a of item.accepted || []) {
        const acceptedChunks = (item.chunks || []).every((c) => normalizeKey(a).includes(normalizeKey(c)));
        if (!acceptedChunks) fail(`[word_order] ${item.id}: 可接受语序 "${a}" 未包含全部词块`);
      }
    }

    if (type === 'context_fill') {
      const word = content.wordById.get(item.word_id);
      if (word && word.pos_raw.startsWith('v.')) {
        const verb = content.verbsByLemma.get(normalizeKey(word.lemma))?.[0];
        if (!verb) fail(`[context_fill] ${item.id}: 动词 ${word.lemma} 不在变位库`);
        else if (!verb.forms.some((f) => normalizeKey(f) === normalizeKey(item.answer))) {
          fail(`[context_fill] ${item.id}: 答案 "${item.answer}" 不在 ${verb.lemma} 的变位表中`);
        }
      }
    }
  }
}

// ---- 3. 介词题 ----
const answerSet = new Set(content.prepositionSeed.answer_set || []);
const prepHashes = new Map();
for (const item of content.prepositionSeed.items || []) {
  if ((item.sentence.match(/___/g) || []).length !== 1) fail(`[prep] ${item.id}: 必须恰好一个 ___`);
  if (!answerSet.has(item.answer)) fail(`[prep] ${item.id}: 答案 "${item.answer}" 不在固定集合内`);
  if (!item.why_unique) fail(`[prep] ${item.id}: 缺 why_unique`);
  if (!item.rejected?.length) fail(`[prep] ${item.id}: 缺替换检查记录 rejected`);
  if (!item.validation_status) fail(`[prep] ${item.id}: 缺 validation_status`);
  const full = item.sentence.replace('___', item.answer);
  const lex = content.buildLexicon({ maxLesson: item.lesson || 6 });
  const res = content.checkFrench(full, lex, { allowProper: true });
  if (!res.ok) fail(`[prep] ${item.id}: 超纲词 ${res.unknown.join(', ')}（句子：${full}）`);
  if (res.proper.length) warn(`[prep] ${item.id}: 使用专有名词 ${res.proper.join(', ')}`);
  const hash = normalizeKey(item.sentence);
  if (prepHashes.has(hash)) fail(`[prep] ${item.id}: 与 ${prepHashes.get(hash)} 重复`);
  prepHashes.set(hash, item.id);
}

// ---- 4. 覆盖统计 ----
const canonicalVerbs = content.verbs.filter((v) => v.source === 'canonical');
const supplementaryVerbs = content.verbs.filter((v) => v.source === 'supplementary');
for (const verb of content.verbs) {
  if (!['canonical', 'supplementary'].includes(verb.source)) fail(`[动词] ${verb.id}: source 非法`);
  if (verb.source === 'canonical' && !content.wordByLemma.get(verb.lemma)) {
    fail(`[动词] ${verb.id}: canonical 动词缺词表条目`);
  }
  if (verb.source === 'supplementary' && content.wordByLemma.get(verb.lemma)) {
    fail(`[动词] ${verb.id}: supplementary 动词不应有 canonical 词条`);
  }
}
console.log(`动词：canonical ${canonicalVerbs.length} / supplementary ${supplementaryVerbs.length}`);

const coverage = { cloze: 0, word_order: 0, context_fill: 0, translate: 0 };
for (const [, types] of content.bankByWord) {
  for (const t of Object.keys(coverage)) if (types[t].length) coverage[t] += 1;
}
const covered = new Set(content.bankByWord.keys());
const total = content.words.length;
const uncovered = content.words.filter((w) => !covered.has(w.id));
console.log(`词条：${total}；有 L2 内容的词：${covered.size}；未覆盖：${uncovered.length}`);
console.log('覆盖：', coverage);
console.log(`句库条目：cloze ${content.bank.cloze.length} / word_order ${content.bank.word_order.length} / context_fill ${content.bank.context_fill.length} / translate ${content.bank.translate.length}`);
console.log(`介词种子题：${content.prepositionSeed.items.length}`);

// 检查每个词至少有 L1 和默写（由词表天然生成），提示哪些词只有基础题型。
const byLesson = {};
for (const w of uncovered) byLesson[w.lesson_id] = (byLesson[w.lesson_id] || 0) + 1;
console.log('未覆盖词按课次：', byLesson);

// 词性/答案形状分布，便于检查干扰项池是否够用。
const pools = {};
for (const w of content.words) {
  if (w.kind !== 'word') continue;
  const key = `${posFamily(w)}:${w.gender || '-'}:${answerShape(w)}`;
  pools[key] = (pools[key] || 0) + 1;
}
console.log('干扰项池分布：', pools);

if (warnings.length) {
  console.log(`\n警告 ${warnings.length} 条：`);
  for (const w of warnings.slice(0, 30)) console.log(' -', w);
  if (warnings.length > 30) console.log(` ... 另有 ${warnings.length - 30} 条`);
}

if (problems.length) {
  console.error(`\n发现 ${problems.length} 个问题：`);
  for (const p of problems) console.error(' ✗', p);
  process.exitCode = 1;
} else {
  console.log('\n✓ 内容校验全部通过。');
}
