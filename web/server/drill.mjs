/**
 * 第 97 课衣物、颜色、花纹材质与尺寸感觉 — 无记忆曲线两阶段速背听写引擎。
 * 流程：阶段 0（展示 10–15 词 + 后台预生中法音频）
 *    → 阶段 1（听法语写法语，单次对 2 次即逐词升级）
 *    → 阶段 2（随机仅播中文或仅播法语默写，连对满 20 题或全批均在阶段 2 过关即结束）。
 */
import crypto from 'node:crypto';
import { comparisonKey, nfc, stripAccents, truncate } from './text.mjs';
import { sameMultiset, shuffle } from './utils.mjs';
import { nounAcceptedAnswers, elidesNoun } from './nouns.mjs';
import { CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, withTransaction } from './db.mjs';

export const DRILL_CATEGORIES = ['衣物', '颜色', '花纹材质和尺寸感觉'];

const RULE_HINTS = {
  noun_article: '衣物 · 必带正确性数冠词',
  color_pair: '颜色 · 必写阴阳性双式',
  color_single: '颜色 · 写单式（注意不变色/重音）',
  relaxed_phrase: '花纹/材质/尺寸 · 无需冠词、介词和阴阳性',
};

function ruleHintOf(item) {
  return RULE_HINTS[item?.grading_rule] || '按要求拼写法语';
}

function normalizePairParts(raw) {
  return nfc(String(raw || ''))
    .split(/[,，/、;；]+|\s+/)
    .map((p) => comparisonKey(p))
    .filter(Boolean);
}

