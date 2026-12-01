import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase, initializeContent, seedState, getState, defaultState, saveState,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-xv6-'));
const db = openDatabase(path.join(tmpDir, 'xv6.db'));
const content = createContent(path.resolve(__dirname, '..', 'data'));
initializeContent(db, content);
hydrateContentFromDb(content, db);

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const services = { ensureLessonUnlocks() {}, llmInfo() { return { mode: 'off' }; } };
const llmMock = createLLM({ db, logger, env: { LLM_MOCK: '1' } });

function adminWith(llm = llmMock) {
  return createAdminService({ db, content, services, logger, llm });
}

function makeState(wordId) {
  const state = defaultState(wordId);
  state.introduced_at = '2026-01-01T00:00:00.000Z';
  state.introduced_on = '2026-01-01';
  state.stage = 1;
  state.known = 1;
  state.srs_enabled = 1;
  state.due_at = '2026-01-02T00:00:00.000Z';
  saveState(db, state);
  return getState(db, wordId);
}

test('x-v6 归档课次：移除学习内容、保留 SRS，可恢复且不触发种子回灌', () => {
  const admin = adminWith();
  const beforeWords = content.words.filter((word) => word.lesson_id === 6).length;
  assert.ok(beforeWords > 0);
  const stateBefore = makeState('w6-1');
  const seedBefore = seedState(db)?.seed_hash;
  const impact = admin.lessonDeleteImpact(6);
  assert.equal(impact.total, beforeWords);
  assert.ok(impact.last_import_at !== undefined);
  const archived = admin.archiveLesson(6, { confirmLesson: '6', keepHistory: true }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(archived.ok, true);
  assert.equal(archived.history_kept, true);
  assert.equal(content.words.filter((word) => word.lesson_id === 6).length, 0, '归档后内容应移除');
  assert.equal(getState(db, 'w6-1').introduced_at, stateBefore.introduced_at, 'SRS 不应被删除');
  assert.equal(seedState(db)?.seed_hash, seedBefore, '归档不应触发 words.json 回灌');
  assert.equal(admin.listLessonWords(6, { page: 1, page_size: 20 }).lesson.archived, true);

  const restored = admin.restoreLesson(6, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(restored.ok, true);
  assert.equal(content.words.filter((word) => word.lesson_id === 6).length, beforeWords);
  assert.equal(getState(db, 'w6-1').introduced_at, stateBefore.introduced_at);
  assert.equal(admin.listLessonWords(6, { page: 1, page_size: 20 }).lesson.archived, false);
});

test('x-v6 编辑词条：保存不重置 SRS，表单变更标记题目 stale', () => {
  const admin = adminWith();
  const created = admin.createWord(6, {
    lemma: 'ardoise', pos_raw: 'n.f.', sense_zh: '石板', gender: 'f',
  }, { adminId: 1, ip: '127.0.0.1' });
  const stateBefore = makeState(created.id);
  const updated = admin.updateWord(created.id, {
    lemma: 'ardoise2', feminine_form: null, review_status: 'ready',
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(updated.word.lemma, 'ardoise2');
  assert.equal(updated.word.questions_stale, true);
  assert.ok(updated.changed.lemma);
  const stateAfter = getState(db, created.id);
  assert.equal(stateAfter.introduced_at, stateBefore.introduced_at);
  assert.equal(stateAfter.due_at, stateBefore.due_at);
  assert.equal(stateAfter.stage, stateBefore.stage);
});

test('x-v6 课次词库 API 数据：搜索/筛选/新增/软删除/恢复/导出', () => {
  const admin = adminWith();
  const created = admin.createWord(6, {
    lemma: 'craie', pos_raw: 'n.f.', sense_zh: '粉笔', gender: 'f', in_lesson_order: 90,
  }, { adminId: 1, ip: '127.0.0.1' });
  const bySearch = admin.listLessonWords(6, { page: 1, page_size: 20, q: 'craie' });
  assert.equal(bySearch.total, 1);
  assert.equal(bySearch.words[0].id, created.id);
  const byPos = admin.listLessonWords(6, { page: 1, page_size: 20, pos: 'noun' });
  assert.ok(byPos.words.every((word) => String(word.pos_raw).startsWith('n.')));
  const exported = admin.exportLessonWords(6, { format: 'csv' });
  assert.match(exported.body, /课次,课内序号,法语,词性,中文/);

  const archived = admin.archiveWord(created.id, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(archived.ok, true);
  assert.equal(content.wordById.has(created.id), false);
  const archivedList = admin.listLessonWords(6, { page: 1, page_size: 20, archived: '1' });
  assert.ok(archivedList.words.some((word) => word.id === created.id));
  const restored = admin.restoreWord(created.id, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(restored.ok, true);
  assert.equal(content.wordById.has(created.id), true);

  const batch = admin.batchWords({ action: 'archive', ids: [created.id] }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(batch.changed, 1);
  assert.equal(content.wordById.has(created.id), false);
  admin.batchWords({ action: 'restore', ids: [created.id] }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(content.wordById.has(created.id), true);
});

test('x-v7 AI 补全：未配置 Key 时可选缺失不进入待审核，且拒绝单独 api_key', async () => {
  const admin = adminWith(createLLM({ db, logger, env: { LLM_DISABLED: '1' } }));
  const created = admin.createWord(6, { lemma: 'craie2', pos_raw: 'n.', sense_zh: '粉笔2' }, { adminId: 1, ip: '127.0.0.1' });
  await assert.rejects(() => admin.previewEnrichment({ word_ids: [created.id], api_key: 'sk-xxx' }, { adminId: 1, ip: '127.0.0.1' }), /api_key_not_allowed/);
  const result = await admin.previewEnrichment({ word_ids: [created.id] }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(result.available, false);
  assert.equal(result.error, 'llm_not_configured');
  assert.ok(result.marked_needs_review.includes(created.id));
  assert.equal(admin.listLessonWords(6, { q: 'craie2', page: 1, page_size: 20 }).words[0].review_status, 'active');
});

test('x-v6 AI 补全：h aspiré 不会被自动接受；手动接受来源为 admin', async () => {
  const admin = adminWith();
  const created = admin.createWord(6, {
    lemma: 'héros-test', pos_raw: 'n.m.', sense_zh: '英雄（测试）', gender: 'm',
  }, { adminId: 1, ip: '127.0.0.1' });
  const preview = await admin.previewEnrichment({ word_ids: [created.id] }, { adminId: 1, ip: '127.0.0.1' });
  assert.equal(preview.available, true);
  assert.ok(preview.suggestions.some((suggestion) => suggestion.field === 'h_aspire'));
  const auto = await admin.commitEnrichment({
    batch_id: preview.batch_id, auto: true, threshold: 0.3,
  }, { adminId: 1, ip: '127.0.0.1' });
  const afterAuto = admin.listLessonWords(6, { q: 'héros-test', page: 1, page_size: 20 }).words[0];
  assert.equal(afterAuto.h_aspire, false);
  assert.notEqual(afterAuto.field_sources.h_aspire, 'ai_accepted');
  assert.ok(auto.skipped.some((item) => item.reason === 'h_aspire_requires_manual_accept'));

  const hSuggestion = preview.suggestions.find((suggestion) => suggestion.field === 'h_aspire');
  const manual = await admin.commitEnrichment({
    batch_id: preview.batch_id,
    decisions: { [hSuggestion.id]: { action: 'accept', value: true } },
  }, { adminId: 1, ip: '127.0.0.1' });
  const afterManual = admin.listLessonWords(6, { q: 'héros-test', page: 1, page_size: 20 }).words[0];
  assert.equal(afterManual.h_aspire, true);
  assert.equal(afterManual.field_sources.h_aspire, 'admin');
  assert.equal(manual.accepted_count, 1);
});

test('x-v6 重新导入不会覆盖已接受的 AI 字段', async () => {
  const admin = adminWith();
  const created = admin.createWord(6, {
    lemma: 'maison-test', pos_raw: 'n.', sense_zh: '房子（测试）',
  }, { adminId: 1, ip: '127.0.0.1' });
  const preview = await admin.previewEnrichment({ word_ids: [created.id] }, { adminId: 1, ip: '127.0.0.1' });
  const genderSuggestion = preview.suggestions.find((suggestion) => suggestion.word_id === created.id && suggestion.field === 'gender');
  assert.ok(genderSuggestion);
  const commit = await admin.commitEnrichment({
    batch_id: preview.batch_id,
    decisions: { [genderSuggestion.id]: 'accept' },
  }, { adminId: 1, ip: '127.0.0.1' });
  assert.ok(commit.accepted_count >= 1);
  const afterAI = admin.listLessonWords(6, { q: 'maison-test', page: 1, page_size: 20 }).words[0];
  assert.equal(afterAI.gender, 'm');
  assert.equal(afterAI.field_sources.gender, 'ai_accepted');

  const csv = `课次,课内序号,法语,词性,中文\n6,${afterAI.in_lesson_order},maison-test,n.,房子（再次导入）\n`;
  const importPreview = admin.previewImport({ csv, filename: 'reimport.csv', adminId: 1, ip: '127.0.0.1' });
  admin.commitImport({ previewId: importPreview.preview_id, adminId: 1, ip: '127.0.0.1' });
  const afterReimport = admin.listLessonWords(6, { q: 'maison-test', page: 1, page_size: 20 }).words[0];
  assert.equal(afterReimport.gender, 'm', 'AI 已接受字段不应被空 CSV 覆盖');
  assert.equal(afterReimport.field_sources.gender, 'ai_accepted');
  assert.equal(afterReimport.sense_zh, '房子（再次导入）');
});
