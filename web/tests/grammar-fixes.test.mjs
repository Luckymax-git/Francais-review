/**
 * 法语规则审计修复测试（问题清单 R-1 ~ R-19 的 P0/P1/低风险 P2 项）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { evaluateNounAnswer, nounAcceptedAnswers, elidesNoun } from '../server/nouns.mjs';
import {
  fieldStatusFor, optionalMissingFields, hardErrors, agreementFor,
} from '../server/wordmeta.mjs';
import { openDatabase, initializeContent, recomputeWordMeta } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, isDebug() { return false; }, isVerbose() { return false; } };

/** 返回固定补全结果的 LLM（真实模式 + stub fetch）。 */
function stubLLM(fieldsByWord) {
  return createLLM({
    db, logger: quietLogger,
    env: {
      LLM_API_KEY: 'test-key', LLM_BASE_URL: 'http://example.invalid/v1',
      LLM_MODEL: 'test-model', LLM_ENRICH_RETRY_DELAYS: '0,0,0',
    },
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ words: fieldsByWord }), finish_reason: 'stop' } }],
        usage: { total_tokens: 10 },
      }),
      text: async () => '',
    }),
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');

function noun(overrides = {}) {
  return {
    id: 'w-test', kind: 'word', pos_raw: 'n.m.', lemma: 'vélo', gender: 'm',
    feminine_form: null, plural_form: 'vélos', h_aspire: false,
    article_mode: 'def', answer_display: 'le vélo', accepted: ['le vélo'],
    ...overrides,
  };
}

/* ------------------------- R-1/R-9/R-10/R-14：字段建模 ------------------------- */

test('R-1：feminine_kind=none 结案，不再进入可选完善', () => {
  const jour = noun({ lemma: 'jour', answer_display: 'le jour', plural_form: 'jours' });
  assert.ok(optionalMissingFields(jour).includes('feminine_form'));
  const closed = { ...jour, feminine_kind: 'none' };
  assert.equal(fieldStatusFor(closed).feminine_form, 'not_applicable');
  assert.ok(!optionalMissingFields(closed).includes('feminine_form'));
});

test('R-9：形容词 gender 默认不适用', () => {
  const premier = { kind: 'word', pos_raw: 'adj.', lemma: 'premier', feminine_form: 'première', answer_display: 'premier, première' };
  const status = fieldStatusFor(premier);
  assert.equal(status.gender, 'not_applicable');
  assert.ok(!optionalMissingFields(premier).includes('gender'));
});

test('R-10：agreement 三分类决定阴性是否需要补全', () => {
  const difficile = { kind: 'word', pos_raw: 'adj.', lemma: 'difficile', feminine_form: null, agreement: 'number_only' };
  assert.equal(fieldStatusFor(difficile).feminine_form, 'not_applicable');
  assert.ok(!optionalMissingFields(difficile).includes('feminine_form'));
  const superInv = { kind: 'word', pos_raw: 'adj.inv.', lemma: 'super', invariable: 1 };
  assert.equal(agreementFor(superInv), 'invariable');
  assert.equal(fieldStatusFor(superInv).plural_form, 'not_applicable');
  const premier = { kind: 'word', pos_raw: 'adj.', lemma: 'premier', feminine_form: 'première' };
  assert.equal(agreementFor(premier), 'gender_number');
});

test('R-14：plural_kind=none 时复数不要求补全', () => {
  const badminton = noun({ lemma: 'badminton', answer_display: 'le badminton', plural_form: null, plural_kind: 'none' });
  assert.equal(fieldStatusFor(badminton).plural_form, 'not_applicable');
  assert.ok(!optionalMissingFields(badminton).includes('plural_form'));
});

test('R-11：hardErrors 性别-答案冲突检查对称', () => {
  const bad = noun({ gender: 'm', answer_display: 'la table' });
  assert.ok(hardErrors(bad).includes('gender_conflicts_with_answer'));
  const good = noun({ answer_display: 'le vélo' });
  assert.ok(!hardErrors(good).includes('gender_conflicts_with_answer'));
});

/* ----------------------------- R-5：部分/缩合冠词 ----------------------------- */

