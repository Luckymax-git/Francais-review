import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent, initializeXV1, localDate } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { createActivityRegistry } from '../server/activities.mjs';
import {
  batchCoverage, buildKnownFormIndex, chineseSimilarity, complexityIssues, complexityScore,
  detectStructures, frameSignatureOf, inferFrameParts, jaccardSimilarity, maxSimilarity,
  recentSignatureConflict, trigramSimilarity, wordCount,
} from '../server/activity-quality.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEnv(prefix = 'xv8') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm });
  const admin = createAdminService({ db, content, services, logger, llm });
  const knownIds = new Set(
    db.prepare('SELECT word_id FROM user_word_state WHERE introduced_at IS NOT NULL').all().map((row) => row.word_id),
  );
  return {
    tmpDir, db, content, services, admin, knownIds,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

function makeDue(db, wordId, { stage = 1, interval = 3, dueAt = '2020-01-01T00:00:00.000Z' } = {}) {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO user_word_state (
      word_id, stage, known, srs_enabled, sentence_ready, productive, due_at, interval_index, lapses,
      introduced_at, introduced_on, correct_total, stage_correct, stage_types, stage_days,
      free_pass_days, last_answer_at, updated_at
    ) VALUES (?, ?, 1, 1, ?, 0, ?, ?, 0, ?, ?, 0, 0, '[]', '[]', '[]', ?, ?)
    ON CONFLICT(word_id) DO UPDATE SET
      stage = excluded.stage, srs_enabled = excluded.srs_enabled, due_at = excluded.due_at,
      interval_index = excluded.interval_index, introduced_at = excluded.introduced_at,
      introduced_on = excluded.introduced_on, updated_at = excluded.updated_at
  `).run(wordId, stage, stage >= 2 ? 1 : 0, dueAt, interval, nowIso, localDate(new Date()), nowIso, nowIso);
}

function sessionQueue(services, sessionId) {
  return services.sessions.get(sessionId).queue;
}

/* ------------------------ 纯函数：复杂度与近重复 ------------------------ */

test('x-v8 质量：Jaccard / 3-gram / 中文相似度能识别近重复', () => {
  const original = 'Je vais ___ parc avec mes amis parce que nous aimons la musique.';
  const near = 'Je vais au parc avec mes amis parce que nous aimons beaucoup la musique.';
  const unrelated = 'Nous cherchons un cadeau pour notre ami dans la classe de français.';
  const recent = [{ sentence: original, answer: 'au', zh: '我去公园。' }];
  const nearHit = maxSimilarity(near, recent);
  assert.equal(nearHit.over, true);
  assert.ok(nearHit.score > 0.75);
  const miss = maxSimilarity(unrelated, recent);
  assert.equal(miss.over, false);
  assert.ok(jaccardSimilarity(near.split(/\s+/), original.split(/\s+/)) > 0.75);
  assert.ok(trigramSimilarity(near, original.replace('___', 'au')) > 0.5);
  assert.ok(chineseSimilarity('我去公园和朋友玩。', '我去公园和朋友玩。') === 1);
  assert.ok(chineseSimilarity('我去公园。', '他在电影院工作。') < 0.4);
});

test('x-v8 复杂度：8–18 词、复杂结构与极简句校验', () => {
  assert.ok(wordCount('Je vais au parc avec mes amis.') >= 7);
  const shortIssues = complexityIssues('Je vais au parc.');
  assert.ok(shortIssues.some((issue) => issue.startsWith('word_count_low')));
  assert.ok(shortIssues.some((issue) => issue.startsWith('too_simple')));

  const complex = 'Il habite dans une rue et il cherche un cadeau dans le cinéma avec sa voisine.';
  const formIndex = new Map([
    ['rue', { family: 'noun' }], ['cadeau', { family: 'noun' }],
    ['cinéma', { family: 'noun' }], ['voisine', { family: 'noun' }], ['parc', { family: 'noun' }],
  ]);
  const structures = detectStructures(complex);
  assert.ok(structures.includes('coordination'));
  assert.ok(complexityScore(complex) > complexityScore('Je vais au parc avec mes amis.'));
  assert.deepEqual(complexityIssues(complex, { formIndex }), []);
  assert.ok(detectStructures('Je ne comprends pas ce voyage parce que nous aimons la musique.')
    .includes('negation'));
  assert.ok(detectStructures('Je ne comprends pas ce voyage parce que nous aimons la musique.')
    .includes('subordination'));
  assert.ok(complexityIssues('x '.repeat(20)).some((issue) => issue.startsWith('word_count_high')));
});

test('x-v8 句型指纹：近 20 题内同帧/同“介词 + 核心名词”受限', () => {
  const formIndex = new Map([
    ['vais', { family: 'verb', lesson_id: 1 }],
    ['parc', { family: 'noun', lesson_id: 3 }],
    ['parlons', { family: 'verb', lesson_id: 2 }],
    ['musique', { family: 'noun', lesson_id: 4 }],
  ]);
  const parts = inferFrameParts({ sentence: 'Je vais ___ parc avec mes amis.', answer: 'au' }, { answerKey: 'au', formIndex });
  assert.equal(parts.main_verb, 'vais');
  assert.equal(parts.core_noun, 'parc');
  const frame = frameSignatureOf(parts);
  assert.equal(frame, 'vais|au|parc');
  assert.equal(recentSignatureConflict(frame, [frame], 20), true);
  assert.equal(recentSignatureConflict(frame, [frame], 1), true);
  assert.equal(recentSignatureConflict(frame, [frame, frame, frame].slice(0, 1), 0), false);
});

test('x-v8 覆盖：每批至少 3 种词性、2 个课次、1 个近期词', () => {
  const entries = [
    { id: 'a', lemma: 'parc', pos_raw: 'n.m.', lesson_id: 3, expose: [], kind: 'word' },
    { id: 'b', lemma: 'vais', pos_raw: 'v.i.', lesson_id: 1, expose: [], kind: 'word' },
    { id: 'c', lemma: 'nouveau', pos_raw: 'adj.', lesson_id: 2, expose: [], kind: 'word' },
  ];
  const formIndex = buildKnownFormIndex({ entries, verbsByLemma: null });
  formIndex.set('vais', { family: 'verb', lesson_id: 1 });
  const failRecent = batchCoverage({ items: [{ sentence: 'Je vais au parc.' }], formIndex, recentWordIds: ['c'] });
  assert.equal(failRecent.ok, false);
  assert.ok(failRecent.missing.includes('recent_word'));
  const failPos = batchCoverage({
    items: [
      { sentence: 'Le parc.' }, { sentence: 'Le parc.' }, { sentence: 'Le parc.' },
    ],
    formIndex,
    recentWordIds: [],
    targets: { posFamilies: 3, lessons: 2 },
  });
  assert.equal(failPos.ok, false);
  assert.ok(failPos.missing.some((item) => item.startsWith('pos_families')));
  const pass = batchCoverage({
    items: [{ sentence: 'Je vais au parc avec un ami nouveau.' }],
    formIndex,
    recentWordIds: ['c'],
    targets: { posFamilies: 1, lessons: 1 },
  });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.lessons, [1, 2, 3]);
});

/* ------------------------ 服务层：会话结构与学习锁 ------------------------ */

test('学习模式拆分：mode=new 只排新词且突破 4 词配额、mode=review 只排旧词、默认 mixed', () => {
  const env = makeEnv('mode');
  try {
    const startNew = env.services.startWords({ requestId: 'mode-new', mode: 'new' });
    assert.equal(startNew.meta.mode, 'new');
    assert.ok(startNew.total > 0);
    const queueNew = sessionQueue(env.services, startNew.session_id);
    assert.ok(queueNew.length > 0);
    assert.ok(queueNew.every((item) => item.source === 'new'), 'new 模式只排新词');
    assert.ok(startNew.meta.new_count > 4, 'new 模式不受 new_max=4 配额限制');
    // 软目标不再拦截：new 模式按词数排题，可超过当日目标（目标仅展示/统计）。

    // 软目标达成后仍可继续：第二次 new 会话只要还有新词就应排题（空仅当池子耗尽）。
    const again = env.services.startWords({ requestId: 'mode-new2', mode: 'new' });
    if (again.done) {
      assert.equal(again.empty_reason, 'no_new_content');
      assert.match(again.message, /新词/);
    } else {
      assert.ok(again.meta.new_count > 0, '仍有新词时不得因软目标空转');
      assert.ok(again.meta.words_planned >= 5 && again.meta.words_planned <= 100);
    }

    const startReview = env.services.startWords({ requestId: 'mode-review', mode: 'review' });
    assert.equal(startReview.meta.mode, 'review');
    const queueReview = sessionQueue(env.services, startReview.session_id);
    assert.ok(queueReview.length > 0, 'x-v1 预设熟词应可复习');
    assert.ok(queueReview.every((item) => item.source !== 'new'), 'review 模式不引入新词');

    const startMixed = env.services.startWords({ requestId: 'mode-mixed' });
    assert.equal(startMixed.meta.mode, 'mixed');
    assert.equal(startMixed.meta.new_quota, 4);
  } finally {
    env.close();
  }
});

test('解锁规则收紧：手动解锁停用，唯一解锁方式是前一课全部生词学完', async () => {
  const env = makeEnv('unlock-rule');
  try {
    // 第 7 课不存在时手动解锁直接报错不存在；用已存在但未解锁的场景验证更直接：
    // 构造第 7 课（导入路径），确认 commit 不解锁，学完前一课后自动解锁。
    const csv = [
      '课次,课内序号,法语,词性,中文',
      '7,1,mot-un,n.m.,测试词一',
      '7,2,mot-deux,n.m.,测试词二',
      '7,3,mot-trois,n.m.,测试词三',
      '7,4,mot-quatre,n.m.,测试词四',
    ].join('\n');
    const preview = env.admin.previewImport({ csv, filename: 'unlock-rule.csv' });
    const commit = env.admin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: 'x' });
    assert.equal(commit.inserted, 4);
    // 等待后台补全+自动启用结束，避免会话结束后异步活动触碰已关闭的 db。
    for (let i = 0; i < 120; i += 1) {
      const batch = env.db.prepare('SELECT enrichment_state FROM import_batches WHERE id = ?').get(commit.batch_id);
      if (batch && batch.enrichment_state === 'active') break;
      await sleep(50);
    }
    const lesson7 = env.db.prepare('SELECT * FROM lessons WHERE id = 7').get();
    assert.equal(lesson7.unlocked, 0, '导入的新课不解锁');

    // 管理员手动解锁已停用。
    assert.throws(() => env.admin.unlockLesson(7, { adminId: 1, ip: 'x' }), /manual_unlock_disabled/);

    // 学完第 5、6 课全部生词后，自动解锁第 7 课。
    for (const word of env.content.words.filter((w) => w.lesson_id === 5 || w.lesson_id === 6)) {
      env.db.prepare(`
        INSERT INTO user_word_state (word_id, stage, known, srs_enabled, introduced_at, introduced_on, updated_at)
        VALUES (?, 0, 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01', '2026-01-01T00:00:00.000Z')
        ON CONFLICT(word_id) DO UPDATE SET introduced_at = excluded.introduced_at, introduced_on = excluded.introduced_on
      `).run(word.id);
    }
    env.services.ensureLessonUnlocks('unlock-rule');
    const after = env.db.prepare('SELECT unlocked, unlock_source FROM lessons WHERE id = 7').get();
    assert.equal(after.unlocked, 1);
    assert.equal(after.unlock_source, 'auto');
  } finally {
    env.close();
  }
});


test('复习模式熟词降频：最近学的词优先，长期 L3 熟词每会话 ≤5 且仅补位', () => {
  const env = makeEnv('stale');
  try {
    const words = env.content.lessonWords(5).filter((w) => w.source !== 'supplementary');
    assert.ok(words.length >= 12, '第 5 课应有足够词');
    const staleIds = new Set();
    const recentIds = new Set();
    const oldDate = '2026-01-01T00:00:00.000Z';
    const recentDate = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    words.forEach((word, index) => {
      makeDue(env.db, word.id, { stage: 2, interval: 6 });
      const stale = index % 2 === 0;
      (stale ? staleIds : recentIds).add(word.id);
      env.db.prepare('UPDATE user_word_state SET introduced_at = ?, introduced_on = ? WHERE word_id = ?')
        .run(stale ? oldDate : recentDate, (stale ? oldDate : recentDate).slice(0, 10), word.id);
    });
    const start = env.services.startWords({ requestId: 'stale', mode: 'review' });
    assert.equal(start.meta.mode, 'review');
    const queue = sessionQueue(env.services, start.session_id);
    assert.ok(queue.length > 0, '复习模式应有题');
    const staleInQueue = queue.filter((item) => staleIds.has(item.word_id)).length;
    assert.ok(staleInQueue <= 5, `熟词每次会话最多 5 个（实际 ${staleInQueue}）`);
    assert.ok(start.meta.review_stale_in_queue <= 5);
    // 最近学的词应占满绝大多数席位。
    const recentInQueue = queue.filter((item) => recentIds.has(item.word_id)).length;
    assert.ok(recentInQueue >= queue.length - 5, `最近学的词应优先（最近 ${recentInQueue} / 总 ${queue.length}）`);
  } finally {
    env.close();
  }
});

test('P2 natural_key：改词形/调序后重导入同一 CSV 不产生重复，SRS 保留', async () => {
  const env = makeEnv('natkey');
  try {
    const csv = [
      '课次,课内序号,法语,词性,中文',
      '8,1,test-un,n.m.,测试一',
      '8,2,test-deux,n.m.,测试二',
    ].join('\n');
    const first = env.admin.commitImport({
      previewId: env.admin.previewImport({ csv, filename: 'natkey.csv' }).preview_id,
      adminId: 1, ip: 'x',
    });
    assert.equal(first.inserted, 2);
    // 等 AI 补全批次结束，避免异步触碰已关闭的 db。
    for (let i = 0; i < 50; i += 1) {
      const batch = env.db.prepare('SELECT enrichment_state FROM import_batches WHERE id = ?').get(first.batch_id);
      if (batch && !['parsed', 'enriching'].includes(batch.enrichment_state)) break;
      await sleep(50);
    }
    const row = env.db.prepare("SELECT * FROM word_senses WHERE lemma = 'test-un' AND deleted_at IS NULL").get();
    assert.ok(row?.natural_key, '迁移 v14 后应有稳定身份键');

    // 管理员改词形（身份变更：旧键进 former_natural_keys）+ 直接调整展示序号。
    env.db.prepare('UPDATE word_senses SET in_lesson_order = 9 WHERE id = ?').run(row.id);
    env.admin.updateWord(row.id, { lemma: 'test-un-renamed' }, { adminId: 1, ip: 'x' });
    const renamed = env.db.prepare('SELECT * FROM word_senses WHERE id = ?').get(row.id);
    assert.equal(renamed.lemma, 'test-un-renamed');
    assert.ok(JSON.parse(renamed.former_natural_keys || '[]').includes(row.natural_key), '旧键应记入历史');

    // 重导入原 CSV：应命中改名后的同一条（按 former_natural_keys），0 新增。
    const secondPreview = env.admin.previewImport({ csv, filename: 'natkey.csv' });
    assert.equal(secondPreview.errors, 0);
    assert.equal(secondPreview.inserted, 0, '重导入不得新增');
    assert.equal(secondPreview.updated, 2);
    const second = env.admin.commitImport({ previewId: secondPreview.preview_id, adminId: 1, ip: 'x' });
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 2);
    // 第二次导入同样会排队后台补全，等待结束后再收尾。
    for (let i = 0; i < 50; i += 1) {
      const batch = env.db.prepare('SELECT enrichment_state FROM import_batches WHERE id = ?').get(second.batch_id);
      if (batch && !['parsed', 'enriching'].includes(batch.enrichment_state)) break;
      await sleep(50);
    }
    const live = env.db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE lesson_id = 8 AND deleted_at IS NULL").get().n;
    assert.equal(live, 2, '仍只有两条');

    // 批内 natural_key 重复在预览即被拒。
    const dupCsv = [
      '课次,课内序号,法语,词性,中文',
      '8,3,test-trois,n.m.,测试三A',
      '8,4,test-trois,n.m.,测试三B',
    ].join('\n');
    const dup = env.admin.previewImport({ csv: dupCsv, filename: 'dup.csv' });
    assert.equal(dup.errors, 1);
    assert.ok(dup.error_rows.some((r) => String(r.error).includes('natural_key')));
  } finally {
    env.close();
  }
});

test('词数参数：new=5 三段式注入 L2、review=6 六词、mixed=10 结构与边界', async () => {
  const env = makeEnv('wordcount');
  try {
    // ---- mode=new, words=3：三段式 ----
    const start = env.services.startWords({ requestId: 'wc-new', mode: 'new', words: 5 });
    assert.equal(start.meta.mode, 'new');
    assert.equal(start.meta.words_planned, 5);
    assert.equal(start.total, 5, '初始队列 = 5 个新词（present 项）');
    const session = env.services.sessions.get(start.session_id);
    assert.ok(session.queue.every((item) => item.source === 'new'), 'new 模式队列全是新词');
    assert.equal(session.limit, 5 * 7 + 12, '计分题硬上限按词数推导');
    assert.equal(start.l3_notice, '', 'new 模式不弹 L3/配额提示');

    // 走答题流：Duolingo 5 步渐进漏斗（present × 3 → 顺向辨义 → match_pairs → 反向选词 → 轻产出）。
    const findQuestion = async () => {
      const next = env.services.nextWord(start.session_id, { requestId: 'wc-new' });
      if (next.done) return null;
      return next;
    };
    const currentWord = () => {
      const item = session.queue[session.pointer - 1];
      return item ? env.content.wordById.get(item.word_id) : null;
    };
    const answerFor = (q, word) => {
      if (q.type === 'match_pairs') {
        return { matches: q.left.map((item) => ({ left_id: item.pair_key, right_id: item.pair_key })), mistakes: 0 };
      }
      if (q.type === 'mcq_fr_zh' || q.type === 'audio_mcq') return word.sense_zh;
      if (q.type === 'mcq_zh_fr') return q.options?.find((o) => (word.accepted || []).includes(o)) || q.options?.[0];
      return word.answer_display || word.lemma;
    };

    const presentedIds = [];
    for (let i = 0; i < 3; i += 1) {
      const p = await findQuestion();
      assert.equal(p.question.type, 'present', `第 ${i + 1} 题应为新词呈现（3 词一组交错）`);
      presentedIds.push(currentWord().id);
      await env.services.answerWord({
        session_id: start.session_id, question_id: p.question.question_id, ack: true,
      }, { requestId: 'wc-new' });
    }

    const quiz = await findQuestion();
    assert.ok(quiz.question.type !== 'present', '3 词呈现后应进入 L1 测验');
    const quizWord = currentWord();
    assert.ok(presentedIds.includes(quizWord.id), 'L1 测验来自刚呈现的 3 词组');
    const wrong = await env.services.answerWord({
      session_id: start.session_id, question_id: quiz.question.question_id, answer: 'manifestement-faux',
    }, { requestId: 'wc-new' });
    assert.equal(wrong.correct, false);
    // 答错：延迟重试，不再 0 间隔紧贴 pointer，而是隔至少数题后重排。
    const retryIndex = session.queue.findIndex((item, idx) => idx >= session.pointer && item.source === 'retry' && item.word_id === quizWord.id);
    assert.ok(retryIndex > session.pointer, '答错应延迟重排而非 0 间隔立刻重考');

    // 继续走过快配板与第 2 轮反向选词，验证注入支架轻产出 new_l2（无盲拼）。
    let l2Checked = false;
    for (let step = 0; step < 20; step += 1) {
      const qRes = await findQuestion();
      if (!qRes) break;
      const w = currentWord();
      if (qRes.question.type === 'present') {
        await env.services.answerWord({
          session_id: start.session_id, question_id: qRes.question.question_id, ack: true,
        }, { requestId: 'wc-new' });
        continue;
      }
      const itemBefore = session.queue[session.pointer - 1];
      const correctAnswer = answerFor(qRes.question, w);
      const right = await env.services.answerWord({
        session_id: start.session_id, question_id: qRes.question.question_id, answer: correctAnswer,
      }, { requestId: 'wc-new' });
      assert.equal(right.correct, true, `应判对（type=${qRes.question.type}, answer=${JSON.stringify(correctAnswer)}）`);
      if (itemBefore.source === 'new_quiz_2' || (itemBefore.source === 'retry' && itemBefore.retry_for === 'new_quiz_2')) {
        const l2Item = session.queue.find((item) => item.source === 'new_l2' && item.word_id === w.id);
        assert.ok(l2Item, '第 2 轮 L1 答对后应注入本会话带支架轻产出巩固题');
        assert.equal(l2Item.practice, true, 'L2 不推进 SRS');
        assert.equal(l2Item.plan_layer, 2);
        assert.ok(['tile_spell', 'gender_article_drill', 'cloze', 'word_order'].includes(l2Item.plan_type));
        l2Checked = true;
        break;
      }
    }
    assert.ok(l2Checked, '应完成新词渐进 L1→支架轻产出注入验证');

    // ---- mode=review, words=6 ----
    const review = env.services.startWords({ requestId: 'wc-review', mode: 'review', words: 6 });
    assert.equal(review.meta.words_planned, 6);
    const reviewSession = env.services.sessions.get(review.session_id);
    const reviewWords = new Set(reviewSession.queue.map((item) => item.word_id));
    if (review.total > 0) assert.equal(reviewWords.size, reviewSession.queue.length, '复习每词一题');

    // ---- mode=mixed, words=10 ----
    const mixed = env.services.startWords({ requestId: 'wc-mixed', mode: 'mixed', words: 10 });
    assert.equal(mixed.meta.words_planned, 10);
    assert.ok(mixed.meta.new_count <= 4, '混合新词仍最多 4 个');
    const mixedSession = env.services.sessions.get(mixed.session_id);
    const mixedWords = new Set(mixedSession.queue.map((item) => item.word_id));
    assert.equal(mixedWords.size, mixed.total, '混合按词排题不重复');

    // ---- words 边界 ----
    const tooMany = env.services.startWords({ requestId: 'wc-max', mode: 'review', words: 999 });
    assert.equal(tooMany.meta.words_planned, 100, '词数上限 100');
    const invalid = env.services.startWords({ requestId: 'wc-def', mode: 'review', words: 'abc' });
    assert.equal(invalid.meta.words_planned, 20, '非法词数回落默认 20');
  } finally {
    env.close();
  }
});

test('软目标不拦截学新词：目标达成后 new 模式仍按词数排题', async () => {
  const env = makeEnv('softgoal');
  try {
    // 把当日软目标设为 1，并让今天已引入 1 词 → goal_met = true。
    env.db.prepare("INSERT INTO settings (key, value) VALUES ('daily_new_limit', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    const anyWord = env.content.words.find((w) => w.lesson_id === 5 && w.source !== 'supplementary');
    const nowIso = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO user_word_state (word_id, stage, known, srs_enabled, introduced_at, introduced_on, updated_at)
      VALUES (?, 0, 1, 1, ?, ?, ?)
      ON CONFLICT(word_id) DO UPDATE SET introduced_at = excluded.introduced_at, introduced_on = excluded.introduced_on
    `).run(anyWord.id, nowIso, localDate(new Date()), nowIso);
    const start = env.services.startWords({ requestId: 'soft', mode: 'new', words: 5 });
    assert.equal(start.meta.goal_met, true, '前置：当日目标已达成');
    assert.ok(start.total > 0, '目标达成后学新词仍应可开始');
    assert.equal(start.meta.words_planned, 5);
    assert.ok(start.meta.new_count > 0, '仍应排入新词');
  } finally {
    env.close();
  }
});

