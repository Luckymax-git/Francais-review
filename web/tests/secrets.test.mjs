import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-secrets-'));
const dbPath = path.join(tmpDir, 'secrets.db');
const db = openDatabase(dbPath);
const env = { APP_SECRET: 'unit-test-master-secret' };

test('API Key 加密存储：可保存、读取、状态提示，删除', () => {
  const store = createSecretStore({ db, dataDir: tmpDir, env });
  assert.equal(store.status().has_key, false);
  assert.equal(store.getApiKey(), null);

  const key = 'sk-secret-1234567890';
  store.setApiKey(key);
  assert.equal(store.getApiKey(), key);
  const status = store.status();
  assert.equal(status.has_key, true);
  assert.equal(status.source, 'settings');
  assert.match(status.hint, /7890$/);

  const row = db.prepare("SELECT value FROM settings WHERE key = 'llm_api_key_enc'").get();
  const stored = JSON.parse(row.value);
  assert.ok(String(stored).startsWith('v1:'));
  assert.ok(!String(stored).includes(key), '数据库不得存明文');

  store.deleteApiKey();
  assert.equal(store.getApiKey(), null);
  assert.equal(store.status().has_key, false);
});

test('主密钥来自 APP_SECRET；不同密钥无法解密', () => {
  const storeA = createSecretStore({ db, dataDir: tmpDir, env: { APP_SECRET: 'secret-a' } });
  storeA.setApiKey('sk-secret-aaaaaaaa');
  const storeB = createSecretStore({ db, dataDir: tmpDir, env: { APP_SECRET: 'secret-b' } });
  assert.equal(storeB.getApiKey(), null, '错误主密钥应解密失败而不返回明文');
  storeA.deleteApiKey();
});

test('环境变量回退与优先级', () => {
  const envStore = createSecretStore({ db, dataDir: tmpDir, env: { APP_SECRET: 's', LLM_API_KEY: 'env-key-123456' } });
  assert.equal(envStore.status().has_key, true);
  assert.equal(envStore.status().source, 'env');
  envStore.setApiKey('settings-key-123456');
  assert.equal(envStore.status().source, 'settings');
  assert.equal(envStore.getApiKey(), 'settings-key-123456');
  envStore.deleteApiKey();
  assert.equal(envStore.getApiKey(), 'env-key-123456');
  assert.equal(envStore.status().source, 'env');
});

test('空 Key 与非法 Key 拒绝保存', () => {
  const store = createSecretStore({ db, dataDir: tmpDir, env });
  assert.throws(() => store.setApiKey(''), /empty_api_key/);
  assert.throws(() => store.setApiKey('short'), /invalid_api_key_length/);
  assert.throws(() => store.setApiKey('sk-valid\nkey-123456'), /invalid_api_key/);
});

test('GEMINI_API_KEY 环境变量也可作为密钥回退源', () => {
  const geminiStore = createSecretStore({ db, dataDir: tmpDir, env: { APP_SECRET: 's', GEMINI_API_KEY: 'AIza-env-gemini-fallback' } });
  assert.equal(geminiStore.status().has_key, true);
  assert.equal(geminiStore.status().source, 'env');
  assert.equal(geminiStore.getApiKey(), 'AIza-env-gemini-fallback');
});
