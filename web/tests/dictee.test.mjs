import test from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  openDatabase, initializeContent, applyCuratedSeed, dedupeMainLessonOverlapsWithL98,
  upsertSupplementaryNouns, upsertLesson97Vocabulary, lockLesson98ForDrill,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createAdminService } from '../server/admin.mjs';
import { createLLM } from '../server/llm.mjs';
import { createTtsService } from '../server/tts.mjs';
import { createRouter } from '../server/api.mjs';
import {
  DICTEE_AUDIO_CONFIG, DICTEE_ANNOUNCEMENTS, FRENCH_PUNCTUATION_SPEECH,
  FRENCH_FINAL_PUNCTUATION_SPEECH, extractMpegFrames, makeSilentFrames,
  segmentWordsIntoRhythmicGroups, splitDicteeSentenceIntoUnits,
  synthesizeDicteeAudio, tokenizeDicteeSentence,
} from '../server/dictee-audio.mjs';
import { createDicteeService, MAX_OUT_OF_SCOPE_WORDS } from '../server/dictee.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(WEB_ROOT, 'data');
const PUBLIC_DIR = path.join(WEB_ROOT, 'public');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

// 构造带有 ID3v2 头 + 合法 MPEG-2 24kHz 48kbps Mono (144 字节/帧 = 24ms) 的合成测试 MP3 Buffer
function makeFakeEdgeMp3(frameCount = 4, tagByte = 0x11) {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]); // 10B empty ID3v2
  const frames = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = Buffer.alloc(144, tagByte);
    f[0] = 0xff;
    f[1] = 0xf3;
    f[2] = 0x64;
    f[3] = 0xc4;
    frames.push(f);
  }
  return Buffer.concat([id3, ...frames]);
}

function makeEnv({ llmMock = true, fetchImpl = null, envExtra = {}, courseAudioDirs = null } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-dictee-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const content = createContent(DATA_DIR);
  const db = openDatabase(dbPath);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  upsertLesson97Vocabulary(db, content.lesson97Seed);
  lockLesson98ForDrill(db);
  hydrateContentFromDb(content, db);

  const env = llmMock
    ? { LLM_MOCK: '1', ...envExtra }
    : { LLM_MOCK: '0', GEMINI_API_KEY: 'test-key-dictee', LLM_TIMEOUT_MS: '5000', ...envExtra };
  const llm = createLLM({ db, logger, env, fetchImpl: fetchImpl || globalThis.fetch });

  const ttsCalls = [];
  const tts = createTtsService({
    dataDir: tmpDir,
    webRoot: WEB_ROOT,
    logger,
    env: { ...process.env, TTS_DISABLED: '0' },
    synthesizeImpl: async (opts) => {
      ttsCalls.push({ text: opts.text, voice: opts.voice.id, tier: opts.tier, scope: opts.scope });
      const frames = opts.scope === 'sentence' ? 10 : 3;
      const buf = makeFakeEdgeMp3(frames, opts.scope === 'sentence' ? 0x22 : 0x33);
      fs.mkdirSync(path.dirname(opts.edgeFile), { recursive: true });
      fs.writeFileSync(opts.edgeFile, buf);
      return { file: opts.edgeFile, mime: 'audio/mpeg', provider: 'edge' };
    },
  });

  const dictee = createDicteeService({
    db, content, llm, tts, logger, dataDir: tmpDir,
    ...(courseAudioDirs !== null ? { courseAudioDirs } : {}),
  });
  const services = createServices({ db, content, logger, llm, tts });
  const admin = createAdminService({ db, content, services, logger, llm });
  const router = createRouter({
    services,
    admin,
    content,
    db,
    logger,
    llm,
    tts,
    dictee,
    config: {
      version: '2.10.0',
      publicDir: PUBLIC_DIR,
      dataDir: tmpDir,
      logDir: path.join(tmpDir, 'logs'),
      debugEnv: false,
      accessToken: '',
      corsOrigins: [],
    },
  });

  return {
    tmpDir,
    db,
    content,
    llm,
    tts,
    ttsCalls,
    dictee,
    router,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function invokeRouter(router, {
  method = 'GET',
  url = '/api/dictee/sessions',
  headers = {},
  body = undefined,
} = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {
    host: '127.0.0.1:8123',
    'x-requested-with': 'francais-review',
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  };
  req.socket = { remoteAddress: '127.0.0.1', encrypted: false };
  req.destroy = () => {};

  const outHeaders = {};
  const chunks = [];
  let finished = false;
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) { outHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return outHeaders[String(k).toLowerCase()]; },
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) outHeaders[String(k).toLowerCase()] = v;
    },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      if (!finished) { finished = true; resolveDone(); }
    },
  };

  const p = router.handler(req, res);
  queueMicrotask(() => {
    if (body !== undefined) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      req.emit('data', Buffer.from(payload, 'utf8'));
    }
    req.emit('end');
  });

  await Promise.all([p, donePromise]);
  const buffer = Buffer.concat(chunks);
  const text = buffer.toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.statusCode, headers: outHeaders, text, json, buffer };
}

