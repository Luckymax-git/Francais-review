#!/usr/bin/env node
/**
 * 推送前安全脱敏体检脚本（零第三方依赖）。
 * - 拦截个人 SQLite 数据库 / 备份 / .master.key / .env / Android 签名 Keystore
 * - 拦截大于 5 MB 的大文件（防 60MB Piper 模型、audio_cache 误入仓库）
 * - 拦截常见 API Key / Token / 私钥文本模式
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

const FORBIDDEN_PATH_PATTERNS = [
  { re: /(^|\/)[^/]+\.db($|-wal$|-shm$|\.backup)/i, reason: 'SQLite 数据库或备份文件' },
  { re: /(^|\/)\.master\.key$/i, reason: '本地加密主密钥文件' },
  { re: /(^|\/)\.env($|\.)/i, reason: '环境变量密钥文件 (.env)' },
  { re: /\.(keystore|jks|p12|mobileprovision)$/i, reason: '移动端签名密钥文件' },
  { re: /(^|\/)\.tts-venv(\/|$)/i, reason: '本地 Python TTS 虚拟环境' },
  { re: /(^|\/)tts_models(\/|$)/i, reason: '大型本地语音模型目录' },
  { re: /(^|\/)audio_cache(\/|$)/i, reason: '本地音频缓存目录' },
  { re: /(^|\/)backups(\/|$)/i, reason: '本地备份目录' },
  { re: /(^|\/)node_modules(\/|$)/i, reason: 'node_modules 依赖目录' },
];

const SECRET_TEXT_PATTERNS = [
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, reason: '疑似 Google / Gemini API Key (AIza...)' },
  { re: /\bsk-(?!(?:test|mock|fake|demo|example|placeholder)[_-])[A-Za-z0-9_-]{20,}/g, reason: '疑似 OpenAI/LLM API Key (sk-...)' },
  { re: /\bghp_[A-Za-z0-9]{20,}/g, reason: '疑似 GitHub Classic Token (ghp_...)' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, reason: '疑似 GitHub Fine-Grained PAT' },
  { re: /\bFlyV1\s+fm[0-9A-Za-z_-]{10,}/g, reason: '疑似 Fly.io 访问令牌 (FlyV1)' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, reason: '疑似私钥 PEM 内容' },
];

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.yml', '.yaml',
  '.html', '.css', '.ps1', '.sh', '.py', '.toml', '.xml', '.gradle',
  '.properties', '',
]);

const WALK_SKIP_DIRS = new Set([
  '.git', 'node_modules', '.tts-venv', 'backups', 'audio_cache',
  'tts_models', 'dist', '.zcode', 'logs', '__pycache__', 'shots',
]);

function normalizeSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function walkWorkspace(rootDir) {
  const out = [];
  function visit(dir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (WALK_SKIP_DIRS.has(entry.name)) continue;
        if (rel === 'mobile/android/app/build' || rel === 'mobile/android/.gradle' || rel === 'mobile/www') continue;
        visit(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (entry.name === '=' || entry.name.endsWith('.log')) continue;
        if (/^web\/data\/.+\.db/i.test(rel) || rel === 'web/data/.master.key') continue;
        out.push(rel);
      }
    }
  }
  visit(rootDir, '');
  return out;
}

export function collectCandidateFiles(rootDir = DEFAULT_ROOT) {
  try {
    fs.accessSync(path.join(rootDir, '.git'));
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: rootDir, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    return { mode: 'git', files: [...new Set([...tracked, ...untracked].map(normalizeSlash))] };
  } catch {
    return { mode: 'walk', files: walkWorkspace(rootDir).map(normalizeSlash) };
  }
}

export function auditFileList(files, { rootDir = DEFAULT_ROOT, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const issues = [];
  for (const rawRel of files || []) {
    const rel = normalizeSlash(rawRel);
    for (const rule of FORBIDDEN_PATH_PATTERNS) {
      if (rule.re.test(rel)) {
        issues.push({ file: rel, kind: 'forbidden_path', message: rule.reason });
      }
    }
    const full = path.join(rootDir, rel);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > maxBytes) {
      const mb = (stat.size / (1024 * 1024)).toFixed(2);
      issues.push({ file: rel, kind: 'oversized', message: `体积过大 (${mb} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB 上限)` });
      continue;
    }
    const ext = path.extname(rel).toLowerCase();
    // 跳过测试用例自身里的模拟模式断言
    if (!TEXT_EXTENSIONS.has(ext) || rel.endsWith('tests/cloud-mobile.test.mjs') || rel === 'scripts/git-preflight.mjs') {
      continue;
    }
    let content = '';
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (line.includes('preflight-ignore')) continue;
      for (const secretRule of SECRET_TEXT_PATTERNS) {
        secretRule.re.lastIndex = 0;
        if (secretRule.re.test(line)) {
          issues.push({
            file: rel,
            kind: 'secret_leak',
            line: idx + 1,
            message: `${secretRule.reason}（第 ${idx + 1} 行）`,
          });
        }
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

function main() {
  const rootArg = process.argv.includes('--root')
    ? path.resolve(process.argv[process.argv.indexOf('--root') + 1] || DEFAULT_ROOT)
    : DEFAULT_ROOT;
  const { mode, files } = collectCandidateFiles(rootArg);
  const result = auditFileList(files, { rootDir: rootArg });
  console.log(`[git-preflight] 模式=${mode}，共扫描 ${files.length} 个文件`);
  if (!result.ok) {
    console.error(`[git-preflight] 拦截到 ${result.issues.length} 项高风险问题，请清理后再推送：`);
    for (const item of result.issues) {
      console.error(`  - [${item.kind}] ${item.file}${item.line ? `:${item.line}` : ''}: ${item.message}`);
    }
    process.exit(1);
  }
  console.log('[git-preflight] ✓ 未发现个人数据库、密钥、大文件或泄露凭证，可安全推送。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
