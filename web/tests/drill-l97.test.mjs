import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import {
  openDatabase, initializeContent, initializeXV1, applyCuratedSeed, dedupeMainLessonOverlapsWithL98,
  upsertSupplementaryNouns, upsertLesson97Vocabulary, lockLesson98ForDrill,
  CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON,
} from '../server/db.mjs';
import { createServices } from '../server/services.mjs';
import { createConjugationService } from '../server/conjugation.mjs';
import { createLLM } from '../server/llm.mjs';
import { resolveWordEligibility } from '../server/eligibility.mjs';
import { createDrillService, gradeDrillAnswer, gradeDrillChineseAnswer } from '../server/drill.mjs';
import { chineseToPinyinVariants, findUnmappedCjkChars } from '../server/pinyin.mjs';
import { createTtsService } from '../server/tts.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(WEB_ROOT, 'data');

function withTempEnv(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-drill-l97-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  upsertLesson97Vocabulary(db, content.lesson97Seed);
  lockLesson98ForDrill(db);
  hydrateContentFromDb(content, db);
  try {
    return fn({ tmpDir, db, content });
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('第 97 课词库结构校验：共 81 词、严格三大分类、覆盖第 9 课同类词', () => {
  const content = createContent(DATA_DIR);
  const items = content.lesson97Seed?.items || [];
  assert.equal(items.length, 81);

  const counts = new Map();
  let l9Count = 0;
  for (const item of items) {
    counts.set(item.category, (counts.get(item.category) || 0) + 1);
    if (item.in_l9) l9Count += 1;
  }
  assert.equal(counts.get('衣物'), 27);
  assert.equal(counts.get('颜色'), 35);
  assert.equal(counts.get('花纹材质和尺寸感觉'), 19);
  assert.equal(counts.size, 3);
  assert.equal(l9Count, 10);
});

test('第 98 课被锁定且排除出学习/复习队列，第 97 课不混入主课程队列', () => {
  withTempEnv(({ db, content }) => {
    const l98 = db.prepare('SELECT * FROM lessons WHERE id = ?').get(SUPPLEMENTARY_NOUNS_LESSON);
    assert.ok(l98.learning_locked_at, '第 98 课应带有 learning_locked_at');
    const l97 = db.prepare('SELECT * FROM lessons WHERE id = ?').get(CLOTHING_DRILL_LESSON);
    assert.ok(l97 && l97.unlocked === 1);

    const w98 = content.lessonWords(98)[0];
    const elig98 = resolveWordEligibility(w98, l98, null, {}, new Date());
    assert.equal(elig98.queue, 'none');
    assert.equal(elig98.reason, 'locked_lesson');

    const w97 = content.lessonWords(97)[0];
    const elig97 = resolveWordEligibility(w97, l97, null, {}, new Date());
    assert.equal(elig97.queue, 'none');
    assert.equal(elig97.reason, 'supplementary');
  });
});

test('四类判分规则精确校验：衣物冠词、颜色阴阳性、花纹材质无介词、重音严格', () => {
  const content = createContent(DATA_DIR);
  const byOrder = new Map(content.lesson97Seed.items.map((it) => [it.order, it]));

  // 1. 衣物：必须带正确性数冠词，不能省冠词，元音开头用 une
  const chemise = byOrder.get(1);
  assert.equal(gradeDrillAnswer(chemise, 'chemise').correct, false);
  assert.equal(gradeDrillAnswer(chemise, 'chemise').reason, 'missing_article');
  assert.equal(gradeDrillAnswer(chemise, 'une chemise').correct, true);
  assert.equal(gradeDrillAnswer(chemise, 'la chemise').correct, true);
  assert.equal(gradeDrillAnswer(chemise, 'un chemise').correct, false);

  const chaussures = byOrder.get(15);
  assert.equal(gradeDrillAnswer(chaussures, 'chaussures').correct, false);
  assert.equal(gradeDrillAnswer(chaussures, 'des chaussures').correct, true);
  assert.equal(gradeDrillAnswer(chaussures, 'les chaussures').correct, true);

  const echarpe = byOrder.get(23);
  assert.equal(gradeDrillAnswer(echarpe, 'une écharpe').correct, true);
  assert.equal(gradeDrillAnswer(echarpe, "l'écharpe").reason, 'elision_gender');
  assert.equal(gradeDrillAnswer(echarpe, 'une echarpe').reason, 'accent');

  // 2. 颜色：9 个双式颜色必须写全阴阳性，忽略分隔符与顺序，严格重音
  const blanc = byOrder.get(28);
  assert.equal(gradeDrillAnswer(blanc, 'blanc').correct, false);
  assert.equal(gradeDrillAnswer(blanc, 'blanc').reason, 'missing_pair');
  assert.equal(gradeDrillAnswer(blanc, 'blanc, blanche').correct, true);
  assert.equal(gradeDrillAnswer(blanc, 'blanche / blanc').correct, true);
  assert.equal(gradeDrillAnswer(blanc, 'blanc blanche').correct, true);

  const dore = byOrder.get(35);
  assert.equal(gradeDrillAnswer(dore, 'doré, dorée').correct, true);
  assert.equal(gradeDrillAnswer(dore, 'dore, doree').reason, 'accent');

  // 阴阳性同形 & 不变色 & 复合色
  assert.equal(gradeDrillAnswer(byOrder.get(37), 'rouge').correct, true);
  assert.equal(gradeDrillAnswer(byOrder.get(42), 'châtain').correct, true);
  assert.equal(gradeDrillAnswer(byOrder.get(42), 'châtain, châtaine').correct, true);
  assert.equal(gradeDrillAnswer(byOrder.get(57), 'bleu marine').correct, true);
  assert.equal(gradeDrillAnswer(byOrder.get(62), "jaune d'œuf").correct, true);
  assert.equal(gradeDrillAnswer(byOrder.get(62), "jaune d'oeuf").correct, true);

  // 3. 花纹材质尺寸感觉：无需冠词、无需介词、无需阴阳性，重音严格
  const rayures = byOrder.get(64);
  assert.equal(gradeDrillAnswer(rayures, 'rayures').correct, true);
  assert.equal(gradeDrillAnswer(rayures, 'à rayures').correct, true);

  const coton = byOrder.get(70);
  assert.equal(gradeDrillAnswer(coton, 'coton').correct, true);
  assert.equal(gradeDrillAnswer(coton, 'en coton').correct, true);

  const uni = byOrder.get(63);
  assert.equal(gradeDrillAnswer(uni, 'uni').correct, true);
  assert.equal(gradeDrillAnswer(uni, 'unie').correct, true);

  const leopard = byOrder.get(69);
  assert.equal(gradeDrillAnswer(leopard, 'léopard').correct, true);
  assert.equal(gradeDrillAnswer(leopard, 'à imprimé léopard').correct, true);
  assert.equal(gradeDrillAnswer(leopard, 'leopard').reason, 'accent');

  const tropGrand = byOrder.get(74);
  assert.equal(gradeDrillAnswer(tropGrand, 'trop grand').correct, true);
  assert.equal(gradeDrillAnswer(tropGrand, 'trop grande').correct, true);

  // 4. 第二阶段听法语默中文（同义词、省去“色”/“的”、误义判错）
  assert.equal(gradeDrillChineseAnswer(chemise, '衬衫').correct, true);
  assert.equal(gradeDrillChineseAnswer(chemise, '男式衬衫').correct, true);
  assert.equal(gradeDrillChineseAnswer(chemise, '连衣裙').correct, false);
  assert.equal(gradeDrillChineseAnswer(blanc, '白').correct, true);
  assert.equal(gradeDrillChineseAnswer(blanc, '白色的').correct, true);
  assert.equal(gradeDrillChineseAnswer(blanc, '黑色').correct, false);
  assert.equal(gradeDrillChineseAnswer(rayures, '条纹的').correct, true);
  assert.equal(gradeDrillChineseAnswer(coton, '纯棉').correct, true);
  assert.equal(gradeDrillChineseAnswer(byOrder.get(81), '划算').correct, true);
});

test('两阶段速背状态机：一阶段对2次升级，二阶段须双方向均对且连对5题方通关，错题重置双方向', () => {
  withTempEnv(({ db, content }) => {
    let tick = 0;
    const drill = createDrillService({
      db,
      content,
      rng: () => {
        tick = (tick + 1) % 13;
        return tick / 13;
      },
    });
    const start = drill.startSession({ category: '花纹材质和尺寸感觉', count: 10 });
    assert.equal(start.words.length, 10);
    assert.equal(start.target_streak, 5);

    const byId = new Map(content.lesson97Seed.items.map((it) => [
      `l97-${String(it.order).padStart(3, '0')}`,
      it,
    ]));

    let guard = 0;
    let sawStage2Zh = false;
    let sawStage2Fr = false;
    let sawStreak5BeforeAllCleared = false;
    let triggeredPartialWrongReset = false;

    while (guard < 300) {
      guard += 1;
      const next = drill.nextQuestion(start.session_id);
      if (next.done) break;
      const q = next.question;
      const item = byId.get(q.word_id);
      assert.ok(['fr', 'zh'].includes(q.prompt_lang));
      if (q.stage === 1) {
        assert.equal(q.prompt_lang, 'fr', '第 1 阶段必须仅播法语');
        assert.equal(q.answer_lang, 'fr', '第 1 阶段必须默写法语');
        assert.equal(q.audio_text, item.fr_speech);
      } else {
        if (q.stage2_fr_ok && !q.stage2_zh_ok) {
          assert.equal(q.answer_lang, 'zh', '中译法已过、法译中未过时必须定向出法译中');
        } else if (!q.stage2_fr_ok && q.stage2_zh_ok) {
          assert.equal(q.answer_lang, 'fr', '法译中已过、中译法未过时必须定向出中译法');
        }
        if (q.prompt_lang === 'zh') {
          sawStage2Zh = true;
          assert.equal(q.answer_lang, 'fr', '二阶段听中文时必须默写法语');
          assert.equal(q.audio_text, item.zh_speech);
        } else {
          sawStage2Fr = true;
          assert.equal(q.answer_lang, 'zh', '二阶段听法语时必须默写中文');
          assert.equal(q.audio_text, item.fr_speech);
        }
      }

      // 若该词在二阶段仅通过了其中一个方向，故意答错一次：必须将双方向都重置且连对归零
      const hasExactlyOneDir = q.stage === 2 && (Boolean(q.stage2_fr_ok) !== Boolean(q.stage2_zh_ok));
      if (hasExactlyOneDir && !triggeredPartialWrongReset) {
        triggeredPartialWrongReset = true;
        const wrongRes = drill.submitAnswer(start.session_id, {
          questionId: q.question_id,
          answer: q.answer_lang === 'zh' ? '错误意思' : 'reponse_fausse',
        });
        assert.equal(wrongRes.correct, false);
        assert.equal(wrongRes.progress.stage2_streak, 0);
        assert.equal(wrongRes.stage2_fr_ok, false, '答错后中译法方向必须重置');
        assert.equal(wrongRes.stage2_zh_ok, false, '答错后法译中方向必须重置');
        assert.equal(wrongRes.stage2_cleared, false);
        assert.equal(wrongRes.done, false);
        continue;
      }

      const answer = q.answer_lang === 'zh'
        ? item.sense_zh
        : (item.accepted[0] || item.lemma);
      const okRes = drill.submitAnswer(start.session_id, {
        questionId: q.question_id,
        answer,
      });
      assert.equal(okRes.correct, true);
      if (okRes.progress.stage2_streak >= 5 && !okRes.progress.all_stage2_cleared) {
        sawStreak5BeforeAllCleared = true;
        assert.equal(okRes.done, false, '连对满5但全批未双方向通关时绝不可提前结束');
      }
      if (okRes.done) {
        assert.equal(okRes.finish_reason, 'all_cleared_streak_5');
        assert.equal(okRes.progress.all_stage2_cleared, true);
        assert.ok(okRes.progress.stage2_streak >= 5);
        assert.ok(okRes.summary.words.every((w) => w.stage2_fr_ok && w.stage2_zh_ok && w.stage2_cleared));
        break;
      }
    }

    assert.ok(sawStage2Zh && sawStage2Fr, '二阶段必须经过双方向出题');
    assert.ok(triggeredPartialWrongReset, '应验证半过关单词答错后重置双方向');
    assert.ok(sawStreak5BeforeAllCleared, '应验证连对满5但未全批过关时不结束');
    const catalogAfter = drill.catalog();
    const catStats = catalogAfter.categories.find((c) => c.name === '花纹材质和尺寸感觉');
    assert.equal(catStats.cleared, 10);

    // 验证按分类重置进度
    const afterReset = drill.resetProgress({ category: '花纹材质和尺寸感觉' });
    assert.equal(afterReset.categories.find((c) => c.name === '花纹材质和尺寸感觉').cleared, 0);
  });
});

test('全批二阶段双方向已过关但连对不足5题时须继续作答直至连对满5题', () => {
  withTempEnv(({ db, content }) => {
    const drill = createDrillService({ db, content, rng: () => 0.1 });
    // 2 个词在二阶段双方向全部各对 1 次刚好只有 4 题，必须再连对第 5 题才能通关
    const start = drill.startSession({
      lessonId: 98,
      wordIds: ['l98-home-014', 'l98-home-018'],
    });
    assert.equal(start.words.length, 2);

    let sawAllClearedWaitingStreak = false;
    let finishReason = null;
    for (let i = 0; i < 40; i += 1) {
      const next = drill.nextQuestion(start.session_id);
      if (next.done) break;
      const q = next.question;
      const answer = q.answer_lang === 'zh'
        ? (q.word_id === 'l98-home-014' ? 'yilou' : 'zaiyiceng')
        : (q.word_id === 'l98-home-014' ? 'un rez-de-chaussée' : 'au rez-de-chaussée');
      const res = drill.submitAnswer(start.session_id, {
        questionId: q.question_id,
        answer,
      });
      assert.equal(res.correct, true);
      if (res.progress.all_stage2_cleared && res.progress.stage2_streak < 5) {
        sawAllClearedWaitingStreak = true;
        assert.equal(res.done, false, '双方向已过关但连对不足5题时不可提前结束');
      }
      if (res.done) {
        finishReason = res.finish_reason;
        assert.equal(res.progress.stage2_streak, 5);
        assert.equal(res.progress.all_stage2_cleared, true);
        break;
      }
    }
    assert.ok(sawAllClearedWaitingStreak, '2词批次应触发「全批已双方向过关但等待连对满5题」状态');
    assert.equal(finishReason, 'all_cleared_streak_5');
  });
});

test('中文 TTS 声线 zh_xiaoxiao 不回退法语 Piper，且 prefetch 严格跳过句子', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-drill-tts-'));
  const calls = [];
  try {
    const tts = createTtsService({
      dataDir: tmpDir,
      webRoot: WEB_ROOT,
      env: { ...process.env, TTS_DISABLED: '0' },
      synthesizeImpl: async (opts) => {
        calls.push(opts);
        fs.writeFileSync(opts.edgeFile, Buffer.from('FAKE_MP3'));
        return { file: opts.edgeFile, mime: 'audio/mpeg', provider: 'edge' };
      },
    });

    const zhRes = await tts.synthesize({ text: '白色', voice: 'zh_xiaoxiao', scope: 'word' });
    assert.equal(zhRes.voice, 'zh_xiaoxiao');
    assert.equal(zhRes.text, '白色');
    assert.equal(calls[0].piperFile, '', '中文语音不得设置法语 Piper 兜底文件');

    const queued = tts.prefetch([
      { text: 'une chemise', voice: 'denise', scope: 'word' },
      { text: '男士衬衫', voice: 'zh_xiaoxiao', scope: 'word' },
      { text: 'Je porte une chemise bleue aujourd hui.', voice: 'denise', scope: 'sentence' },
    ]);
    assert.equal(queued, 2, 'sentence 必须被严格跳过');
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('合并第 97/98 课为统一第 98 课：只保留 31 个小分类（共 430 词）并完整收录住所/家具/方位介词/厨卫新词', () => {
  withTempEnv(({ db, content }) => {
    const drill = createDrillService({ db, content, rng: () => 0.25 });

    // 1. 无论传 lessonId=97 还是 98，均返回统一第 98 课（不再分 97/98 两大课）
    const catFrom97 = drill.catalog({ lessonId: 97 });
    const cat98 = drill.catalog({ lessonId: 98 });
    assert.equal(catFrom97.lesson_id, 98);
    assert.equal(cat98.lesson_id, 98);
    assert.equal(cat98.lessons.length, 1);
    assert.equal(cat98.total, 430); // 81 原97课 + 257 原98课 + 92 住所家具方位介词厨卫词汇
    assert.equal(cat98.categories.length, 31);

    // 验证图片中所有新增分类及合入的家用电器数量均精确无误
    const catByName = new Map(cat98.categories.map((c) => [c.name, c.total]));
    assert.equal(catByName.get('住所类型'), 14);
    assert.equal(catByName.get('楼层'), 8);
    assert.equal(catByName.get('房间'), 10);
    assert.equal(catByName.get('家具'), 14);
    assert.equal(catByName.get('家用电器'), 20); // 15 原补充家电 + 5 新增（cuisinière/machine à laver/télévision/lampe/chauffage）
    assert.equal(catByName.get('物品和装饰'), 16);
    assert.equal(catByName.get('室内与室外'), 9);
    assert.equal(catByName.get('方位介词'), 16);
    assert.equal(catByName.get('衣物'), 27);
    assert.equal(catByName.get('颜色'), 35);
    assert.equal(catByName.get('花纹材质和尺寸感觉'), 19);

    // 验证 98 课查漏补缺新增 4 词与 escalateur 变体均准确入库并判分严格
    const l98ById = new Map(cat98.items.map((it) => [it.word_id, it]));
    assert.equal(l98ById.get('l98-home-089')?.answer_display, 'une vitrine');
    assert.equal(l98ById.get('l98-home-090')?.answer_display, 'un tiroir');
    assert.equal(l98ById.get('l98-home-091')?.answer_display, 'une horloge');
    assert.equal(l98ById.get('l98-home-092')?.answer_display, 'une montre');
    const sess98New = drill.startSession({
      lessonId: 98,
      wordIds: ['l98-home-021', 'l98-home-089', 'l98-home-090', 'l98-home-091', 'l98-home-092'],
    });
    const sess98ById = new Map(sess98New.words.map((w) => [w.word_id, w]));
    assert.equal(gradeDrillAnswer(sess98ById.get('l98-home-091'), "l'horloge").reason, 'elision_gender');
    assert.equal(gradeDrillAnswer(sess98ById.get('l98-home-091'), 'une horloge').correct, true);
    assert.equal(gradeDrillAnswer(sess98ById.get('l98-home-089'), 'une vitrine').correct, true);
    assert.equal(gradeDrillAnswer(sess98ById.get('l98-home-090'), 'un tiroir').correct, true);
    assert.equal(gradeDrillAnswer(sess98ById.get('l98-home-092'), 'une montre').correct, true);
    const escItem = content.lesson98HousingSeed.items.find((it) => it.order === 21);
    assert.equal(gradeDrillAnswer(escItem, 'un escalateur').correct, true);
    const sessEsc = drill.startSession({ lessonId: 98, wordIds: ['l98-home-021'] });
    const qEsc = drill.nextQuestion(sessEsc.session_id).question;
    assert.equal(drill.submitAnswer(sessEsc.session_id, { questionId: qEsc.question_id, answer: 'un escalateur' }).correct, true);

    // 2. 第 98 课中原有 supp-n98-001 (tomate) 绝不能误匹配原 l97-001 (chemise) 同义词表
    const microItem = cat98.items.find((it) => it.category === '家用电器' && it.answer_display.includes('micro-ondes'));
    assert.ok(microItem, '家用电器小分类应包含原有的 micro-ondes');

    const startMix = drill.startSession({
      lessonId: 98,
      wordIds: [
        'supp-n98-001',
        'l98-home-001',
        'l98-home-015',
        'l98-home-028',
        'l98-home-034',
        'l98-home-056',
        'l98-home-064',
        microItem.word_id,
      ],
    });
    assert.equal(startMix.lesson_id, 98);
    assert.equal(startMix.words.length, 8);
    const byId = new Map(startMix.words.map((w) => [w.word_id, w]));
    const homeById = new Map((content.lesson98HousingSeed?.items || []).map((it) => [
      `l98-home-${String(it.order).padStart(3, '0')}`,
      it,
    ]));

    const tomate = byId.get('supp-n98-001');
    assert.equal(gradeDrillAnswer(tomate, 'tomate').reason, 'missing_article');
    assert.equal(gradeDrillAnswer(tomate, 'la tomate').correct, true);
    assert.equal(gradeDrillAnswer(tomate, 'une tomate').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '番茄').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '西红柿').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '男士衬衫').correct, false, 'supp-n98-001 绝不可匹配原 l97-001 同义词');

    // 验证新增住所、楼层、复数房间、家具与方位介词判分
    const immeuble = homeById.get('l98-home-001');
    assert.equal(gradeDrillAnswer(immeuble, 'un immeuble').correct, true);
    assert.equal(gradeDrillAnswer(immeuble, "l'immeuble").reason, 'elision_gender');
    assert.equal(gradeDrillChineseAnswer(immeuble, '公寓楼').correct, true);

    const dernierEtage = homeById.get('l98-home-015');
    assert.equal(gradeDrillAnswer(dernierEtage, 'au dernier étage').correct, true);
    assert.equal(gradeDrillChineseAnswer(dernierEtage, '顶层').correct, true);

    const toilettes = homeById.get('l98-home-028');
    assert.equal(gradeDrillAnswer(toilettes, 'des toilettes').correct, true);
    assert.equal(gradeDrillAnswer(toilettes, 'les toilettes').correct, true);
    assert.equal(gradeDrillChineseAnswer(toilettes, '卫生间').correct, true);

    const etagere = homeById.get('l98-home-034');
    assert.equal(gradeDrillAnswer(etagere, 'une étagère').correct, true);

    const aGaucheDe = homeById.get('l98-home-056');
    assert.equal(gradeDrillAnswer(aGaucheDe, 'à gauche de').correct, true);
    assert.equal(gradeDrillAnswer(aGaucheDe, 'à gauche').correct, true);
    assert.equal(gradeDrillChineseAnswer(aGaucheDe, '在左边').correct, true);

    const entre = homeById.get('l98-home-064');
    assert.equal(gradeDrillAnswer(entre, 'entre').correct, true);
    assert.equal(gradeDrillAnswer(entre, 'entre ... et ...').correct, true);
    assert.equal(gradeDrillChineseAnswer(entre, '在两者之间').correct, true);

    // 验证会话态 submitAnswer：并入的 micro-ondes 兼容图片中的 "un four à micro-ondes"，方位介词兼容省略 de
    const sessCompat = drill.startSession({ lessonId: 98, wordIds: [microItem.word_id] });
    assert.equal(sessCompat.words[0].category, '家用电器');
    const qMicro = drill.nextQuestion(sessCompat.session_id).question;
    assert.equal(drill.submitAnswer(sessCompat.session_id, { questionId: qMicro.question_id, answer: 'un four à micro-ondes' }).correct, true);

    const sessPrep = drill.startSession({ lessonId: 98, wordIds: ['l98-home-056'] });
    const qPrep = drill.nextQuestion(sessPrep.session_id).question;
    assert.equal(drill.submitAnswer(sessPrep.session_id, { questionId: qPrep.question_id, answer: 'à gauche' }).correct, true);

    // 3. 验证按小分类重置进度仅清空该小分类，保留其他小分类记录
    db.prepare('INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('l97-001', '2026-12-10T00:00:00Z');
    db.prepare('INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('l98-home-030', '2026-12-10T00:00:00Z');
    db.prepare('INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('supp-n98-001', '2026-12-10T00:00:00Z');
    const afterResetVeg = drill.resetProgress({ lessonId: 98, category: '蔬菜' });
    assert.equal(afterResetVeg.cleared_total, 2, '重置「蔬菜」仅清除蔬菜小分类，不得影响衣物与家具进度');
  });
});

test('un rez-de-chaussée 中文精简及全库 430 词无声调全拼判分校验', () => {
  withTempEnv(({ db, content }) => {
    const drill = createDrillService({ db, content, rng: () => 0.25 });
    const cat98 = drill.catalog({ lessonId: 98 });
    assert.equal(cat98.items.length, 430);

    const homeById = new Map((content.lesson98HousingSeed?.items || []).map((it) => [
      `l98-home-${String(it.order).padStart(3, '0')}`,
      it,
    ]));
    const rdc = homeById.get('l98-home-014');
    const auRdc = homeById.get('l98-home-018');
    assert.equal(rdc.sense_zh, '一楼');
    assert.equal(auRdc.sense_zh, '在一楼');
    for (const ans of ['一楼', '一层', '地面层', '底层', '底楼', 'yilou', 'yiceng', '1lou', '1ceng', 'dimianceng', 'diceng']) {
      assert.equal(gradeDrillChineseAnswer(rdc, ans).correct, true, `un rez-de-chaussée 应接受 ${ans}`);
    }
    for (const ans of ['在一楼', '一楼', '在一层', '一层', '地面层', 'zaiyilou', 'zai1lou', 'zaiyiceng', '1ceng', 'dimianceng']) {
      assert.equal(gradeDrillChineseAnswer(auRdc, ans).correct, true, `au rez-de-chaussée 应接受 ${ans}`);
    }

    // 检查全库 426 词无遗漏汉字，且每个词条的主中文全拼都能通过判分
    const byId = new Map(cat98.items.map((it) => [it.word_id, it]));
    const allTexts = [];
    for (const it of content.lesson97Seed.items) allTexts.push(it.sense_zh, it.zh_speech, ...(it.zh_synonyms || []));
    for (const it of content.lesson98HousingSeed.items) allTexts.push(it.sense_zh, it.zh_speech, ...(it.zh_synonyms || []));
    for (const it of content.supplementaryNounsSeed.items) allTexts.push(it.sense_zh);
    assert.deepEqual(findUnmappedCjkChars(allTexts.join('')), []);

    for (const it of cat98.items) {
      const variants = chineseToPinyinVariants(it.sense_zh);
      assert.ok(variants.length > 0, `${it.word_id} (${it.sense_zh}) 应生成至少 1 个全拼候选`);
      assert.equal(gradeDrillChineseAnswer(it, variants[0]).correct, true, `${it.word_id} (${it.sense_zh}) -> ${variants[0]}`);
    }

    // 多音字、v/u、数字、中英混排、去的及拒绝首字母简拼边界校验
    assert.equal(gradeDrillChineseAnswer(byId.get('l98-home-035'), 'shafa').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l98-home-035'), 'sha fa').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l98-home-035'), 'sf').correct, false, '不接受首字母简拼');
    assert.equal(gradeDrillChineseAnswer(rdc, 'yl').correct, false, '不接受首字母简拼');

    const vert = byId.get('l97-031');
    assert.equal(gradeDrillChineseAnswer(vert, 'lvse').correct, true);
    assert.equal(gradeDrillChineseAnswer(vert, 'luse').correct, true);
    assert.equal(gradeDrillChineseAnswer(vert, 'lv').correct, true);

    const blanc = byId.get('l97-028');
    assert.equal(gradeDrillChineseAnswer(blanc, 'baisede').correct, true);
    assert.equal(gradeDrillChineseAnswer(blanc, 'bs').correct, false);
    assert.equal(gradeDrillChineseAnswer(blanc, 'heise').correct, false);

    assert.equal(gradeDrillChineseAnswer(byId.get('l97-002'), 'nvshi chenshan').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l97-002'), 'nushichenshan').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l97-003'), 'txu').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l97-003'), 't xu').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l97-057'), 'zangqing').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l97-081'), 'pianyi').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l98-home-056'), 'zaizuobian').correct, true);
    assert.equal(gradeDrillChineseAnswer(byId.get('l98-home-056'), 'zai zuo bian').correct, true);

    const findWord = (substr) => cat98.items.find((it) => it.sense_zh.includes(substr) || it.answer_display.includes(substr));
    assert.equal(gradeDrillChineseAnswer(findWord('咖啡'), 'kafei').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('咖喱'), 'gali').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('胡萝卜'), 'huluobo').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-012'), 'dinglouchucangshi').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('薄荷'), 'bohe').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('蛤蜊'), 'geli').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('蛤蜊'), 'hali').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('抹布'), 'mobu').correct, true);
    assert.equal(gradeDrillChineseAnswer(findWord('抹布'), 'mabu').correct, true);

    // 验证查漏补缺新增 17 词与 6 条同义表达/口语简称（frigo / télé / table de nuit / 书房 / 马桶 / 浴帘）
    const entree = homeById.get('l98-home-072');
    assert.equal(gradeDrillAnswer(entree, 'une entrée').correct, true);
    assert.equal(gradeDrillAnswer(entree, "l'entrée").reason, 'elision_gender');
    assert.equal(gradeDrillChineseAnswer(entree, '玄关').correct, true);
    assert.equal(gradeDrillChineseAnswer(entree, 'xuanguan').correct, true);
    assert.equal(gradeDrillChineseAnswer(entree, '入口').correct, true);
    assert.equal(gradeDrillChineseAnswer(entree, 'rukou').correct, true);

    const evier = homeById.get('l98-home-084');
    assert.equal(gradeDrillAnswer(evier, 'un évier').correct, true);
    assert.equal(gradeDrillAnswer(evier, "l'évier").reason, 'elision_gender');
    assert.equal(gradeDrillChineseAnswer(evier, '厨房水槽').correct, true);
    assert.equal(gradeDrillChineseAnswer(evier, 'shuicao').correct, true);

    const newFrCases = [
      ['l98-home-075', 'une commode'],
      ['l98-home-076', 'un placard'],
      ['l98-home-077', 'un chauffage'],
      ['l98-home-081', 'une douche'],
      ['l98-home-082', 'une baignoire'],
      ['l98-home-083', 'un lavabo'],
      ['l98-home-085', 'un garage'],
      ['l98-home-086', 'une porte'],
      ['l98-home-087', 'une fenêtre'],
      ['l98-home-088', 'un sol'],
    ];
    for (const [id, expectedFr] of newFrCases) {
      assert.equal(gradeDrillAnswer(homeById.get(id), expectedFr).correct, true, `${id} 应接受 ${expectedFr}`);
    }

    const frigoItem = cat98.items.find((it) => it.answer_display.includes('réfrigérateur'));
    assert.ok(frigoItem, '应存在 réfrigérateur 词条');
    const sessFrigo = drill.startSession({ lessonId: 98, wordIds: [frigoItem.word_id] });
    const qFrigo1 = drill.nextQuestion(sessFrigo.session_id).question;
    assert.equal(drill.submitAnswer(sessFrigo.session_id, { questionId: qFrigo1.question_id, answer: 'un frigo' }).correct, true);
    const qFrigo2 = drill.nextQuestion(sessFrigo.session_id).question;
    assert.equal(drill.submitAnswer(sessFrigo.session_id, { questionId: qFrigo2.question_id, answer: 'le frigo' }).correct, true);
    assert.equal(gradeDrillAnswer(homeById.get('l98-home-042'), 'une télé').correct, true);
    assert.equal(gradeDrillAnswer(homeById.get('l98-home-042'), 'la télé').correct, true);
    assert.equal(gradeDrillAnswer(homeById.get('l98-home-033'), 'une table de nuit').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-030'), '书房').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-030'), 'shufang').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-028'), '马桶').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-028'), 'matong').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-049'), '浴帘').correct, true);
    assert.equal(gradeDrillChineseAnswer(homeById.get('l98-home-049'), 'yulian').correct, true);
  });
});

