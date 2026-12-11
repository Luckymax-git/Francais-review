/**
 * API Key 服务端加密存储（x-v1 第 5.1 / 7.6 节）。
 * - AES-256-GCM；
 * - 主密钥来自 APP_SECRET，或本地 data/.master.key（首次生成，权限尽量收紧）；
 * - 支持 Gemini 与 DeepSeek 双槽位独立加密保存，密钥不返回前端、不写日志、不进导出文件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const PROVIDER_KEYS = {
  gemini: { enc: 'llm_api_key_enc', hint: 'llm_api_key_hint' },
  deepseek: { enc: 'llm_api_key_deepseek_enc', hint: 'llm_api_key_deepseek_hint' },
};

export function normalizeSecretProvider(raw) {
  return String(raw || '').trim().toLowerCase() === 'deepseek' ? 'deepseek' : 'gemini';
}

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

  function envKeyFor(provider = 'gemini') {
    const p = normalizeSecretProvider(provider);
    if (p === 'deepseek') return env.DEEPSEEK_API_KEY || null;
    return env.GEMINI_API_KEY || env.LLM_API_KEY || env.OPENAI_API_KEY || null;
  }

  function getStoredKey(provider = 'gemini') {
    const slots = PROVIDER_KEYS[normalizeSecretProvider(provider)];
    const payload = readSetting(slots.enc);
    if (!payload) return null;
    try { return decrypt(payload); } catch { return null; }
  }

  function getApiKey(provider = 'gemini') {
    const p = normalizeSecretProvider(provider);
    const stored = getStoredKey(p);
    if (stored) return stored;
    return envKeyFor(p);
  }

  function providerStatus(provider = 'gemini') {
    const p = normalizeSecretProvider(provider);
    const slots = PROVIDER_KEYS[p];
    const stored = getStoredKey(p);
    const envKey = envKeyFor(p);
    const active = stored || envKey;
    const hint = stored ? (readSetting(slots.hint) || maskKey(stored)) : envKey ? maskKey(envKey) : '';
    return {
      provider: p,
      has_key: Boolean(active),
      source: stored ? 'settings' : envKey ? 'env' : 'none',
      hint,
    };
  }

  function status(provider = null) {
    if (provider) return providerStatus(provider);
    const gemini = providerStatus('gemini');
    const deepseek = providerStatus('deepseek');
    const primary = gemini.has_key ? gemini : (deepseek.has_key ? deepseek : gemini);
    return {
      has_key: gemini.has_key || deepseek.has_key,
      source: primary.source,
      hint: primary.hint,
      providers: { gemini, deepseek },
    };
  }

  function setApiKey(plaintext, provider = 'gemini') {
    const p = normalizeSecretProvider(provider);
    const slots = PROVIDER_KEYS[p];
    const value = String(plaintext || '').trim();
    if (!value) throw new Error('empty_api_key');
    if (value.length < 8 || value.length > 300) throw new Error('invalid_api_key_length');
    if (/[\r\n\t]/.test(value)) throw new Error('invalid_api_key');
    writeSetting(slots.enc, encrypt(value));
    writeSetting(slots.hint, maskKey(value));
    return status();
  }

  function deleteApiKey(provider = 'gemini') {
    const p = normalizeSecretProvider(provider);
    const slots = PROVIDER_KEYS[p];
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(slots.enc, slots.hint);
    return status();
  }

  return {
    getApiKey,
    getStoredKey,
    setApiKey,
    deleteApiKey,
    providerStatus,
    status,
    maskKey,
  };
}
