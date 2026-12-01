import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { buildQuestion } from '../server/questions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-xv7-'));
const db = openDatabase(path.join(tmpDir, 'xv7.db'));
const content = createContent(path.resolve(__dirname, '..', 'data'));
initializeContent(db, content);
hydrateContentFromDb(content, db);
const logger = { debug() {}, info() {}, warn() {}, error() {}, isDebug() { return false; }, isVerbose() { return false; } };
const llm = createLLM({ db, logger, env: { LLM_MOCK: '1', LLM_ENRICH_RETRY_DELAYS: '0,0,0' } });
const services = createServices({ db, content, logger, llm, config: { timeZone: 'Asia/Shanghai' } });
const admin = createAdminService({ db, content, services, logger, llm });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBatch(id, { terminal = 'active' } = {}) {
  // P6 后自动补全的终态推进到 active（自动启用）；仍允许等待旧的中间态。
  for (let i = 0; i < 120; i += 1) {
    const data = admin.getImportBatch(id);
    if (data.batch.enrichment_state === terminal) return data;
    await sleep(50);
  }
  return admin.getImportBatch(id);
}

test('x-v7 同形阴性：阴性形式等于 lemma 不再阻断', () => {
  const word = admin.createWord(6, {
    lemma: 'rouge-test', pos_raw: 'adj.', sense_zh: '红的（测试）',
    feminine_form: 'rouge-test', review_status: 'active',
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(word.feminine_form, 'rouge-test');
  assert.equal(word.review_status, 'active');
  assert.equal(word.feminine_same_as_masculine_info, true);
  assert.equal(word.hard_errors.includes('feminine_same_as_masculine'), false);
});

test('x-v7 词性能力矩阵：可选缺失不进入待审核', () => {
  const noun = admin.createWord(6, {
    lemma: 'tableau-test', pos_raw: 'n.', sense_zh: '画（测试）',
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(noun.review_status, 'active');
  assert.equal(noun.gender, 'unknown');
  assert.equal(noun.gender_applicable, true);
  assert.ok(noun.optional_missing.includes('gender'));
  assert.ok(noun.optional_missing.includes('context_zh'));
  assert.equal(noun.hard_errors.length, 0);

  const adv = admin.createWord(6, {
    lemma: 'vite-test', pos_raw: 'adv.', sense_zh: '快（测试）',
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(adv.gender, 'none');
  assert.equal(adv.gender_applicable, false);
  assert.equal(adv.review_status, 'active');
  assert.equal(adv.field_status.gender, 'not_applicable');
});

test('x-v7 导入草稿：自动补全完成后自动启用（无硬错误时）', async () => {
  const csv = '课次,课内序号,法语,词性,中文\n'
    + '10,1,tableau,n.,画\n'
    + '10,2,rouge,adj.,红的\n';
  const preview = admin.previewImport({ csv, filename: 'xv7.csv' });
  assert.equal(preview.can_commit, true);
  const commit = admin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: '127.0.0.1' });
  assert.equal(commit.enrichment_state, 'parsed');
  assert.equal(content.words.filter((word) => word.lesson_id === 10).length, 0);
  const ready = await waitForBatch(commit.batch_id);
  assert.equal(ready.batch.enrichment_state, 'active', '无硬错误时补全完成即自动启用');
  assert.equal(ready.counts.needs_review, 0);
  assert.equal(content.words.filter((word) => word.lesson_id === 10).length, 2);
  const words = admin.listLessonWords(10, { page: 1, page_size: 10 }).words;
  const tableau = words.find((word) => word.lemma === 'tableau');
  assert.equal(tableau.review_status, 'active');
  assert.equal(tableau.field_status.gender, 'ai_filled');
  assert.equal(tableau.field_status.context_zh, 'ai_filled');
  assert.equal(tableau.draft, false);
  const rouge = words.find((word) => word.lemma === 'rouge');
  assert.equal(rouge.review_status, 'active');
  assert.notEqual(rouge.review_status, 'needs_review');
});

test('x-v7 性别未知的名词不出依赖冠词的题目', () => {
  const word = admin.createWord(6, {
    lemma: 'tableau-sans-genre', pos_raw: 'n.', sense_zh: '画（无性别测试）',
  }, { adminId: 1, ip: '127.0.0.1' });
  const live = content.wordById.get(word.id);
  assert.ok(live);
  const question = buildQuestion({
    word: live, state: { stage: 0 }, type: 'dictation', content,
    lexicon: content.buildLexicon({ knownWordIds: new Set([word.id]) }),
    knownWords: [live],
  });
  assert.ok(question);
  assert.equal(question.key.expected_display, 'tableau-sans-genre');
  assert.deepEqual(question.key.accepted, ['tableau-sans-genre']);
  assert.equal(question.payload.article_hint, undefined);
  assert.match(question.payload.answer_hint, /性别未知/);
});

test('x-v7 补充动词：进入复习/变位库并由 AI 写入现在时', async () => {
  const result = await admin.createSupplementaryVerb({
    lemma: 'prendre', verb_group: 3, sense_zh: '拿；乘坐', auto_conjugate: true,
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(result.ok, true);
  assert.equal(result.conjugated.ok, true);
  const forms = admin.listVerbForms(result.verb.id);
  assert.equal(forms.forms.length, 6);
  assert.equal(forms.forms[0].form, 'prends');
  assert.equal(forms.verb.conjugation_status, 'complete');
  const list = admin.listAdminVerbs().find((verb) => verb.lemma === 'prendre');
  assert.equal(list.supplementary, true);
  assert.equal(list.forms_count, 6);
  assert.equal(list.learned, true);
});

test('x-v7 h aspiré：二次校验不一致时规则复核并写入', async () => {
  const csv = '课次,课内序号,法语,词性,中文\n11,1,héros,n.m.,英雄\n';
  const preview = admin.previewImport({ csv, filename: 'hero.csv' });
  const commit = admin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: '127.0.0.1' });
  const ready = await waitForBatch(commit.batch_id);
  assert.equal(ready.batch.enrichment_state, 'active');
  const word = admin.listLessonWords(11, { q: 'héros', page: 1, page_size: 10 }).words[0];
  assert.equal(word.h_aspire, true);
  assert.equal(word.field_status.h_aspire, 'filled');
  assert.equal(word.review_status, 'active');
});
