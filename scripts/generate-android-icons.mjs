#!/usr/bin/env node
/**
 * 零第三方依赖生成 Android 品牌图标（Adaptive Vector + 多分辨率 PNG）与羊皮纸主题配色。
 * 主色：法式深蓝 #1F4E79，底色：羊皮纸 #F6F3EC，前景：白底 Fr 徽标。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_RES_DIR = path.join(ROOT, 'mobile', 'android', 'app', 'src', 'main', 'res');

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

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(buf, width, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= width) return;
  const idx = (y * width + x) * 4;
  if (idx + 3 >= buf.length) return;
  const srcA = a / 255;
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function drawFrGlyph(u, v) {
  // Normalized coordinates (0..1, 0..1) for crisp "Fr" emblem + accent bar
  // "F"
  const inFVert = u >= 0.27 && u <= 0.355 && v >= 0.28 && v <= 0.72;
  const inFTop = u >= 0.27 && u <= 0.50 && v >= 0.28 && v <= 0.365;
  const inFMid = u >= 0.27 && u <= 0.455 && v >= 0.465 && v <= 0.54;
  // "r"
  const inRVert = u >= 0.545 && u <= 0.625 && v >= 0.42 && v <= 0.72;
  const dx = (u - 0.65) / 0.11;
  const dy = (v - 0.50) / 0.095;
  const dist = Math.hypot(dx, dy);
  const inRArc = v <= 0.525 && u >= 0.58 && dist <= 1.0 && dist >= 0.32;
  // Subtle parchment/gold underline accent
  const inBar = u >= 0.27 && u <= 0.73 && v >= 0.775 && v <= 0.815;
  return { white: inFVert || inFTop || inFMid || inRVert || inRArc, gold: inBar };
}

function renderBrandIconPng(size, { mode = 'square' } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = mode === 'round' ? 0.5 : 0.22;
  const pad = mode === 'foreground' ? 0.0 : 0.06;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // 2x2 super-sampling
      let accR = 0; let accG = 0; let accB = 0; let accA = 0;
      for (const sy of [0.25, 0.75]) {
        for (const sx of [0.25, 0.75]) {
          const nx = (x + sx) / size;
          const ny = (y + sy) / size;

          if (mode === 'foreground') {
            const g = drawFrGlyph(nx, ny);
            if (g.white) { accR += 255; accG += 255; accB += 255; accA += 255; }
            else if (g.gold) { accR += 246; accG += 211; accB += 126; accA += 255; }
            continue;
          }

          // Rounded square / circle mask inside padding
          const minC = pad;
          const maxC = 1 - pad;
          const span = maxC - minC;
          const lx = (nx - minC) / span;
          const ly = (ny - minC) / span;
          let inside = true;
          if (lx < 0 || lx > 1 || ly < 0 || ly > 1) {
            inside = false;
          } else if (mode === 'round') {
            inside = Math.hypot(lx - 0.5, ly - 0.5) <= 0.5;
          } else {
            const cx = Math.min(Math.max(lx, radius), 1 - radius);
            const cy = Math.min(Math.max(ly, radius), 1 - radius);
            inside = Math.hypot(lx - cx, ly - cy) <= radius;
          }
          if (!inside) continue;

          const g = drawFrGlyph(lx, ly);
          if (g.white) {
            accR += 255; accG += 255; accB += 255; accA += 255;
          } else if (g.gold) {
            accR += 246; accG += 211; accB += 126; accA += 255;
          } else {
            // Subtle vertical navy gradient #1F4E79 -> #173B5E
            accR += Math.round(31 - ly * 8);
            accG += Math.round(78 - ly * 19);
            accB += Math.round(121 - ly * 27);
            accA += 255;
          }
        }
      }
      if (accA > 0) {
        const samples = Math.round(accA / 255) || 1;
        const alpha = Math.round(accA / 4);
        blendPixel(rgba, size, x, y, Math.round(accR / samples), Math.round(accG / samples), Math.round(accB / samples), alpha);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function generateAndroidBranding(resDir = DEFAULT_RES_DIR) {
  if (!fs.existsSync(resDir)) {
    throw new Error(`找不到 Android res 目录: ${resDir}`);
  }

  // 1. Adaptive Icon Vector XMLs
  const drawableDir = path.join(resDir, 'drawable');
  const drawableV24Dir = path.join(resDir, 'drawable-v24');
  const anyDpiDir = path.join(resDir, 'mipmap-anydpi-v26');
  const valuesDir = path.join(resDir, 'values');
  for (const d of [drawableDir, drawableV24Dir, anyDpiDir, valuesDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  fs.writeFileSync(path.join(drawableDir, 'ic_launcher_background.xml'), `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#1F4E79"
        android:pathData="M0,0h108v108h-108z" />
</vector>
`, 'utf8');

  fs.writeFileSync(path.join(drawableV24Dir, 'ic_launcher_foreground.xml'), `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <!-- F -->
    <path
        android:fillColor="#FFFFFF"
        android:pathData="M30,30h24v8.5h-15v10.5h12.5v8.2h-12.5v20.8h-9z" />
    <!-- r -->
    <path
        android:fillColor="#FFFFFF"
        android:pathData="M59,45h8.2v6.2c2.2,-4.4 6,-7 10.6,-7c1.2,0 2.3,0.2 3.2,0.5l-1.4,8.2c-0.9,-0.3 -1.8,-0.4 -2.9,-0.4c-4.7,0 -9.1,3.3 -9.1,10.3v15.2h-8.6z" />
    <!-- Gold accent underline -->
    <path
        android:fillColor="#F6D37E"
        android:pathData="M30,83h48v4.2h-48z" />
</vector>
`, 'utf8');

  const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background"/>
    <foreground android:drawable="@drawable/ic_launcher_foreground"/>
</adaptive-icon>
`;
  fs.writeFileSync(path.join(anyDpiDir, 'ic_launcher.xml'), adaptiveXml, 'utf8');
  fs.writeFileSync(path.join(anyDpiDir, 'ic_launcher_round.xml'), adaptiveXml, 'utf8');

  // 2. Legacy Mipmap PNGs
  const densities = [
    { dir: 'mipmap-mdpi', launcher: 48, fg: 108 },
    { dir: 'mipmap-hdpi', launcher: 72, fg: 162 },
    { dir: 'mipmap-xhdpi', launcher: 96, fg: 216 },
    { dir: 'mipmap-xxhdpi', launcher: 144, fg: 324 },
    { dir: 'mipmap-xxxhdpi', launcher: 192, fg: 432 },
  ];
  for (const spec of densities) {
    const dirPath = path.join(resDir, spec.dir);
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(path.join(dirPath, 'ic_launcher.png'), renderBrandIconPng(spec.launcher, { mode: 'square' }));
    fs.writeFileSync(path.join(dirPath, 'ic_launcher_round.png'), renderBrandIconPng(spec.launcher, { mode: 'round' }));
    fs.writeFileSync(path.join(dirPath, 'ic_launcher_foreground.png'), renderBrandIconPng(spec.fg, { mode: 'foreground' }));
  }

  // 3. Branded Colors, App Name & Parchment Theme
  fs.writeFileSync(path.join(valuesDir, 'colors.xml'), `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="colorPrimary">#1F4E79</color>
    <color name="colorPrimaryDark">#163A5C</color>
    <color name="colorAccent">#1F4E79</color>
    <color name="splashBackground">#F6F3EC</color>
</resources>
`, 'utf8');

  fs.writeFileSync(path.join(valuesDir, 'strings.xml'), `<?xml version='1.0' encoding='utf-8'?>
<resources>
    <string name="app_name">法语复习</string>
    <string name="title_activity_main">法语复习</string>
    <string name="package_name">com.francais.review</string>
    <string name="custom_url_scheme">com.francais.review</string>
</resources>
`, 'utf8');

  const stylesPath = path.join(valuesDir, 'styles.xml');
  if (fs.existsSync(stylesPath)) {
    let styles = fs.readFileSync(stylesPath, 'utf8');
    if (styles.includes('android:background="@drawable/splash"')) {
      styles = styles.replace('android:background="@drawable/splash"', 'android:background="@color/splashBackground"');
      fs.writeFileSync(stylesPath, styles, 'utf8');
    }
  }

  return { resDir, densities: densities.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = generateAndroidBranding();
  console.log('[generate-android-icons] ✓ 已生成品牌自适应图标、多分辨率 PNG 与羊皮纸主题:', out);
}