test('R-5：du temps / de la musique / au cinéma / de l\'eau 判对', () => {
  const temps = noun({ lemma: 'temps', answer_display: 'le temps', plural_form: 'temps' });
  const musique = noun({ lemma: 'musique', pos_raw: 'n.f.', gender: 'f', answer_display: 'la musique' });
  const cinema = noun({ lemma: 'cinéma', answer_display: 'le cinéma', plural_form: 'cinémas' });
  const eau = noun({ lemma: 'eau', pos_raw: 'n.f.', gender: 'f', answer_display: "l'eau" });
  for (const [entry, raw] of [
    [temps, 'du temps'], [musique, 'de la musique'], [cinema, 'au cinéma'], [eau, "de l'eau"],
  ]) {
    const result = evaluateNounAnswer(entry, raw);
    assert.equal(result.correct, true, `${raw} 应判对`);
  }
});

test('R-5：部分冠词性数不匹配仍判错', () => {
  const cinema = noun({ lemma: 'cinéma', answer_display: 'le cinéma', plural_form: 'cinémas' });
  const result = evaluateNounAnswer(cinema, 'de la cinéma');
  assert.equal(result.correct, false);
});

/* --------------------- R-2/R-4/R-7/R-8：接受集合与门禁 --------------------- */

test('R-2：épicène 词条 une peintre 判对，不再输出“是阳性”', () => {
  const peintre = noun({
    lemma: 'peintre', gender: 'epicene', article_mode: 'epicene',
    answer_display: 'un/une peintre', plural_form: 'peintres',
  });
  assert.equal(evaluateNounAnswer(peintre, 'une peintre').correct, true);
  assert.equal(evaluateNounAnswer(peintre, 'un peintre').correct, true);
  const wrong = evaluateNounAnswer(peintre, 'des peintres');
  if (!wrong.correct) assert.ok(!wrong.message.includes('阳性'));
});

test('R-4：h muet 成对词条阴性也有省音形式 l\'habitante', () => {
  const habitant = noun({
    lemma: 'habitant', feminine_form: 'habitante', article_mode: 'pair',
    h_aspire: false, h_aspire_state: 'false', answer_display: 'un habitant, une habitante',
  });
  const accepted = nounAcceptedAnswers(habitant);
  assert.ok(accepted.includes("l'habitant"));
  assert.ok(accepted.includes("l'habitante"));
});

test('R-7：数词前定冠词不省音（le huit / le onze）', () => {
  assert.equal(elidesNoun('huit'), false);
  assert.equal(elidesNoun('onze'), false);
  assert.equal(elidesNoun('hôtel'), true);
});

test('R-8：épicène h 开头且状态未知时不加 l\'X', () => {
  const hypocrite = noun({
    lemma: 'hypocrite', pos_raw: 'n.', gender: 'epicene', article_mode: 'epicene',
    h_aspire: 0, h_aspire_state: 'unknown', answer_display: 'un/une hypocrite',
  });
  const accepted = nounAcceptedAnswers(hypocrite);
  assert.ok(!accepted.includes("l'hypocrite"), '未知 h 状态不得擅自加省音形式');
  assert.ok(accepted.includes('le hypocrite'));
});

/* --------------------------- R-6：省音反馈对齐 --------------------------- */

test('R-6：h muet 反馈不再宣称 l\' 不合法', () => {
  const heure = noun({
    lemma: 'heure', pos_raw: 'n.f.', gender: 'f', article_mode: 'indef',
    h_aspire: false, h_aspire_state: 'false', answer_display: 'une heure',
  });
  assert.ok(evaluateNounAnswer(heure, 'la heure').message.includes('l’heure'));
});

/* ------------------------- 迁移 v13：数据层修复验证 ------------------------- */

let tmpDir;
let db;

test('迁移 v13 数据修复：peintre/复数/无阴性结案', async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fr-grammar-'));
  db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);

  const get = (lemma) => db.prepare('SELECT * FROM word_senses WHERE lemma = ? AND deleted_at IS NULL').get(lemma);

  const peintre = get('peintre');
  assert.equal(peintre.gender, 'epicene');
  assert.equal(evaluateNounAnswer(peintre, 'une peintre').correct, true);

  const chat = get('chat');
  assert.equal(chat.feminine_form, 'chatte');

  const petiteFille = get('petite-fille');
  assert.equal(petiteFille.plural_form, 'petites-filles');

  const super_ = get('super');
  assert.equal(super_.plural_kind, 'none');
  assert.ok(!optionalMissingFields(super_).includes('plural_form'));

  const badminton = get('badminton');
  assert.equal(badminton.plural_kind, 'none');
  assert.ok(!optionalMissingFields(badminton).includes('plural_form'));

  const jour = get('jour');
  assert.equal(jour.feminine_kind, 'none');
  assert.ok(!optionalMissingFields(jour).includes('feminine_form'));

  const premier = get('premier');
  assert.equal(premier.agreement, 'gender_number');
  assert.equal(premier.gender, 'none');
  assert.ok(!optionalMissingFields(premier).includes('gender'));

  const difficile = get('difficile');
  if (difficile) {
    assert.equal(difficile.agreement, 'number_only');
    assert.ok(!optionalMissingFields(difficile).includes('feminine_form'));
  }
});

