#!/usr/bin/env node
/**
 * 项目备份 / 校验 / 恢复工具（无第三方依赖）。
 *
 * 用法：
 *   node scripts/backup-restore.mjs create [--label NAME] [--include-key | --wrap-key PASSPHRASE]
 *   node scripts/backup-restore.mjs list
 *   node scripts/backup-restore.mjs verify backups/<name>
 *   node scripts/backup-restore.mjs restore backups/<name> --confirm RESTORE [--unwrap-key PASSPHRASE]
 *
 * P15 安全加固：
 * - 默认不打包 .master.key（避免密文与主密钥同包导致 AES-GCM 失效）；
 * - 跨机器迁移时可用 --wrap-key 用口令加密包裹主密钥，恢复时用 --unwrap-key 解包；
 * - manifest.json 记录 app_version、node_version 与 schema_version，恢复前校验迁移版本兼容性。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(WEB_ROOT, '..');
const BACKUP_ROOT = path.join(PROJECT_ROOT, 'backups');
export const CURRENT_SCHEMA_VERSION = 23;

const EXCLUDES = new Set([
  'backups', 'node_modules', '.git', '.cache', 'logs', 'tmp', 'temp', '__pycache__',
  'web/logs', 'web/data/backups', 'web/data/_smoke', 'web/data/_migration_check8',
]);
const EXCLUDE_SUFFIX = ['.db-wal', '.db-shm', '.log', '.tmp', '.pyc'];

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sha256(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function appVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(WEB_ROOT, 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function readSchemaVersion(dbFile) {
  if (!fs.existsSync(dbFile)) return null;
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
    return Number(row?.v) || 0;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function wrapMasterKey(rawKeyText, passphrase) {
  const secret = String(passphrase || '');
  if (secret.length < 6) throw new Error('passphrase_too_short: 口令至少 6 个字符');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const kek = crypto.scryptSync(secret, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const enc = Buffer.concat([cipher.update(String(rawKeyText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: 'scrypt-aes-256-gcm-v1',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: enc.toString('base64'),
  };
}

export function unwrapMasterKey(wrapped, passphrase) {
  if (!wrapped || wrapped.format !== 'scrypt-aes-256-gcm-v1') throw new Error('invalid_wrapped_key');
  const secret = String(passphrase || '');
  if (!secret) throw new Error('passphrase_required');
  const salt = Buffer.from(wrapped.salt, 'base64');
  const iv = Buffer.from(wrapped.iv, 'base64');
  const tag = Buffer.from(wrapped.tag, 'base64');
  const data = Buffer.from(wrapped.ciphertext, 'base64');
  const kek = crypto.scryptSync(secret, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('wrong_passphrase_or_corrupted');
  }
}

function walk(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (EXCLUDES.has(rel) || EXCLUDES.has(entry.name)) continue;
    if (EXCLUDE_SUFFIX.some((suffix) => entry.name.endsWith(suffix))) continue;
    if (entry.name.startsWith('app.db.backup-')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs, rel));
    else if (entry.isFile()) out.push({ rel, abs });
  }
  return out;
}

function isServerRunning() {
  return new Promise((resolve) => {
    const req = fetch('http://127.0.0.1:8123/api/health', { signal: AbortSignal.timeout(800) });
    req.then(() => resolve(true)).catch(() => resolve(false));
  });
}

function snapshotDatabase(sourceDb, destFile) {
  if (!fs.existsSync(sourceDb)) return { skipped: true, source: sourceDb };
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  if (fs.existsSync(destFile)) fs.rmSync(destFile);
  const db = new DatabaseSync(sourceDb);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const escaped = destFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  const bytes = fs.statSync(destFile).size;
  return {
    skipped: false,
    source: sourceDb,
    bytes,
    sha256: sha256(destFile),
    schema_version: readSchemaVersion(destFile),
  };
}

export function createBackup({
  label = 'manual',
  includeKey = false,
  wrapPassphrase = null,
  projectRoot = PROJECT_ROOT,
  webRoot = WEB_ROOT,
  backupRoot = BACKUP_ROOT,
} = {}) {
  const name = `${nowStamp()}-${String(label).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 60)}`;
  const target = path.join(backupRoot, name);
  if (fs.existsSync(target)) throw new Error(`backup_exists:${target}`);
  fs.mkdirSync(path.join(target, 'files'), { recursive: true });
  const files = [];
  for (const item of walk(projectRoot)) {
    if (item.rel === 'web/data/app.db' || item.rel === 'web/data/.master.key') continue;
    const dest = path.join(target, 'files', item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.abs, dest);
    files.push({ path: item.rel, bytes: fs.statSync(dest).size, sha256: sha256(dest) });
  }
  const sourceDb = path.join(webRoot, 'data', 'app.db');
  const db = snapshotDatabase(sourceDb, path.join(target, 'database', 'app.db'));
  const masterKey = path.join(webRoot, 'data', '.master.key');
  let keyMode = 'excluded';
  if (fs.existsSync(masterKey)) {
    if (wrapPassphrase) {
      const wrapped = wrapMasterKey(fs.readFileSync(masterKey, 'utf8'), wrapPassphrase);
      fs.writeFileSync(path.join(target, 'wrapped.key.json'), JSON.stringify(wrapped, null, 2));
      keyMode = 'wrapped';
    } else if (includeKey) {
      const dest = path.join(target, 'files', 'web/data/.master.key');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(masterKey, dest);
      files.push({ path: 'web/data/.master.key', bytes: fs.statSync(dest).size, sha256: sha256(dest) });
      keyMode = 'plaintext';
    }
  }
  const warnings = [
    keyMode === 'excluded'
      ? '默认未打包 .master.key（安全隔离）；同机恢复仍使用原 .master.key，跨机恢复需重新填写 API Key 或创建备份时使用 --wrap-key。'
      : keyMode === 'wrapped'
        ? '主密钥已用口令加密写入 wrapped.key.json；恢复时需提供 --unwrap-key 口令，口令丢失将无法恢复原 API Key。'
        : '备份包含明文 .master.key，请勿外传备份目录。',
    '恢复数据库前请先停止 8123 服务；恢复程序会先自动备份当前状态。',
  ];
  const manifest = {
    format: 'francais-project-backup-v2',
    name,
    label,
    created_at: new Date().toISOString(),
    app_version: appVersion(),
    node_version: process.versions.node,
    schema_version: db.schema_version ?? null,
    key_mode: keyMode,
    project_root: projectRoot,
    database: db,
    files,
    warnings,
  };
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { target, manifest };
}

function loadManifest(dir) {
  const file = path.join(path.resolve(dir), 'manifest.json');
  if (!fs.existsSync(file)) throw new Error(`manifest_not_found:${file}`);
  return { file, manifest: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

export function verifyBackup(dir, { maxSchemaVersion = CURRENT_SCHEMA_VERSION } = {}) {
  const { manifest } = loadManifest(dir);
  const root = path.resolve(dir);
  const problems = [];
  for (const item of manifest.files || []) {
    const abs = path.join(root, 'files', item.path);
    if (!fs.existsSync(abs)) { problems.push(`missing:${item.path}`); continue; }
    if (fs.statSync(abs).size !== item.bytes) problems.push(`size:${item.path}`);
    if (sha256(abs) !== item.sha256) problems.push(`sha256:${item.path}`);
  }
  const dbFile = path.join(root, 'database', 'app.db');
  if (manifest.database && !manifest.database.skipped) {
    if (!fs.existsSync(dbFile)) problems.push('missing:database/app.db');
    else {
      if (manifest.database.sha256 && sha256(dbFile) !== manifest.database.sha256) {
        problems.push('sha256:database/app.db');
      }
      const schemaVersion = manifest.schema_version ?? readSchemaVersion(dbFile);
      if (schemaVersion !== null && schemaVersion > maxSchemaVersion) {
        problems.push(`schema_too_new:${schemaVersion}>${maxSchemaVersion}`);
      }
      try {
        const check = new DatabaseSync(dbFile, { readOnly: true });
        const row = check.prepare('PRAGMA integrity_check').get();
        check.close();
        if (String(Object.values(row)[0]).toLowerCase() !== 'ok') problems.push('database_integrity');
      } catch (error) { problems.push(`database_open:${error.message}`); }
    }
  }
  return { ok: problems.length === 0, problems, manifest };
}

export function listBackups(backupRoot = BACKUP_ROOT) {
  if (!fs.existsSync(backupRoot)) return [];
  return fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(backupRoot, entry.name);
      try {
        const { manifest } = loadManifest(dir);
        return {
          name: entry.name, created_at: manifest.created_at,
          label: manifest.label, files: manifest.files?.length || 0,
          schema_version: manifest.schema_version ?? null,
          key_mode: manifest.key_mode || 'legacy',
          database: Boolean(manifest.database && !manifest.database.skipped),
        };
      } catch { return { name: entry.name, invalid: true }; }
    })
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

export async function restoreBackup(dir, {
  confirm, force = false, dryRun = false, unwrapPassphrase = null,
  maxSchemaVersion = CURRENT_SCHEMA_VERSION,
  projectRoot = PROJECT_ROOT, webRoot = WEB_ROOT, backupRoot = BACKUP_ROOT,
} = {}) {
  if (confirm !== 'RESTORE') throw new Error('confirm_required: 使用 --confirm RESTORE');
  const check = verifyBackup(dir, { maxSchemaVersion });
  if (!check.ok) throw new Error(`backup_invalid:${check.problems.join(',')}`);
  const root = path.resolve(dir);
  const wrappedFile = path.join(root, 'wrapped.key.json');
  let unwrappedKey = null;
  if (fs.existsSync(wrappedFile) && unwrapPassphrase) {
    const wrapped = JSON.parse(fs.readFileSync(wrappedFile, 'utf8'));
    unwrappedKey = unwrapMasterKey(wrapped, unwrapPassphrase);
  }
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      schema_version: check.manifest.schema_version ?? null,
      would_restore: (check.manifest.files || []).map((item) => item.path),
      database: Boolean(check.manifest.database && !check.manifest.database.skipped),
      key_restored: Boolean(unwrappedKey),
    };
  }
  if (await isServerRunning() && !force) {
    throw new Error('server_running: 请先停止 8123 服务，或加 --force（不推荐在运行时恢复数据库）');
  }
  const safety = createBackup({ label: 'before-restore', projectRoot, webRoot, backupRoot });
  const copied = [];
  for (const item of check.manifest.files || []) {
    const src = path.join(root, 'files', item.path);
    const dest = path.join(projectRoot, item.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied.push(item.path);
  }
  if (unwrappedKey !== null) {
    const keyDest = path.join(webRoot, 'data', '.master.key');
    fs.mkdirSync(path.dirname(keyDest), { recursive: true });
    fs.writeFileSync(keyDest, unwrappedKey, { mode: 0o600 });
    copied.push('web/data/.master.key');
  }
  if (check.manifest.database && !check.manifest.database.skipped) {
    const src = path.join(root, 'database', 'app.db');
    const dest = path.join(webRoot, 'data', 'app.db');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    for (const suffix of ['-wal', '-shm']) {
      const side = `${dest}${suffix}`;
      if (fs.existsSync(side)) fs.rmSync(side);
    }
    fs.copyFileSync(src, dest);
    copied.push('web/data/app.db');
  }
  return { ok: true, restored: copied, safety_backup: safety.target, warnings: check.manifest.warnings };
}

function usage() {
  console.log(`用法:
  node scripts/backup-restore.mjs create [--label NAME] [--include-key | --wrap-key PASSPHRASE]
  node scripts/backup-restore.mjs list
  node scripts/backup-restore.mjs verify <backup-dir>
  node scripts/backup-restore.mjs restore <backup-dir> --confirm RESTORE [--unwrap-key PASSPHRASE] [--force] [--dry-run]

备份目录: ${BACKUP_ROOT}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const flag = (name) => {
    const index = args.indexOf(name);
    return index === -1 ? null : args[index + 1];
  };
  if (command === 'create') {
    const result = createBackup({
      label: flag('--label') || 'manual',
      includeKey: args.includes('--include-key'),
      wrapPassphrase: flag('--wrap-key'),
    });
    console.log(JSON.stringify({
      ok: true, backup: result.target, files: result.manifest.files.length,
      schema_version: result.manifest.schema_version, key_mode: result.manifest.key_mode,
      database: !result.manifest.database.skipped,
    }, null, 2));
    return;
  }
  if (command === 'list') {
    console.log(JSON.stringify(listBackups(), null, 2));
    return;
  }
  if (command === 'verify') {
    if (!args[0]) throw new Error('backup_dir_required');
    console.log(JSON.stringify(verifyBackup(args[0]), null, 2));
    return;
  }
  if (command === 'restore') {
    if (!args[0]) throw new Error('backup_dir_required');
    const result = await restoreBackup(args[0], {
      confirm: flag('--confirm'),
      force: args.includes('--force'),
      dryRun: args.includes('--dry-run'),
      unwrapPassphrase: flag('--unwrap-key'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  usage();
  process.exitCode = command ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(String(error.message || error));
    process.exitCode = 1;
  });
}