test('x-v8 会话结构：新词 ≤4、旧词 ≥16、L3 ≥3、L1 ≤2，并持久化计划', () => {
  const env = makeEnv('plan');
  try {
    const start = env.services.startWords({ requestId: 'plan' });
    assert.equal(start.total, 20);
    assert.equal(start.meta.new_count, 4);
    assert.ok(start.meta.old_count >= 16);
    assert.ok(start.meta.l3_count >= 3);
    assert.ok(start.meta.l1_count <= 2);
    assert.equal(start.meta.l3_quota, 3);
    assert.equal(start.meta.new_quota, 4);
    assert.equal(start.meta.daily_new_goal, 10);
    assert.equal(start.meta.l3_shortfall, false);
    assert.equal(start.meta.plan_ratios.new_pct, 20);
    assert.equal(start.meta.plan_ratios.l3_pct, 15);
    const queue = sessionQueue(env.services, start.session_id);
    assert.equal(new Set(queue.map((item) => item.word_id)).size, queue.length, '同一词在会话内不重复');
    const plan = env.db.prepare('SELECT * FROM session_plans ORDER BY id DESC LIMIT 1').get();
    assert.ok(plan);
    assert.equal(plan.new_count, 4);
    assert.equal(plan.total, 20);
    assert.ok(plan.l3_count >= 3);

    // 每天新词软目标 10；会话内新词仍最多 4。
    const start2 = env.services.startWords({ requestId: 'plan2' });
    assert.equal(start2.meta.new_count, 4);
    assert.ok(start2.meta.new_words_today >= 0);
    assert.equal(start2.meta.daily_new_goal, 10);
  } finally {
    env.close();
  }
});

