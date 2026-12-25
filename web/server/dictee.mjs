/**
 * 文章听写（Dictée）服务：
 * - 严格仅从主课词表（`lesson_id < 90`，即第 1–11 课及以上主课）抽词（25–40 词），不纳入第 97/98 课补充词
 * - 调用 Gemini 4 / DeepSeek 生成适中难度法语短文，严格校验超纲词 ≤ 3 个（超限自动重试最多 2 次）
 * - 一次性合成并合并三段式单文件 MP3（提交前严格隐藏原文）
 * - 接收 1–3 张手写照或打字文本，AI OCR 转写 + 百分制五维批改，持久化历史记录
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tokenizeFrench } from './text.mjs';
import { safeJsonArray, safeJsonObject, shuffle } from './utils.mjs';
import { synthesizeDicteeAudio, DICTEE_AUDIO_CONFIG } from './dictee-audio.mjs';

export const DICTEE_TOPICS = {
  random: {
    id: 'random',
    label: '全库综合随机',
    desc: '混合第 1–11 课全部主课核心词汇随机出文（不含第 98 课扩展词）',
  },
  shopping: {
    id: 'shopping',
    label: '购物与穿搭',
    desc: '侧重第 9、10 课购物穿搭与外貌主课词汇，辅以其他主课词',
  },
  food: {
    id: 'food',
    label: '饮食与生活',
    desc: '侧重第 8 课与第 4–6 课餐饮及日常生活主课词，辅以其他主课词',
  },
  daily: {
    id: 'daily',
    label: '日常社交与居住',
    desc: '侧重第 1–7 课与第 11 课日常交流、学校与居住环境主课高频词',
  },
};

export const DICTEE_LENGTHS = {
  short: { id: 'short', label: '短篇（4 句）', sentenceCount: 4, sampleWords: 25 },
  medium: { id: 'medium', label: '中篇（6 句 · 推荐）', sentenceCount: 6, sampleWords: 32 },
  long: { id: 'long', label: '长篇（8 句）', sentenceCount: 8, sampleWords: 40 },
};

export const MAX_OUT_OF_SCOPE_WORDS = 3;

const COMMON_CONJUGATED_GLOSSARY = {
  arrive: '到达，来临（arriver）',
  arrivent: '到达，来临（arriver）',
  arrivons: '到达，来临（arriver）',
  arrivez: '到达，来临（arriver）',
  écoute: '听（écouter）',
  écoutes: '听（écouter）',
  écoutons: '听（écouter）',
  écoutez: '听（écouter）',
  écoutent: '听（écouter）',
  écouter: '听',
  met: '放；穿（mettre）',
  mets: '放；穿（mettre）',
  mettons: '放；穿（mettre）',
  mettez: '放；穿（mettre）',
  mettent: '放；穿（mettre）',
  mettre: '放；穿，戴',
  ouvre: '打开（ouvrir）',
  ouvres: '打开（ouvrir）',
  ouvrons: '打开（ouvrir）',
  ouvrez: '打开（ouvrir）',
  ouvrent: '打开（ouvrir）',
  ouvrir: '打开',
  rentre: '回家，回来（rentrer）',
  rentrons: '回家，回来（rentrer）',
  rentrez: '回家，回来（rentrer）',
  rentrent: '回家，回来（rentrer）',
  rentrer: '回家，回来',
  organiser: '组织，筹办',
  organisons: '组织，筹办（organiser）',
  organisez: '组织，筹办（organiser）',
  partager: '共用，分享',
  partage: '共用，分享（partager）',
  poser: '放下，放置',
  pose: '放下，放置（poser）',
  peint: '画，绘制（peindre）',
  peindre: '画，绘制',
  revient: '回来，恢复（revenir）',
  revenir: '回来，恢复',
};

const TOPIC_MAP = DICTEE_TOPICS;
const LENGTH_MAP = DICTEE_LENGTHS;

function sanitizeSessionId(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9_-]/g, '');
}

function addTokenizedForms(set, text) {
  for (const tok of tokenizeFrench(String(text || ''))) {
    if (tok) set.add(tok);
  }
}

export function createDicteeService({
  db,
  content,
  llm,
  tts,
  logger = null,
  dataDir,
  courseAudioDirs = null,
  rng = Math.random,
  synthesizeAudioImpl = null,
} = {}) {
  const synthAudio = typeof synthesizeAudioImpl === 'function'
    ? synthesizeAudioImpl
    : synthesizeDicteeAudio;

  function resolveCandidateCourseAudioDirs() {
    if (Array.isArray(courseAudioDirs)) {
      return courseAudioDirs.filter(Boolean).map((d) => path.resolve(String(d)));
    }
    const candidates = [];
    if (dataDir) {
      candidates.push(path.resolve(dataDir, 'dictee_course_audio'));
    }
    const roots = new Set();
    if (dataDir) roots.add(path.resolve(dataDir, '..', '..'));
    roots.add(process.cwd());
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (entry.name.normalize('NFC').toLowerCase() === 'dictées') {
            candidates.push(path.resolve(root, entry.name));
          }
        }
      } catch { /* ignore */ }
    }
    return [...new Set(candidates)];
  }

  function resolveCourseAudioFile(filename) {
    const cleanName = path.basename(String(filename || '').trim());
    if (!cleanName || cleanName === '.' || cleanName === '..') return null;
    const targetLower = cleanName.normalize('NFC').toLowerCase();
    for (const dir of resolveCandidateCourseAudioDirs()) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (entry.name.normalize('NFC').toLowerCase() === targetLower) {
            const resolved = path.resolve(dir, entry.name);
            if (resolved.startsWith(dir + path.sep)) return resolved;
          }
        }
      } catch { /* ignore */ }
    }
    return null;
  }

  function hasAudioFile(audioFile) {
    const raw = String(audioFile || '').trim();
    if (!raw) return false;
    if (raw.startsWith('course:')) {
      return Boolean(resolveCourseAudioFile(raw.slice('course:'.length)));
    }
    const dicteeDir = path.resolve(dataDir, 'audio_cache', 'dictee');
    const resolved = path.resolve(dicteeDir, path.basename(raw));
    return resolved.startsWith(dicteeDir + path.sep) && fs.existsSync(resolved);
  }

  function ensureInCourseSeeded() {
    const items = Array.isArray(content?.dicteeCourseSeed?.items)
      ? content.dicteeCourseSeed.items
      : [];
    if (!items.length) return { seeded: 0, updated: 0 };

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO dictee_sessions (
        id, category, lesson_no, course_order, topic, length_preset, title,
        passage_fr, passage_zh, sentences_json, target_words_json, out_of_scope_json,
        audio_file, audio_duration_ms, voice, status, created_at
      ) VALUES (?, 'in_course', ?, ?, 'in_course', 'course', ?, ?, ?, ?, '[]', '[]', ?, ?, 'teacher', 'ready', ?)
    `);
    const updateMetaStmt = db.prepare(`
      UPDATE dictee_sessions
      SET category = 'in_course',
          lesson_no = ?,
          course_order = ?,
          topic = 'in_course',
          length_preset = 'course',
          title = ?,
          passage_fr = ?,
          passage_zh = ?,
          sentences_json = ?,
          audio_file = ?,
          audio_duration_ms = CASE WHEN ? > 0 THEN ? ELSE audio_duration_ms END
      WHERE id = ? AND category = 'in_course'
    `);

    let seeded = 0;
    let updated = 0;
    const now = new Date().toISOString();
    for (let idx = 0; idx < items.length; idx += 1) {
      const it = items[idx];
      const id = sanitizeSessionId(it?.id);
      const passageFr = String(it?.passage_fr || '').trim();
      const sentences = Array.isArray(it?.sentences)
        ? it.sentences.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (!id || !passageFr || !sentences.length) continue;

      const lessonNo = Number(it.lesson_no) || null;
      const courseOrder = Number(it.course_order) || (idx + 1);
      const title = String(it.title || `第 ${lessonNo || courseOrder} 课听写`).trim();
      const passageZh = String(it.passage_zh || '').trim();
      const sentencesJson = JSON.stringify(sentences);
      const audioFile = it.audio_filename ? `course:${path.basename(String(it.audio_filename).trim())}` : '';
      const durationMs = Math.max(0, Number(it.audio_duration_ms) || 0);

      const ins = insertStmt.run(
        id, lessonNo, courseOrder, title,
        passageFr, passageZh, sentencesJson,
        audioFile, durationMs, now,
      );
      if (ins.changes > 0) {
        seeded += 1;
      } else {
        const upd = updateMetaStmt.run(
          lessonNo, courseOrder, title,
          passageFr, passageZh, sentencesJson,
          audioFile, durationMs, durationMs,
          id,
        );
        if (upd.changes > 0) updated += 1;
      }
    }
    return { seeded, updated };
  }

  ensureInCourseSeeded();

  function buildFullDicteeLexicon() {
    // 听写课内词表严格限定为主课（lesson_id < 90），绝不把第 97/98 课扩展词豁免为课内词
    const base = content.buildLexicon({ maxLesson: 89 });
    const forms = new Set(base.forms);
    const phrases = [...base.phrases];
    const properTokens = new Set(base.properTokens);

    // 1. 仅从主课（lesson < 90 且未归档）补充数据库 word_forms 与 verb_forms
    try {
      const wfRows = db.prepare(`
        SELECT wf.form FROM word_forms wf
        JOIN word_senses w ON w.id = wf.word_id
        JOIN lessons l ON l.id = w.lesson_id
        WHERE w.lesson_id >= 1 AND w.lesson_id < 90
          AND w.deleted_at IS NULL AND COALESCE(w.draft, 0) = 0
          AND l.archived_at IS NULL
      `).all();
      for (const r of wfRows) addTokenizedForms(forms, r.form);

      const vRows = db.prepare(`
        SELECT v.lemma, vf.form FROM verbs v
        JOIN lessons l ON l.id = v.lesson
        LEFT JOIN verb_forms vf ON vf.verb_id = v.id
        WHERE v.lesson >= 1 AND v.lesson < 90
          AND l.archived_at IS NULL
      `).all();
      for (const r of vRows) {
        addTokenizedForms(forms, r.lemma);
        addTokenizedForms(forms, r.form);
      }
    } catch { /* ignore */ }

    // 2. 补充主课（lesson_id < 90）常见规则复数/阴性屈折（避免常规配合被误判为超纲词）
    for (const w of content.words || []) {
      const lid = Number(w.lesson_id);
      if (!Number.isInteger(lid) || lid < 1 || lid >= 90) continue;
      if (w.kind === 'proper' || w.draft) continue;
      addTokenizedForms(forms, w.lemma);
      addTokenizedForms(forms, w.feminine_form);
      addTokenizedForms(forms, w.plural_form);
      const pos = String(w.pos_raw || '');
      if (/^n\.|^adj\./i.test(pos)) {
        for (const baseToken of tokenizeFrench(w.lemma)) {
          if (baseToken.length < 2) continue;
          if (!/[sxz]$/.test(baseToken)) {
            if (/(eau|au|eu)$/.test(baseToken)) forms.add(`${baseToken}x`);
            else forms.add(`${baseToken}s`);
          }
          if (/^adj\./i.test(pos) && !baseToken.endsWith('e')) {
            forms.add(`${baseToken}e`);
            forms.add(`${baseToken}es`);
          }
        }
      }
    }

    // 常见基础缩写与功能词，减少法语听写正常功能词误报
    for (const extra of ['aujourd', 'hui', "aujourd'hui", 'est-ce', 'parce', 'qu', 'quelqu', 'quelques', 'tout', 'tous', 'toute', 'toutes', 'très', 'beaucoup', 'ensemble']) {
      forms.add(extra);
    }

    return {
      forms,
      phrases: [...new Set(phrases)],
      properTokens,
      knownAgain: base.knownAgain,
    };
  }

  function buildCandidatePool(topicId) {
    // 抽词池严格仅限主课词汇（1 <= lesson_id < 90），绝不抽入第 97/98 课扩展词
    const courseWords = (content.words || [])
      .filter((w) => {
        const lid = Number(w.lesson_id);
        return Number.isInteger(lid) && lid >= 1 && lid < 90 && w.kind !== 'proper' && !w.draft;
      })
      .map((w) => ({ lemma: w.lemma, sense_zh: w.sense_zh || '', pos_raw: w.pos_raw || '', lesson_id: Number(w.lesson_id) }));

    if (topicId === 'shopping') {
      const primary = courseWords.filter((w) => w.lesson_id === 9 || w.lesson_id === 10);
      const secondary = courseWords.filter((w) => w.lesson_id !== 9 && w.lesson_id !== 10);
      return { primary, secondary };
    }
    if (topicId === 'food') {
      const primary = courseWords.filter((w) => w.lesson_id === 8 || (w.lesson_id >= 4 && w.lesson_id <= 6));
      const secondary = courseWords.filter((w) => w.lesson_id !== 8 && (w.lesson_id < 4 || w.lesson_id > 6));
      return { primary, secondary };
    }
    if (topicId === 'daily') {
      const primary = courseWords.filter((w) => (w.lesson_id >= 1 && w.lesson_id <= 7) || w.lesson_id === 11);
      const secondary = courseWords.filter((w) => w.lesson_id >= 8 && w.lesson_id !== 11);
      return { primary, secondary };
    }
    // random：全部主课均匀抽选
    return { primary: courseWords, secondary: [] };
  }

  function sampleWordsForTopic(topicId, targetCount) {
    const { primary, secondary } = buildCandidatePool(topicId);
    const dedup = new Map();
    const primaryCount = secondary.length ? Math.ceil(targetCount * 0.72) : targetCount;
    for (const item of shuffle(primary, rng)) {
      const key = String(item.lemma || '').toLowerCase();
      if (!key || dedup.has(key)) continue;
      dedup.set(key, item);
      if (dedup.size >= primaryCount) break;
    }
    if (dedup.size < targetCount && secondary.length) {
      for (const item of shuffle(secondary, rng)) {
        const key = String(item.lemma || '').toLowerCase();
        if (!key || dedup.has(key)) continue;
        dedup.set(key, item);
        if (dedup.size >= targetCount) break;
      }
    }
    return [...dedup.values()].slice(0, targetCount);
  }

  function formatSessionRow(row) {
    if (!row) return null;
    const isGraded = row.status === 'graded';
    const category = row.category === 'in_course' ? 'in_course' : 'extra';
    const lessonNo = row.lesson_no !== null && row.lesson_no !== undefined ? Number(row.lesson_no) : null;
    const courseOrder = row.course_order !== null && row.course_order !== undefined ? Number(row.course_order) : null;
    const sentences = safeJsonArray(row.sentences_json);
    const outOfScope = safeJsonArray(row.out_of_scope_json);
    const targetWords = safeJsonArray(row.target_words_json);
    const grade = safeJsonObject(row.grade_json);
    const audioAvailable = hasAudioFile(row.audio_file);

    const base = {
      id: row.id,
      category,
      lesson_no: lessonNo,
      course_order: courseOrder,
      topic: row.topic,
      topic_label: category === 'in_course'
        ? (lessonNo ? `第 ${lessonNo} 课 · 课内听写` : '课内听写')
        : (TOPIC_MAP[row.topic]?.label || row.topic),
      length_preset: row.length_preset,
      length_label: category === 'in_course' ? '课堂原声听写' : (LENGTH_MAP[row.length_preset]?.label || row.length_preset),
      title: row.title || '法语听写练习',
      sentence_count: sentences.length,
      audio_available: audioAvailable,
      audio_url: row.audio_file && audioAvailable ? `/api/dictee/sessions/${encodeURIComponent(row.id)}/audio` : null,
      audio_duration_ms: Number(row.audio_duration_ms) || 0,
      voice: row.voice || 'denise',
      status: row.status,
      out_of_scope_count: outOfScope.length,
      out_of_scope: outOfScope,
      created_at: row.created_at,
      graded_at: row.graded_at || null,
    };

    if (!isGraded) {
      // 未提交答案前严格隐藏标准原文与译文，确保听写效果；超纲词清单提前给学习者预习拼写
      return base;
    }

    return {
      ...base,
      passage_fr: row.passage_fr,
      passage_zh: row.passage_zh,
      sentences,
      target_words: targetWords,
      submission_type: row.submission_type,
      typed_text: row.typed_text || '',
      recognized_text: row.recognized_text || '',
      score: row.score !== null && row.score !== undefined ? Number(row.score) : null,
      grade,
    };
  }

  function mapSummaryRow(r) {
    const category = r.category === 'in_course' ? 'in_course' : 'extra';
    const lessonNo = r.lesson_no !== null && r.lesson_no !== undefined ? Number(r.lesson_no) : null;
    const courseOrder = r.course_order !== null && r.course_order !== undefined ? Number(r.course_order) : null;
    return {
      id: r.id,
      category,
      lesson_no: lessonNo,
      course_order: courseOrder,
      topic: r.topic,
      topic_label: category === 'in_course'
        ? (lessonNo ? `第 ${lessonNo} 课 · 课内听写` : '课内听写')
        : (TOPIC_MAP[r.topic]?.label || r.topic),
      length_preset: r.length_preset,
      title: r.title || '法语听写练习',
      status: r.status,
      score: r.score !== null && r.score !== undefined ? Number(r.score) : null,
      sentence_count: safeJsonArray(r.sentences_json).length,
      out_of_scope_count: safeJsonArray(r.out_of_scope_json).length,
      audio_available: hasAudioFile(r.audio_file),
      audio_duration_ms: Number(r.audio_duration_ms) || 0,
      created_at: r.created_at,
      graded_at: r.graded_at || null,
    };
  }

  function listSessions({ limit = 20, category = null } = {}) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20));
    const inCourseRows = db.prepare(`
      SELECT id, category, lesson_no, course_order, topic, length_preset, title, status, score,
             audio_file, audio_duration_ms, out_of_scope_json, sentences_json, created_at, graded_at
      FROM dictee_sessions
      WHERE category = 'in_course'
      ORDER BY COALESCE(course_order, 999) ASC, lesson_no ASC, id ASC
    `).all();
    const extraRows = db.prepare(`
      SELECT id, category, lesson_no, course_order, topic, length_preset, title, status, score,
             audio_file, audio_duration_ms, out_of_scope_json, sentences_json, created_at, graded_at
      FROM dictee_sessions
      WHERE COALESCE(category, 'extra') != 'in_course'
      ORDER BY created_at DESC
      LIMIT ?
    `).all(lim);

    const inCourseSessions = inCourseRows.map(mapSummaryRow);
    const extraSessions = extraRows.map(mapSummaryRow);
    const sessions = category === 'in_course'
      ? inCourseSessions
      : (category === 'all' ? [...inCourseSessions, ...extraSessions] : extraSessions);

    return {
      topics: Object.values(DICTEE_TOPICS),
      lengths: Object.values(DICTEE_LENGTHS),
      llm_available: Boolean(llm?.available?.()),
      vision_available: Boolean(llm?.visionAvailable?.() ?? llm?.available?.()),
      llm_mode: llm?.mode?.() || 'off',
      llm_provider: llm?.activeProvider?.() || 'gemini',
      in_course_sessions: inCourseSessions,
      extra_sessions: extraSessions,
      sessions,
    };
  }

  function getSession(id) {
    const cleanId = sanitizeSessionId(id);
    if (!cleanId) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    const row = db.prepare('SELECT * FROM dictee_sessions WHERE id = ?').get(cleanId);
    if (!row) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    return formatSessionRow(row);
  }

  function getAudioPath(id) {
    const cleanId = sanitizeSessionId(id);
    if (!cleanId) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    const row = db.prepare('SELECT id, audio_file FROM dictee_sessions WHERE id = ?').get(cleanId);
    if (!row || !row.audio_file) throw Object.assign(new Error('dictee_audio_not_found'), { status: 404 });
    if (String(row.audio_file).startsWith('course:')) {
      const coursePath = resolveCourseAudioFile(String(row.audio_file).slice('course:'.length));
      if (!coursePath || !fs.existsSync(coursePath)) {
        throw Object.assign(new Error('dictee_audio_not_found'), { status: 404 });
      }
      return coursePath;
    }
    const dicteeDir = path.resolve(dataDir, 'audio_cache', 'dictee');
    const resolved = path.resolve(dicteeDir, path.basename(row.audio_file));
    if (!resolved.startsWith(dicteeDir + path.sep) || !fs.existsSync(resolved)) {
      throw Object.assign(new Error('dictee_audio_not_found'), { status: 404 });
    }
    return resolved;
  }

  function buildLocalGlossaryFallbackMap() {
    const zhMap = new Map(Object.entries(COMMON_CONJUGATED_GLOSSARY));
    const register = (fr, zh) => {
      const cleanZh = String(zh || '').trim();
      const cleanFr = String(fr || '').trim().toLowerCase();
      if (!cleanFr || !cleanZh) return;
      if (!zhMap.has(cleanFr)) zhMap.set(cleanFr, cleanZh);
      for (const tok of tokenizeFrench(cleanFr)) {
        if (tok && !zhMap.has(tok)) zhMap.set(tok, cleanZh);
      }
    };
    for (const it of content?.supplementaryNounsSeed?.items || []) register(it.lemma, it.sense_zh);
    for (const it of content?.lesson97Seed?.items || []) register(it.lemma, it.sense_zh);
    for (const it of content?.lesson98HousingSeed?.items || []) register(it.lemma, it.sense_zh);
    try {
      for (const r of db.prepare('SELECT lemma, sense_zh FROM word_senses WHERE deleted_at IS NULL').all()) {
        register(r.lemma, r.sense_zh);
      }
    } catch { /* ignore */ }
    return zhMap;
  }

  async function matchOutOfScopeGlossary(unknownTokens, glossaryList, { passageFr = '', requestId } = {}) {
    const zhMap = new Map();
    for (const entry of Array.isArray(glossaryList) ? glossaryList : []) {
      const zh = String(entry?.zh || '').trim();
      const rawWord = String(entry?.word || '').trim().toLowerCase();
      if (!rawWord || !zh) continue;
      zhMap.set(rawWord, zh);
      for (const tok of tokenizeFrench(rawWord)) {
        if (tok && !zhMap.has(tok)) zhMap.set(tok, zh);
      }
    }

    const fallbackMap = buildLocalGlossaryFallbackMap();
    const resolved = unknownTokens.map((tok) => {
      const lower = String(tok || '').toLowerCase();
      const zh = zhMap.get(lower) || fallbackMap.get(lower) || '';
      return { word: tok, zh };
    });

    const missing = resolved.filter((item) => !item.zh).map((item) => item.word);
    if (missing.length && llm?.mode?.() !== 'mock' && typeof llm?.translateGlossaryWords === 'function') {
      const trRes = await llm.translateGlossaryWords({ words: missing, passageFr, requestId }).catch(() => null);
      if (Array.isArray(trRes)) {
        const trMap = new Map(
          trRes
            .map((it) => [String(it?.word || '').trim().toLowerCase(), String(it?.zh || '').trim()])
            .filter(([w, z]) => w && z),
        );
        for (const item of resolved) {
          if (!item.zh) {
            item.zh = trMap.get(String(item.word || '').toLowerCase()) || '';
          }
        }
      }
    }

    return resolved;
  }

  async function createSession({
    topic = 'random',
    lengthPreset = 'medium',
    voice = 'denise',
    requestId,
  } = {}) {
    if (!llm?.available?.()) {
      throw Object.assign(new Error('llm_unavailable'), { status: 503 });
    }
    const topicMeta = TOPIC_MAP[topic] || TOPIC_MAP.random;
    const lenMeta = LENGTH_MAP[lengthPreset] || LENGTH_MAP.medium;
    const targetWords = sampleWordsForTopic(topicMeta.id, lenMeta.sampleWords);
    const fullLexicon = buildFullDicteeLexicon();

    // 1. 生成短文并验证超纲词 ≤ 3 个（超限自动重试最多 2 次）
    let genRes = await llm.generateDicteePassage({
      topic: topicMeta.id,
      topicLabel: topicMeta.label,
      lengthPreset: lenMeta.id,
      sentenceCount: lenMeta.sentenceCount,
      targetWords,
      requestId,
    });
    if (!genRes?.available || !genRes?.data?.sentences?.length) {
      throw Object.assign(new Error(genRes?.reason || 'dictee_generation_failed'), { status: 502 });
    }

    let bestData = genRes.data;
    let bestSentences = bestData.sentences.map((s) => String(s || '').trim()).filter(Boolean);
    let bestPassageFr = bestSentences.join(' ');
    let bestCheck = content.checkFrench(bestPassageFr, fullLexicon, { allowProper: true });

    for (let retryIdx = 0; retryIdx < 2 && bestCheck.unknown.length > MAX_OUT_OF_SCOPE_WORDS && llm.mode() !== 'mock'; retryIdx += 1) {
      logger?.warn('dictee.out_of_scope.retry', {
        module: 'dictee',
        requestId,
        data: { attempt: retryIdx + 1, count: bestCheck.unknown.length, unknown: bestCheck.unknown.slice(0, 12) },
      });
      const retryRes = await llm.generateDicteePassage({
        topic: topicMeta.id,
        topicLabel: topicMeta.label,
        lengthPreset: lenMeta.id,
        sentenceCount: lenMeta.sentenceCount,
        targetWords,
        retryFeedback: { outOfScope: bestCheck.unknown },
        requestId,
      }).catch(() => null);
      if (retryRes?.data?.sentences?.length) {
        const retrySentences = retryRes.data.sentences.map((s) => String(s || '').trim()).filter(Boolean);
        const retryPassageFr = retrySentences.join(' ');
        const retryCheck = content.checkFrench(retryPassageFr, fullLexicon, { allowProper: true });
        if (retryCheck.unknown.length < bestCheck.unknown.length) {
          bestData = retryRes.data;
          bestSentences = retrySentences;
          bestPassageFr = retryPassageFr;
          bestCheck = retryCheck;
        }
      }
    }

    if (bestCheck.unknown.length > MAX_OUT_OF_SCOPE_WORDS) {
      throw Object.assign(new Error('dictee_too_many_out_of_scope'), {
        status: 422,
        outOfScope: bestCheck.unknown,
      });
    }

    const sessionId = `dictee_${crypto.randomUUID()}`;
    const safeVoice = ['denise', 'henri', 'eloise'].includes(String(voice || '').toLowerCase())
      ? String(voice).toLowerCase()
      : 'denise';

    // 2. 一次性合成并拼接三段式单个 .mp3
    const audioInfo = await synthAudio({
      sessionId,
      sentences: bestSentences,
      voice: safeVoice,
      tts,
      dataDir,
      config: DICTEE_AUDIO_CONFIG,
      logger,
    });

    const outOfScopeList = await matchOutOfScopeGlossary(
      bestCheck.unknown,
      bestData.out_of_scope_glossary,
      { passageFr: bestPassageFr, requestId },
    );
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO dictee_sessions (
        id, category, topic, length_preset, title, passage_fr, passage_zh,
        sentences_json, target_words_json, out_of_scope_json,
        audio_file, audio_duration_ms, voice, status, created_at
      ) VALUES (?, 'extra', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
    `).run(
      sessionId,
      topicMeta.id,
      lenMeta.id,
      String(bestData.title || topicMeta.label).trim(),
      bestPassageFr,
      String(bestData.passage_zh || '').trim(),
      JSON.stringify(bestSentences),
      JSON.stringify(targetWords.map((w) => w.lemma)),
      JSON.stringify(outOfScopeList),
      audioInfo.audioFile,
      audioInfo.durationMs,
      safeVoice,
      now,
    );

    logger?.info('dictee.session.created', {
      module: 'dictee',
      requestId,
      data: {
        session_id: sessionId,
        topic: topicMeta.id,
        length_preset: lenMeta.id,
        sentences: bestSentences.length,
        out_of_scope: bestCheck.unknown.length,
        audio_duration_ms: audioInfo.durationMs,
      },
    });

    return getSession(sessionId);
  }

  async function submitAnswer(id, { submissionType = 'photo', typedText = '', images = [], requestId } = {}) {
    const cleanId = sanitizeSessionId(id);
    if (!cleanId) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    const row = db.prepare('SELECT * FROM dictee_sessions WHERE id = ?').get(cleanId);
    if (!row) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    if (!llm?.available?.()) {
      throw Object.assign(new Error('llm_unavailable'), { status: 503 });
    }

    const mode = submissionType === 'text' ? 'text' : 'photo';
    let cleanImages = [];
    let cleanTyped = '';

    if (mode === 'photo') {
      if (llm?.visionAvailable && !llm.visionAvailable()) {
        throw Object.assign(new Error('gemini_key_required_for_photo'), { status: 400 });
      }
      cleanImages = (Array.isArray(images) ? images : [])
        .map((img) => String(img || '').trim())
        .filter((img) => /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(img))
        .slice(0, 3);
      if (!cleanImages.length) {
        throw Object.assign(new Error('dictee_images_required'), { status: 400 });
      }
    } else {
      cleanTyped = String(typedText || '').trim();
      if (!cleanTyped) {
        throw Object.assign(new Error('dictee_text_required'), { status: 400 });
      }
    }

    const sentences = safeJsonArray(row.sentences_json);
    const gradeRes = await llm.gradeDicteeSubmission({
      passageFr: row.passage_fr,
      sentences,
      submissionType: mode,
      typedText: cleanTyped,
      images: cleanImages,
      requestId,
      sessionId: cleanId,
    });
    if (!gradeRes?.available || !gradeRes?.data) {
      throw Object.assign(new Error(gradeRes?.reason || 'dictee_grade_failed'), { status: 502 });
    }

    const gradedAt = new Date().toISOString();
    const score = Math.max(0, Math.min(100, Math.round(Number(gradeRes.data.score) || 0)));
    const recognizedText = String(gradeRes.data.recognized_text || cleanTyped || '');

    db.prepare(`
      UPDATE dictee_sessions
      SET status = 'graded',
          submission_type = ?,
          typed_text = ?,
          recognized_text = ?,
          score = ?,
          grade_json = ?,
          graded_at = ?
      WHERE id = ?
    `).run(
      mode,
      cleanTyped,
      recognizedText,
      score,
      JSON.stringify({ ...gradeRes.data, mock: Boolean(gradeRes.mock), model: gradeRes.model || null }),
      gradedAt,
      cleanId,
    );

    logger?.info('dictee.session.graded', {
      module: 'dictee',
      requestId,
      data: { session_id: cleanId, submission_type: mode, score, mock: Boolean(gradeRes.mock) },
    });

    return getSession(cleanId);
  }

  function resetSession(id) {
    const cleanId = sanitizeSessionId(id);
    if (!cleanId) throw Object.assign(new Error('dictee_not_found'), { status: 404 });
    const row = db.prepare('SELECT id FROM dictee_sessions WHERE id = ?').get(cleanId);
    if (!row) throw Object.assign(new Error('dictee_not_found'), { status: 404 });

    db.prepare(`
      UPDATE dictee_sessions
      SET status = 'ready',
          submission_type = NULL,
          typed_text = NULL,
          recognized_text = NULL,
          score = NULL,
          grade_json = NULL,
          graded_at = NULL
      WHERE id = ?
    `).run(cleanId);

    logger?.info('dictee.session.reset', {
      module: 'dictee',
      data: { session_id: cleanId },
    });

    return getSession(cleanId);
  }

  return {
    topics: () => Object.values(DICTEE_TOPICS),
    lengths: () => Object.values(DICTEE_LENGTHS),
    buildFullDicteeLexicon,
    sampleWordsForTopic,
    ensureInCourseSeeded,
    listSessions,
    getSession,
    getAudioPath,
    createSession,
    submitAnswer,
    resetSession,
  };
}
