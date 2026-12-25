import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import {
  openDatabase, initializeContent, initializeXV1, upsertSupplementaryNouns,
  SUPPLEMENTARY_NOUNS_LESSON, wordNaturalKey, defaultState, saveState,
} from '../server/db.mjs';
import { createLogger } from '../server/logger.mjs';
import { createLLM } from '../server/llm.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createRouter } from '../server/api.mjs';
import { resolveWordEligibility } from '../server/eligibility.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');
const dataDir = path.join(webRoot, 'data');

test('第 98 课补充名词种子 JSON 与 Anki CSV 格式完整、无重复键', () => {
  const seed = JSON.parse(fs.readFileSync(path.join(dataDir, 'supplementary_nouns.json'), 'utf8'));
  assert.equal(seed.lesson_id, SUPPLEMENTARY_NOUNS_LESSON);
  assert.equal(seed.items.length, 257);

  const keys = new Set();
  const orders = new Set();
  for (const item of seed.items) {
    assert.ok(Number.isInteger(item.order) && item.order >= 1, `bad order: ${item.order}`);
    assert.ok(!orders.has(item.order), `duplicate order: ${item.order}`);
    orders.add(item.order);
    assert.ok(item.lemma && item.lemma.trim() === item.lemma, `bad lemma: ${item.lemma}`);
    assert.ok(['n.m.', 'n.f.', 'n.m.pl.', 'n.f.pl.'].includes(item.pos_raw), `bad pos_raw: ${item.pos_raw}`);
    assert.ok(['m', 'f'].includes(item.gender), `bad gender: ${item.gender}`);
    assert.ok(item.sense_zh && item.sense_zh.trim().length > 0, `missing sense_zh: ${item.lemma}`);
    assert.ok(item.category && item.category.trim().length > 0, `missing category: ${item.lemma}`);
    const nk = wordNaturalKey(SUPPLEMENTARY_NOUNS_LESSON, item.lemma, item.pos_raw);
    assert.ok(!keys.has(nk), `duplicate natural_key for ${item.lemma} (${item.pos_raw})`);
    keys.add(nk);
  }

  // 验证 moule (n.f. 贻贝) 与 moule (n.m. 烤模) 共存，且 PDF 拼写/省音已规范化
  const moules = seed.items.filter((x) => x.lemma === 'moule');
  assert.equal(moules.length, 2);
  assert.deepEqual(moules.map((x) => x.pos_raw).sort(), ['n.f.', 'n.m.']);
  assert.ok(seed.items.some((x) => x.lemma === 'marmite'));
  assert.ok(seed.items.some((x) => x.lemma === 'bœuf'));
  assert.equal(seed.items.find((x) => x.lemma === 'haricot vert')?.h_aspire, true);
  assert.equal(seed.items.find((x) => x.lemma === 'huître')?.h_aspire, false);

  // 验证 Anki CSV 文件（UTF-8 BOM + 257 条记录；兼容不同系统的 Git 行尾检出及 word_bank/ 目录整理）
  const rootCsvPath = path.join(repoRoot, '新经典法语1_第98课_补充名词_Anki导入.csv');
  const wordBankCsvPath = path.join(repoRoot, 'word_bank', '新经典法语1_第98课_补充名词_Anki导入.csv');
  const csvPath = fs.existsSync(rootCsvPath) ? rootCsvPath : wordBankCsvPath;
  const raw = fs.readFileSync(csvPath, 'utf8');
  assert.ok(raw.startsWith('\uFEFF'), 'CSV should start with UTF-8 BOM');
  const lines = raw.slice(1).trim().split(/\r?\n/);
  assert.equal(lines[0], '课次,课内序号,法语,词性,中文');
  assert.equal(lines.length, 258);
});