test('第 2 段逐词拆分与标点彻底隔离：保留省音与连字符词，6 种标点独立成 token', () => {
  const tokens = tokenizeDicteeSentence("Aujourd'hui, l'homme porte un t-shirt : est-ce joli ? Oui ! Vraiment ; fin.");
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.text);
  const puncts = tokens.filter((t) => t.kind === 'punct');

  assert.deepEqual(words, ["Aujourd'hui", "l'homme", 'porte', 'un', 't-shirt', 'est-ce', 'joli', 'Oui', 'Vraiment', 'fin']);
  assert.deepEqual(puncts.map((p) => p.text), [',', ':', '?', '!', ';', '.']);
  assert.deepEqual(puncts.map((p) => p.speech), [
    FRENCH_PUNCTUATION_SPEECH[','],
    FRENCH_PUNCTUATION_SPEECH[':'],
    FRENCH_PUNCTUATION_SPEECH['?'],
    FRENCH_PUNCTUATION_SPEECH['!'],
    FRENCH_PUNCTUATION_SPEECH[';'],
    FRENCH_PUNCTUATION_SPEECH['.'],
  ]);
});

test('第 2 段法语意群节奏分段：à / en / de / un / sa 等功能词不孤立成词，对齐 S9 真人听写分段', () => {
  const s9Sentences = [
    'Les soldes d’hiver sont là !',
    'Marie a beaucoup de goût pour la mode et elle va au centre commercial avec sa mère.',
    "Dans le premier magasin, elle trouve un joli jean bleu en promotion, mais elle n'a pas de chance : il n'est pas disponible en sa taille.",
    'À côté, dans la boutique de chaussures, Marie achète des bottes noires.',
    'Marie est très contente de ses achats !',
  ];

  const allGroups = [];
  const allUnits = [];
  for (let i = 0; i < s9Sentences.length; i += 1) {
    const units = splitDicteeSentenceIntoUnits(s9Sentences[i], { isLastSentence: i === s9Sentences.length - 1 });
    assert.ok(units.length >= 1);
    for (const u of units) {
      allUnits.push(u);
      for (const g of u.groups) {
        allGroups.push(g);
        assert.ok(g.length >= 2, `意群不得退化为单音节/孤立单字：${JSON.stringify(g)}`);
      }
    }
  }

  const groupTexts = allGroups.map((g) => g.join(' ').toLowerCase());
  for (const phrase of ['beaucoup de goût', 'pour la mode', 'au centre commercial', 'en promotion', 'pas de chance', 'en sa taille', 'à côté', 'de ses achats']) {
    assert.ok(groupTexts.some((t) => t.includes(phrase)), `核心短语「${phrase}」应保持连读意群不被拆断，实际意群：${JSON.stringify(groupTexts)}`);
  }

  // 非最后分句的非逗号结尾意群使用逗号后缀以触发法语延续升调
  const multiGroupUnit = allUnits.find((u) => u.groups.length >= 2 && u.endPunct === '.');
  assert.ok(multiGroupUnit);
  assert.ok(multiGroupUnit.groupSpeeches[0].endsWith(','), '意群中间段应带逗号触发延续升调');

  // 末句末分句标点应带 final 提示
  const lastUnit = allUnits[allUnits.length - 1];
  assert.equal(lastUnit.endPunct, '!');
  assert.equal(lastUnit.endPunctSpeech, FRENCH_FINAL_PUNCTUATION_SPEECH['!']);

  // 短句独立测试与边界保护
  assert.deepEqual(segmentWordsIntoRhythmicGroups(['à']), [['à']]);
  assert.deepEqual(segmentWordsIntoRhythmicGroups(['Il', 'va', 'à', 'Paris']), [['Il', 'va', 'à', 'Paris']]);
});

