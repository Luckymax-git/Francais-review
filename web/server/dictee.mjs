/**
 * 文章听写（Dictée）服务：
 * - 从全词表（L1–L9 + L97 + L98）按主题抽词（25–40 词）
 * - 调用 Gemini 4 生成适中难度法语短文，严格校验超纲词 ≤ 4 个（约 ≤ 5%，超限自动重试 1 次）
 * - 一次性合成并合并三段式单文件 MP3（提交前严格隐藏原文）
 * - 接收 1–3 张手写照或打字文本，Gemini 4 OCR 转写 + 百分制五维批改，持久化历史记录
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tokenizeFrench } from './text.mjs';
import { safeJsonArray, safeJsonObject, shuffle } from './utils.mjs';
import { synthesizeDicteeAudio, DICTEE_AUDIO_CONFIG } from './dictee-audio.mjs';
import { CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON } from './db.mjs';

export const DICTEE_TOPICS = {
  random: {
    id: 'random',
    label: '全库综合随机',
    desc: '混合第 1–9 课主课词汇与第 98 课分类词库（住所/家具/衣物/生活名词）随机出文',
  },
  shopping: {
    id: 'shopping',
    label: '购物与穿搭',
    desc: '侧重第 9 课与第 98 课衣物、颜色、花纹材质及购物表达',
  },
  food: {
    id: 'food',
    label: '饮食与厨房',
    desc: '侧重第 98 课蔬菜水果肉类厨具家电与第 4–6 课餐饮生活词',
  },
  daily: {
    id: 'daily',
    label: '日常社交与家庭',
    desc: '侧重第 1–8 课日常交流、家庭校园与第 98 课住所家居高频词',
  },
};

export const DICTEE_LENGTHS = {
  short: { id: 'short', label: '短篇（4 句）', sentenceCount: 4, sampleWords: 25 },
  medium: { id: 'medium', label: '中篇（6 句 · 推荐）', sentenceCount: 6, sampleWords: 32 },
  long: { id: 'long', label: '长篇（8 句）', sentenceCount: 8, sampleWords: 40 },
};

export const MAX_OUT_OF_SCOPE_WORDS = 4;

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
  rng = Math.random,
  synthesizeAudioImpl = null,
} = {}) {
  const synthAudio = typeof synthesizeAudioImpl === 'function'
    ? synthesizeAudioImpl
    : synthesizeDicteeAudio;

  function buildFullDicteeLexicon() {
    const base = content.buildLexicon({ maxLesson: 999 });
    const forms = new Set(base.forms);
    const phrases = [...base.phrases];
    const properTokens = new Set(base.properTokens);

    // 1. 补充数据库 word_forms 与 verb_forms（覆盖 L99 补充动词等 DB 导入词形）
    try {
      for (const r of db.prepare('SELECT form FROM word_forms').all()) {
        addTokenizedForms(forms, r.form);
      }
      for (const r of db.prepare('SELECT form FROM verb_forms').all()) {
        addTokenizedForms(forms, r.form);
      }
    } catch { /* ignore */ }

    // 2. 补充第 98 课分类速背种子词形（衣物颜色 + 住所家具方位介词 + 生活名词）
    for (const it of content?.lesson97Seed?.items || []) {
      addTokenizedForms(forms, it.lemma);
      addTokenizedForms(forms, it.feminine_form);
      addTokenizedForms(forms, it.plural_form);
      for (const acc of it.accepted || []) addTokenizedForms(forms, acc);
    }
    for (const it of content?.lesson98HousingSeed?.items || []) {
      addTokenizedForms(forms, it.lemma);
      addTokenizedForms(forms, it.answer_display);
      for (const acc of it.accepted || []) addTokenizedForms(forms, acc);
    }
    for (const it of content?.supplementaryNounsSeed?.items || []) {
      addTokenizedForms(forms, it.lemma);
      addTokenizedForms(forms, it.plural_form);
    }

    // 3. 补充常见规则复数/阴性屈折（避免 pommes/tomates/bleues 等被误判为超纲词）
    for (const w of content.words || []) {
      if (w.kind === 'proper') continue;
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

    // 常见基础缩写与数字表达，减少法语听写正常功能词误报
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
    const courseWords = (content.words || [])
      .filter((w) => Number(w.lesson_id) >= 1 && Number(w.lesson_id) <= 9 && w.kind !== 'proper')
      .map((w) => ({ lemma: w.lemma, sense_zh: w.sense_zh || '', pos_raw: w.pos_raw || '', lesson_id: Number(w.lesson_id) }));

    const l97Words = (content?.lesson97Seed?.items || []).map((it) => ({
      lemma: it.answer_display || it.lemma,
      sense_zh: it.sense_zh || '',
      pos_raw: it.category || 'L98',
      lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
    }));

    const l98HousingWords = (content?.lesson98HousingSeed?.items || []).map((it) => ({
      lemma: it.answer_display || it.lemma,
      sense_zh: it.sense_zh || '',
      pos_raw: it.pos_raw || it.category || 'L98',
      lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
    }));

    const l98Words = (content?.supplementaryNounsSeed?.items || []).map((it) => ({
      lemma: it.lemma,
      sense_zh: it.sense_zh || '',
      pos_raw: it.pos_raw || 'n.',
      lesson_id: SUPPLEMENTARY_NOUNS_LESSON,
    }));

    if (topicId === 'shopping') {
      const l9 = courseWords.filter((w) => w.lesson_id === 9);
      const support = courseWords.filter((w) => w.lesson_id >= 1 && w.lesson_id <= 8);
      return { primary: [...l9, ...l97Words], secondary: support };
    }
    if (topicId === 'food') {
      const l4to6 = courseWords.filter((w) => w.lesson_id >= 4 && w.lesson_id <= 6);
      const support = courseWords.filter((w) => w.lesson_id <= 3 || w.lesson_id >= 7);
      return { primary: [...l98Words, ...l4to6], secondary: support };
    }
    if (topicId === 'daily') {
      const l1to8 = courseWords.filter((w) => w.lesson_id >= 1 && w.lesson_id <= 8);
      return { primary: [...l1to8, ...l98HousingWords], secondary: [...l97Words.slice(0, 20), ...l98Words.slice(0, 20)] };
    }
    // random：全库综合均匀混合
    return { primary: [...courseWords, ...l97Words, ...l98HousingWords, ...l98Words], secondary: [] };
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
    const sentences = safeJsonArray(row.sentences_json);
    const outOfScope = safeJsonArray(row.out_of_scope_json);
    const targetWords = safeJsonArray(row.target_words_json);
    const grade = safeJsonObject(row.grade_json);

    const base = {
      id: row.id,
      topic: row.topic,
      topic_label: TOPIC_MAP[row.topic]?.label || row.topic,
      length_preset: row.length_preset,
      length_label: LENGTH_MAP[row.length_preset]?.label || row.length_preset,
      title: row.title || '法语听写练习',
      sentence_count: sentences.length,
      audio_url: row.audio_file ? `/api/dictee/sessions/${encodeURIComponent(row.id)}/audio` : null,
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

  function listSessions({ limit = 20 } = {}) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20));
    const rows = db.prepare(`
      SELECT id, topic, length_preset, title, status, score, audio_duration_ms,
             out_of_scope_json, sentences_json, created_at, graded_at
      FROM dictee_sessions
      ORDER BY created_at DESC
      LIMIT ?
    `).all(lim);

    return {
      topics: Object.values(DICTEE_TOPICS),
      lengths: Object.values(DICTEE_LENGTHS),
      llm_available: Boolean(llm?.available?.()),
      vision_available: Boolean(llm?.visionAvailable?.() ?? llm?.available?.()),
      llm_mode: llm?.mode?.() || 'off',
      llm_provider: llm?.activeProvider?.() || 'gemini',
      sessions: rows.map((r) => ({
        id: r.id,
        topic: r.topic,
        topic_label: TOPIC_MAP[r.topic]?.label || r.topic,
        length_preset: r.length_preset,
        title: r.title || '法语听写练习',
        status: r.status,
        score: r.score !== null && r.score !== undefined ? Number(r.score) : null,
        sentence_count: safeJsonArray(r.sentences_json).length,
        out_of_scope_count: safeJsonArray(r.out_of_scope_json).length,
        audio_duration_ms: Number(r.audio_duration_ms) || 0,
        created_at: r.created_at,
        graded_at: r.graded_at || null,
      })),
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
    const dicteeDir = path.resolve(dataDir, 'audio_cache', 'dictee');
    const resolved = path.resolve(dicteeDir, path.basename(row.audio_file));
    if (!resolved.startsWith(dicteeDir + path.sep) || !fs.existsSync(resolved)) {
      throw Object.assign(new Error('dictee_audio_not_found'), { status: 404 });
    }
    return resolved;
  }

  function matchOutOfScopeGlossary(unknownTokens, glossaryList) {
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
    return unknownTokens.map((tok) => ({
      word: tok,
      zh: zhMap.get(String(tok).toLowerCase()) || '',
    }));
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

    // 1. 生成短文并验证超纲词 ≤ 4 个（超限自动重试 1 次）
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

    if (bestCheck.unknown.length > MAX_OUT_OF_SCOPE_WORDS && llm.mode() !== 'mock') {
      logger?.warn('dictee.out_of_scope.retry', {
        module: 'dictee',
        requestId,
        data: { count: bestCheck.unknown.length, unknown: bestCheck.unknown.slice(0, 12) },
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

    const outOfScopeList = matchOutOfScopeGlossary(bestCheck.unknown, bestData.out_of_scope_glossary);
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO dictee_sessions (
        id, topic, length_preset, title, passage_fr, passage_zh,
        sentences_json, target_words_json, out_of_scope_json,
        audio_file, audio_duration_ms, voice, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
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

  return {
    topics: () => Object.values(DICTEE_TOPICS),
    lengths: () => Object.values(DICTEE_LENGTHS),
    buildFullDicteeLexicon,
    sampleWordsForTopic,
    listSessions,
    getSession,
    getAudioPath,
    createSession,
    submitAnswer,
  };
}
