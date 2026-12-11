import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeFrenchForSpeech, speechTextForWord, findHomophoneDisambig, isSuitableForAudioDictation,
} from '../server/french-speech.mjs';
import { availableTypes, buildQuestion } from '../server/questions.mjs';
import { createTtsService, cacheKeyFor, resolveVoice, resolveTier } from '../server/tts.mjs';
import { openDatabase } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');

test('法语语音文本规范化：省音空格、括号注释、斜杠展开与嘘音 h 保护', () => {
  assert.equal(normalizeFrenchForSpeech("l’ université"), "l'université");
  assert.equal(normalizeFrenchForSpeech("une boîte (de conserve)"), "une boîte");
  assert.equal(normalizeFrenchForSpeech("un/une architecte"), "un architecte, une architecte");
  assert.equal(normalizeFrenchForSpeech("les haricots verts", { hAspire: true }), "les haricots verts");
  assert.equal(normalizeFrenchForSpeech("un étudiant, une étudiante"), "un étudiant, une étudiante");
});

test('非句子题音频复用：听写与呈现共享同一个规范朗读文本，不生额外音频', () => {
  const epicene = { lemma: 'journaliste', answer_display: 'un/une journaliste', gender: 'epicene', h_aspire: false };
  const first = speechTextForWord(epicene, { mode: 'audio_dictation', rng: () => 0.1 });
  const second = speechTextForWord(epicene, { mode: 'audio_dictation', rng: () => 0.9 });
  const present = speechTextForWord(epicene, { mode: 'present' });
  assert.equal(present.text, 'un journaliste, une journaliste');
  assert.equal(first.text, present.text);
  assert.equal(second.text, present.text);
});

test('同音词消歧：已学词库存在 verre/vert 或 mer/mère 时返回消歧中文', () => {
  const verre = { id: 'w-verre', lemma: 'verre', sense_zh: '玻璃杯' };
  const vert = { id: 'w-vert', lemma: 'vert', sense_zh: '绿色的' };
  const unique = { id: 'w-table', lemma: 'table', sense_zh: '桌子' };
  assert.equal(findHomophoneDisambig(verre, [verre, vert, unique]), '玻璃杯');
  assert.equal(findHomophoneDisambig(unique, [verre, vert, unique]), null);
});