test('纯 JS MPEG 帧解析与三段式听写 MP3 无损拼接：帧边界严密、独立读标点且缓存有界', async () => {
  const sampleMp3 = makeFakeEdgeMp3(5);
  const extracted = extractMpegFrames(sampleMp3);
  assert.equal(extracted.frameCount, 5);
  assert.equal(extracted.buffer.length, 5 * 144);
  assert.equal(extracted.durationMs, 120);

  assert.equal(DICTEE_AUDIO_CONFIG.wordGapMs, 320);

  const silence = makeSilentFrames(480, extracted.headerInfo);
  assert.equal(silence.frameCount, 20);
  assert.equal(silence.buffer.length, 20 * 144);
  assert.equal(silence.durationMs, 480);

  const env = makeEnv();
  try {
    const synthRes = await synthesizeDicteeAudio({
      sessionId: 'dictee_unit_01',
      sentences: ['Il porte un manteau.', 'Tu aimes le café ?'],
      voice: 'denise',
      tts: env.tts,
      dataDir: env.tmpDir,
      config: { ...DICTEE_AUDIO_CONFIG, maxCachedFiles: 2 },
    });

    assert.equal(fs.existsSync(synthRes.audioPath), true);
    const outBytes = fs.readFileSync(synthRes.audioPath);
    assert.equal(outBytes.length % 144, 0, '拼接输出必须是精确的 MPEG-2 144 字节帧整数倍');
    const reExtracted = extractMpegFrames(outBytes);
    assert.equal(reExtracted.buffer.length, outBytes.length, '全部输出字节都应是合法 MPEG 帧');
    assert.ok(synthRes.durationMs >= 15_000, '三段加第 2 段每句两遍与停顿总时长应明显高于单次全文');

    // 验证开篇提示 + 第 1 段常速整句 + 第 2 段 dictee(-10%) 节奏组 + 独立标点合成
    const wordSynths = env.ttsCalls.filter((c) => c.scope === 'word');
    const sentNormalSynths = env.ttsCalls.filter((c) => c.scope === 'sentence' && c.tier === 'normal');
    const sentDicteeSynths = env.ttsCalls.filter((c) => c.scope === 'sentence' && c.tier === 'dictee');
    assert.equal(sentNormalSynths.length, 2, '第 1 段两句各合成一次（第 3 段直接复用帧缓冲不重复调 TTS）');
    assert.equal(sentDicteeSynths.length, 2, '第 2 段按节奏组以 dictee(-10%) 档位合成');
    assert.ok(wordSynths.some((c) => c.text === DICTEE_ANNOUNCEMENTS.title));
    assert.ok(wordSynths.some((c) => c.text === DICTEE_ANNOUNCEMENTS.part1));
    assert.ok(wordSynths.some((c) => c.text === DICTEE_ANNOUNCEMENTS.part2));
    assert.ok(wordSynths.some((c) => c.text === DICTEE_ANNOUNCEMENTS.part3));
    assert.ok(wordSynths.some((c) => c.text === 'point'));
    assert.ok(wordSynths.some((c) => c.text === "point d'interrogation final"));
    assert.equal(wordSynths.some((c) => c.text === 'un' || c.text === 'le'), false, '绝不再拆出孤立冠词/功能词单独合成');
    assert.ok(wordSynths.every((c) => c.tier === 'normal'), '提示语与标点保持 normal 语速');

    // 校验有界缓存清理（maxCachedFiles = 2）
    await synthesizeDicteeAudio({
      sessionId: 'dictee_unit_02',
      sentences: ['Bonjour.'],
      voice: 'denise',
      tts: env.tts,
      dataDir: env.tmpDir,
      config: { ...DICTEE_AUDIO_CONFIG, maxCachedFiles: 2 },
    });
    await synthesizeDicteeAudio({
      sessionId: 'dictee_unit_03',
      sentences: ['Merci !'],
      voice: 'denise',
      tts: env.tts,
      dataDir: env.tmpDir,
      config: { ...DICTEE_AUDIO_CONFIG, maxCachedFiles: 2 },
    });
    const dicteeFiles = fs.readdirSync(path.join(env.tmpDir, 'audio_cache', 'dictee')).filter((n) => n.endsWith('.mp3'));
    assert.equal(dicteeFiles.length, 2, '超出 maxCachedFiles 上限应自动淘汰旧音频文件');
  } finally {
    env.close();
  }
});

