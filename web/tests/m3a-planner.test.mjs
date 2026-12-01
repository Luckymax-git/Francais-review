import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase, initializeContent, upsertSupplementaryNouns, initializeXV1, defaultState, saveState,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { scoreAntiClustering } from '../server/word-plan.mjs';
import { chooseConstrainedType, findDiscoverSentence } from '../server/questions.mjs';
import { applyAnswer } from '../server/srs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function makeEnv(prefix = 'm3a') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm });
  return {
    tmpDir, db, content, services,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('L98 独立作用域与按分类过滤：主课有新词时 L98 仍可独立学与复习，course 绝不混入 L98', () => {
  const env = makeEnv('l98-scope');
  try {
    // 主课（L5/L6）还有大量未学新词
    const courseStart = env.services.startWords({ requestId: 'c1', mode: 'new', scope: 'course', words: 12 });
    const courseQ = env.services.sessions.get(courseStart.session_id).queue;
    assert.ok(courseQ.length > 0);
    assert.ok(courseQ.every((it) => it.lesson_id !== 98), 'scope=course 不得包含 L98 词');

    // L98 独立专区：即使主课未学完，也可按分类独立学习
    const l98Start = env.services.startWords({
      requestId: 'l1', mode: 'new', scope: 'l98', category: '蔬菜', words: 10,
    });
    assert.equal(l98Start.done, false);
    const l98Queue = env.services.sessions.get(l98Start.session_id).queue;
    assert.ok(l98Queue.length >= 5);
    for (const item of l98Queue) {
      const w = env.content.wordById.get(item.word_id);
      assert.equal(w.lesson_id, 98);
      assert.equal(w.note, '蔬菜');
    }

    const boot = env.services.bootstrap();
    assert.ok(boot.course_totals.total > 0);
    assert.equal(boot.l98_summary.total, 257);
    assert.ok(boot.l98_summary.categories.some((c) => c.name === '蔬菜'));
  } finally {
    env.close();
  }
});

test('软反语义聚类 scoreAntiClustering：L98 纯名词与单一子类退化不死锁、不丢词', () => {
  const env = makeEnv('anti-cluster');
  try {
    const veggies = env.content.lessonWords(98).filter((w) => w.note === '蔬菜').slice(0, 6);
    const fruits = env.content.lessonWords(98).filter((w) => w.note === '水果').slice(0, 6);
    const mixed = [...veggies, ...fruits].map((w) => ({ word_id: w.id, lesson_id: 98 }));
    const reordered = scoreAntiClustering(mixed, env.content.wordById);
    assert.equal(reordered.length, mixed.length, '绝不能丢词');

    // 紧邻同 note 次数应明显低于原连续排列
    let sameNoteRuns = 0;
    for (let i = 1; i < reordered.length; i += 1) {
      const a = env.content.wordById.get(reordered[i - 1].word_id);
      const b = env.content.wordById.get(reordered[i].word_id);
      if (a.note === b.note) sameNoteRuns += 1;
    }
    assert.ok(sameNoteRuns <= 2, `同语义子类应被打散交替（连续同子类=${sameNoteRuns}）`);

    // 只剩 1 个词性 + 1 个子类时，平滑退化不抛错不死锁
    const singleCat = veggies.map((w) => ({ word_id: w.id, lesson_id: 98 }));
    const degraded = scoreAntiClustering(singleCat, env.content.wordById);
    assert.equal(degraded.length, singleCat.length);
  } finally {
    env.close();
  }
});

test('context_discover 防假会与优雅退回：猜对不推进 Stage 0，无句词自动退回 present', async () => {
  const env = makeEnv('discover');
  try {
    // 找一个在 sentence_bank 有例句的 L5/L6 未学词，和一个 L98（0 例句）名词
    const withSentWord = env.content.words.find((w) => (
      w.lesson_id >= 5 && w.lesson_id < 98 && findDiscoverSentence(w, env.content, null)
    ));
    const noSentWord = env.content.lessonWords(98)[0];
    assert.ok(withSentWord, '应存在含句库的 L5/L6 词');
    assert.equal(findDiscoverSentence(noSentWord, env.content, null), null, '无例句词不得用假模板敷衍');

    // context_discover 即使答对也严禁推进 Stage 0 或 SRS
    const st0 = defaultState(withSentWord.id);
    const res = applyAnswer(st0, {
      correct: true, questionType: 'context_discover', now: new Date('2026-11-30T10:00:00Z'), day: '2026-11-30',
    });
    assert.equal(res.state.stage, 0);
    assert.equal(res.state.stage_correct, 0);

    // 端到端走一次 discover=true（针对 withSentWord 会出 context_discover）
    const start = env.services.startWords({
      requestId: 'disc-1', mode: 'new', scope: 'course', lessonId: withSentWord.lesson_id, words: 5, discover: true,
    });
    const session = env.services.sessions.get(start.session_id);
    session.queue.unshift({ word_id: noSentWord.id, lesson_id: 98, source: 'new' });
    session.queue.unshift({ word_id: withSentWord.id, lesson_id: withSentWord.lesson_id, source: 'new' });

    const q1 = env.services.nextWord(start.session_id, { requestId: 'q1' });
    assert.equal(q1.question.type, 'context_discover');
    assert.ok(Array.isArray(q1.question.sentence_segments));
    assert.ok(q1.question.sentence_segments.some((s) => s.highlight));

    const ans1 = await env.services.answerWord({
      session_id: start.session_id, question_id: q1.question.question_id, answer: withSentWord.sense_zh, active_ms: 2100,
    }, { requestId: 'a1' });
    assert.equal(ans1.correct, true);
    assert.equal(ans1.srs.stage_after, 0, '首遇语境猜对不得推进 Stage');
    assert.ok(ans1.reveal_card);

    // 第二个词无例句 → 优雅退回 present
    const q2 = env.services.nextWord(start.session_id, { requestId: 'q2' });
    assert.equal(q2.question.type, 'present');
  } finally {
    env.close();
  }
});

test('线下课后摸底 mode=triage：三档分流（最高封顶 Stage 1）、不认识直接入盲区、结算附带预测', async () => {
  const env = makeEnv('triage');
  try {
    const start = env.services.startWords({
      requestId: 'tr-1', mode: 'triage', scope: 'course', lessonId: 5, words: 6,
    });
    assert.equal(start.meta.mode, 'triage');
    assert.ok(start.total >= 5);

    // 第 1 题：秒答熟悉 (2100ms) → fast → Stage 1，且 1.5–4.5 天后
    const q1 = env.services.nextWord(start.session_id, { requestId: 'tr-q1' });
    assert.equal(q1.question.type, 'triage_mcq');
    const w1 = env.content.wordById.get(q1.question.word_id);
    const a1 = await env.services.answerWord({
      session_id: start.session_id, question_id: q1.question.question_id, answer: w1.sense_zh, active_ms: 2100,
    }, { requestId: 'tr-a1' });
    assert.equal(a1.triage_outcome, 'fast');
    assert.equal(a1.srs.stage_after, 1, '摸底跳级最高封顶 Stage 1，不得直通 Stage 2');
    assert.equal(a1.srs.sentence_ready, false);

    // 第 2 题：眼熟慢答 (7500ms) → slow → Stage 1
    const q2 = env.services.nextWord(start.session_id, { requestId: 'tr-q2' });
    const w2 = env.content.wordById.get(q2.question.word_id);
    const a2 = await env.services.answerWord({
      session_id: start.session_id, question_id: q2.question.question_id, answer: w2.sense_zh, active_ms: 7500,
    }, { requestId: 'tr-a2' });
    assert.equal(a2.triage_outcome, 'slow');
    assert.equal(a2.srs.stage_after, 1);

    // 第 3 题：点不认识 → gap → Stage 0 (10min)
    const q3 = env.services.nextWord(start.session_id, { requestId: 'tr-q3' });
    const a3 = await env.services.answerWord({
      session_id: start.session_id, question_id: q3.question.question_id, dont_know: true, active_ms: 3500,
    }, { requestId: 'tr-a3' });
    assert.equal(a3.triage_outcome, 'gap');
    assert.equal(a3.srs.stage_after, 0);
    assert.ok(a3.reveal_card);
  } finally {
    env.close();
  }
});

test('Stage 1→2 默写防死锁与 60/40 新老分层：已做非默写 L2 后强制抽默写破锁', () => {
  const env = makeEnv('anti-deadlock');
  try {
    const noun = env.content.lessonWords(5).find((w) => w.pos_raw?.startsWith('n.') && ['m', 'f'].includes(w.gender));
    assert.ok(noun);
    const stuckState = {
      ...defaultState(noun.id),
      stage: 1,
      known: 1,
      srs_enabled: 1,
      introduced_at: '2026-11-20T00:00:00Z',
      stage_correct: 1,
      stage_types: ['gender_article_drill'],
      last_question_type: 'gender_article_drill',
    };
    const choice = chooseConstrainedType({
      word: noun,
      state: stuckState,
      content: env.content,
      lexicon: env.content.buildLexicon({ maxLesson: 6 }),
      knownWords: env.content.words.filter((w) => w.lesson_id <= 5),
      llmEnabled: false,
      ttsEnabled: true,
      layers: [2, 1],
    });
    assert.ok(['dictation', 'audio_dictation'].includes(choice.type), `应强推默写破锁（实际: ${choice.type}）`);
  } finally {
    env.close();
  }
});

test('垫片安全防护：spacer 错题不连环滚雪球，且关闭复习基础课时 spacerPool 避开 L1–L4 虚词', async () => {
  const env = makeEnv('spacer-guard');
  try {
    // 插入 4 个已学 L5 词作为候选垫片
    const l5Words = env.content.lessonWords(5).filter((w) => !w.pos_raw?.startsWith('prép.')).slice(0, 4);
    for (const w of l5Words) {
      const st = {
        ...defaultState(w.id),
        stage: 1,
        known: 1,
        srs_enabled: 1,
        introduced_at: '2026-11-20T00:00:00Z',
        introduced_on: '2026-11-20',
        due_at: '2099-01-01T00:00:00Z',
      };
      saveState(env.db, st);
    }

    const start = env.services.startWords({ requestId: 'sg-1', mode: 'review', scope: 'course', words: 5 });
    const session = env.services.sessions.get(start.session_id);
    // 人为构造：队尾仅剩 1 题（l5Words[0]），答错后必须追加垫片 + retry
    session.queue = [{
      word_id: l5Words[0].id, lesson_id: 5, source: 'due', plan_type: 'dictation', plan_layer: 2, plan_layers: [2, 1],
    }];
    session.pointer = 0;
    const q1 = env.services.nextWord(start.session_id, { requestId: 'sg-q1' });
    await env.services.answerWord({
      session_id: start.session_id, question_id: q1.question.question_id, answer: 'zzzzwrong',
    }, { requestId: 'sg-a1' });

    const spacers = session.queue.slice(session.pointer).filter((it) => it.source === 'spacer');
    assert.ok(spacers.length >= 2, '队尾不足 minGap 时应插入垫片');
    assert.ok(spacers.every((it) => it.lesson_id >= 5 && it.lesson_id !== 98), '关闭基础课复习时垫片不得回退抽取 L1–L4 或 L98');

    // 答错垫片本身时，绝不能再触发新的 retry 或更多垫片
    const queueLenBeforeSpacerWrong = session.queue.length;
    const qSpacer = env.services.nextWord(start.session_id, { requestId: 'sg-qs' });
    await env.services.answerWord({
      session_id: start.session_id, question_id: qSpacer.question.question_id, answer: 'zzzzwrong2',
    }, { requestId: 'sg-as' });
    assert.equal(session.queue.length, queueLenBeforeSpacerWrong, 'spacer 错题不得触发滚雪球重试或追加垫片');
  } finally {
    env.close();
  }
});