test('x-v8 学习锁：上锁课不排题、当前题可完成、解锁后逾期词恢复且 SRS 保留', () => {
  const env = makeEnv('lock');
  try {
    const lesson5Words = env.content.lessonWords(5);
    assert.ok(lesson5Words.length > 0);
    const dueWord = lesson5Words.find((word) => {
      const bank = env.content.bankByWord.get(word.id);
      return bank && (bank.cloze.length || bank.word_order.length || bank.context_fill.length || bank.translate.length);
    }) || lesson5Words[0];
    makeDue(env.db, dueWord.id, { stage: 1, interval: 3 });
    const stateBefore = env.db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(dueWord.id);

    // 已创建会话：上锁后仍可继续答当前题。
    const running = env.services.startWords({ requestId: 'running' });
    assert.ok(sessionQueue(env.services, running.session_id).some((item) => item.lesson_id === 5));
    const locked = env.services.lockLessonLearning(5, { reason: '先复习旧课', actor: 'admin' });
    assert.equal(locked.learning_locked, true);
    const next = env.services.nextWord(running.session_id, { requestId: 'running' });
    assert.equal(next.done, false, '已创建的会话不应因上锁被中断');
    assert.ok(next.question);

    // 上锁期间：新会话不含第 5 课的新词/复习/练习。
    const afterLock = env.services.startWords({ requestId: 'after-lock' });
    assert.ok(afterLock.meta.locked_lessons.some((lesson) => lesson.id === 5));
    assert.deepEqual(afterLock.meta.new_lessons, [6]);
    assert.ok(!sessionQueue(env.services, afterLock.session_id).some((item) => item.lesson_id === 5));
    assert.ok(!afterLock.meta.due_count || afterLock.meta.due_count >= 0);

    // 上锁不删除数据、不归档；SRS/阶段原样保留。
    const lessonRow = env.db.prepare('SELECT * FROM lessons WHERE id = 5').get();
    assert.equal(lessonRow.archived_at, null);
    assert.ok(lessonRow.learning_locked_at);
    assert.equal(lessonRow.learning_lock_reason, '先复习旧课');
    assert.equal(lessonRow.learning_locked_by, 'admin');
    const stateLocked = env.db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(dueWord.id);
    assert.equal(stateLocked.due_at, stateBefore.due_at);
    assert.equal(stateLocked.interval_index, stateBefore.interval_index);
    assert.equal(stateLocked.stage, stateBefore.stage);

    // 解锁：不重置间隔，逾期词恢复进入复习队列。
    const unlocked = env.services.unlockLessonLearning(5, { actor: 'admin' });
    assert.equal(unlocked.learning_locked, false);
    const afterUnlock = env.services.startWords({ requestId: 'after-unlock' });
    assert.ok(sessionQueue(env.services, afterUnlock.session_id).some((item) => item.word_id === dueWord.id && item.source === 'due'));
    const stateAfter = env.db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(dueWord.id);
    assert.equal(stateAfter.due_at, stateBefore.due_at);
    assert.equal(stateAfter.interval_index, stateBefore.interval_index);
    assert.ok(afterUnlock.meta.l3_count >= 3);
  } finally {
    env.close();
  }
});