test('听写严格仅限主课词表与 ≤ 3 超纲门禁：超纲 > 3 自动重试，L98 补充名词全标超纲且补齐中文释义', async () => {
  let attempt = 0;
  let forceExceed = false;
  let exactlyFourMode = false;
  const env = makeEnv({
    llmMock: false,
    fetchImpl: async (_url, init) => {
      attempt += 1;
      const body = JSON.parse(init.body);
      const userText = String(body.messages[1].content);
      if (exactlyFourMode) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    title: '恰好四个超纲篇',
                    sentences: [
                      'Julie aime le milk-shake, le homard, le sirop et le cassis.',
                      'Nous aimons la musique.',
                    ],
                    passage_zh: '朱莉喜欢奶昔、龙虾、糖浆和黑加仑。我们喜欢音乐。',
                    out_of_scope_glossary: [],
                  }),
                },
              }],
              usage: { total_tokens: 90 },
            };
          },
        };
      }
      if (attempt === 1) {
        assert.ok(!userText.includes('上次超纲过多'));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    title: '超纲重试篇',
                    sentences: [
                      "Aujourd'hui, astronaute xylophone parapluie crocodile téléphone mangue.",
                      'Nous aimons la musique.',
                    ],
                    passage_zh: '测试超纲',
                    out_of_scope_glossary: [],
                  }),
                },
              }],
              usage: { total_tokens: 100 },
            };
          },
        };
      }
      if (!forceExceed) {
        assert.match(userText, /上次超纲过多/);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    title: '合规重构篇',
                    sentences: [
                      'Pascal parle français avec son ami chinois.',
                      'Nous aimons la musique, un homard et un xylophone.',
                    ],
                    passage_zh: '帕斯卡尔和他的中国朋友说法语。我们喜欢音乐、一只龙虾和一架木琴。',
                    out_of_scope_glossary: [{ word: 'xylophone', zh: '木琴' }],
                  }),
                },
              }],
              usage: { total_tokens: 110 },
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  title: '仍超纲篇',
                  sentences: [
                    'Voici un astronaute avec un xylophone et un parapluie.',
                    'Voici un crocodile, un hélicoptère et un thermostat.',
                  ],
                  passage_zh: '失败',
                  out_of_scope_glossary: [],
                }),
              },
            }],
            usage: { total_tokens: 90 },
          };
        },
      };
    },
  });

  try {
    assert.equal(MAX_OUT_OF_SCOPE_WORDS, 3);
    const l98ExampleWords = ['milk-shake', 'mayonnaise', 'homard', 'sirop', 'bifteck', 'nappe', 'cassis'];

    // 1. 即使第 98 课所有种子都在库内，听写抽词池与已知词表也绝不包含 L98 补充词
    for (const topic of ['random', 'shopping', 'food', 'daily']) {
      const sampled = env.dictee.sampleWordsForTopic(topic, 45);
      assert.ok(sampled.length >= 25);
      for (const forbidden of l98ExampleWords) {
        assert.equal(
          sampled.some((w) => String(w.lemma || '').toLowerCase() === forbidden),
          false,
          `${topic} 抽词不得混入第 98 课未学补充词 ${forbidden}`,
        );
      }
    }

    const dicteeLexicon = env.dictee.buildFullDicteeLexicon();
    const checkMontaubanWords = env.content.checkFrench(
      'Avec un milk-shake, de la mayonnaise, du homard, du sirop, un bifteck, une nappe et du cassis.',
      dicteeLexicon,
      { allowProper: true },
    );
    for (const w of l98ExampleWords) {
      assert.ok(checkMontaubanWords.unknown.includes(w), `非主课词 ${w} 必须标为超纲词`);
    }

    // 2. 超纲 > 3 时自动重试一次；本地抓出的 L98 词 homard 自动补全中文释义，LLM 给出的 xylophone 保留木琴
    const created = await env.dictee.createSession({ topic: 'shopping', lengthPreset: 'short' });
    assert.equal(attempt, 2, '超纲 > 3 个词应自动反馈重试一次');
    assert.ok(created.out_of_scope_count <= MAX_OUT_OF_SCOPE_WORDS);
    assert.equal(Array.isArray(created.out_of_scope), true, '提交前即应返回超纲词清单供听写前预习');
    assert.ok(created.out_of_scope.some((item) => item.word === 'xylophone' && item.zh === '木琴'));
    assert.ok(created.out_of_scope.some((item) => item.word === 'homard' && item.zh.includes('龙虾')), '本地检出的超纲词应自动兜底补全中文释义');
    assert.equal(created.passage_fr, undefined, '未批改前严格隐藏原文');

    // 3. 超过 3 个（恰好 4 个如 milk-shake/homard/sirop/cassis）经过重试仍 > 3 时严格 422 拦截
    exactlyFourMode = true;
    await assert.rejects(
      () => env.dictee.createSession({ topic: 'food', lengthPreset: 'short' }),
      (err) => err?.message === 'dictee_too_many_out_of_scope' && err?.status === 422,
    );
    exactlyFourMode = false;

    forceExceed = true;
    await assert.rejects(
      () => env.dictee.createSession({ topic: 'daily', lengthPreset: 'short' }),
      (err) => err?.message === 'dictee_too_many_out_of_scope' && err?.status === 422,
    );

    // 4. 导入扩展主课词（L7–L11）后，第 10、11 课主课词进入听写词库，但第 98 课依然排除
    const curatedSeed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'curated_seed.json'), 'utf8'));
    applyCuratedSeed(env.db, curatedSeed);
    dedupeMainLessonOverlapsWithL98(env.db);
    hydrateContentFromDb(env.content, env.db);
    const l1011Lexicon = env.dictee.buildFullDicteeLexicon();
    assert.equal(env.content.checkFrench('Un sourire agréable et un café.', l1011Lexicon, { allowProper: true }).unknown.length, 0);
    assert.ok(env.content.checkFrench('Un homard et un sirop.', l1011Lexicon, { allowProper: true }).unknown.includes('homard'));
  } finally {
    env.close();
  }
});

