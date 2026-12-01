#!/usr/bin/env node
/**
 * 构建前端 OTA 热更新数据包（dist/web-bundle.zip + dist/update-manifest.json）。
 * 使用纯 Node 内置 zlib 写入标准 ZIP，Windows/Linux/GitHub Actions 零第三方依赖一致运行。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const raw = entry.data;
    const crc = crc32(raw);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useStore = compressed.length >= raw.length;
    const payload = useStore ? raw : compressed;
    const method = useStore ? 0 : 8;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function buildWebBundle({
  publicDir = path.join(ROOT, 'web', 'public'),
  outDir = path.join(ROOT, 'dist'),
  webVersion = null,
  meta = null,
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'package.json'), 'utf8'));
  const releaseMetaPath = path.join(ROOT, 'mobile', 'release-meta.json');
  const fileMeta = fs.existsSync(releaseMetaPath) ? JSON.parse(fs.readFileSync(releaseMetaPath, 'utf8')) : {};
  const mergedMeta = {
    nativeVersion: '1.0.0',
    minNativeVersion: '1.0.0',
    githubRepo: process.env.GITHUB_REPOSITORY || 'OWNER/REPO',
    changelog: '',
    ...fileMeta,
    ...(meta || {}),
  };
  if (process.env.GITHUB_REPOSITORY && (!meta || !meta.githubRepo)) {
    mergedMeta.githubRepo = process.env.GITHUB_REPOSITORY;
  }
  const version = String(webVersion || process.env.WEB_VERSION || pkg.version || '2.10.0').replace(/^v/, '');
  const repoSlug = mergedMeta.githubRepo || 'OWNER/REPO';
  const webTag = `web-v${version}`;
  const apkTag = `apk-v${mergedMeta.nativeVersion}`;

  const files = collectFiles(publicDir);
  const entries = files.map((f) => ({
    name: f.rel,
    data: fs.readFileSync(f.full),
  }));
  if (!entries.some((e) => e.name === 'mobile-config.json')) {
    const mobileConfig = {
      webVersion: version,
      nativeVersion: mergedMeta.nativeVersion,
      minNativeVersion: mergedMeta.minNativeVersion,
      githubRepo: repoSlug,
      defaultServerUrl: String(mergedMeta.defaultServerUrl || ''),
      manifestUrl: `https://github.com/${repoSlug}/releases/latest/download/update-manifest.json`,
    };
    entries.push({
      name: 'mobile-config.json',
      data: Buffer.from(`${JSON.stringify(mobileConfig, null, 2)}\n`, 'utf8'),
    });
  }
  const zipBuf = createZipBuffer(entries);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, 'web-bundle.zip');
  fs.writeFileSync(zipPath, zipBuf);

  const manifest = {
    webVersion: version,
    nativeVersion: mergedMeta.nativeVersion,
    minNativeVersion: mergedMeta.minNativeVersion,
    githubRepo: repoSlug,
    bundleUrl: `https://github.com/${repoSlug}/releases/download/${webTag}/web-bundle.zip`,
    apkUrl: `https://github.com/${repoSlug}/releases/download/${apkTag}/francais-review-v${mergedMeta.nativeVersion}.apk`,
    manifestLatestUrl: `https://github.com/${repoSlug}/releases/latest/download/update-manifest.json`,
    sha256,
    sizeBytes: zipBuf.length,
    fileCount: entries.length,
    releasedAt: new Date().toISOString(),
    changelog: mergedMeta.changelog || '',
  };

  const manifestPath = path.join(outDir, 'update-manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { zipPath, manifestPath, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = buildWebBundle();
  console.log('[build-web-bundle] ✓ 已生成热更新数据包:');
  console.log(`  ZIP: ${res.zipPath} (${(res.manifest.sizeBytes / 1024).toFixed(1)} KB, ${res.manifest.fileCount} 文件)`);
  console.log(`  Manifest: ${res.manifestPath} (webVersion=${res.manifest.webVersion}, sha256=${res.manifest.sha256.slice(0, 12)}…)`);
}