test('x-v8 全部课上锁：学习端明确空状态而不是空白页', () => {
  const env = makeEnv('all-locked');
  try {
    for (const lesson of env.services.lessonsWithProgress()) {
      if (lesson.archived) continue;
      env.services.lockLessonLearning(lesson.id, { actor: 'admin' });
    }
    const start = env.services.startWords({ requestId: 'locked' });
    assert.equal(start.done, true);
    assert.equal(start.empty_reason, 'all_lessons_locked');
    assert.match(start.message, /当前没有可学习的课/);
    const bootstrap = env.services.bootstrap();
    assert.equal(bootstrap.all_lessons_locked, true);
    assert.ok(bootstrap.learning_locked_lessons.length >= 6);
  } finally {
    env.close();
  }
});

test('x-v8 L3 内容不足：学习端提示、计划缺口与管理员看板内容缺口', () => {
  const env = makeEnv('l3-gap');
  try {
    env.services.updateSettings({ llm_mode: 'disabled' });
    // 模拟句库没有 L3 内容：清空语境填词/中翻法条目。
    for (const bank of env.content.bankByWord.values()) {
      bank.context_fill.length = 0;
      bank.translate.length = 0;
    }
    const start = env.services.startWords({ requestId: 'l3-gap' });
    assert.equal(start.total, 20);
    assert.equal(start.meta.new_count, 4);
    assert.ok(start.meta.l3_count < start.meta.l3_quota);
    assert.equal(start.meta.l3_shortfall, true);
    assert.match(start.l3_notice, /L3 内容不足/);
    const bootstrap = env.services.bootstrap();
    assert.ok(bootstrap.content.l3_gap > 0);
    assert.ok(bootstrap.l3.gap > 0);
    const stats = env.admin.stats();
    assert.ok(stats.content_gap.l3_gap > 0);
    assert.ok(stats.activity_quality);
  } finally {
    env.close();
  }
});