test('听写 HTTP 全流程：生成、防泄密隐藏原文、Range 206 流式播放、手写照/打字双提交与历史记录', async () => {
  const env = makeEnv({ llmMock: true });
  try {
    // 1. 生成中篇（6 句）听写
    const createRes = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/dictee/sessions',
      headers: { 'Content-Type': 'application/json' },
      body: { topic: 'food', length_preset: 'medium', voice: 'denise' },
    });
    assert.equal(createRes.status, 200);
    const sid = createRes.json.id;
    assert.ok(sid.startsWith('dictee_'));
    assert.equal(createRes.json.status, 'ready');
    assert.equal(createRes.json.sentence_count, 6);
    assert.equal(Array.isArray(createRes.json.out_of_scope), true, 'HTTP 生成接口提交前应携带超纲词数组');
    assert.equal(createRes.json.out_of_scope.length, createRes.json.out_of_scope_count);
    assert.equal(createRes.json.passage_fr, undefined, '提交前 API 绝不泄露出题原文');
    assert.equal(createRes.json.passage_zh, undefined);
    assert.ok(createRes.json.audio_url);

    // 2. HTTP Range 字节范围请求（206 Partial Content & 416 非法范围）
    const audioFull = await invokeRouter(env.router, {
      method: 'GET',
      url: createRes.json.audio_url,
    });
    assert.equal(audioFull.status, 200);
    assert.equal(audioFull.headers['content-type'], 'audio/mpeg');
    assert.equal(audioFull.headers['accept-ranges'], 'bytes');
    assert.ok(audioFull.buffer.length > 1000);

    const audioRange = await invokeRouter(env.router, {
      method: 'GET',
      url: createRes.json.audio_url,
      headers: { Range: 'bytes=0-287' },
    });
    assert.equal(audioRange.status, 206);
    assert.equal(audioRange.buffer.length, 288);
    assert.equal(audioRange.headers['content-range'], `bytes 0-287/${audioFull.buffer.length}`);

    const audioBadRange = await invokeRouter(env.router, {
      method: 'GET',
      url: createRes.json.audio_url,
      headers: { Range: `bytes=${audioFull.buffer.length + 100}-${audioFull.buffer.length + 200}` },
    });
    assert.equal(audioBadRange.status, 416);

    // 3. 验证空图/非法提交被拒绝
    const badSubmit = await invokeRouter(env.router, {
      method: 'POST',
      url: `/api/dictee/sessions/${sid}/submit`,
      headers: { 'Content-Type': 'application/json' },
      body: { submission_type: 'photo', images: [] },
    });
    assert.equal(badSubmit.status, 400);

    // 4. 提交 2 张手写照片 Data URL → 模拟 Gemini 4 OCR 与批改并解锁原文
    const fakePhoto = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA==';
    const submitRes = await invokeRouter(env.router, {
      method: 'POST',
      url: `/api/dictee/sessions/${sid}/submit`,
      headers: { 'Content-Type': 'application/json' },
      body: { submission_type: 'photo', images: [fakePhoto, fakePhoto] },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.status, 'graded');
    assert.equal(submitRes.json.submission_type, 'photo');
    assert.ok(typeof submitRes.json.score === 'number' && submitRes.json.score >= 0 && submitRes.json.score <= 100);
    assert.ok(submitRes.json.passage_fr && submitRes.json.passage_fr.length > 20, '批改后应展示标准原文');
    assert.ok(submitRes.json.grade?.breakdown?.accent);
    assert.equal(submitRes.json.grade?.sentences?.length, 6);

    // 5. 历史列表与详情持久化回看
    const listRes = await invokeRouter(env.router, { method: 'GET', url: '/api/dictee/sessions' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.sessions.length, 1);
    assert.equal(listRes.json.sessions[0].score, submitRes.json.score);

    // 6. 再创建一篇用键盘输入全对提交
    const create2 = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/dictee/sessions',
      headers: { 'Content-Type': 'application/json' },
      body: { topic: 'daily', length_preset: 'short' },
    });
    const rawRow = env.db.prepare('SELECT passage_fr FROM dictee_sessions WHERE id = ?').get(create2.json.id);
    const submit2 = await invokeRouter(env.router, {
      method: 'POST',
      url: `/api/dictee/sessions/${create2.json.id}/submit`,
      headers: { 'Content-Type': 'application/json' },
      body: { submission_type: 'text', typed_text: rawRow.passage_fr },
    });
    assert.equal(submit2.status, 200);
    assert.equal(submit2.json.score, 100);
    assert.equal(submit2.json.submission_type, 'text');
  } finally {
    env.close();
  }
});

