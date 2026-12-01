/**
 * API Key 服务端加密存储（x-v1 第 5.1 / 7.6 节）。
 * - AES-256-GCM；
 * - 主密钥来自 APP_SECRET，或本地 data/.master.key（首次生成，权限尽量收紧）；
 * - 密钥不返回前端、不写日志、不进导出文件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const ENC_SETTING = 'llm_api_key_enc';
const HINT_SETTING = 'llm_api_key_hint';

function deriveMasterKey(secret) {
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest();
}

function loadMasterKey(dataDir, env) {
  if (env.APP_SECRET) return deriveMasterKey(env.APP_SECRET);
  const file = path.join(dataDir, '.master.key');
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (raw) {
      const key = Buffer.from(raw, 'base64');
      if (key.length === 32) return key;
    }
  } catch { /* generate below */ }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, key.toString('base64'), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows best effort */ }
  return key;
}

function maskKey(key) {
  const value = String(key || '');
  if (!value) return '';
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}

export function createSecretStore({ db, dataDir, env = process.env }) {
  const masterKey = loadMasterKey(dataDir, env);

  function readSetting(key) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }

  function writeSetting(key, value) {
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, JSON.stringify(value));
  }

  function encrypt(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  function decrypt(payload) {
    if (typeof payload !== 'string') throw new Error('invalid_secret_payload');
    const [version, ivB64, tagB64, dataB64] = payload.split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new Error('invalid_secret_payload');
    const decipher = crypto.createDecipheriv(ALGORITHM, masterKey, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  }

  function getStoredKey() {
    const payload = readSetting(ENC_SETTING);
    if (!payload) return null;
    try { return decrypt(payload); } catch { return null; }
  }

  function getApiKey() {
    const stored = getStoredKey();
    if (stored) return stored;
    return env.GEMINI_API_KEY || env.LLM_API_KEY || env.OPENAI_API_KEY || null;
  }

  function status() {
    const stored = getStoredKey();
    const envKey = env.GEMINI_API_KEY || env.LLM_API_KEY || env.OPENAI_API_KEY || null;
    const active = stored || envKey;
    const hint = stored ? (readSetting(HINT_SETTING) || maskKey(stored)) : envKey ? maskKey(envKey) : '';
    return {
      has_key: Boolean(active),
      source: stored ? 'settings' : envKey ? 'env' : 'none',
      hint,
    };
  }

  function setApiKey(plaintext) {
    const value = String(plaintext || '').trim();
    if (!value) throw new Error('empty_api_key');
    if (value.length < 8 || value.length > 300) throw new Error('invalid_api_key_length');
    if (/[\r\n\t]/.test(value)) throw new Error('invalid_api_key');
    writeSetting(ENC_SETTING, encrypt(value));
    writeSetting(HINT_SETTING, maskKey(value));
    return status();
  }

  function deleteApiKey() {
    db.prepare(`DELETE FROM settings WHERE key IN (?, ?)`).run(ENC_SETTING, HINT_SETTING);
    return status();
  }

  return {
    getApiKey,
    getStoredKey,
    setApiKey,
    deleteApiKey,
    status,
    maskKey,
  };
}
