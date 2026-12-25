import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  openDatabase, initializeContent, applyCuratedSeed, dedupeMainLessonOverlapsWithL98,
  upsertSupplementaryNouns, upsertLesson97Vocabulary, lockLesson98ForDrill, exportAll, importAll,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createLLM } from '../server/llm.mjs';
import { createArticleService, splitArticleText } from '../server/articles.mjs';
import { createDrillService } from '../server/drill.mjs';
import { chineseToPinyinVariants, findUnmappedCjkChars } from '../server/pinyin.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(WEB_ROOT, 'data');

const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

async function withTempEnv({ llmMock = '1' } = {}, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-articles-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  upsertLesson97Vocabulary(db, content.lesson97Seed);
  lockLesson98ForDrill(db);
  hydrateContentFromDb(content, db);

  const llm = createLLM({
    db,
    logger,
    env: {
      ...process.env,
      LLM_MOCK: llmMock,
      GEMINI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      LLM_API_KEY: '',
      OPENAI_API_KEY: '',
    },
  });
  const articles = createArticleService({ db, content, llm, logger, rng: () => 0.3 });
  const drill = createDrillService({ db, content, logger, rng: () => 0.3 });

  try {
    return await fn({ tmpDir, db, content, llm, articles, drill });
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('预置第 11 课《Fille au pair / Journal de Xiaomei》自动入库且 35 句完整（含 de peinture.）', async () => {
  await withTempEnv({}, ({ articles }) => {
    const listed = articles.listArticles();
    assert.equal(listed.articles.length, 1);
    assert.equal(listed.articles[0].id, 'seed-lesson-11');
    assert.equal(listed.articles[0].lesson_no, 11);
    assert.equal(listed.articles[0].sentence_count, 35);
    assert.equal(listed.lesson_slots.length, 11);
    assert.equal(listed.lesson_slots[0].occupied, false, '第 1 课默认空出待上传');
    assert.equal(listed.lesson_slots[10].occupied, true, '第 11 课默认已就绪');

    const detail = articles.getArticle('seed-lesson-11');
    assert.equal(detail.analysis.sections.length, 2);
    assert.equal(detail.analysis.sentences[18].fr.endsWith('de peinture.'), true, '第 19 句截断应已补全为 de peinture.');
    assert.ok(detail.analysis.vocab_list.length >= 25);

    const texts = detail.analysis.vocab_list.flatMap((v) => [v.meaning_zh, ...(v.zh_synonyms || [])]);
    assert.deepEqual(findUnmappedCjkChars(texts.join('')), []);
  });
});

test('ICU 拼音兜底支持未预录汉字，splitArticleText 与分片分析排序正确', async () => {
  assert.deepEqual(chineseToPinyinVariants('朋友'), ['pengyou']);
  assert.deepEqual(chineseToPinyinVariants('学校'), ['xuexiao']);
  assert.deepEqual(chineseToPinyinVariants('老师'), ['laoshi']);
  assert.deepEqual(chineseToPinyinVariants('图书馆'), ['tushuguan']);
  assert.ok(chineseToPinyinVariants('旅游').includes('lvyou'));

  const parsed = splitArticleText([
    'Chapitre 1',
    '- Bonjour, Paul.',
    '- Salut, tu habites dans un nouvel immeuble ?',
    'Chapitre 2',
    'La chambre donne sur le jardin.',
  ].join('\n'));
  assert.equal(parsed.sections.length, 2);
  assert.equal(parsed.sentences.length, 3);
  assert.equal(parsed.sentences[2].section, 'Chapitre 2');

  await withTempEnv({ llmMock: '1' }, async ({ articles }) => {
    // 构造 16 句验证超过 CHUNK_SIZE(12) 时自动分片调用与合并
    const longLines = ['Leçon Test'];
    for (let i = 1; i <= 16; i += 1) {
      longLines.push(`La pièce numéro ${i} est lumineuse et agréable.`);
    }
    const created1 = await articles.createArticle({
      lessonNo: 1,
      title: '第 1 课测试',
      rawText: longLines.join('\n'),
    });
    const created3 = await articles.createArticle({
      lessonNo: 3,
      title: '第 3 课测试',
      rawText: 'Bonjour ! Voici ma famille.\nMon frère aime lire.',
    });
    const createdFree = await articles.createArticle({
      lessonNo: null,
      title: '课外短文',
      rawText: 'Le dimanche matin, je me promène au parc.',
    });

    assert.equal(created1.analysis.sentences.length, 16);
    const listed = articles.listArticles();
    assert.deepEqual(
      listed.articles.map((a) => a.lesson_no),
      [1, 3, 11, null],
      '文章列表必须按 1 → 3 → 11 → 自由文章(null) 排序',
    );
    assert.equal(listed.lesson_slots[0].article_id, created1.id);
    assert.equal(listed.lesson_slots[2].article_id, created3.id);
    assert.equal(listed.lesson_slots[10].article_id, 'seed-lesson-11');

    // 验证 OCR mock 调用与 PIN 重点句保存
    const ocr = await articles.ocrImages({ images: ['data:image/jpeg;base64,ZmFrZQ=='] });
    assert.ok(ocr.raw_text.includes('appartement'));
    const updated = articles.updateArticle(createdFree.id, { pinnedSentences: [1] });
    assert.deepEqual(updated.pinned_sentences, [1]);
  });
});

test('三关闯关状态机：生词全拼+回队、原句挖空、重点生句本地秒过与 AI 判分，及备份往返', async () => {
  await withTempEnv({ llmMock: '1' }, async ({ db, articles, drill }) => {
    const detail = articles.getArticle('seed-lesson-11');
    const vocabMap = new Map(detail.analysis.vocab_list.map((v) => [v.answer_display, v]));
    const sentMap = new Map(detail.analysis.sentences.map((s) => [s.index, s]));

    // ---------------- 第 1 关：生词与搭配速测 ----------------
    const q1 = articles.startQuiz({ articleId: 'seed-lesson-11', stage: 1 });
    assert.ok(q1.total_items >= 10 && q1.total_items <= 20);
    let cur = q1.question;
    let failedOnce = false;

    for (let i = 0; i < 60; i += 1) {
      if (!cur) break;
      const v = vocabMap.get(cur.prompt_text)
        || detail.analysis.vocab_list.find((item) => item.meaning_zh === cur.prompt_text);

      if (!failedOnce) {
        failedOnce = true;
        const badRes = await articles.submitQuizAnswer(q1.session_id, {
          questionId: cur.question_id,
          answer: cur.answer_lang === 'zh' ? '完全无关的词' : 'reponse_incorrecte',
        });
        assert.equal(badRes.correct, false);
        assert.equal(badRes.remaining_items, q1.total_items, '答错后不得减少待过关数量');
        cur = badRes.next_question;
        continue;
      }

      const ans = cur.answer_lang === 'zh'
        ? chineseToPinyinVariants(v.meaning_zh)[0]
        : (v.accepted_fr?.[0] || v.answer_display);
      const okRes = await articles.submitQuizAnswer(q1.session_id, {
        questionId: cur.question_id,
        answer: ans,
      });
      assert.equal(okRes.correct, true, `第 1 关答案 ${ans} 应判对`);
      if (okRes.done) {
        assert.equal(okRes.remaining_items, 0);
        assert.equal(okRes.summary.wrong_items.length, 1);
        break;
      }
      cur = okRes.next_question;
    }

    // ---------------- 第 2 关：课文原句语境挖空（重音严格 + 错题回队） ----------------
    const q2 = articles.startQuiz({ articleId: 'seed-lesson-11', stage: 2 });
    assert.ok(q2.total_items >= 15);
    cur = q2.question;
    let testedAccentOnce = false;
    for (let i = 0; i < 50; i += 1) {
      if (!cur) break;
      const s = sentMap.get(cur.sentence_index);
      const expected = s.cloze.answer;
      if (!testedAccentOnce && expected === 'à') {
        testedAccentOnce = true;
        const accRes = await articles.submitQuizAnswer(q2.session_id, {
          questionId: cur.question_id,
          answer: 'a',
        });
        assert.equal(accRes.correct, false);
        assert.equal(accRes.reason, 'accent');
        cur = accRes.next_question;
        continue;
      }
      const res = await articles.submitQuizAnswer(q2.session_id, {
        questionId: cur.question_id,
        answer: expected,
      });
      assert.equal(res.correct, true);
      if (res.done) break;
      cur = res.next_question;
    }

    // ---------------- 第 3 关：重点生句中译法（本地秒过 + AI 判分 + 回队） ----------------
    const q3 = articles.startQuiz({ articleId: 'seed-lesson-11', stage: 3 });
    assert.ok(q3.total_items >= 10);
    cur = q3.question;
    let stage3WrongOnce = false;
    for (let i = 0; i < 40; i += 1) {
      if (!cur) break;
      const s = sentMap.get(cur.sentence_index);
      if (!stage3WrongOnce) {
        stage3WrongOnce = true;
        const badRes = await articles.submitQuizAnswer(q3.session_id, {
          questionId: cur.question_id,
          answer: 'Je mange une pomme.',
        });
        assert.equal(badRes.correct, false);
        cur = badRes.next_question;
        continue;
      }
      // 故意不写开头的 "- " 与结尾句号，验证本地精确归一化秒过
      const strippedFr = s.fr.replace(/^-\s*/, '').replace(/[.!?]+$/, '');
      const okRes = await articles.submitQuizAnswer(q3.session_id, {
        questionId: cur.question_id,
        answer: strippedFr,
      });
      assert.equal(okRes.correct, true);
      assert.equal(okRes.via, 'exact_local');
      if (okRes.done) break;
      cur = okRes.next_question;
    }

    const afterDetail = articles.getArticle('seed-lesson-11');
    assert.equal(afterDetail.stage_status.stage1_cleared, true);
    assert.equal(afterDetail.stage_status.stage2_cleared, true);
    assert.equal(afterDetail.stage_status.stage3_cleared, true);
    assert.equal(afterDetail.quiz_runs.length, 3);

    // ---------------- 一键收录至对应课次（第 11 课）+ 自由文章回落第 98 课 + 超纲重评 ----------------
    assert.equal(drill.catalog({ lessonId: 98 }).total, 430, '收录主课文章生词不得写入第 98 课');
    // 在 base db 中第 11 课无初始扩展词，收录 av_16(peindre) 与 av_17(doué) 应直接进入第 11 课 word_senses
    const col1 = articles.collectVocabToDrill('seed-lesson-11', { vocabIds: ['av_16', 'av_17'] });
    assert.equal(col1.target_lesson_no, 11);
    assert.equal(col1.added_count, 2);
    const col2 = articles.collectVocabToDrill('seed-lesson-11', { vocabIds: ['av_16', 'av_17'] });
    assert.equal(col2.added_count, 0, '重复点击收录必须幂等去重');
    assert.equal(col2.total_collected, 2);

    assert.equal(drill.catalog({ lessonId: 98 }).total, 430, '第 98 课应严格保持 430 词');
    const l11Rows = db.prepare(`SELECT lemma, content_origin FROM word_senses WHERE lesson_id = 11 AND deleted_at IS NULL`).all();
    assert.equal(l11Rows.length, 2);
    assert.ok(l11Rows.some((r) => r.lemma === 'peindre' && r.content_origin === 'article_collect'));
    assert.ok(l11Rows.some((r) => r.lemma === 'doué' && r.content_origin === 'article_collect'));

    const reChecked = articles.getArticle('seed-lesson-11');
    const peindreItem = reChecked.analysis.vocab_list.find((v) => v.id === 'av_16');
    const doueItem = reChecked.analysis.vocab_list.find((v) => v.id === 'av_17');
    assert.equal(peindreItem?.collected, true);
    assert.equal(peindreItem?.is_unknown, false, '收录进第 11 课后应立即不再标为超纲');
    assert.equal(doueItem?.collected, true);
    assert.equal(doueItem?.is_unknown, false);

    // 自由文章（lesson_no = null）生词回落第 98 课 drill_custom_words
    const freeArt = await articles.createArticle({
      lessonNo: null,
      title: '自由测试短文',
      rawText: 'Elle dessine un paysage extraordinaire.',
    });
    const colFree = articles.collectVocabToDrill(freeArt.id, { vocabIds: freeArt.analysis.vocab_list.map((v) => v.id) });
    assert.equal(colFree.target_lesson_no, 98);
    assert.ok(drill.catalog({ lessonId: 98 }).total >= 431);

    // 验证 exportAll / importAll 完整保留文章分析、闯关记录、主课收录生词与自由文章自定义词
    const dumped = exportAll(db);
    assert.equal(dumped.tables.article_analyses.length, 2);
    assert.equal(dumped.tables.article_quiz_runs.length, 3);
    assert.ok(dumped.tables.drill_custom_words.length >= 1);

    const tmpDb2 = openDatabase(':memory:');
    initializeContent(tmpDb2, articles ? createContent(DATA_DIR) : null);
    importAll(tmpDb2, dumped);
    assert.equal(tmpDb2.prepare('SELECT COUNT(*) AS n FROM article_analyses').get().n, 2);
    assert.equal(tmpDb2.prepare('SELECT COUNT(*) AS n FROM article_quiz_runs').get().n, 3);
    assert.ok(tmpDb2.prepare('SELECT COUNT(*) AS n FROM drill_custom_words').get().n >= 1);
    assert.equal(tmpDb2.prepare('SELECT COUNT(*) AS n FROM word_senses WHERE lesson_id = 11 AND deleted_at IS NULL').get().n, 2);
    tmpDb2.close();
  });
});

test('导入完整扩展词库后重新评估第 11 课超纲词并入库第 11 课速背（含全量句内词对齐）', async () => {
  await withTempEnv({ llmMock: '1' }, async ({ db, content, articles, drill }) => {
    const curatedSeed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'curated_seed.json'), 'utf8'));
    applyCuratedSeed(db, curatedSeed);
    dedupeMainLessonOverlapsWithL98(db);
    hydrateContentFromDb(content, db);

    const beforeEval = articles.reEvaluateArticle('seed-lesson-11');
    assert.equal(beforeEval.unknown_before, 31);
    assert.equal(beforeEval.unknown_after, 12, '覆盖 L1-L11 + L98 并补齐句内词后，第 11 课精读共 12 个真实超纲词');
    const byId = new Map(beforeEval.analysis.vocab_list.map((v) => [v.id, v]));

    // 校验所有句子的全部 vocab 条目都能通过 vocab_id 在 vocab_list 中定位（保障右侧按钮 100% 渲染）
    for (const s of beforeEval.analysis.sentences) {
      for (const sv of s.vocab || []) {
        assert.ok(sv.vocab_id, `第 ${s.index} 句 ${sv.lemma} 必须绑定 vocab_id`);
        assert.ok(byId.has(sv.vocab_id), `第 ${s.index} 句 ${sv.lemma} 的 vocab_id 必须在 vocab_list 中存在`);
      }
    }

    assert.equal(byId.get('av_2')?.is_unknown, false, 'bienvenue 已在第 11 课，不应再标超纲');
    assert.equal(byId.get('av_14')?.is_unknown, false, 'atelier 已在第 11 课，不应再标超纲');
    assert.equal(byId.get('av_28')?.is_unknown, false, 'placard 已在第 98 课，不应再标超纲');
    assert.equal(byId.get('av_16')?.is_unknown, true, 'peindre 确实超纲');
    assert.equal(byId.get('av_17')?.is_unknown, true, 'doué 确实超纲');

    // 验证原本遗漏的超纲词（如 au bout de / organiser / revenir / ouvrir）已被补全且支持单独收录
    const sent24AuBout = beforeEval.analysis.sentences.find((s) => s.index === 24)?.vocab.find((v) => v.lemma === 'au bout de');
    assert.equal(sent24AuBout?.is_unknown, true, 'au bout de 应为超纲词');
    assert.ok(sent24AuBout?.vocab_id);
    const singleCollect = articles.collectVocabToDrill('seed-lesson-11', { vocabIds: [sent24AuBout.vocab_id] });
    assert.equal(singleCollect.added_count, 1);
    assert.equal(singleCollect.target_lesson_no, 11);

    const beforeL11Total = drill.catalog({ lessonId: 11 }).total;
    assert.equal(beforeL11Total, 41);
    const collected = articles.collectVocabToDrill('seed-lesson-11');
    assert.equal(collected.target_lesson_no, 11);
    assert.equal(collected.added_count, 11);
    assert.equal(drill.catalog({ lessonId: 11 }).total, 52);
    assert.equal(drill.catalog({ lessonId: 98 }).total, 430);
    assert.equal(collected.article.unknown_vocab_count, 0, '全部超纲词收录入第 11 课后，超纲数为 0');
  });
});

