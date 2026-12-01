import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLruCache, safeJson, safeJsonArray, safeJsonObject, sameMultiset, shuffle, splitCommaParts,
} from '../server/utils.mjs';
import {
  POS_SCHEMA, classifyPos, genderCapabilityFromSchema, posFamilyOf, posSqlPrefix,
} from '../server/pos-schema.mjs';
import { nounAcceptedAnswers, variantCacheStats } from '../server/nouns.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { openDatabase, initializeContent, initializeXV1, ensureWordOrder } from '../server/db.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { checkHostSafety, checkNodeVersion, verifyRuntime } from '../server/runtime-check.mjs';
import {
  CURRENT_SCHEMA_VERSION, createBackup, unwrapMasterKey, verifyBackup, wrapMasterKey,
} from '../scripts/backup-restore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(WEB_ROOT, 'data');

test('utils：安全 JSON 解析、多重集比较、确定性洗牌与固定容量 LRU 淘汰', () => {
  assert.deepEqual(safeJsonArray('[1,2]'), [1, 2]);
  assert.deepEqual(safeJsonArray('bad'), []);
  assert.deepEqual(safeJsonArray({ not: 'array' }), []);
  assert.deepEqual(safeJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(safeJsonObject('[1,2]'), {});
  assert.equal(safeJson('invalid', 'fallback'), 'fallback');

  assert.deepEqual(splitCommaParts(' un ami , une amie , '), ['un ami', 'une amie']);
  assert.equal(sameMultiset(['a', 'b'], ['b', 'a']), true);
  assert.equal(sameMultiset(['a', 'a'], ['a', 'b']), false);

  const items = [1, 2, 3, 4];
  const out = shuffle(items, () => 0);
  assert.deepEqual(items, [1, 2, 3, 4], 'shuffle 不得修改原数组');
  assert.equal(out.length, 4);

  const lru = createLruCache(16);
  for (let i = 0; i < 16; i += 1) lru.set(`k${i}`, i);
  assert.equal(lru.get('k0'), 0); // 提升 k0 为最近使用
  lru.set('k16', 16); // 应淘汰 k1 而非 k0
  assert.equal(lru.get('k0'), 0);
  assert.equal(lru.get('k1'), undefined);
  assert.equal(lru.size, 16);
});

test('P10 POS_SCHEMA：声明式词性表覆盖分类、性别适用性与 SQL 前缀', () => {
  assert.ok(Object.isFrozen(POS_SCHEMA));
  const cases = [
    ['n.m.', 'noun', 'm', false, true, 'n.'],
    ['n.f.pl.', 'noun', 'f', true, true, 'n.'],
    ['adj.', 'adj', null, false, false, 'adj.'],
    ['adj.inv.', 'adj', null, false, false, 'adj.'],
    ['adj.poss.', 'adj', null, false, false, 'adj.'],
    ['v.pr.', 'verb', null, false, false, 'v.'],
    ['adv.', 'adv', null, false, false, 'adv.'],
    ['prép.', 'prep', null, false, false, 'prép.'],
    ['pron.pers.', 'pron', null, false, false, 'pron.'],
    ['art.déf.', 'art', null, false, false, 'art.'],
  ];
  for (const [raw, family, gender, pluralOnly, lexicalGender, sqlPrefix] of cases) {
    const info = classifyPos(raw);
    assert.equal(info.family, family, `${raw} family`);
    assert.equal(info.gender, gender, `${raw} gender`);
    assert.equal(info.pluralOnly, pluralOnly, `${raw} pluralOnly`);
    assert.equal(posFamilyOf({ kind: 'word', pos_raw: raw }), family);
    const cap = genderCapabilityFromSchema({ kind: 'word', pos_raw: raw });
    assert.equal(cap.applicable, lexicalGender, `${raw} genderApplicable`);
    assert.equal(posSqlPrefix(family), sqlPrefix);
  }
});

test('P9 名词派生变体：LRU 命中且改源字段立即生效，消除陈旧列漂移', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-ref-p9-'));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  try {
    const content = createContent(DATA_DIR);
    // 此前因 JSON 缓存漂移产生警告的词条现在在加载期即与运行期完全一致
    for (const id of ['w2-11', 'w2-26', 'w4-4', 'w4-24', 'w6-14', 'w6-48']) {
      const w = content.wordById.get(id);
      assert.deepEqual(w.accepted_article_variants, nounAcceptedAnswers(w), `${id} 派生变体一致`);
    }
    assert.ok(variantCacheStats().size > 0);

    initializeContent(db, content);
    hydrateContentFromDb(content, db);
    // 数据库中把 accepted_article_variants 置 NULL 并修改源字段 gender 后，hydrate 仍能现算最新变体
    db.prepare("UPDATE word_senses SET gender = 'f', answer_display = 'une table-test', accepted_article_variants = NULL WHERE id = 'w5-15'").run();
    hydrateContentFromDb(content, db);
    const updated = content.wordById.get('w5-15');
    assert.ok(updated.accepted_article_variants.includes('la vélo'));
    assert.ok(updated.accepted_article_variants.includes('une vélo'));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P13 迁移 v15 索引、管理端 stats N+1 消除与 SSE 快照共享/失效', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-ref-p13-'));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(DATA_DIR);
  initializeContent(db, content);
  ensureWordOrder(db);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);
  const logger = { debug() {}, info() {}, warn() {}, error() {}, isDebug: () => false, isVerbose: () => false };
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ content, db, logger, llm });
  const admin = createAdminService({ db, content, services, logger, llm });
  try {
    const ver = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v;
    assert.equal(ver, CURRENT_SCHEMA_VERSION);

    const seenPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT i.id FROM activity_items i
      LEFT JOIN activity_seen s ON s.user_id = 'local' AND s.item_hash = i.hash
      WHERE i.activity_id = 'prepositions' AND s.item_hash IS NULL
    `).all().map((r) => r.detail).join(' ');
    assert.match(seenPlan, /idx_activity_seen|sqlite_autoindex_activity_seen/);

    const wordPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id FROM word_senses WHERE lesson_id = 5 AND deleted_at IS NULL
    `).all().map((r) => r.detail).join(' ');
    assert.match(wordPlan, /idx_word_lesson_live|idx_word_lesson_order/);

    // 连续两次 statsSnapshot 共享同一快照（computes 只增 1）
    admin.invalidateStats();
    const before = admin.statsCacheInfo().computes;
    const s1 = admin.statsSnapshot({ ttlMs: 5000 });
    const s2 = admin.statsSnapshot({ ttlMs: 5000 });
    assert.equal(s1, s2);
    assert.equal(admin.statsCacheInfo().computes, before + 1);
    assert.equal(s1.lessons.length, content.lessons.length);

    // 管理端写操作经 audit 自动使快照失效
    admin.updateLesson(1, { theme: 'Bonjour ! 问候更新' }, { adminId: 1, ip: '127.0.0.1' });
    assert.equal(admin.statsCacheInfo().cached, false);
    const s3 = admin.statsSnapshot({ ttlMs: 5000 });
    assert.equal(s3.lessons.find((l) => l.id === 1).theme, 'Bonjour ! 问候更新');
  } finally {
    services.getActivities('prepositions').dispose();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P14 runtime-check 守卫与旧 scrypt 参数透明升级', () => {
  assert.equal(checkNodeVersion('22.5.0').ok, true);
  assert.equal(checkNodeVersion('22.17.1').ok, true);
  assert.equal(checkNodeVersion('20.11.0').ok, false);
  assert.equal(checkNodeVersion('22.4.9').ok, false);

  assert.equal(checkHostSafety('127.0.0.1', {}).ok, true);
  assert.equal(checkHostSafety('0.0.0.0', {}).ok, false);
  assert.equal(checkHostSafety('0.0.0.0', { ALLOW_LAN: '1' }).ok, true);
  assert.equal(verifyRuntime({ host: '0.0.0.0', env: {}, nodeVersion: '22.17.0' }).reason, 'lan_blocked');

  // 旧 N=131072 或 N=16384 哈希登录后透明升级为 N=32768
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-ref-p14-'));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(DATA_DIR);
  initializeContent(db, content);
  const logger = { debug() {}, info() {}, warn() {}, error() {}, isDebug: () => false, isVerbose: () => false };
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ content, db, logger, llm });
  const admin = createAdminService({ db, content, services, logger, llm });
  try {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync('LegacyPass123', salt, 64, { N: 16384, r: 8, p: 1 });
    const legacyEncoded = `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
    db.prepare(`
      INSERT INTO admin_users (username, password_hash, password_salt, role, created_at)
      VALUES ('admin', ?, '', 'admin', datetime('now'))
    `).run(legacyEncoded);

    const logged = admin.login({ username: 'admin', password: 'LegacyPass123', ip: '127.0.0.1' });
    assert.equal(logged.username, 'admin');
    const upgraded = db.prepare("SELECT password_hash FROM admin_users WHERE username = 'admin'").get().password_hash;
    assert.match(upgraded, /^scrypt\$32768\$8\$1\$/);
  } finally {
    services.getActivities('prepositions').dispose();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P15 备份密钥隔离：默认不打包 .master.key、支持口令包裹与 schema 版本校验', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-ref-p15-'));
  const fakeProject = path.join(rootDir, 'proj');
  const fakeWeb = path.join(fakeProject, 'web');
  const fakeData = path.join(fakeWeb, 'data');
  const fakeBackups = path.join(rootDir, 'backups');
  fs.mkdirSync(fakeData, { recursive: true });
  fs.writeFileSync(path.join(fakeProject, 'README.md'), '# test\n');
  fs.writeFileSync(path.join(fakeData, '.master.key'), 'SUPER_SECRET_MASTER_KEY_32BYTES_B64');
  const db = openDatabase(path.join(fakeData, 'app.db'));
  db.close();

  try {
    // 1. 默认不打包 .master.key
    const b1 = createBackup({
      label: 'default', projectRoot: fakeProject, webRoot: fakeWeb, backupRoot: fakeBackups,
    });
    assert.equal(b1.manifest.key_mode, 'excluded');
    assert.equal(b1.manifest.schema_version, CURRENT_SCHEMA_VERSION);
    assert.equal(fs.existsSync(path.join(b1.target, 'files/web/data/.master.key')), false);
    assert.equal(verifyBackup(b1.target).ok, true);
    // 若当前代码最高 schema 低于备份 schema，校验必须拦截
    const tooNew = verifyBackup(b1.target, { maxSchemaVersion: CURRENT_SCHEMA_VERSION - 1 });
    assert.equal(tooNew.ok, false);
    assert.ok(tooNew.problems.some((p) => p.startsWith('schema_too_new:')));

    // 2. 口令加密包裹与解包
    const wrapped = wrapMasterKey('RAW_MASTER_KEY_VALUE', 'Passphrase!23');
    assert.equal(unwrapMasterKey(wrapped, 'Passphrase!23'), 'RAW_MASTER_KEY_VALUE');
    assert.throws(() => unwrapMasterKey(wrapped, 'WrongPass!'), /wrong_passphrase_or_corrupted/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