test('主课第 1–11 课全转速背、导入第 10/11 课词库及摸底秒答联动速背过关', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-drill-l1011-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  try {
    initializeContent(db, content);
    initializeXV1(db, content);
    upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
    const curatedSeed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'curated_seed.json'), 'utf8'));
    applyCuratedSeed(db, curatedSeed);
    dedupeMainLessonOverlapsWithL98(db);
    upsertLesson97Vocabulary(db, content.lesson97Seed);
    lockLesson98ForDrill(db);
    hydrateContentFromDb(content, db);

    const logger = {
      debug() {}, info() {}, warn() {}, error() {},
      isDebug() { return false; }, isVerbose() { return false; },
    };
    const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
    const services = createServices({ db, content, logger, llm });
    const conjugation = createConjugationService({ db, content, logger });
    let rngSeed = 42;
    const detRng = () => {
      rngSeed = (rngSeed * 1664525 + 1013904223) >>> 0;
      return rngSeed / 4294967296;
    };
    const drill = createDrillService({ db, content, logger, rng: detRng });

    // 1. 验证主课（L8-L11）已移除与第 98 课重复词且保留异义同形词；第 4 课速背排除 couscous
    const catCourse = drill.catalog({ lessonId: 'course' });
    assert.equal(catCourse.lessons.length, 11);
    const countOf = (id) => catCourse.lessons.find((l) => l.id === id)?.total;
    assert.equal(countOf(4), 37, '第 4 课速背应排除与第 98 课重复的 couscous');
    assert.equal(countOf(8), 64);
    assert.equal(countOf(9), 44);
    assert.equal(countOf(10), 33);
    assert.equal(countOf(11), 40);
    assert.equal(catCourse.available_lessons.some((l) => l.id === 98), true);

    const cat7 = drill.catalog({ lessonId: 7 });
    const cat8 = drill.catalog({ lessonId: 8 });
    const cat10 = drill.catalog({ lessonId: 10 });
    const cat11 = drill.catalog({ lessonId: 11 });
    assert.ok(cat7.items.some((it) => it.word_id === 'imp-l7-40' && it.answer_display === 'le café'), '异义词 imp-l7-40 café（咖啡馆）应保留');
    assert.ok(cat8.items.some((it) => it.word_id === 'imp-l8-32' && it.answer_display === 'une entrée'), '异义词 imp-l8-32 entrée（头盘）应保留');
    assert.equal(cat8.items.some((it) => it.word_id === 'imp-l8-115'), false, '同义重复 imp-l8-115 café 应已移除');
    assert.equal(cat10.items.some((it) => it.word_id === 'imp-l10-4'), false, '同义重复 imp-l10-4 rayures 应已移除');
    assert.equal(cat11.items.some((it) => it.word_id === 'imp-l11-2'), false, '同义重复 imp-l11-2 étage 应已移除');
    assert.equal(cat10.total, 33);
    assert.equal(cat11.total, 40);
    assert.ok(cat10.categories.some((c) => c.name === '名词'));
    assert.ok(cat10.categories.some((c) => c.name === '动词'));

    // 1a-bis. 验证第 11 课查漏补缺新增 12 词的词义与判分规则
    const newL11Ids = [
      'imp-l11-46', 'imp-l11-47', 'imp-l11-48', 'imp-l11-49', 'imp-l11-50', 'imp-l11-51',
      'imp-l11-52', 'imp-l11-53', 'imp-l11-54', 'imp-l11-55', 'imp-l11-56', 'imp-l11-57',
    ];
    const l11ById = new Map(cat11.items.map((it) => [it.word_id, it]));
    for (const wid of newL11Ids) {
      assert.ok(l11ById.has(wid), `第 11 课应包含新增词条 ${wid}`);
    }
    const sess11New = drill.startSession({ lessonId: 11, wordIds: newL11Ids });
    const sess11ById = new Map(sess11New.words.map((w) => [w.word_id, w]));
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-46'), 'cadet, cadette').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-47'), 'benjamin, benjamine').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-50'), 'être orienté, être orientée').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-51'), 'être bien orienté, être bien orientée').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-55'), 'bruyant').reason, 'missing_pair');
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-55'), 'bruyant, bruyante').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-56'), 'aucun, aucune').correct, true);
    assert.equal(gradeDrillAnswer(sess11ById.get('imp-l11-57'), "s'allonger").correct, true);

    // 1b. 验证第 10、11 课全部动词（含新增 tirer / pleurer / s'allonger）加入动词变位且 6 人称完整可用
    const l10Verbs = conjugation.listVerbs({ status: 'all', q: '第10课' });
    const l11Verbs = conjugation.listVerbs({ status: 'all', q: '第11课' });
    const l10Lemmas = l10Verbs.map((v) => v.lemma).sort();
    assert.deepEqual(
      l10Lemmas,
      ['attendre', 'envoyer', 'filmer', 'inviter', 'laisser', 'marcher', 'oser', 'plaire', 'remercier', 'rougir', 'sourire'],
    );
    assert.deepEqual(
      l11Verbs.map((v) => v.lemma).sort(),
      ['pleurer', 'rire', "s'allonger", 'tirer'],
    );
    for (const v of [...l10Verbs, ...l11Verbs]) {
      assert.equal(v.complete, true, `${v.lemma} 变位应 6 人称完整`);
    }
    const sAllongerSess = conjugation.createSession({ verb_ids: ['imp-v-11-57'], mode: 'sequential' });
    assert.equal(sAllongerSess.question_count, 6);
    let qCur = sAllongerSess.first_question;
    for (const exp of ["m'allonge", "t'allonges", "s'allonge", 'nous allongeons', 'vous allongez', "s'allongent"]) {
      const res = conjugation.answerSession(sAllongerSess.session_id, { question_id: qCur.question_id, answer: exp });
      assert.equal(res.correct, true, `s'allonger ${qCur.person} 变位 ${exp} 应判对`);
      qCur = res.next_question;
    }
    const vSess = conjugation.createSession({ verb_ids: ['imp-v-10-33', 'imp-v-10-34', 'imp-v-11-38'], mode: 'sequential' });
    assert.equal(vSess.question_count, 18);
    assert.equal(vSess.first_question.lemma, 'oser');
    assert.equal(vSess.first_question.subject, 'j’');
    assert.equal(conjugation.answerSession(vSess.session_id, { question_id: vSess.first_question.question_id, answer: 'ose' }).correct, true);

    // 验证幂等软删：模拟旧库中残留的重复词条，运行 dedupeMainLessonOverlapsWithL98 后应自动清理
    const restored = db.prepare(`INSERT OR IGNORE INTO word_senses (id, lesson_id, lemma, kind, sense_zh, answer_display, accepted_json, grammar_tags, content_origin) VALUES ('imp-l8-115', 8, 'café', 'word', '咖啡', 'le café', '["le café"]', '[]', 'admin_import')`).run();
    assert.equal(restored.changes, 1);
    assert.equal(dedupeMainLessonOverlapsWithL98(db).removed, 1);
    assert.equal(dedupeMainLessonOverlapsWithL98(db).removed, 0);

    // 2. 验证第 1 课与第 10/11 课两阶段速背完整通关及特殊判分规则（pair_form / l'anglais / une école）
    const sess10 = drill.startSession({
      lessonId: 10,
      wordIds: ['imp-l10-1', 'imp-l10-8', 'imp-l10-12'],
    });
    assert.equal(sess10.lesson_id, 10);
    assert.equal(sess10.words.length, 3);
    const vitre = sess10.words.find((w) => w.word_id === 'imp-l10-8');
    const maitre = sess10.words.find((w) => w.word_id === 'imp-l10-12');
    assert.equal(gradeDrillAnswer(vitre, 'vitré').reason, 'missing_pair');
    assert.equal(gradeDrillAnswer(vitre, 'vitré, vitrée').correct, true);
    assert.equal(gradeDrillAnswer(vitre, 'vitrée vitré').correct, true);
    assert.equal(gradeDrillAnswer(maitre, 'un maître').reason, 'missing_pair');
    assert.equal(gradeDrillAnswer(maitre, 'un maître, une maîtresse').correct, true);

    const sessMix = drill.startSession({
      lessonId: 11,
      wordIds: ['imp-l11-4', 'imp-l11-45'],
    });
    const ecole = sessMix.words.find((w) => w.word_id === 'imp-l11-4');
    assert.equal(gradeDrillAnswer(ecole, "l'école").reason, 'elision_gender');
    assert.equal(gradeDrillAnswer(ecole, 'une école').correct, true);
    assert.equal(gradeDrillChineseAnswer(ecole, 'xuexiao').correct, true);

    const sessL2 = drill.startSession({ lessonId: 2, wordIds: ['w2-28'] });
    const anglais = sessL2.words[0];
    assert.equal(gradeDrillAnswer(anglais, "l'anglais").correct, true);

    // 跑通第 10 课 3 词完整速背（阶段 1 对 2 次 -> 阶段 2 双方向 + 连对 5 题）并持久化
    const expectedFr10 = new Map([
      ['imp-l10-1', 'un sourire'],
      ['imp-l10-8', 'vitré, vitrée'],
      ['imp-l10-12', 'un maître, une maîtresse'],
    ]);
    const expectedZh10 = new Map([
      ['imp-l10-1', 'weixiao'],
      ['imp-l10-8', 'zhuangshangbolide'],
      ['imp-l10-12', 'zhuren'],
    ]);
    let summary10 = null;
    for (let step = 0; step < 100; step += 1) {
      const nxt = drill.nextQuestion(sess10.session_id);
      if (nxt.done) {
        summary10 = nxt.summary;
        break;
      }
      const q = nxt.question;
      const ans = q.answer_lang === 'zh' ? expectedZh10.get(q.word_id) : expectedFr10.get(q.word_id);
      const sub = drill.submitAnswer(sess10.session_id, { questionId: q.question_id, answer: ans });
      assert.equal(sub.correct, true, `第 10 课 ${q.word_id} (${q.answer_lang}) 答案 ${ans} 应判对`);
      if (sub.done) {
        summary10 = sub.summary;
        break;
      }
    }
    assert.ok(summary10);
    assert.equal(summary10.finish_reason, 'all_cleared_streak_5');
    assert.equal(drill.catalog({ lessonId: 10 }).cleared_total, 3);

    // 3. 重置第 10 课进度不得影响第 98 课进度
    db.prepare('INSERT OR REPLACE INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('l98-home-001', '2026-12-20T00:00:00Z');
    const afterReset10 = drill.resetProgress({ lessonId: 10, category: 'all' });
    assert.equal(afterReset10.cleared_total, 0);
    assert.equal(drill.catalog({ lessonId: 98 }).cleared_total, 1);

    // 4. 验证第 10/11 课保留在摸底列表，且摸底秒答（outcome=fast）自动同步标记为速背已过关
    const boot = services.bootstrap();
    assert.ok(boot.triage_lessons.some((l) => l.id === 10 && l.unlearned === 33));
    assert.ok(boot.triage_lessons.some((l) => l.id === 11 && l.unlearned === 40));
    const triageStart = services.startWords({
      requestId: 'req-t1',
      mode: 'triage',
      scope: 'course',
      lessonId: 10,
      words: 10,
    });
    assert.equal(triageStart.done, false);
    const tq = services.nextWord(triageStart.session_id, { requestId: 'req-t2' });
    const tWordId = tq.question.word_id;
    const correctOpt = services.pending.get(tq.question.question_id)?.key?.correct_option;
    const tSub = await services.answerWord({
      session_id: triageStart.session_id,
      question_id: tq.question.question_id,
      answer: correctOpt,
      response_ms: 1200,
      active_ms: 1200,
    }, { requestId: 'req-t3' });
    assert.equal(tSub.correct, true);
    assert.equal(tSub.triage_outcome, 'fast');
    const cItem = drill.catalog({ lessonId: 10 }).items.find((it) => it.word_id === tWordId);
    assert.equal(cItem?.cleared, true, '摸底秒答熟悉的词应同步记入第 10 课速背已过关');

    // 5. 验证每课“自选单词速背”边界：单选 1 词通关、跨词性多选、第 98 课跨分类自选、复刷已过关词、无效 wordIds 报错
    const sessSingle = drill.startSession({ lessonId: 11, wordIds: ['imp-l11-4'] });
    assert.equal(sessSingle.words.length, 1);
    let singleSummary = null;
    for (let step = 0; step < 30; step += 1) {
      const nxt = drill.nextQuestion(sessSingle.session_id);
      if (nxt.done) { singleSummary = nxt.summary; break; }
      const q = nxt.question;
      const ans = q.answer_lang === 'zh' ? 'xuexiao' : 'une école';
      const sub = drill.submitAnswer(sessSingle.session_id, { questionId: q.question_id, answer: ans });
      assert.equal(sub.correct, true);
      if (sub.done) { singleSummary = sub.summary; break; }
    }
    assert.ok(singleSummary, '单选 1 词也应正常跑通两阶段并连对 5 题通关');
    assert.equal(drill.catalog({ lessonId: 11 }).items.find((x) => x.word_id === 'imp-l11-4')?.cleared, true);

    // 复刷已过关词，cleared_count 应递增
    const sessReplay = drill.startSession({ lessonId: 11, wordIds: ['imp-l11-4'] });
    for (let step = 0; step < 30; step += 1) {
      const nxt = drill.nextQuestion(sessReplay.session_id);
      if (nxt.done) break;
      const ans = nxt.question.answer_lang === 'zh' ? 'xuexiao' : 'une école';
      const sub = drill.submitAnswer(sessReplay.session_id, { questionId: nxt.question.question_id, answer: ans });
      if (sub.done) break;
    }
    assert.equal(drill.catalog({ lessonId: 11 }).items.find((x) => x.word_id === 'imp-l11-4')?.cleared_count, 2);

    // 主课跨词性自选多词 & 第 98 课跨分类自选多词
    const sessL10Multi = drill.startSession({
      lessonId: 10,
      wordIds: ['imp-l10-1', 'imp-l10-8', 'imp-l10-30', 'imp-l10-34'],
    });
    assert.equal(sessL10Multi.words.length, 4);
    const sessL98Cross = drill.startSession({
      lessonId: 98,
      wordIds: ['l97-001', 'l97-028', 'l98-home-001'],
    });
    assert.equal(sessL98Cross.words.length, 3);

    assert.throws(
      () => drill.startSession({ lessonId: 11, wordIds: ['nonexistent-word-id'] }),
      (err) => err?.message === 'no_matching_drill_words' && err?.status === 400,
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