test('支持同一课多篇文章与多小标题（空行感叹/问句标题、## 标题与 sectionsInput）', async () => {
  const multiParsed = splitArticleText([
    'Souriez, vous êtes filmés !',
    '- Bonjour, vous êtes dans une émission.',
    '',
    'L’heure des paparazzis',
    'Aujourd’hui tout le monde a un téléphone.',
    '',
    '## Secret entre copines',
    'Tu sais ce qui s’est passé hier ?',
  ].join('\n'));

  assert.deepEqual(
    multiParsed.sections.map((s) => s.title),
    ['Souriez, vous êtes filmés !', 'L’heure des paparazzis', 'Secret entre copines'],
  );
  assert.equal(multiParsed.sentences.length, 3);
  assert.equal(multiParsed.sentences[0].section, 'Souriez, vous êtes filmés !');
  assert.equal(multiParsed.sentences[2].section, 'Secret entre copines');

  await withTempEnv({ llmMock: '1' }, async ({ articles }) => {
    const a1 = await articles.createArticle({
      lessonNo: 10,
      title: '第 10 课 · Souriez & Paparazzis',
      sectionsInput: [
        { title: 'Souriez, vous êtes filmés !', raw_text: 'Regardez la caméra.\nSouriez maintenant.' },
        { title: 'L’heure des paparazzis', raw_text: 'Les photos circulent vite.' },
      ],
    });
    assert.deepEqual(a1.section_titles, ['Souriez, vous êtes filmés !', 'L’heure des paparazzis']);
    assert.equal(a1.analysis.sentences.length, 3);

    const a2 = await articles.createArticle({
      lessonNo: 10,
      title: '第 10 课 · Secret entre copines',
      rawText: 'Secret entre copines\nÉcoute bien mon secret.',
    });

    const listed = articles.listArticles();
    const slot10 = listed.lesson_slots.find((s) => s.lesson_no === 10);
    assert.equal(slot10.occupied, true);
    assert.equal(slot10.article_count, 2);
    assert.equal(slot10.section_count, 3);
    assert.equal(slot10.articles.length, 2);

    const detailA1 = articles.getArticle(a1.id);
    assert.equal(detailA1.lesson_siblings.length, 2);
    assert.deepEqual(detailA1.lesson_siblings.map((s) => s.id), [a1.id, a2.id]);
  });
});