test('x-v8 变位：上锁课动词不进入新会话，已选其他动词仍可开始', () => {
  const env = makeEnv('verbs-lock');
  try {
    const before = env.services.verbPool();
    assert.ok(before.eligible > 0);
    env.services.lockLessonLearning(1, { actor: 'admin' });
    const after = env.services.verbPool();
    assert.ok(after.eligible < before.eligible);
    assert.ok(after.excluded_learning_locked > 0);
    const learned = env.services.conjugationVerbs({ status: 'learned' });
    assert.ok(!learned.some((verb) => verb.lesson === 1), '上锁课动词不应出现在可选列表');
    assert.throws(
      () => env.services.createConjugationSession({ verb_ids: ['aller'], mode: 'sample' }),
      /lessons_learning_locked/,
    );
    const session = env.services.createConjugationSession({ verb_ids: ['aller', 'etre'], mode: 'sample' }, { requestId: 'v' });
    assert.deepEqual(session.skipped_locked_verb_ids, ['aller']);
    assert.ok(session.question_count > 0);
  } finally {
    env.close();
  }
});

test('x-v8 管理员：上锁影响预览、上锁/解锁审计与看板比例', () => {
  const env = makeEnv('admin-lock');
  try {
    const impact = env.admin.lessonLockImpact(5);
    assert.equal(impact.lesson.id, 5);
    assert.ok(impact.impact.words > 0);
    assert.equal(typeof impact.impact.due_today, 'number');
    assert.equal(typeof impact.impact.stage_distribution[0], 'number');
    assert.equal(typeof impact.impact.related_verbs, 'number');
    assert.equal(typeof impact.impact.active_sessions.total, 'number');
    assert.match(impact.warning, /今日复习会减少/);

    const locked = env.admin.lockLessonLearning(5, { reason: '阶段复习', actor: 'admin' }, { adminId: 1, ip: '127.0.0.1' });
    assert.equal(locked.learning_locked, true);
    // 上锁不影响管理员查看、编辑、导入、导出。
    const createdWhileLocked = env.admin.createWord(5, {
      lemma: 'atelier-test', pos_raw: 'n.m.', sense_zh: '工作坊（锁测试）', in_lesson_order: 9000,
    }, { adminId: 1, ip: '127.0.0.1' });
    assert.equal(createdWhileLocked.lemma, 'atelier-test');
    const listedWhileLocked = env.admin.listLessonWords(5, { q: 'atelier-test', page: 1, page_size: 10 });
    assert.ok(listedWhileLocked.words.some((word) => word.id === createdWhileLocked.id));
    const patchedWhileLocked = env.admin.updateWord(createdWhileLocked.id, {
      sense_zh: '工作坊（锁内编辑）',
    }, { adminId: 1, ip: '127.0.0.1' });
    assert.equal(patchedWhileLocked.word.sense_zh, '工作坊（锁内编辑）');
    const exportedWhileLocked = env.admin.exportLessonWords(5, { format: 'json' });
    assert.match(exportedWhileLocked.body, /atelier-test/);
    const stats = env.admin.stats();
    const lesson5 = stats.lessons.find((lesson) => lesson.id === 5);
    assert.equal(lesson5.learning_locked, true);
    assert.equal(lesson5.learning_lock_reason, '阶段复习');
    assert.ok(stats.word_plan);
    assert.equal(stats.word_plan.target.new_max, 4);
    assert.ok(stats.activity_quality);
    assert.equal(stats.activity_quality.targets.min_words, 8);

    const unlock = env.admin.unlockLessonLearning(5, { actor: 'admin' }, { adminId: 1, ip: '127.0.0.1' });
    assert.equal(unlock.learning_locked, false);
    const auditRows = env.db.prepare("SELECT action FROM admin_audit_logs ORDER BY id").all().map((row) => row.action);
    assert.ok(auditRows.includes('lesson.learning.lock'));
    assert.ok(auditRows.includes('lesson.learning.unlock'));
    const archived = env.db.prepare('SELECT archived_at FROM lessons WHERE id = 5').get();
    assert.equal(archived.archived_at, null, '上锁不等于归档');
  } finally {
    env.close();
  }
});