function buildNounAcceptedList(item) {
  const isPlural = /\.pl\.$/i.test(String(item.pos_raw || ''));
  const elides = !isPlural && elidesNoun(item.lemma, Boolean(item.h_aspire));
  const articleMode = isPlural ? 'les' : (elides ? 'indef' : 'def');
  const fromNoun = nounAcceptedAnswers({
    kind: 'word',
    pos_raw: item.pos_raw || 'n.m.',
    lemma: item.lemma,
    gender: item.gender || 'm',
    article_mode: articleMode,
    h_aspire: Boolean(item.h_aspire),
    h_aspire_state: /^[hH]/.test(item.lemma) ? (item.h_aspire ? 'true' : 'false') : 'not_applicable',
    answer_display: item.answer_display,
    accepted: item.accepted || [],
  });
  const merged = new Set([...(Array.isArray(item.accepted) ? item.accepted : []), ...fromNoun]);
  // 元音开头（如 une écharpe）强制排除 l'X，确保通过不定冠词考察阴阳性
  if (elides && item.gender) {
    for (const v of [...merged]) {
      if (/^l['’]/i.test(String(v).trim())) merged.delete(v);
    }
  }
  return [...merged];
}

export function gradeDrillAnswer(item, rawInput) {
  const raw = truncate(nfc(String(rawInput ?? '')).trim(), 300);
  const rawKey = comparisonKey(raw);
  const baseResult = {
    expected: item.answer_display,
    sense_zh: item.sense_zh,
    fr_speech: item.fr_speech || item.answer_display,
    zh_speech: item.zh_speech || item.sense_zh,
    note: item.note || '',
    rule_hint: ruleHintOf(item),
    in_l9: Boolean(item.in_l9),
  };

  if (!rawKey) {
    return { ...baseResult, correct: false, reason: 'empty', message: '请输入法语拼写。' };
  }

  const rule = item.grading_rule;

  if (rule === 'noun_article') {
    const accepted = buildNounAcceptedList(item);
    const acceptedKeys = accepted.map((a) => comparisonKey(a)).filter(Boolean);
    if (acceptedKeys.includes(rawKey)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
    const bareKey = comparisonKey(item.lemma);
    if (rawKey === bareKey) {
      return {
        ...baseResult,
        correct: false,
        reason: 'missing_article',
        message: `衣物类必须带正确冠词，例如：${item.answer_display}。`,
      };
    }
    if (elidesNoun(item.lemma, Boolean(item.h_aspire)) && /^l['’]/i.test(raw)) {
      return {
        ...baseResult,
        correct: false,
        reason: 'elision_gender',
        message: `元音开头请用不定冠词标明阴阳性，例如：${item.answer_display}。`,
      };
    }
    if (acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(rawKey))) {
      return {
        ...baseResult,
        correct: false,
        reason: 'accent',
        message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
      };
    }
    return {
      ...baseResult,
      correct: false,
      reason: 'mismatch',
      message: `正确答案是：${item.answer_display}（注意冠词性数与拼写）。`,
    };
  }

  if (rule === 'color_pair') {
    const masc = comparisonKey(item.lemma);
    const fem = comparisonKey(item.feminine_form);
    const expectedPair = [masc, fem];
    const parts = normalizePairParts(raw);
    if (parts.length === 2 && sameMultiset(parts, expectedPair)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
    if (parts.length === 1 && (parts[0] === masc || parts[0] === fem)) {
      return {
        ...baseResult,
        correct: false,
        reason: 'missing_pair',
        message: `颜色需同时写出阴阳性双式，例如：${item.answer_display}。`,
      };
    }
    if (parts.length === 2 && sameMultiset(parts.map(stripAccents), expectedPair.map(stripAccents))) {
      return {
        ...baseResult,
        correct: false,
        reason: 'accent',
        message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
      };
    }
    return {
      ...baseResult,
      correct: false,
      reason: 'mismatch',
      message: `正确答案是：${item.answer_display}。`,
    };
  }

  // color_single 或 relaxed_phrase
  const accepted = Array.isArray(item.accepted) && item.accepted.length
    ? item.accepted
    : [item.lemma || item.answer_display];
  const acceptedKeys = accepted.map((a) => comparisonKey(a)).filter(Boolean);
  if (acceptedKeys.includes(rawKey)) {
    return { ...baseResult, correct: true, reason: null, message: '' };
  }
  if (item.feminine_form && rule === 'color_single') {
    const parts = normalizePairParts(raw);
    const pair = [comparisonKey(item.lemma), comparisonKey(item.feminine_form)];
    if (parts.length === 2 && sameMultiset(parts, pair)) {
      return { ...baseResult, correct: true, reason: null, message: '' };
    }
  }
  if (acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(rawKey))) {
    return {
      ...baseResult,
      correct: false,
      reason: 'accent',
      message: `字母拼写对，但重音符号有误：${item.answer_display}。`,
    };
  }
  return {
    ...baseResult,
    correct: false,
    reason: 'mismatch',
    message: `正确答案是：${item.answer_display}。`,
  };
}

export function createDrillService({ db, content, logger = null, rng = Math.random } = {}) {
  const sessions = new Map();
  const SESSION_TTL_MS = 4 * 60 * 60 * 1000;

  function pruneSessions() {
    const nowMs = Date.now();
    for (const [id, sess] of sessions) {
      if (nowMs - sess.updated_at_ms > SESSION_TTL_MS) sessions.delete(id);
    }
  }

  function loadItems() {
    const seedItems = Array.isArray(content?.lesson97Seed?.items) ? content.lesson97Seed.items : [];
    return seedItems.map((item) => {
      const order = Number(item.order) || 0;
      const wordId = `l97-${String(order).padStart(3, '0')}`;
      return {
        ...item,
        word_id: wordId,
        lesson_id: CLOTHING_DRILL_LESSON,
        rule_hint: ruleHintOf(item),
      };
    });
  }

  function clearedMap() {
    const map = new Map();
    try {
      const rows = db.prepare('SELECT word_id, cleared_count, last_cleared_at FROM drill_cleared').all();
      for (const r of rows) map.set(r.word_id, r);
    } catch { /* ignore before migration */ }
    return map;
  }

  function catalog() {
    const items = loadItems();
    const cleared = clearedMap();
    const l98Row = db
      .prepare('SELECT learning_locked_at, learning_lock_reason FROM lessons WHERE id = ?')
      .get(SUPPLEMENTARY_NOUNS_LESSON);

    const byCat = new Map(DRILL_CATEGORIES.map((c) => [c, { name: c, total: 0, cleared: 0, uncleared: 0 }]));
    let clearedTotal = 0;

    const enrichedItems = items.map((item) => {
      const cState = cleared.get(item.word_id) || null;
      const isCleared = Boolean(cState);
      if (isCleared) clearedTotal += 1;
      const bucket = byCat.get(item.category);
      if (bucket) {
        bucket.total += 1;
        if (isCleared) bucket.cleared += 1;
        else bucket.uncleared += 1;
      }
      return {
        word_id: item.word_id,
        order: item.order,
        category: item.category,
        sub_group: item.sub_group,
        answer_display: item.answer_display,
        sense_zh: item.sense_zh,
        fr_speech: item.fr_speech,
        zh_speech: item.zh_speech,
        rule_hint: item.rule_hint,
        note: item.note || '',
        in_l9: Boolean(item.in_l9),
        cleared: isCleared,
        cleared_count: cState?.cleared_count || 0,
      };
    });

    return {
      lesson_id: CLOTHING_DRILL_LESSON,
      title: content?.lesson97Seed?.title || '衣物、颜色与描述',
      l98_locked: Boolean(l98Row?.learning_locked_at),
      l98_lock_reason: l98Row?.learning_lock_reason || '第 98 课已上锁',
      total: enrichedItems.length,
      cleared_total: clearedTotal,
      uncleared_total: enrichedItems.length - clearedTotal,
      categories: [...byCat.values()],
      items: enrichedItems,
    };
  }

  function buildProgress(session) {
    const stage1Count = session.words.filter((w) => w.stage === 1).length;
    const stage2Count = session.words.length - stage1Count;
    const stage2ClearedCount = session.words.filter((w) => w.stage === 2 && w.stage2_cleared).length;
    return {
      total_words: session.words.length,
      stage1_remaining: stage1Count,
      stage2_upgraded: stage2Count,
      stage2_cleared: stage2ClearedCount,
      stage2_streak: session.stage2_streak,
      target_streak: session.target_streak,
      total_attempts: session.total_attempts,
      total_correct: session.total_correct,
      done: session.done,
      finish_reason: session.finish_reason,
    };
  }

  function buildSummary(session) {
    const wrongWords = session.words
      .filter((w) => w.wrongs > 0)
      .map((w) => ({
        word_id: w.word_id,
        category: w.item.category,
        sub_group: w.item.sub_group,
        answer_display: w.item.answer_display,
        sense_zh: w.item.sense_zh,
        fr_speech: w.item.fr_speech,
        zh_speech: w.item.zh_speech,
        wrongs: w.wrongs,
        attempts: w.attempts,
      }));
    const accuracy = session.total_attempts > 0
      ? Math.round((session.total_correct / session.total_attempts) * 100)
      : 100;
    return {
      session_id: session.id,
      category: session.category,
      finish_reason: session.finish_reason,
      duration_ms: Math.max(0, Date.now() - session.started_at),
      total_words: session.words.length,
      total_attempts: session.total_attempts,
      total_correct: session.total_correct,
      accuracy,
      stage2_streak: session.stage2_streak,
      target_streak: session.target_streak,
      wrong_words: wrongWords,
      words: session.words.map((w) => ({
        word_id: w.word_id,
        answer_display: w.item.answer_display,
        sense_zh: w.item.sense_zh,
        stage: w.stage,
        stage1_correct: w.stage1_correct,
        stage2_cleared: w.stage2_cleared,
        wrongs: w.wrongs,
      })),
    };
  }

  function startSession({ category = 'all', count = 12, onlyUncleared = true, wordIds = null } = {}) {
    pruneSessions();
    const allItems = loadItems();
    const cat = DRILL_CATEGORIES.includes(category) ? category : 'all';
    const cleared = clearedMap();

    let batch;
    if (Array.isArray(wordIds) && wordIds.length > 0) {
      const idSet = new Set(wordIds.map((x) => String(x)));
      batch = allItems.filter((item) => idSet.has(item.word_id));
      if (!batch.length) throw Object.assign(new Error('no_matching_drill_words'), { status: 400 });
    } else {
      const clampedCount = Math.max(10, Math.min(15, Number(count) || 12));
      const pool = cat === 'all' ? allItems : allItems.filter((item) => item.category === cat);
      if (!pool.length) throw Object.assign(new Error('empty_drill_category'), { status: 400 });
      const unclearedPool = pool.filter((item) => !cleared.has(item.word_id));
      const targetPool = (onlyUncleared && unclearedPool.length > 0) ? unclearedPool : pool;
      batch = shuffle(targetPool, rng).slice(0, Math.min(clampedCount, targetPool.length));
    }

    const sessionId = `drill_${crypto.randomUUID()}`;
    const wordStates = batch.map((item) => ({
      word_id: item.word_id,
      item,
      stage: 1,
      stage1_correct: 0,
      stage2_cleared: false,
      attempts: 0,
      wrongs: 0,
      last_stage2_lang: null,
    }));

    const session = {
      id: sessionId,
      category: cat,
      started_at: Date.now(),
      updated_at_ms: Date.now(),
      target_streak: 20,
      stage2_streak: 0,
      total_attempts: 0,
      total_correct: 0,
      last_word_id: null,
      current_question: null,
      last_submitted: null,
      done: false,
      finish_reason: null,
      words: wordStates,
    };
    sessions.set(sessionId, session);

    logger?.info('drill.start', {
      module: 'drill',
      data: { session_id: sessionId, category: cat, count: wordStates.length, only_uncleared: Boolean(onlyUncleared) },
    });

    return {
      session_id: sessionId,
      category: cat,
      target_streak: session.target_streak,
      words: batch.map((item) => ({
        word_id: item.word_id,
        category: item.category,
        sub_group: item.sub_group,
        answer_display: item.answer_display,
        sense_zh: item.sense_zh,
        fr_speech: item.fr_speech,
        zh_speech: item.zh_speech,
        feminine_form: item.feminine_form,
        plural_form: item.plural_form,
        h_aspire: Boolean(item.h_aspire),
        grading_rule: item.grading_rule,
        rule_hint: item.rule_hint,
        note: item.note || '',
        in_l9: Boolean(item.in_l9),
      })),
      progress: buildProgress(session),
    };
  }

  function pickWeightedWord(session) {
    const all = session.words;
    const pool = all.length > 1
      ? all.filter((w) => w.word_id !== session.last_word_id)
      : all;

    const weights = pool.map((w) => {
      if (w.stage === 2 && !w.stage2_cleared) return 4;
      if (w.stage === 1) return 3;
      return 1;
    });
    const total = weights.reduce((sum, x) => sum + x, 0);
    let pick = rng() * total;
    for (let i = 0; i < pool.length; i += 1) {
      pick -= weights[i];
      if (pick <= 0) return pool[i];
    }
    return pool[pool.length - 1];
  }

  function nextQuestion(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('drill_session_not_found'), { status: 404 });
    session.updated_at_ms = Date.now();

    if (session.done) {
      return { done: true, summary: buildSummary(session), progress: buildProgress(session) };
    }

    if (session.current_question) {
      return {
        done: false,
        question: session.current_question.payload,
        progress: buildProgress(session),
      };
    }

    const w = pickWeightedWord(session);
    let promptLang = 'fr';
    if (w.stage === 2) {
      let zhProb = 0.5;
      if (w.last_stage2_lang === 'fr') zhProb = 0.65;
      else if (w.last_stage2_lang === 'zh') zhProb = 0.35;
      promptLang = rng() < zhProb ? 'zh' : 'fr';
    }

    const questionId = `dq_${crypto.randomUUID()}`;
    const payload = {
      question_id: questionId,
      word_id: w.word_id,
      category: w.item.category,
      sub_group: w.item.sub_group,
      stage: w.stage,
      stage1_correct: w.stage1_correct,
      stage2_cleared: w.stage2_cleared,
      prompt_lang: promptLang,
      audio_text: promptLang === 'fr' ? w.item.fr_speech : w.item.zh_speech,
      voice_lang: promptLang,
      h_aspire: Boolean(w.item.h_aspire),
      rule_hint: w.item.rule_hint,
      grading_rule: w.item.grading_rule,
      in_l9: Boolean(w.item.in_l9),
    };

    session.last_word_id = w.word_id;
    session.current_question = { question_id: questionId, word_id: w.word_id, stage: w.stage, prompt_lang: promptLang, payload };

    return {
      done: false,
      question: payload,
      progress: buildProgress(session),
    };
  }

  function persistBatchCleared(session) {
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at)
      VALUES (?, 1, ?)
      ON CONFLICT(word_id) DO UPDATE SET
        cleared_count = cleared_count + 1,
        last_cleared_at = excluded.last_cleared_at
    `);
    withTransaction(db, () => {
      for (const w of session.words) stmt.run(w.word_id, now);
    });
  }

  function submitAnswer(sessionId, { questionId, answer } = {}) {
    const session = sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('drill_session_not_found'), { status: 404 });
    session.updated_at_ms = Date.now();

    if (session.last_submitted && session.last_submitted.question_id === questionId) {
      return session.last_submitted.response;
    }

    const q = session.current_question;
    if (!q || q.question_id !== questionId) {
      throw Object.assign(new Error('invalid_drill_question'), { status: 400 });
    }

    const w = session.words.find((item) => item.word_id === q.word_id);
    if (!w) throw Object.assign(new Error('drill_word_not_found'), { status: 404 });

    const grade = gradeDrillAnswer(w.item, answer);
    session.total_attempts += 1;
    w.attempts += 1;

    let upgraded = false;
    if (w.stage === 1) {
      if (grade.correct) {
        session.total_correct += 1;
        w.stage1_correct += 1;
        if (w.stage1_correct >= 2) {
          w.stage = 2;
          upgraded = true;
        }
      } else {
        w.wrongs += 1;
      }
    } else {
      w.last_stage2_lang = q.prompt_lang;
      if (grade.correct) {
        session.total_correct += 1;
        session.stage2_streak += 1;
        w.stage2_cleared = true;
      } else {
        w.wrongs += 1;
        session.stage2_streak = 0;
        w.stage2_cleared = false;
      }
    }

    const allCleared = session.words.every((item) => item.stage === 2 && item.stage2_cleared);
    const streakReached = session.stage2_streak >= session.target_streak;
    if (allCleared || streakReached) {
      session.done = true;
      session.finish_reason = streakReached ? 'streak_20' : 'all_cleared';
      persistBatchCleared(session);
      logger?.info('drill.complete', {
        module: 'drill',
        data: {
          session_id: session.id,
          finish_reason: session.finish_reason,
          total_words: session.words.length,
          total_attempts: session.total_attempts,
          stage2_streak: session.stage2_streak,
        },
      });
    }

    session.current_question = null;
    const response = {
      ...grade,
      word_id: w.word_id,
      user_answer: String(answer ?? ''),
      stage_before: q.stage,
      stage_after: w.stage,
      stage1_correct: w.stage1_correct,
      stage2_cleared: w.stage2_cleared,
      prompt_lang: q.prompt_lang,
      upgraded,
      done: session.done,
      finish_reason: session.finish_reason,
      progress: buildProgress(session),
      summary: session.done ? buildSummary(session) : null,
    };
    session.last_submitted = { question_id: questionId, response };
    return response;
  }

  function resetProgress({ category = 'all' } = {}) {
    const items = loadItems();
    if (DRILL_CATEGORIES.includes(category)) {
      const ids = items.filter((item) => item.category === category).map((item) => item.word_id);
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(', ');
        db.prepare(`DELETE FROM drill_cleared WHERE word_id IN (${placeholders})`).run(...ids);
      }
    } else {
      db.exec('DELETE FROM drill_cleared');
    }
    return catalog();
  }

  return {
    catalog,
    startSession,
    nextQuestion,
    submitAnswer,
    resetProgress,
  };
}