test('分片遭遇 llm_json_parse / llm_output_truncated 时自动二分降片并完整拼装入库', async () => {
  await withTempEnv({ llmMock: '1' }, async ({ db, content }) => {
    const chunkSizesTried = [];
    const flakyLlm = {
      available: () => true,
      async analyzeArticleChunk({ chunkSentences }) {
        chunkSizesTried.push(chunkSentences.length);
        if (chunkSentences.length > 3) {
          throw new Error('llm_json_parse');
        }
        return {
          available: true,
          model: 'test-bisect-model',
          provider: 'gemini',
          data: {
            summary_zh: `子片(${chunkSentences[0].index}-${chunkSentences[chunkSentences.length - 1].index})`,
            sentences: chunkSentences.map((s) => ({
              index: s.index,
              zh: `译文 ${s.index}`,
              is_key_sentence: s.index === 1,
              key_reason_zh: s.index === 1 ? '重点句' : '',
              vocab: [],
              grammar_points: [],
              cloze: null,
            })),
          },
        };
      },
    };

    const customArticles = createArticleService({ db, content, llm: flakyLlm, logger, rng: () => 0.3 });
    const raw8 = Array.from({ length: 8 }, (_, idx) => `Phrase numéro ${idx + 1}.`).join('\n');
    const created = await customArticles.createArticle({
      lessonNo: 9,
      title: '测试二分降片',
      rawText: raw8,
    });

    assert.equal(created.analysis.sentences.length, 8);
    assert.deepEqual(
      created.analysis.sentences.map((s) => s.zh),
      ['译文 1', '译文 2', '译文 3', '译文 4', '译文 5', '译文 6', '译文 7', '译文 8'],
    );
    assert.ok(chunkSizesTried[0] <= 6, '初始分片大小应从 12 降至 <= 6');
    assert.ok(chunkSizesTried.includes(3), '超过阈值失败时应二分拆为 3 句子片重试');
  });
});