test('第 98 课同步幂等、可背诵且优先级最低（有教材新词/新课导入时自动暂停），管理端 CRUD 可用', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-supp-nouns-'));
  const db = openDatabase(path.join(tmpDir, 'test.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);

  const first = upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  assert.equal(first.inserted, 257);
  const second = upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 257);

  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const logger = createLogger({ debug: false, logDir: path.join(tmpDir, 'logs') });
  const llm = createLLM({ db, logger, env: {} });
  const services = createServices({ content, db, logger, llm });
  const admin = createAdminService({ db, content, services, logger, llm });

  // 1. 第 98 课进入可背诵课次列表，第 99 课仍被过滤
  const lessons = services.lessonsWithProgress();
  assert.ok(lessons.some((l) => l.id === 98 && l.supplementary_nouns === true));
  assert.ok(!lessons.some((l) => l.id === 99));

  // 2. 资格判定：第 98 课补充名词可进入新词队列（queue = 'new'），第 99 课补充动词仍被屏蔽
  const sampleWord = content.wordById.get('supp-n98-014');
  assert.equal(sampleWord.answer_display, 'le haricot vert');
  const eligNoun = resolveWordEligibility(
    sampleWord,
    { id: 98, unlocked: 1, archived_at: null, learning_locked_at: null },
    null,
    {},
    new Date(),
  );
  assert.equal(eligNoun.queue, 'new');
  assert.equal(eligNoun.reason, 'ok_new');
  const eligVerb = resolveWordEligibility(
    { id: 'v99', lesson_id: 99, source: 'supplementary' },
    { id: 99, unlocked: 1, archived_at: null, learning_locked_at: null },
    null,
    {},
    new Date(),
  );
  assert.equal(eligVerb.queue, 'none');
  assert.equal(eligVerb.reason, 'supplementary');

  // 3. 教材课次（第 5/6 课）还有未学新词时，第 98 课自动暂停，背新词全部来自教材课次
  const bootWhileTextbook = services.bootstrap();
  assert.equal(bootWhileTextbook.supplementary_nouns_paused, true);
  assert.ok(!bootWhileTextbook.new_lessons.includes(98));
  const sessTextbook = services.startWords({ mode: 'new', words: 20 });
  assert.ok(sessTextbook.meta.new_count > 0);
  assert.equal(sessTextbook.meta.supplementary_nouns_paused, true);
  assert.ok(!sessTextbook.meta.new_lessons.includes(98));

  // 4. 所有开放教材课次新词全部学完后，自动恢复背诵第 98 课补充名词
  const nowIso = new Date().toISOString();
  for (const w of content.words) {
    if (w.lesson_id < 98) {
      const st = defaultState(w.id);
      st.introduced_at = nowIso;
      st.introduced_on = '2026-11-24';
      st.stage = 1;
      st.srs_enabled = 1;
      st.due_at = '2099-01-01T00:00:00.000Z';
      saveState(db, st);
    }
  }
  const bootAfterTextbook = services.bootstrap();
  assert.equal(bootAfterTextbook.supplementary_nouns_paused, false);
  assert.deepEqual(bootAfterTextbook.new_lessons, [98]);
  const sessSupp = services.startWords({ mode: 'new', words: 8 });
  assert.equal(sessSupp.meta.new_count, 8);
  assert.equal(sessSupp.meta.supplementary_nouns_paused, false);
  assert.deepEqual(sessSupp.meta.new_lessons, [98]);

  // 5. 新课（第 7 课）导入后：即使第 98 课未学完，第 7 课仍可正常自动解锁，且立即暂停第 98 课优先背第 7 课
  db.prepare(`
    INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
    VALUES (7, '第 7 课', '测试新课', '[]', 0, NULL, NULL)
  `).run();
  db.prepare(`
    INSERT INTO word_senses (
      id, lesson_id, in_lesson_order, lemma, pos_raw, kind, entry_type,
      gender, gender_applicable, article_mode, answer_display, accepted_json,
      sense_zh, grammar_tags, source, content_origin, review_status, draft, natural_key, updated_at
    ) VALUES (
      'w7-test-1', 7, 1, 'billet', 'n.m.', 'word', 'word',
      'm', 1, 'def', 'le billet', '["le billet","un billet"]',
      '票', '[]', 'csv_import', 'csv_import', 'ready', 0, ?, ?
    )
  `).run(wordNaturalKey(7, 'billet', 'n.m.'), nowIso);
  hydrateContentFromDb(content, db);

  const unlockedNow = services.ensureLessonUnlocks(null);
  assert.ok(unlockedNow.some((u) => u.id === 7), 'Lesson 7 should auto-unlock without waiting for Lesson 98');

  const sessNewLesson = services.startWords({ mode: 'new', words: 10 });
  assert.equal(sessNewLesson.meta.supplementary_nouns_paused, true);
  assert.deepEqual(sessNewLesson.meta.new_lessons, [7]);
  assert.equal(sessNewLesson.meta.new_count, 1, 'Should NOT pull Lesson 98 nouns while Lesson 7 still has unlearned words');

  // 6. 管理端列表、按分类筛选、搜索、新增、删除
  const all = admin.listSupplementaryNouns();
  assert.equal(all.total, 257);
  assert.equal(all.nouns.length, 257);
  assert.ok(all.categories.length >= 15);

  const kitchen = admin.listSupplementaryNouns({ category: '厨房用具' });
  assert.ok(kitchen.nouns.length >= 25);
  assert.ok(kitchen.nouns.every((n) => n.category === '厨房用具'));

  const search = admin.listSupplementaryNouns({ q: 'huître' });
  assert.equal(search.nouns.length, 1);
  assert.equal(search.nouns[0].answer_display, 'une huître');

  const created = admin.createSupplementaryNoun({
    lemma: 'thermos',
    pos_raw: 'n.m.',
    category: '厨房用具',
    sense_zh: '保温瓶',
  }, { adminId: 'test', ip: '127.0.0.1' });
  assert.equal(created.ok, true);
  assert.equal(created.noun.answer_display, 'le thermos');
  assert.equal(admin.listSupplementaryNouns().total, 258);

  // 重复新增同一词形+词性返回 409
  assert.throws(() => admin.createSupplementaryNoun({
    lemma: 'thermos',
    pos_raw: 'n.m.',
    sense_zh: '保温瓶',
  }), (err) => err.status === 409 && err.message === 'noun_already_exists');

  // 删除后恢复为 257
  const del = admin.deleteSupplementaryNoun(created.noun.id, { adminId: 'test', ip: '127.0.0.1' });
  assert.equal(del.ok, true);
  assert.equal(admin.listSupplementaryNouns().total, 257);

  // HTTP 路由基本烟雾测试
  const router = createRouter({
    services, admin, content, db, logger, llm,
    config: { publicDir: path.join(webRoot, 'public'), version: 'test', dataDir },
  });
  assert.equal(typeof router.handler, 'function');

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('管理端前端包含补充名词导航与视图且遵守 UI 契约', () => {
  const adminJs = fs.readFileSync(path.join(webRoot, 'public', 'admin', 'admin.js'), 'utf8');
  assert.ok(adminJs.includes('#/nouns'));
  assert.ok(adminJs.includes('补充名词'));
  assert.ok(adminJs.includes('/api/admin/nouns'));
});