/* ------------------- R-1/R-3：AI 补全“无阴性”与形状门禁 ------------------- */

test('R-1：AI 回答 none → 改写为 feminine_kind=none 并可自动接受', async () => {
  const content = createContent(dataDir);
  hydrateContentFromDb(content, db);
  const admin0 = createAdminService({
    db, content,
    services: { ensureLessonUnlocks() {}, llmInfo() { return { available: true }; } },
    logger: quietLogger, llm: createLLM({ db, logger: quietLogger, env: { LLM_MOCK: '1' } }),
  });
  const created = admin0.createWord(6, { lemma: 'jour-fix', pos_raw: 'n.m.', gender: 'm', sense_zh: '测试日' }, { adminId: 1, ip: 'x' });
  const llm = stubLLM([{
    word_id: created.id,
    fields: { feminine_form: { value: 'none', confidence: 0.9, reason: 'jour 没有阴性对应词', status: 'suggested' } },
  }]);
  const admin = createAdminService({
    db, content,
    services: { ensureLessonUnlocks() {}, llmInfo() { return { available: true }; } },
    logger: quietLogger, llm,
  });
  const preview = await admin.previewEnrichment({ word_ids: [created.id] }, { adminId: 1, ip: 'x' });
  assert.equal(preview.available, true);
  const suggestion = preview.suggestions.find((item) => item.word_id === created.id && item.field === 'feminine_kind');
  assert.ok(suggestion, '应生成 feminine_kind 建议');
  assert.equal(suggestion.suggested_value, 'none');
  const commit = await admin.commitEnrichment({ batch_id: preview.batch_id, auto: true }, { adminId: 1, ip: 'x' });
  assert.equal(commit.accepted_count, 1);
  const after = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(created.id);
  assert.equal(after.feminine_kind, 'none');
  assert.ok(!optionalMissingFields(after).includes('feminine_form'));
});

test('R-3：AI 补阴性改变答案形状（single→pair）时禁止自动接受，人工可接受', async () => {
  const content = createContent(dataDir);
  const admin0 = createAdminService({
    db, content,
    services: { ensureLessonUnlocks() {}, llmInfo() { return { available: true }; } },
    logger: quietLogger, llm: createLLM({ db, logger: quietLogger, env: { LLM_MOCK: '1' } }),
  });
  const created = admin0.createWord(6, { lemma: 'chat-fix', pos_raw: 'n.m.', gender: 'm', sense_zh: '测试猫' }, { adminId: 1, ip: 'x' });
  assert.ok(!String(created.answer_display).includes(','), '初始答案应为单形式');
  const llm = stubLLM([{
    word_id: created.id,
    fields: { feminine_form: { value: 'chat-fixe', confidence: 0.9, reason: '成对词', status: 'suggested' } },
  }]);
  const admin = createAdminService({
    db, content,
    services: { ensureLessonUnlocks() {}, llmInfo() { return { available: true }; } },
    logger: quietLogger, llm,
  });
  const preview = await admin.previewEnrichment({ word_ids: [created.id] }, { adminId: 1, ip: 'x' });
  const suggestion = preview.suggestions.find((item) => item.word_id === created.id && item.field === 'feminine_form');
  assert.ok(suggestion, '应生成 feminine_form 建议');
  const auto = await admin.commitEnrichment({ batch_id: preview.batch_id, auto: true }, { adminId: 1, ip: 'x' });
  assert.ok(auto.skipped.some((item) => item.reason === 'feminine_shape_change_requires_manual_accept'));
  let after = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(created.id);
  assert.equal(after.feminine_form, null);
  const manual = await admin.commitEnrichment({
    batch_id: preview.batch_id,
    decisions: { [suggestion.id]: 'accept' },
  }, { adminId: 1, ip: 'x' });
  assert.equal(manual.accepted_count, 1);
  after = db.prepare('SELECT * FROM word_senses WHERE id = ?').get(created.id);
  assert.equal(after.feminine_form, 'chat-fixe');
  assert.match(after.answer_display, /chat-fix, une chat-fixe/);
});

test.after(async () => {
  try { db?.close(); } catch { /* ignore */ }
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});