test('TTS 缓存、单飞去重与降级升级机制', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-tts-'));
  let synthCalls = 0;
  const tts = createTtsService({
    dataDir: tmpDir,
    webRoot: WEB_ROOT,
    synthesizeImpl: async ({ text, voice, tier, edgeFile, piperFile, prefer }) => {
      synthCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (prefer === 'piper') {
        fs.writeFileSync(piperFile, Buffer.alloc(64, 1));
        return { file: piperFile, mime: 'audio/wav', provider: 'piper' };
      }
      fs.writeFileSync(edgeFile, Buffer.from(`edge:${voice.id}:${tier}:${text}`));
      return { file: edgeFile, mime: 'audio/mpeg', provider: 'edge' };
    },
  });

  try {
    assert.equal(tts.isAvailable(), true);
    assert.equal(resolveVoice('HENRI').id, 'henri');
    assert.equal(resolveVoice('vivienne').id, 'denise');
    assert.equal(resolveVoice('unknown').id, 'denise');
    assert.equal(resolveTier('slow'), 'slow');
    assert.equal(resolveTier('dictee'), 'dictee');
    assert.equal(resolveTier('other'), 'normal');

    for (const voice of tts.status().voices) {
      assert.ok(['denise', 'henri', 'eloise'].includes(voice.id));
    }

    // 并发同文本同档位只触发一次合成
    const [a, b] = await Promise.all([
      tts.synthesize({ text: 'un ami', voice: 'denise', tier: 'normal' }),
      tts.synthesize({ text: 'un ami', voice: 'denise', tier: 'normal' }),
    ]);
    assert.equal(synthCalls, 1);
    assert.equal(a.provider, 'edge');
    assert.equal(b.file, a.file);

    // 再次请求直接命中磁盘缓存
    const hit = await tts.synthesize({ text: 'un ami', voice: 'denise', tier: 'normal' });
    assert.equal(hit.cached, true);
    assert.equal(synthCalls, 1);

    // Piper 兜底文件后续可在 upgradeFallback=true 时升级为 Edge
    const piperFirst = await tts.synthesize({ text: 'bonjour', voice: 'denise', tier: 'slow', prefer: 'piper' });
    assert.equal(piperFirst.provider, 'piper');
    assert.equal(synthCalls, 2);

    const upgraded = await tts.synthesize({ text: 'bonjour', voice: 'denise', tier: 'slow', upgradeFallback: true, prefer: 'edge' });
    assert.equal(upgraded.provider, 'edge');
    assert.equal(synthCalls, 3);

    const key = cacheKeyFor({ voiceId: 'denise', tier: 'slow', text: 'bonjour' });
    assert.ok(fs.existsSync(path.join(tts.cacheDir, `${key}.mp3`)));

    const st = tts.status();
    assert.equal(st.default_voice, 'denise');
    assert.equal(st.edge_cached, 2);
  } finally {
    tts.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('迁移 v16/v17：默认声线为单语法语 denise（兼容旧 vivienne 自动迁移）且无 MultilingualNeural', async () => {
  const { TTS_VOICES } = await import('../server/tts.mjs');
  for (const voice of Object.values(TTS_VOICES)) {
    if (voice.lang === 'zh') {
      assert.ok(voice.edgeVoice.startsWith('zh-CN-'));
    } else {
      assert.ok(voice.edgeVoice.startsWith('fr-FR-'));
    }
    assert.ok(!voice.edgeVoice.includes('Multilingual'), `禁止使用会误判短词语种的 Multilingual 声线: ${voice.edgeVoice}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'francais-v17-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  try {
    const settings = db.prepare("SELECT key, value FROM settings WHERE key IN ('tts_voice', 'tts_rate', 'audio_autoplay', 'accent_shortcuts')").all();
    assert.equal(settings.length, 4);
    const voiceRow = settings.find((r) => r.key === 'tts_voice');
    assert.equal(JSON.parse(voiceRow.value), 'denise');
    const cols = db.prepare("PRAGMA table_info('question_attempts')").all().map((c) => c.name);
    assert.ok(cols.includes('response_ms'));
    assert.ok(cols.includes('effort'));
    assert.ok(cols.includes('zh_hint_used'));
    const content = createContent(path.join(WEB_ROOT, 'data'));
    hydrateContentFromDb(content, db);

    // 验证从 v16（vivienne）迁移至 v17 时自动转为 denise
    db.prepare('DELETE FROM schema_migrations WHERE version = 17').run();
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify('vivienne'), 'tts_voice');
  } finally {
    db.close();
  }

  const migratedDb = openDatabase(dbPath);
  try {
    const row = migratedDb.prepare("SELECT value FROM settings WHERE key = 'tts_voice'").get();
    assert.equal(JSON.parse(row.value), 'denise');
  } finally {
    migratedDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('听音默写过滤：屏蔽孤立超短同音虚词（如 en/y/à/et/ou/mais/dans），保留带冠词名词与正常多音节词', () => {
  const blockedSamples = [
    { id: 'w-en', lemma: 'en', answer_display: 'en', pos_raw: 'prép.', pos_label: '介词', sense_zh: '在……', accepted: ['en'] },
    { id: 'w-y', lemma: 'y', answer_display: 'y', pos_raw: 'adv.', sense_zh: '那儿', accepted: ['y'] },
    { id: 'w-a', lemma: 'à', answer_display: 'à', pos_raw: 'prép.', sense_zh: '在', accepted: ['à'] },
    { id: 'w-et', lemma: 'et', answer_display: 'et', pos_raw: 'conj.', sense_zh: '和', accepted: ['et'] },
    { id: 'w-ou', lemma: 'ou', answer_display: 'ou', pos_raw: 'conj.', sense_zh: '或', accepted: ['ou'] },
    { id: 'w-mais', lemma: 'mais', answer_display: 'mais', pos_raw: 'conj.', sense_zh: '但是', accepted: ['mais'] },
    { id: 'w-dans', lemma: 'dans', answer_display: 'dans', pos_raw: 'prép.', sense_zh: '在……内', accepted: ['dans'] },
  ];
  for (const w of blockedSamples) {
    assert.equal(isSuitableForAudioDictation(w), false, `${w.lemma} 不应单独出盲听默写`);
  }

  const allowedSamples = [
    { id: 'w-an', lemma: 'an', answer_display: 'un an', pos_raw: 'n.m.', gender: 'm', sense_zh: '年', accepted: ['un an'] },
    { id: 'w-the', lemma: 'thé', answer_display: 'le thé', pos_raw: 'n.m.', gender: 'm', sense_zh: '茶', accepted: ['le thé'] },
    { id: 'w-vin', lemma: 'vin', answer_display: 'le vin', pos_raw: 'n.m.', gender: 'm', sense_zh: '葡萄酒', accepted: ['le vin'] },
    { id: 'w-bonjour', lemma: 'bonjour', answer_display: 'bonjour', pos_raw: 'interj.', sense_zh: '你好', accepted: ['bonjour'] },
  ];
  for (const w of allowedSamples) {
    assert.equal(isSuitableForAudioDictation(w), true, `${w.answer_display} 应保留听音默写`);
  }

  // 同音消歧补充校验：en/an、mais/mes
  const enWord = blockedSamples[0];
  const anWord = allowedSamples[0];
  assert.equal(findHomophoneDisambig(enWord, [enWord, anWord]), '在……');
  assert.equal(findHomophoneDisambig(blockedSamples[5], [blockedSamples[5], { id: 'w-mes', lemma: 'mes', sense_zh: '我的' }]), '但是');

  // questions.mjs 集成校验：en 在 Stage 1 时排除 audio_dictation，但仍保留 dictation 不阻塞晋级
  const content = createContent(path.join(WEB_ROOT, 'data'));
  const knownWords = content.words.filter((w) => w.lesson_id <= 5);
  const lexicon = content.buildLexicon({ maxLesson: 5 });
  const enTypes = availableTypes({
    word: enWord,
    state: { stage: 1, introduced_at: '2026-11-01T00:00:00Z' },
    content, lexicon, knownWords, llmEnabled: false, ttsEnabled: true,
  });
  assert.equal(enTypes.includes('audio_dictation'), false);
  assert.equal(enTypes.includes('dictation'), true);
  assert.equal(buildQuestion({ word: enWord, state: { stage: 1 }, type: 'audio_dictation', content, lexicon, knownWords }), null);
});
