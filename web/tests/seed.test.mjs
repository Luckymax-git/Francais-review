import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { openDatabase, initializeContent, seedState } from '../server/db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-seed-'));
const dbPath = path.join(tmpDir, 'seed.db');
const content = createContent(dataDir);

test('x-v3：首次启动播种，之后 SQL 为唯一权威，不被 words.json 覆盖', () => {
  const db = openDatabase(dbPath);
  const first = initializeContent(db, content);
  assert.equal(first.applied, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM word_senses').get().n, 282);
  const state = seedState(db);
  assert.equal(state.seed_version, 'x-v7.3');
  assert.equal(db.prepare("SELECT verb_group FROM verbs WHERE id = 'aller'").get().verb_group, '3');
  assert.equal(db.prepare("SELECT is_common FROM verbs WHERE id = 'aller'").get().is_common, 1);
  assert.ok(state.seed_hash.length >= 32);

  // x-v5：名词接受集合与主有语境入库。
  const velo = db.prepare("SELECT accepted_article_variants FROM word_senses WHERE id = 'w5-15'").get();
  assert.deepEqual(JSON.parse(velo.accepted_article_variants), ['le vélo', 'un vélo']);
  const mon = db.prepare("SELECT possessive_form, possessive_person, possessor_number, possessed_gender, possessed_number, review_status FROM word_senses WHERE id = 'w2-22'").get();
  assert.equal(mon.possessive_form, 'mon');
  assert.equal(mon.possessive_person, '1');
  assert.equal(mon.possessor_number, 'sg');
  assert.equal(mon.possessed_gender, 'm');
  assert.equal(mon.possessed_number, 'sg');
  assert.equal(mon.review_status, 'ready');

  db.prepare("UPDATE word_senses SET lemma = 'custom_lemma', content_origin = 'manual' WHERE id = 'w3-1'").run();
  const second = initializeContent(db, content);
  assert.equal(second.applied, false);
  const row = db.prepare("SELECT lemma, content_origin FROM word_senses WHERE id = 'w3-1'").get();
  assert.equal(row.lemma, 'custom_lemma');
  assert.equal(row.content_origin, 'manual');

  // 模拟旧库：有内容但缺 seed_state，不自动回灌。
  db.prepare("DELETE FROM seed_state WHERE id = 'words_json'").run();
  const third = initializeContent(db, content);
  assert.equal(third.applied, false);
  assert.equal(third.reason, 'legacy_preseeded');
  assert.equal(db.prepare("SELECT lemma FROM word_senses WHERE id = 'w3-1'").get().lemma, 'custom_lemma');
  assert.equal(seedState(db).seed_version, 'legacy_preseeded');
  db.close();
});

test('x-v3：hydrate 使用 SQL 行，管理员低课次修订会进入 content', () => {
  const db = openDatabase(path.join(tmpDir, 'seed2.db'));
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  db.prepare("UPDATE word_senses SET lemma = 'seed_changed', answer_display = 'le seed_changed' WHERE id = 'w3-1'").run();
  hydrateContentFromDb(content, db);
  assert.equal(content.wordById.get('w3-1').lemma, 'seed_changed');
  assert.equal(content.wordByLemma.get('seed_changed')?.id, 'w3-1');
  db.close();
});
