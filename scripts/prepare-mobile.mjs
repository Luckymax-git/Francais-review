#!/usr/bin/env node
/**
 * 将 web/public/ 同步至 mobile/www/，并注入移动端版本与 GitHub Releases 更新清单配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function copyDirClean(src, dest) {
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirClean(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

export function prepareMobileAssets({
  publicDir = path.join(ROOT, 'web', 'public'),
  wwwDir = path.join(ROOT, 'mobile', 'www'),
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'package.json'), 'utf8'));
  const metaPath = path.join(ROOT, 'mobile', 'release-meta.json');
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  const repo = process.env.GITHUB_REPOSITORY || meta.githubRepo || 'OWNER/REPO';
  const nativeVersion = String(meta.nativeVersion || '1.0.0');
  const minNativeVersion = String(meta.minNativeVersion || nativeVersion);

  copyDirClean(publicDir, wwwDir);
  const mobileConfig = {
    webVersion: String(pkg.version || '2.10.0'),
    nativeVersion,
    minNativeVersion,
    githubRepo: repo,
    defaultServerUrl: String(meta.defaultServerUrl || ''),
    manifestUrl: `https://github.com/${repo}/releases/latest/download/update-manifest.json`,
  };
  fs.writeFileSync(path.join(wwwDir, 'mobile-config.json'), `${JSON.stringify(mobileConfig, null, 2)}\n`, 'utf8');
  return { wwwDir, mobileConfig };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = prepareMobileAssets();
  console.log('[prepare-mobile] ✓ 已同步前端至:', res.wwwDir);
  console.log('  mobile-config.json:', res.mobileConfig);
}