/* ------------------------ 活动生成质量 ------------------------ */

const VALID_ITEMS = [
  {
    sentence: 'Je vais ___ parc avec mes amis parce que nous aimons la musique.',
    answer: 'au', zh: '我和朋友去公园，因为我们喜欢音乐。', target: 'parc', sense: '地点',
    why_unique: '表示去某地，aller à + 地点缩合为 au；其他介词不成句。',
    rejected: [{ answer: 'de', reason: 'de le parc 不成搭配' }],
    main_verb: 'vais', core_noun: 'parc', situation: '休闲',
  },
  {
    sentence: 'Nous parlons ___ la musique française avec les étudiants dans la classe.',
    answer: 'de', zh: '我们在教室里和学生们谈论法国音乐。', target: 'musique', sense: '话题',
    why_unique: 'parler de 是固定搭配，表示谈论某事。',
    rejected: [{ answer: 'à', reason: 'parler à la musique 语义不成立' }],
    main_verb: 'parlons', core_noun: 'musique', situation: '学习',
  },
  {
    sentence: 'Elle cherche un cadeau ___ sa voisine parce qu elle aime beaucoup la musique.',
    answer: 'avec', zh: '她和女邻居一起找礼物，因为她很喜欢音乐。', target: 'voisine', sense: '伴随',
    why_unique: 'avec 表示伴随；其他介词无法表达“和某人一起”。',
    rejected: [{ answer: 'à', reason: 'à sa voisine 表示方向而非伴随' }],
    main_verb: 'cherche', core_noun: 'cadeau', situation: '家庭',
  },
  {
    sentence: 'Il va au cinéma et il cherche un cadeau ___ une rue avec sa voisine.',
    answer: 'dans', zh: '他去电影院，和女邻居在一条街上找礼物。', target: 'rue', sense: '地点',
    why_unique: 'dans 表示在某个空间内部；其他介词不表示内部位置。',
    rejected: [{ answer: 'à', reason: 'à une rue 语义不成立' }],
    main_verb: 'va', core_noun: 'cinéma', situation: '休闲',
  },
  {
    sentence: 'Nous cherchons un cadeau pour notre ami ___ la classe de français.',
    answer: 'dans', zh: '我们在法语教室里为朋友找礼物。', target: 'classe', sense: '地点',
    why_unique: 'dans 表示在教室内部；à la classe 表示去上课。',
    rejected: [{ answer: 'à', reason: 'à la classe 表示去上课，语义不同' }],
    main_verb: 'cherchons', core_noun: 'cadeau', situation: '学习',
  },
  {
    sentence: 'Ils voyagent ___ leurs amis pendant que nous cherchons un cadeau pour notre ami.',
    answer: 'avec', zh: '他们和朋友一起旅行，而我们在为朋友找礼物。', target: 'amis', sense: '伴随',
    why_unique: 'avec 表示和某人一起；其他介词不表示伴随。',
    rejected: [{ answer: 'en', reason: 'en leurs amis 不成句' }],
    main_verb: 'voyagent', core_noun: 'amis', situation: '旅行',
  },
  {
    sentence: 'Vous parlez ___ les étudiants mais vous voulez apprendre le chinois.',
    answer: 'avec', zh: '你们和学生们交谈，但你们想学中文。', target: 'étudiants', sense: '伴随',
    why_unique: 'parler avec 表示和某人交谈；parler de 表示谈论。',
    rejected: [{ answer: 'de', reason: 'parler de les étudiants 语义不同且不合法' }],
    main_verb: 'parlez', core_noun: 'étudiants', situation: '学习',
  },
  {
    sentence: 'Je ne comprends pas ce voyage parce que je ne parle pas ___ la culture espagnole.',
    answer: 'de', zh: '我不理解这次旅行，因为我不谈论西班牙文化。', target: 'voyage', sense: '话题',
    why_unique: 'parler de 表示谈论；其他介词不能接“谈论的内容”。',
    rejected: [{ answer: 'à', reason: 'parler à la culture 语义不成立' }],
    main_verb: 'comprends', core_noun: 'voyage', situation: '旅行',
  },
];

