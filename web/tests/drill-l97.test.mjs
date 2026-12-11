import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import {
  openDatabase, initializeContent, upsertSupplementaryNouns,
  upsertLesson97Vocabulary, lockLesson98ForDrill, CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON,
} from '../server/db.mjs';
import { resolveWordEligibility } from '../server/eligibility.mjs';
import { createDrillService, gradeDrillAnswer, gradeDrillChineseAnswer } from '../server/drill.mjs';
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

test('两阶段速背状态机：一阶段听法语对2次升级，二阶段严格单语且支持全部过关与连对20通关', () => {
  withTempEnv(({ db, content }) => {
    const drill = createDrillService({ db, content, rng: () => 0.35 });
    const start = drill.startSession({ category: '花纹材质和尺寸感觉', count: 10 });
    assert.equal(start.words.length, 10);

    const byId = new Map(content.lesson97Seed.items.map((it) => [
      `l97-${String(it.order).padStart(3, '0')}`,
      it,
    ]));

    let guard = 0;
    let sawStage2Zh = false;
    let sawStage2Fr = false;
    let triggeredStage2WrongReset = false;

    while (guard < 200) {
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
      } else if (q.prompt_lang === 'zh') {
        sawStage2Zh = true;
        assert.equal(q.answer_lang, 'fr', '二阶段听中文时必须默写法语');
        assert.equal(q.audio_text, item.zh_speech);
      } else {
        sawStage2Fr = true;
        assert.equal(q.answer_lang, 'zh', '二阶段听法语时必须默写中文');
        assert.equal(q.audio_text, item.fr_speech);
      }

      // 故意在二阶段制造一次错误以验证连对清零
      const shouldFailOnce = q.stage === 2 && !triggeredStage2WrongReset && next.progress.stage2_streak >= 2;
      if (shouldFailOnce) {
        triggeredStage2WrongReset = true;
        const wrongRes = drill.submitAnswer(start.session_id, {
          questionId: q.question_id,
          answer: q.answer_lang === 'zh' ? '错误意思' : 'reponse_fausse',
        });
        assert.equal(wrongRes.correct, false);
        assert.equal(wrongRes.progress.stage2_streak, 0);
        assert.equal(wrongRes.stage2_cleared, false);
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
      if (okRes.done) {
        assert.ok(['all_cleared', 'streak_20'].includes(okRes.finish_reason));
        break;
      }
    }

    assert.ok(sawStage2Zh || sawStage2Fr, '应进入二阶段');
    const catalogAfter = drill.catalog();
    const catStats = catalogAfter.categories.find((c) => c.name === '花纹材质和尺寸感觉');
    assert.equal(catStats.cleared, 10);

    // 验证按分类重置进度
    const afterReset = drill.resetProgress({ category: '花纹材质和尺寸感觉' });
    assert.equal(afterReset.categories.find((c) => c.name === '花纹材质和尺寸感觉').cleared, 0);
  });
});

test('二阶段连对 20 题即可提前触发通关（streak_20）', () => {
  withTempEnv(({ db, content }) => {
    let toggle = 0;
    const drill = createDrillService({
      db,
      content,
      rng: () => {
        toggle = (toggle + 1) % 7;
        return toggle / 7;
      },
    });
    const start = drill.startSession({ category: '颜色', count: 15 });
    assert.equal(start.words.length, 15);
    const byId = new Map(content.lesson97Seed.items.map((it) => [
      `l97-${String(it.order).padStart(3, '0')}`,
      it,
    ]));

    let finishReason = null;
    for (let i = 0; i < 120; i += 1) {
      const next = drill.nextQuestion(start.session_id);
      if (next.done) break;
      const item = byId.get(next.question.word_id);
      const answer = next.question.answer_lang === 'zh'
        ? item.sense_zh
        : item.answer_display;
      const res = drill.submitAnswer(start.session_id, {
        questionId: next.question.question_id,
        answer,
      });
      assert.equal(res.correct, true);
      if (res.done) {
        finishReason = res.finish_reason;
        break;
      }
    }
    assert.ok(['streak_20', 'all_cleared'].includes(finishReason));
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

test('双课速背升级：支持第 98 课 257 词（21 分类），中文判分不串台第 97 课且重置互不干扰', () => {
  withTempEnv(({ db, content }) => {
    const drill = createDrillService({ db, content, rng: () => 0.25 });

    // 1. 第 97 课与第 98 课目录双课统计
    const cat97 = drill.catalog({ lessonId: 97 });
    assert.equal(cat97.lesson_id, 97);
    assert.equal(cat97.total, 81);
    assert.equal(cat97.lessons.length, 2);

    const cat98 = drill.catalog({ lessonId: 98 });
    assert.equal(cat98.lesson_id, 98);
    assert.equal(cat98.total, 257);
    assert.equal(cat98.categories.length, 21);

    // 2. 第 98 课 order=1（tomate / 番茄）绝不能误匹配第 97 课 order=1（衬衫）的同义词表
    const start98 = drill.startSession({ lessonId: 98, wordIds: ['supp-n98-001', 'supp-n98-003'] });
    assert.equal(start98.lesson_id, 98);
    assert.equal(start98.words.length, 2);
    const tomate = start98.words[0];
    assert.equal(tomate.word_id, 'supp-n98-001');
    assert.equal(gradeDrillAnswer(tomate, 'tomate').reason, 'missing_article');
    assert.equal(gradeDrillAnswer(tomate, 'la tomate').correct, true);
    assert.equal(gradeDrillAnswer(tomate, 'une tomate').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '番茄').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '西红柿').correct, true);
    assert.equal(gradeDrillChineseAnswer(tomate, '男士衬衫').correct, false, '第 98 课第 1 词绝不可匹配第 97 课第 1 词同义词');

    // 3. 验证写入 97 课与 98 课过关后，按课次重置互不清空
    db.prepare('INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('l97-001', '2026-12-10T00:00:00Z');
    db.prepare('INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at) VALUES (?, 1, ?)').run('supp-n98-001', '2026-12-10T00:00:00Z');
    const afterReset98 = drill.resetProgress({ lessonId: 98, category: '蔬菜' });
    assert.equal(afterReset98.cleared_total, 0);
    assert.equal(drill.catalog({ lessonId: 97 }).cleared_total, 1, '重置第 98 课不得清掉第 97 课进度');
  });
});
