import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent, exportAll, importAll } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { nounAcceptedAnswers, evaluateNounAnswer } from '../server/nouns.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-audit-'));
const db = openDatabase(path.join(tmpDir, 'audit.db'));
const content = createContent(path.resolve(__dirname, '..', 'data'));
initializeContent(db, content);
hydrateContentFromDb(content, db);
const logger = { debug() {}, info() {}, warn() {}, error() {}, isDebug() { return false; }, isVerbose() { return false; } };
const llm = createLLM({ db, logger, env: { LLM_MOCK: '1', LLM_ENRICH_RETRY_DELAYS: '0,0,0' } });
const services = { ensureLessonUnlocks() {}, llmInfo() { return { available: true }; } };
const admin = createAdminService({ db, content, services, logger, llm });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('审计 P0：阴性名词不能生成 un X, une Y；同形/不同词根被拒绝', () => {
  assert.throws(() => admin.createWord(6, {
    lemma: 'vie-audit', pos_raw: 'n.f.', gender: 'f', sense_zh: '生活', feminine_form: 'vie-audit',
  }, { adminId: 1, ip: 'x' }), /feminine_not_applicable_for_noun_gender|feminine_same_requires_epicene/);

  const vie = admin.createWord(6, { lemma: 'vie-audit', pos_raw: 'n.f.', gender: 'f', sense_zh: '生活' }, { adminId: 1, ip: 'x' });
  assert.match(vie.answer_display, /^(la|une) vie-audit$/);
  assert.ok(nounAcceptedAnswers(vie).some((value) => value === 'la vie-audit'));
  assert.ok(nounAcceptedAnswers(vie).some((value) => value === 'une vie-audit'));
  assert.ok(!nounAcceptedAnswers(vie).some((value) => value.startsWith('un vie-audit')));

  assert.throws(() => admin.createWord(6, {
    lemma: 'père-audit', pos_raw: 'n.m.', gender: 'm', sense_zh: '父亲', feminine_form: 'mère-audit',
  }, { adminId: 1, ip: 'x' }), /feminine_stem_mismatch/);

  assert.throws(() => admin.createWord(6, {
    lemma: 'héros-audit', pos_raw: 'n.m.', gender: 'm', sense_zh: '英雄', feminine_form: 'héros-audit',
  }, { adminId: 1, ip: 'x' }), /feminine_same_requires_epicene/);
});

test('审计 P0：性别翻转会拒绝，不产生 le table', () => {
  const table = admin.createWord(6, {
    lemma: 'table-audit', pos_raw: 'n.f.', gender: 'f', sense_zh: '桌子',
  }, { adminId: 1, ip: 'x' });
  assert.match(table.answer_display, /^(la|une) table-audit$/);
  assert.throws(() => admin.updateWord(table.id, { gender: 'm' }, { adminId: 1, ip: 'x' }), /gender_change_requires_confirmation|gender_conflicts_with_answer/);
  const after = admin.listLessonWords(6, { q: 'table-audit', page: 1, page_size: 10 }).words[0];
  assert.equal(after.gender, 'f');
  assert.notEqual(after.answer_display, 'le table-audit');
});

test('审计 P0：同形形容词合法，但不再自动推断 invariable；h aspiré 三态影响判分', () => {
  const rouge = admin.createWord(6, {
    lemma: 'rouge-audit', pos_raw: 'adj.', sense_zh: '红的', feminine_form: 'rouge-audit',
  }, { adminId: 1, ip: 'x' });
  assert.equal(rouge.invariable, true);
  assert.equal(rouge.answer_display, 'rouge-audit');
  assert.ok(!rouge.answer_display.includes('rouge-audit, rouge-audit'));

  const habitant = admin.createWord(6, {
    lemma: 'habitant-audit', pos_raw: 'n.m.', gender: 'm', sense_zh: '居民', h_aspire_state: 'false',
  }, { adminId: 1, ip: 'x' });
  assert.equal(habitant.h_aspire_state, 'false');
  assert.ok(nounAcceptedAnswers(habitant).includes("l'habitant-audit"));
  assert.equal(evaluateNounAnswer(habitant, "l'habitant-audit").correct, true);

  const heros = admin.createWord(6, {
    lemma: 'héros-audit', pos_raw: 'n.m.', gender: 'm', sense_zh: '英雄', h_aspire_state: 'true',
  }, { adminId: 1, ip: 'x' });
  assert.equal(heros.h_aspire_state, 'true');
  assert.equal(evaluateNounAnswer(heros, "l'héros-audit").correct, false);
  assert.equal(evaluateNounAnswer(heros, 'le héros-audit').correct, true);
});