function setupActivity(prefix = 'activity') {
  const env = makeEnv(prefix);
  // 让种子题库全部算作已出，腾出 40 题缓冲。
  const insertSeen = env.db.prepare('INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at) VALUES (?, ?, ?)');
  for (const row of env.db.prepare('SELECT hash FROM activity_items').all()) {
    insertSeen.run('local', row.hash, new Date().toISOString());
  }
  // 制造“最近学习的词”：musique。
  const today = localDate(new Date());
  env.db.prepare(`
    UPDATE user_word_state SET introduced_on = ? WHERE word_id = (
      SELECT id FROM word_senses WHERE lemma = 'musique' AND deleted_at IS NULL LIMIT 1
    )
  `).run(today);
  const responses = [];
  const fakeLLM = {
    available: () => true,
    mode: () => 'live',
    mock: false,
    async generatePrepositions() {
      return { items: responses.shift() || [] };
    },
    async explainPreposition() { return { text: '解释', source: 'preset' }; },
  };
  const registry = createActivityRegistry({ db: env.db, content: env.content, logger, llm: fakeLLM });
  return { ...env, registry, responses };
}

function llmItems(db, status = 'validated') {
  return db.prepare(`
    SELECT * FROM activity_items WHERE source = 'llm' AND validation_status = ?
    ORDER BY rowid DESC
  `).all(status);
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(40);
  }
  return predicate();
}