test('Gemini 4 多模态请求载荷封装：image_url 数组正确送达 API 端点并解析成绩单', async () => {
  let capturedBody = null;
  const env = makeEnv({
    llmMock: false,
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      const userMsg = capturedBody.messages[1].content;
      if (!Array.isArray(userMsg)) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    title: '测试多模态短文',
                    sentences: ['Il parle français.', 'Tu aimes le café ?'],
                    passage_zh: '他说法语。你喜欢咖啡吗？',
                    out_of_scope_glossary: [],
                  }),
                },
              }],
              usage: { total_tokens: 60 },
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  recognized_text: 'Il porte une chemise. Tu aimes le cafe ?',
                  score: 96,
                  breakdown: {
                    spelling: { count: 0, deduction: 0 },
                    accent: { count: 1, deduction: 4 },
                    agreement: { count: 0, deduction: 0 },
                    punctuation: { count: 0, deduction: 0 },
                    missing_extra: { count: 0, deduction: 0 },
                  },
                  sentences: [
                    { index: 1, expected: 'Il parle français.', actual: 'Il parle français.', perfect: true, issues: [] },
                    {
                      index: 2,
                      expected: 'Tu aimes le café ?',
                      actual: 'Tu aimes le cafe ?',
                      perfect: false,
                      issues: [{ category: 'accent', expected: 'café', actual: 'cafe', note_zh: '漏写闭音符 é' }],
                    },
                  ],
                  overall_feedback_zh: '整体非常准确，仅 café 漏写重音。',
                }),
              },
            }],
            usage: { total_tokens: 180 },
          };
        },
      };
    },
  });

  try {
    const sess = await env.dictee.createSession({ topic: 'random', lengthPreset: 'short' });
    const imgUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
    const graded = await env.dictee.submitAnswer(sess.id, {
      submissionType: 'photo',
      images: [imgUrl],
    });
    assert.equal(capturedBody.model, 'gemini-4-hydrogen');
    assert.equal(capturedBody.reasoning_effort, 'low');
    assert.ok(Array.isArray(capturedBody.messages[1].content));
    assert.equal(capturedBody.messages[1].content[0].type, 'text');
    assert.equal(capturedBody.messages[1].content[1].type, 'image_url');
    assert.equal(capturedBody.messages[1].content[1].image_url.url, imgUrl);
    assert.equal(graded.score, 96);
    assert.equal(graded.grade.breakdown.accent.count, 1);
  } finally {
    env.close();
  }
});