test('审计 P0：CSV 注释/音标/逗号/pron/专有名词解析', () => {
  const rows = [
    '课次,课内序号,法语,词性,中文',
    '20,1,"monsieur (pl. messieurs)",n.m.,先生',
    '20,2,ciao [tʃao],interj.,你好',
    '20,3,je,pron.pers.,我',
    '20,4,la,art.déf.,定冠词',
    '20,5,"Bonjour, comment allez-vous ?",,你好吗',
    '20,6,"être situé, e",,位于',
    '20,7,Maxime,n.m.,马克西姆（人名）',
    '20,8,"nouveau, nouvelle",adj.,新的',
    '20,9,vie,n.f.,生活',
  ];
  const csv = rows.join(String.fromCharCode(10));
  const preview = admin.previewImport({ csv, filename: 'audit.csv' });
  assert.equal(preview.can_commit, true);
  const byLemma = Object.fromEntries(preview.first20.map((row) => [row.lemma, row]));
  assert.equal(byLemma.monsieur.lemma, 'monsieur');
  assert.equal(byLemma.ciao.lemma, 'ciao');
  assert.equal(byLemma.je.entry_type, 'word');
  assert.equal(byLemma.la.entry_type, 'word');
  assert.equal(byLemma['Bonjour, comment allez-vous ?'].entry_type, 'sentence');
  assert.equal(byLemma['être situé'].entry_type, 'phrase');
  assert.equal(byLemma.Maxime.entry_type, 'proper_noun');
  assert.equal(byLemma.Maxime.answer_display, 'Maxime');
  assert.equal(byLemma.nouveau.answer_display, 'nouveau, nouvelle');
  assert.ok(!byLemma.vie.missing_fields.includes('gender'));
});

test('审计 P0：第4课种子序号保留，重新导入 mes goûts 不覆盖 italien', () => {
  const rows = db.prepare('SELECT id, lemma, in_lesson_order FROM word_senses WHERE lesson_id = 4 ORDER BY in_lesson_order').all();
  const mes = rows.find((row) => row.lemma === 'mes goûts');
  assert.equal(mes.in_lesson_order, 10);
  assert.equal(rows.filter((row) => row.lemma === 'italien').length, 2);
  const csv = '课次,课内序号,法语,词性,中文\n4,10,mes goûts,,我的兴趣爱好\n';
  const preview = admin.previewImport({ csv, filename: 'lesson4.csv' });
  assert.equal(preview.can_commit, true);
  assert.equal(preview.updated, 1);
  const commit = admin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: 'x' });
  assert.equal(commit.updated, 1);
  const italien = db.prepare("SELECT COUNT(*) AS n FROM word_senses WHERE lesson_id = 4 AND lemma = 'italien'").get().n;
  assert.equal(italien, 2);
});

test('审计 P0：无 LLM 的导入仍可跳过 AI 启用', async () => {
  const noLlmAdmin = createAdminService({
    db, content, services: { ensureLessonUnlocks() {}, llmInfo() { return { available: false }; } }, logger, llm: null,
  });
  const csv = '课次,课内序号,法语,词性,中文\n21,1,tableau,n.m.,画\n';
  const preview = noLlmAdmin.previewImport({ csv, filename: 'no-llm.csv' });
  const commit = noLlmAdmin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: 'x' });
  let data = noLlmAdmin.getImportBatch(commit.batch_id);
  for (let i = 0; i < 50 && ['parsed', 'enriching'].includes(data.batch.enrichment_state); i += 1) {
    await sleep(50);
    data = noLlmAdmin.getImportBatch(commit.batch_id);
  }
  assert.equal(data.batch.enrichment_state, 'failed');
  assert.equal(data.can_activate, true);
  const activated = noLlmAdmin.activateImport(commit.batch_id, { unlock: true, adminId: 1, ip: 'x' });
  assert.equal(activated.skipped_ai, true);
  hydrateContentFromDb(content, db);
  assert.equal(content.words.filter((word) => word.lesson_id === 21).length, 1);
});

