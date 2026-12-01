import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTtsService, cacheKeyFor } from '../server/tts.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('双池 TTS 缓存：words 永久池不被淘汰，sentences 有界 LRU 按访问热度精准淘汰', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-ttslru-'));
  let calls = 0;
  const tts = createTtsService({
    dataDir: tmpDir,
    webRoot: WEB_ROOT,
    maxSentenceFiles: 2,
    maxSentenceBytes: 1024 * 1024,
    maxSentenceAgeDays: 30,
    synthesizeImpl: async ({ text, edgeFile }) => {
      calls += 1;
      fs.writeFileSync(edgeFile, Buffer.from(`audio:${text}`));
      return { file: edgeFile, mime: 'audio/mpeg', provider: 'edge' };
    },
  });

  try {
    // 1. 单词进入永久池 cacheDir
    const wRes = await tts.synthesize({ text: 'la table', scope: 'word' });
    assert.equal(wRes.scope, 'word');
    assert.ok(wRes.file.startsWith(tts.cacheDir));
    assert.ok(!wRes.file.startsWith(tts.sentenceCacheDir));

    // 2. 句子进入 sentences LRU 池；上限 2 个文件
    const s1 = 'Je mange une pomme rouge.';
    const s2 = 'Il va au cinéma ce soir.';
    const s3 = 'Nous habitons dans une belle rue.';

    await tts.synthesize({ text: s1, scope: 'sentence' });
    await new Promise((r) => setTimeout(r, 25));
    await tts.synthesize({ text: s2, scope: 'sentence' });
    await new Promise((r) => setTimeout(r, 25));

    // 命中一次 s1，刷新其 LRU 时间戳，使 s2 成为最久未用
    const s1Hit = await tts.synthesize({ text: s1, scope: 'sentence' });
    assert.equal(s1Hit.cached, true);
    await new Promise((r) => setTimeout(r, 25));

    // 写入第 3 句时应淘汰 s2，保留 s1 和 s3，且永久单词不受影响
    await tts.synthesize({ text: s3, scope: 'sentence' });

    const k1 = cacheKeyFor({ voiceId: 'denise', tier: 'normal', text: s1 });
    const k2 = cacheKeyFor({ voiceId: 'denise', tier: 'normal', text: s2 });
    const k3 = cacheKeyFor({ voiceId: 'denise', tier: 'normal', text: s3 });
    assert.ok(fs.existsSync(path.join(tts.sentenceCacheDir, `${k1}.mp3`)), '近期命中的 s1 应保留');
    assert.equal(fs.existsSync(path.join(tts.sentenceCacheDir, `${k2}.mp3`)), false, '最久未用的 s2 应被 LRU 淘汰');
    assert.ok(fs.existsSync(path.join(tts.sentenceCacheDir, `${k3}.mp3`)), '新写入的 s3 应保留');
    assert.ok(fs.existsSync(wRes.file), '永久单词池绝不能被句子淘汰误删');

    // 3. prefetch 严禁预取句子音频
    const queued = tts.prefetch([
      { text: 'le pain', scope: 'word' },
      { text: 'Je bois du thé chaud tous les matins.', scope: 'sentence' },
      { text: 'Tu prends le métro avec ton ami demain ?', scope: null },
    ]);
    assert.equal(queued, 1, 'prefetch 只允许排单词，禁止后台预取整句');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls, 5); // la table + s1 + s2 + s3 + le pain
  } finally {
    tts.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