test('听写批改只判定逗号/问号/感叹号/分号，自动过滤手写误点与句号相关错题并退还扣分', async () => {
  let sentSystemPrompt = '';
  const env = makeEnv({
    llmMock: false,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentSystemPrompt = String(body.messages?.find((m) => m.role === 'system')?.content || '');
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  recognized_text: 'Un. pantalon, tu viens. Oui. Bonjour. Un; deux',
                  score: 80,
                  breakdown: {
                    spelling: { count: 1, deduction: 2 },
                    accent: { count: 0, deduction: 0 },
                    agreement: { count: 0, deduction: 0 },
                    punctuation: { count: 6, deduction: 18 },
                    missing_extra: { count: 0, deduction: 0 },
                  },
                  sentences: [
                    {
                      index: 1,
                      expected: 'Un pantalon.',
                      actual: 'Un. pantalon',
                      perfect: false,
                      issues: [
                        { category: 'punctuation', expected: 'Un pantalon', actual: 'Un. pantalon', note_zh: '中间多写句号' },
                        { category: 'punctuation', expected: 'pantalon.', actual: 'pantalon', note_zh: '句末漏写句号' },
                      ],
                    },
                    {
                      index: 2,
                      expected: 'En promotion.',
                      actual: 'En. promotion.',
                      perfect: false,
                      issues: [
                        { category: 'spelling', expected: 'En promotion', actual: 'En. promotion', note_zh: '多余句点误判为拼写错' },
                      ],
                    },
                    {
                      index: 3,
                      expected: 'Alors, tu viens ?',
                      actual: 'Alors tu viens.',
                      perfect: false,
                      issues: [
                        { category: 'punctuation', expected: 'Alors,', actual: 'Alors', note_zh: '漏写逗号' },
                        { category: 'punctuation', expected: 'viens ?', actual: 'viens.', note_zh: '问号误写为句号' },
                      ],
                    },
                    {
                      index: 4,
                      expected: 'Super ! Un ; deux.',
                      actual: 'Super. Un deux',
                      perfect: false,
                      issues: [
                        { category: 'punctuation', expected: 'Super !', actual: 'Super.', note_zh: '漏写感叹号' },
                        { category: 'punctuation', expected: 'Un ;', actual: 'Un', note_zh: '漏写分号' },
                      ],
                    },
                  ],
                  overall_feedback_zh: '测试。',
                }),
              },
            }],
            usage: { total_tokens: 90 },
          };
        },
      };
    },
  });

  try {
    const res = await env.llm.gradeDicteeSubmission({
      passageFr: 'Un pantalon. En promotion. Alors, tu viens ? Super ! Un ; deux.',
      sentences: ['Un pantalon.', 'En promotion.', 'Alors, tu viens ?', 'Super ! Un ; deux.'],
      submissionType: 'photo',
      images: ['data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='],
    });

    assert.equal(res.available, true);
    assert.ok(sentSystemPrompt.includes('仅判断逗号 ,、问号 ?、感叹号 !、分号 ;'));
    assert.ok(sentSystemPrompt.includes('忽略纸面噪点、墨点'));

    // 第 1、2 句的句号/误点错题已全部清空并自动转为 perfect=true
    assert.equal(res.data.sentences[0].perfect, true);
    assert.equal(res.data.sentences[0].issues.length, 0);
    assert.equal(res.data.sentences[1].perfect, true);
    assert.equal(res.data.sentences[1].issues.length, 0);

    // 第 3、4 句保留 , / ? / ! / ; 共 4 条有效标点错题
    assert.equal(res.data.sentences[2].perfect, false);
    assert.equal(res.data.sentences[2].issues.length, 2);
    assert.equal(res.data.sentences[3].perfect, false);
    assert.equal(res.data.sentences[3].issues.length, 2);

    // spelling 被误判的 1 条句点错已清零并退分（2 分）；punctuation 从 6->4 条并按比例退还 6 分（18->12）
    assert.deepEqual(res.data.breakdown.spelling, { count: 0, deduction: 0 });
    assert.deepEqual(res.data.breakdown.punctuation, { count: 4, deduction: 12 });
    assert.equal(res.data.score, 88);
  } finally {
    env.close();
  }
});