test('x-v8 活动生成：复杂/唯一介词题入库并写入复杂度与指纹', async () => {
  const env = setupActivity('activity-ok');
  try {
    env.responses.push(VALID_ITEMS);
    env.registry.pool({ knownIds: env.knownIds, requestId: 'gen-ok' });
    const ok = await waitFor(() => llmItems(env.db).length >= 5);
    assert.equal(ok, true, '应接受多道合格题');
    const rows = llmItems(env.db);
    assert.ok(rows.length >= 5);
    for (const row of rows) {
      assert.ok(row.complexity_score > 0);
      assert.ok(row.frame_signature && row.frame_signature.includes('|'));
      assert.ok(row.lexical_signature && JSON.parse(row.lexical_signature).tokens.length > 0);
      assert.ok(row.answer);
    }
    const batch = env.db.prepare('SELECT * FROM activity_batches ORDER BY rowid DESC LIMIT 1').get();
    assert.ok(batch);
    const quality = JSON.parse(batch.quality_json || '{}');
    assert.ok(quality.coverage?.ok, JSON.stringify(quality.coverage));
    assert.ok(quality.complex_ratio >= 30, `复杂结构比例应 ≥30%，实际 ${quality.complex_ratio}`);
    assert.ok(quality.coverage.lessons.length >= 2);
    assert.ok(Object.keys(quality.coverage.families).length >= 3);
    const report = env.registry.quality();
    assert.ok(report.recent_count >= 5);
    assert.ok(report.avg_words > 0);
    assert.equal(report.targets.similarity_threshold, 0.75);
  } finally {
    env.registry.rebuildBuffer({ requestId: 'cleanup' });
    env.close();
  }
});

test('x-v8 活动拒绝：近重复、极简句与同句型题被拒绝且不进入缓冲', async () => {
  const env = setupActivity('activity-reject');
  try {
    // 第一批：正常入库，作为“最近题”。
    env.responses.push(VALID_ITEMS.slice(0, 4));
    env.registry.pool({ knownIds: env.knownIds, requestId: 'gen-base' });
    assert.equal(await waitFor(() => llmItems(env.db).length >= 3), true);

    // 第二批：与最近题近重复 + 极简句；应全部被拒绝。
    const nearDuplicate = {
      ...VALID_ITEMS[0],
      sentence: 'Je vais ___ parc avec mes amis parce que nous aimons beaucoup la musique.',
      why_unique: '近重复测试。',
    };
    const shortItems = [
      {
        sentence: 'Je vais ___ parc.', answer: 'au', zh: '我去公园。', target: 'parc', sense: '地点',
        why_unique: 'aller à 缩合为 au。', rejected: [{ answer: 'de', reason: '不成搭配' }],
      },
      {
        sentence: 'Il parle ___ la musique.', answer: 'de', zh: '他谈论音乐。', target: 'musique', sense: '话题',
        why_unique: 'parler de 固定搭配。', rejected: [{ answer: 'à', reason: '语义不成立' }],
      },
      {
        sentence: 'Elle cherche un cadeau ___ la classe.', answer: 'dans', zh: '她在教室里找礼物。', target: 'classe', sense: '地点',
        why_unique: 'dans 表示内部。', rejected: [{ answer: 'à', reason: '语义不同' }],
      },
    ];
    env.responses.push([nearDuplicate, ...shortItems]);
    env.responses.push([]);
    env.registry.rebuildBuffer({ requestId: 'reset-buffer' });
    env.registry.pool({ knownIds: env.knownIds, requestId: 'gen-reject' });
    assert.equal(await waitFor(() => llmItems(env.db, 'rejected').length >= 3), true);

    const rejected = llmItems(env.db, 'rejected');
    assert.ok(rejected.some((row) => String(row.reject_reason).startsWith('similarity')), JSON.stringify(rejected.map((r) => r.reject_reason)));
    assert.ok(rejected.some((row) => String(row.reject_reason).startsWith('word_count_low')));
    assert.ok(rejected.some((row) => String(row.reject_reason).includes('frame_repeat') || String(row.reject_reason).includes('prep_noun_repeat')));
    assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM activity_items WHERE validation_status = 'rejected' AND in_pool = 1").get().n, 0, '拒绝题不得进入缓冲');
    assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM activity_seen s JOIN activity_items i ON i.hash = s.item_hash WHERE i.validation_status = 'rejected'").get().n, 0, '拒绝题不得算作已出题');
    const report = env.registry.quality();
    assert.ok(report.rejections.total >= 3);
    assert.ok(report.rejections.by_reason.similarity >= 1);
  } finally {
    env.registry.rebuildBuffer({ requestId: 'cleanup' });
    env.close();
  }
});
