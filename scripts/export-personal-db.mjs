#!/usr/bin/env node
/**
 * 无损导出个人学习数据库（合并 WAL → 单文件 portable app.db + SHA-256 校验），供上传到 Fly.io Volume。
 * 严格使用 VACUUM INTO 导出到 backups/fly-migration/，绝不改写当前工作库。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SRC = path.join(ROOT, 'web', 'data', 'app.db');
const DEFAULT_OUT_DIR = path.join(ROOT, 'backups', 'fly-migration');

export function exportPersonalDb({ srcDb = DEFAULT_SRC, outDir = DEFAULT_OUT_DIR } = {}) {
  if (!fs.existsSync(srcDb)) {
    throw new Error(`找不到源数据库: ${srcDb}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const destDb = path.join(outDir, 'app.db');
  const shaPath = path.join(outDir, 'app.db.sha256');
  if (fs.existsSync(destDb)) fs.rmSync(destDb, { force: true });

  const db = new DatabaseSync(srcDb);
  try {
    const escaped = destDb.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }

  const bytes = fs.readFileSync(destDb);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(shaPath, `${sha256}  app.db\n`, 'utf8');

  const checkDb = new DatabaseSync(destDb, { readOnly: true });
  let counts;
  try {
    const countOf = (sql) => Number(checkDb.prepare(sql).get()?.c || 0);
    counts = {
      schema_version: countOf('SELECT MAX(version) AS c FROM schema_migrations'),
      word_senses: countOf('SELECT COUNT(*) AS c FROM word_senses WHERE deleted_at IS NULL'),
      user_word_state: countOf('SELECT COUNT(*) AS c FROM user_word_state WHERE introduced_at IS NOT NULL'),
      verbs: countOf('SELECT COUNT(*) AS c FROM verbs'),
      user_verb_state: countOf('SELECT COUNT(*) AS c FROM user_verb_state'),
      micro_sprint_sessions: countOf('SELECT COUNT(*) AS c FROM micro_sprint_sessions'),
    };
  } finally {
    checkDb.close();
  }

  return {
    destDb,
    shaPath,
    sha256,
    sizeBytes: bytes.length,
    counts,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = exportPersonalDb();
  console.log('[export-personal-db] ✓ 导出成功（原库未受任何修改）:');
  console.log(`  文件: ${res.destDb} (${(res.sizeBytes / 1024).toFixed(1)} KB)`);
  console.log(`  SHA-256: ${res.sha256}`);
  console.log('  数据摘要:', res.counts);
}
