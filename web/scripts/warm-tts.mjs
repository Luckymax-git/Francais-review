#!/usr/bin/env node
/**
 * 离线音频预热脚本：预先为当前开放课程词条生成 normal (1.0x) 与 slow (0.8x) 语音缓存，
 * 并可自动将此前断网兜底生成的 .piper.wav 升级为 Edge Neural .mp3。
 *
 * 用法：
 *   node scripts/warm-tts.mjs --lessons=5,6,7,8 --voice=denise --limit=200 --timeout=8 --max-sec=600
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, getSettings } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createTtsService } from '../server/tts.mjs';
import { speechTextForWord } from '../server/french-speech.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.APP_DATA_DIR || path.join(WEB_ROOT, 'data'));
const DB_PATH = path.resolve(process.env.APP_DB || path.join(DATA_DIR, 'app.db'));

function parseArgs(argv) {
  const out = {
    lessons: null,
    voice: null,
    limit: 0,
    upgrade: true,
    timeoutSec: 8,
    maxSec: 600,
    maxConsecutiveFail: 5,
  };
  for (const arg of argv) {
    if (arg.startsWith('--lessons=')) {
      out.lessons = new Set(arg.slice(10).split(',').map((n) => Number(n.trim())).filter(Number.isFinite));
    } else if (arg.startsWith('--voice=')) {
      out.voice = arg.slice(8).trim();
    } else if (arg.startsWith('--limit=')) {
      out.limit = Math.max(0, Number(arg.slice(8)) || 0);
    } else if (arg.startsWith('--timeout=')) {
      out.timeoutSec = Math.max(1, Number(arg.slice(10)) || 8);
    } else if (arg.startsWith('--max-sec=')) {
      out.maxSec = Math.max(5, Number(arg.slice(10)) || 600);
    } else if (arg.startsWith('--max-consecutive-fail=')) {
      out.maxConsecutiveFail = Math.max(1, Number(arg.slice(23)) || 5);
    } else if (arg === '--no-upgrade') {
      out.upgrade = false;
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const db = openDatabase(DB_PATH);
  const content = createContent(DATA_DIR);
  hydrateContentFromDb(content, db);
  const settings = getSettings(db);
  const voice = args.voice || settings.tts_voice || 'denise';
  const tts = createTtsService({ dataDir: DATA_DIR, webRoot: WEB_ROOT, timeoutSec: args.timeoutSec });

  if (!tts.isAvailable()) {
    console.error('TTS 运行时不可用（请检查 .tts-venv 与 tts_worker.py）。');
    db.close();
    process.exit(1);
  }

  const unlockedIds = new Set(
    db.prepare('SELECT id FROM lessons WHERE unlocked = 1 AND archived_at IS NULL').all().map((r) => Number(r.id)),
  );
  let words = content.words.filter((w) => (
    args.lessons ? args.lessons.has(Number(w.lesson_id)) : unlockedIds.has(Number(w.lesson_id))
  ));
  if (args.limit > 0) words = words.slice(0, args.limit);

  console.log(`准备预热 ${words.length} 个词条（声线=${voice}，单条超时=${args.timeoutSec}s，总时限=${args.maxSec}s）…`);
  let ok = 0;
  let cached = 0;
  let edge = 0;
  let piper = 0;
  let failed = 0;
  let consecutiveFail = 0;
  let abortedReason = '';

  for (let i = 0; i < words.length; i += 1) {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    if (elapsedSec >= args.maxSec) {
      abortedReason = `达到脚本总时限 ${args.maxSec}s，已安全中止`;
      break;
    }
    const word = words[i];
    const speech = speechTextForWord(word, { mode: 'present' });
    if (!speech.text) continue;
    for (const tier of ['normal', 'slow']) {
      try {
        const res = await tts.synthesize({
          text: speech.text,
          voice,
          tier,
          hAspire: speech.h_aspire,
          upgradeFallback: args.upgrade,
        });
        ok += 1;
        consecutiveFail = 0;
        if (res.cached) cached += 1;
        else if (res.provider === 'edge') edge += 1;
        else piper += 1;
      } catch (err) {
        failed += 1;
        consecutiveFail += 1;
        console.warn(`  [FAIL] ${word.lemma} (${tier}): ${err.message}`);
        if (consecutiveFail >= args.maxConsecutiveFail) {
          abortedReason = `连续失败 ${consecutiveFail} 次，触发熔断中止`;
          break;
        }
      }
    }
    if (abortedReason) break;
    if ((i + 1) % 20 === 0 || i + 1 === words.length) {
      console.log(`进度 ${i + 1}/${words.length} · 完成 ${ok}（命中缓存 ${cached} / Edge新合成 ${edge} / Piper兜底 ${piper} / 失败 ${failed}）`);
    }
  }

  if (abortedReason) {
    console.warn(`[ABORT] ${abortedReason}`);
  }
  tts.close();
  db.close();
  console.log('预热完成。', tts.status());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