test('审计 P0：导入全库备份保留当前 LLM Key', () => {
  db.prepare("INSERT INTO settings (key, value) VALUES ('llm_api_key_enc', 'SECRET') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  const backup = exportAll(db);
  importAll(db, backup);
  const key = db.prepare("SELECT value FROM settings WHERE key = 'llm_api_key_enc'").get();
  assert.equal(key?.value, 'SECRET');
});


test('审计 C-07/C-08：CSV 非空也不覆盖管理员字段，变更词条先回草稿', () => {
  const word = admin.createWord(6, {
    lemma: 'protect-audit', pos_raw: 'n.f.', gender: 'f', sense_zh: '保护测试',
  }, { adminId: 1, ip: 'x' });
  const rows = [
    '课次,课内序号,法语,词性,中文',
    `6,${word.in_lesson_order},protect-audit,n.m.,保护测试2`,
  ];
  const preview = admin.previewImport({ csv: rows.join(String.fromCharCode(10)), filename: 'protect.csv' });
  assert.equal(preview.can_commit, true);
  const commit = admin.commitImport({ previewId: preview.preview_id, adminId: 1, ip: 'x' });
  const after = db.prepare('SELECT gender, field_sources, draft FROM word_senses WHERE id = ?').get(word.id);
  assert.equal(after.gender, 'f');
  assert.match(after.field_sources, /"gender":"admin"/);
  assert.equal(after.draft, 1);
  assert.equal(commit.updated, 1);
});


test('审计 P1：新增动词组号保持整数/文本 3，不写 3.0', async () => {
  const result = await admin.createSupplementaryVerb({
    lemma: 'comprendre', verb_group: 3, sense_zh: '理解', auto_conjugate: true,
  }, { adminId: 1, ip: 'x' });
  assert.equal(result.ok, true);
  const row = db.prepare('SELECT verb_group, typeof(verb_group) AS t FROM verbs WHERE id = ?').get(result.verb.id);
  assert.equal(row.verb_group, '3');
  assert.equal(row.t, 'text');
  const adminVerb = admin.listAdminVerbs().find((verb) => verb.id === result.verb.id);
  assert.equal(adminVerb.verb_group, 3);
  const forms = admin.listVerbForms(result.verb.id);
  assert.equal(forms.verb.verb_group, 3);
  assert.equal(forms.forms.length, 6);
});


test('补充动词支持删除：变位行/词条移出学习范围', async () => {
  const result = await admin.createSupplementaryVerb({
    lemma: 'supprimer-audit', verb_group: 1, sense_zh: '删除测试', auto_conjugate: true,
  }, { adminId: 1, ip: 'x' });
  assert.equal(result.ok, true);
  const deleted = admin.deleteSupplementaryVerb(result.verb.id, { adminId: 1, ip: 'x' });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted_word, true);
  assert.equal(db.prepare('SELECT id FROM verbs WHERE id = ?').get(result.verb.id), undefined);
  const word = db.prepare('SELECT deleted_at FROM word_senses WHERE id = ?').get(result.word.id);
  assert.ok(word.deleted_at);
  assert.equal(content.words.some((entry) => entry.id === result.word.id), false);
  assert.equal(admin.listAdminVerbs().some((verb) => verb.id === result.verb.id), false);
});


test('缺少变位的已有动词可自动/手动补全', async () => {
  const word = admin.createWord(6, {
    lemma: 'verbe-manquant', pos_raw: 'v.', sense_zh: '缺少变位测试', entry_type: 'word',
  }, { adminId: 1, ip: 'x' });
  const verb = db.prepare('SELECT id, conjugation_status FROM verbs WHERE lemma = ?').get('verbe-manquant');
  assert.ok(verb);
  assert.equal(verb.conjugation_status, 'missing');
  const result = await admin.completeMissingConjugations({ adminId: 1, ip: 'x', limit: 50 });
  assert.equal(result.ok, true);
  assert.ok(result.completed.some((item) => item.id === verb.id));
  const forms = db.prepare("SELECT COUNT(*) n FROM verb_forms WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'").get(verb.id).n;
  assert.equal(forms, 6);
  assert.equal(admin.listAdminVerbs().find((item) => item.id === verb.id).forms_count, 6);
});