test('课内与课外分栏、7 篇课内种子自动导入、NFD/NFC 音频 Range 读取及统一批改/重置闭环', async () => {
  const courseAudioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-dictee-course-audio-'));
  // 模拟 Windows 目录下的 NFD 命名音频（e + \u0301）
  const nfdAudioPath = path.join(courseAudioDir, 'S9-dicte\u0301e.mp3');
  const fakeCourseMp3 = makeFakeEdgeMp3(6, 0x55);
  fs.writeFileSync(nfdAudioPath, fakeCourseMp3);

  const env = makeEnv({ llmMock: true, courseAudioDirs: [courseAudioDir] });
  try {
    // 插入一条旧版不显式指定 category 的记录，应默认归入 extra_sessions
    env.db.prepare(`
      INSERT INTO dictee_sessions (
        id, topic, length_preset, title, passage_fr, passage_zh,
        sentences_json, target_words_json, out_of_scope_json,
        audio_file, audio_duration_ms, voice, status, created_at
      ) VALUES ('legacy-extra-1', 'random', 'short', '旧版课外 AI 听写', 'Salut Paul.', '你好保罗。',
        '["Salut Paul."]', '[]', '[]', '', 1200, 'denise', 'ready', '2026-01-01T00:00:00.000Z')
    `).run();

    const listRes = await invokeRouter(env.router, { method: 'GET', url: '/api/dictee/sessions' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.in_course_sessions.length, 7);
    assert.deepEqual(
      listRes.json.in_course_sessions.map((s) => s.id),
      ['course-s7', 'course-s8', 'course-s9', 'course-s10', 'course-s11-1', 'course-s11-2', 'course-s12'],
    );
    assert.deepEqual(
      listRes.json.in_course_sessions.map((s) => s.lesson_no),
      [7, 8, 9, 10, 11, 11, 12],
    );

    // 已有旧记录自动归入 extra_sessions，并与默认 sessions 一致
    assert.equal(listRes.json.extra_sessions.length, 1);
    assert.equal(listRes.json.extra_sessions[0].id, 'legacy-extra-1');
    assert.equal(listRes.json.extra_sessions[0].category, 'extra');
    assert.equal(listRes.json.sessions.length, 1);

    const s9Meta = listRes.json.in_course_sessions.find((s) => s.id === 'course-s9');
    assert.equal(s9Meta.category, 'in_course');
    assert.equal(s9Meta.audio_available, true);

    // 未作答前严格隐藏原文与参考译文
    const detailBefore = await invokeRouter(env.router, { method: 'GET', url: '/api/dictee/sessions/course-s9' });
    assert.equal(detailBefore.status, 200);
    assert.equal(detailBefore.json.category, 'in_course');
    assert.equal(detailBefore.json.passage_fr, undefined);
    assert.equal(detailBefore.json.passage_zh, undefined);
    assert.ok(detailBefore.json.audio_url);

    // NFD/NFC 音频兼容读取与 206 Range 切片流式传输
    const rangeRes = await invokeRouter(env.router, {
      method: 'GET',
      url: '/api/dictee/sessions/course-s9/audio',
      headers: { range: 'bytes=0-143' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.buffer.length, 144);
    assert.equal(rangeRes.headers['Content-Range'] || rangeRes.headers['content-range'], `bytes 0-143/${fakeCourseMp3.length}`);

    // 课内听写采用完全相同的批改接口：1) 手写照片批改
    const fakePhoto = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const gradePhoto = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/dictee/sessions/course-s9/submit',
      headers: { 'Content-Type': 'application/json' },
      body: { submission_type: 'photo', images: [fakePhoto] },
    });
    assert.equal(gradePhoto.status, 200);
    assert.equal(gradePhoto.json.status, 'graded');
    assert.equal(gradePhoto.json.category, 'in_course');
    assert.equal(gradePhoto.json.grade?.sentences?.length, 16);
    assert.ok(gradePhoto.json.passage_fr.includes('Aujourd’hui, c’est le premier jour des soldes.'));

    // 重置课内听写为盲听状态后，再用键盘完全原文重提交应得 100 分
    const resetRes = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/dictee/sessions/course-s9/reset',
      headers: { 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.status, 'ready');
    assert.equal(resetRes.json.passage_fr, undefined);

    const rawS9 = env.db.prepare('SELECT passage_fr FROM dictee_sessions WHERE id = ?').get('course-s9');
    const gradeText = await invokeRouter(env.router, {
      method: 'POST',
      url: '/api/dictee/sessions/course-s9/submit',
      headers: { 'Content-Type': 'application/json' },
      body: { submission_type: 'text', typed_text: rawS9.passage_fr },
    });
    assert.equal(gradeText.status, 200);
    assert.equal(gradeText.json.status, 'graded');
    assert.equal(gradeText.json.score, 100);
    assert.equal(gradeText.json.submission_type, 'text');
  } finally {
    env.close();
    fs.rmSync(courseAudioDir, { recursive: true, force: true });
  }
});
