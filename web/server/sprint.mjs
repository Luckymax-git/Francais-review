/**
 * M3-B：统一碎片化微冲刺编排器（Micro-Sprint Orchestrator）。
 *
 * 特性：
 * - 三档预设：2m（5 题单焦点）、5m（10 题两段平滑过渡：7 词 + 3 动词）、10m（18 题全交错：12 词 + 4 动词 + 2 L3/产出）
 * - 通勤静音模式（silent: true）：零听音、零拼写键盘，动词自动转 verb_mcq 四选一，单词限定纯点击题型
 * - 峰终纯重排（applyPeakEndOrder）：零填充加题，仅重排首题热身与末题高把握收尾
 * - 词元跨模块去重（excludeLemmas）：同一词元不在单次微冲刺的单词与动词切片中重复出现
 * - 错题重排硬上限（<= 2 次/局），防止碎片冲刺失控拉长
 * - SQLite 持久化（micro_sprint_sessions），支持页面刷新/重启断点续练与每日能量条统计
 */
import crypto from 'node:crypto';
import {
  countCompletedSprintsToday, countIntroducedToday, getAllStates, getState,
  logAttempt, logReview, recomputeUserProgress, saveState,
} from './db.mjs';
import { applyAnswer, introduce, layerOf } from './srs.mjs';
import { classifyLatency, DEFAULT_RETENTION } from './fsrs.mjs';
import { gradeVerb, gradeWord } from './grading.mjs';
import { buildQuestion, chooseConstrainedType, chooseType } from './questions.mjs';
import { normalizeKey, truncate } from './text.mjs';

export const SPRINT_PRESETS = {
  '2m': { key: '2m', label: '2 分钟', total: 5, words: 5, verbs: 0, l3: 0, twoStage: false },
  '5m': { key: '5m', label: '5 分钟', total: 10, words: 7, verbs: 3, l3: 0, twoStage: true },
  '10m': { key: '10m', label: '10 分钟', total: 18, words: 12, verbs: 4, l3: 2, twoStage: false },
};

export const MAX_SPRINT_RETRIES = 2;

const SILENT_WORD_TYPES = new Set([
  'mcq_fr_zh', 'mcq_zh_fr', 'gender_article_drill', 'cloze', 'triage_mcq', 'context_discover',
]);
const SILENT_FALLBACK_ORDER = ['mcq_fr_zh', 'mcq_zh_fr', 'gender_article_drill', 'cloze', 'triage_mcq'];

function comfortScore(item) {
  const s = Number(item?.stability_days) || 0;
  const qType = item?.question_type || item?.payload?.type || '';
  const easyType = qType === 'verb_mcq'
    || qType === 'mcq_fr_zh'
    || qType === 'mcq_zh_fr'
    || qType === 'triage_mcq'
    || item?.plan_layer === 1;
  return (easyType ? 100 : 0) + Math.min(50, s);
}

/**
 * 峰终原则纯重排（Peak-End Pure Reordering）。
 * 严格保持元素集合与长度不变（0 填充加题），把最稳妥的热身题放在第 1 位，把高把握收尾题放在最后 1 位。
 */
export function applyPeakEndOrder(items, { twoStage = false } = {}) {
  const list = Array.isArray(items) ? [...items] : [];
  if (list.length < 3) return list;

  if (twoStage) {
    const words = list.filter((it) => it.kind === 'word');
    const verbs = list.filter((it) => it.kind !== 'word');
    if (words.length >= 2) {
      let bestIdx = 0;
      for (let i = 1; i < words.length; i += 1) {
        if (comfortScore(words[i]) > comfortScore(words[bestIdx])) bestIdx = i;
      }
      const [firstWord] = words.splice(bestIdx, 1);
      words.unshift(firstWord);
    }
    if (verbs.length >= 2) {
      let bestIdx = 0;
      for (let i = 1; i < verbs.length; i += 1) {
        if (comfortScore(verbs[i]) > comfortScore(verbs[bestIdx])) bestIdx = i;
      }
      const [lastVerb] = verbs.splice(bestIdx, 1);
      verbs.push(lastVerb);
    } else if (verbs.length === 0 && words.length >= 3) {
      let bestEndIdx = 1;
      for (let i = 2; i < words.length; i += 1) {
        if (comfortScore(words[i]) > comfortScore(words[bestEndIdx])) bestEndIdx = i;
      }
      const [lastWord] = words.splice(bestEndIdx, 1);
      words.push(lastWord);
    }
    return [...words, ...verbs];
  }

  let firstIdx = 0;
  for (let i = 1; i < list.length; i += 1) {
    if (comfortScore(list[i]) > comfortScore(list[firstIdx])) firstIdx = i;
  }
  const [firstItem] = list.splice(firstIdx, 1);

  let lastIdx = 0;
  for (let i = 1; i < list.length; i += 1) {
    if (comfortScore(list[i]) > comfortScore(list[lastIdx])) lastIdx = i;
  }
  const [lastItem] = list.splice(lastIdx, 1);

  return [firstItem, ...list, lastItem];
}

function publicSprintItem(item, index, total) {
  if (!item) return null;
  if (item.kind === 'verb') {
    return {
      item_id: item.item_id,
      kind: 'verb',
      index,
      total,
      is_retry: Boolean(item.is_retry),
      question_type: item.question_type,
      verb_id: item.verb_id,
      lemma: item.lemma,
      person: item.person,
      subject: item.display_subject,
      subject_label: item.subject_label,
      group: item.group,
      reflexive: Boolean(item.reflexive),
      prompt: item.prompt,
      sentence: item.sentence || null,
      zh: item.zh || null,
      tts_text: item.silent ? null : (item.tts_text || null),
      options: Array.isArray(item.options) ? item.options : null,
      layer: 2,
    };
  }
  const safePayload = { ...(item.payload || {}) };
  if (item.silent) {
    delete safePayload.audio;
  }
  return {
    item_id: item.item_id,
    kind: 'word',
    index,
    total,
    is_retry: Boolean(item.is_retry),
    word_id: item.word_id,
    question_type: item.question_type,
    layer: safePayload.layer ?? item.plan_layer ?? 1,
    ...safePayload,
  };
}

export function createSprintService({
  db,
  content,
  logger,
  conjugation,
  wordPlanner,
  currentSettings,
  knownData,
  llmAvailable,
  now = () => new Date(),
  today = (d = new Date()) => d.toISOString().slice(0, 10),
}) {
  function dayStartIso(nowDate = now()) {
    const day = today(nowDate);
    // 将本地日期转换成比较用的近似 ISO 起点，同时兼容 SQLite localtime 查询
    return day;
  }

  function buildWordSprintItem(word, state, planItem, { silent, allowL3, lexicon, knownWords, settings }) {
    const ttsEnabled = !silent && Boolean(settings.tts_voice);
    let type = null;
    let built = null;

    if (silent) {
      const targetLayer = planItem.plan_layer === 3 ? 2 : (planItem.plan_layer || 1);
      const preferredLayers = targetLayer === 1 ? [1, 2] : [2, 1];
      const choice = chooseConstrainedType({
        word, state, content, lexicon, knownWords,
        llmEnabled: false, ttsEnabled: false, layers: preferredLayers,
        rng: Math.random, today: today(),
        lastQuestionType: state?.last_question_type || null,
      });
      if (choice && SILENT_WORD_TYPES.has(choice.type)) {
        const candidate = buildQuestion({ word, state, type: choice.type, content, lexicon, knownWords });
        if (candidate) {
          type = choice.type;
          built = candidate;
        }
      }
      if (!built) {
        for (const t of SILENT_FALLBACK_ORDER) {
          const candidate = buildQuestion({ word, state, type: t, content, lexicon, knownWords });
          if (candidate) {
            type = t;
            built = candidate;
            break;
          }
        }
      }
    } else {
      const targetLayers = allowL3 ? [3, 2, 1] : (planItem.plan_layer ? [planItem.plan_layer, 2, 1] : [1, 2]);
      const choice = chooseConstrainedType({
        word, state, content, lexicon, knownWords,
        llmEnabled: llmAvailable(), ttsEnabled, layers: targetLayers,
        allowFreeWrite: false, rng: Math.random, today: today(),
        lastQuestionType: state?.last_question_type || null,
      });
      if (choice && choice.type !== 'present') {
        const candidate = buildQuestion({ word, state, type: choice.type, content, lexicon, knownWords });
        if (candidate) {
          type = choice.type;
          built = candidate;
        }
      }
      if (!built) {
        const pickedType = chooseType({
          word, state, content, lexicon, knownWords,
          llmEnabled: llmAvailable(), ttsEnabled, rng: Math.random, today: today(),
        });
        if (pickedType && pickedType !== 'present') {
          const candidate = buildQuestion({ word, state, type: pickedType, content, lexicon, knownWords });
          if (candidate) {
            type = pickedType;
            built = candidate;
          }
        }
      }
      if (!built) {
        for (const t of SILENT_FALLBACK_ORDER) {
          const candidate = buildQuestion({ word, state, type: t, content, lexicon, knownWords });
          if (candidate) {
            type = t;
            built = candidate;
            break;
          }
        }
      }
    }

    if (!built || !type) return null;
    const key = built.key || {};
    return {
      item_id: `sp_${crypto.randomUUID()}`,
      kind: 'word',
      word_id: word.id,
      lemma: word.lemma,
      lesson_id: word.lesson_id,
      question_type: type,
      plan_layer: layerOf(type),
      source: planItem.source || 'due',
      practice: Boolean(planItem.practice),
      stability_days: Number(state?.stability_days) || 0,
      silent: Boolean(silent),
      is_retry: false,
      retry_of: null,
      payload: built.payload,
      grade_key: {
        type,
        word_id: word.id,
        expected_display: key.expected_display,
        accepted: key.accepted,
        correct_option: key.correct_option,
        choice_map: key.choice_map,
        options: key.options,
        item: key.item,
        blank: key.blank,
        reveal_card: key.reveal_card,
        contrast_id: key.contrast_id,
      },
    };
  }

  function rowToActiveSummary(row) {
    if (!row) return null;
    const queue = JSON.parse(row.queue_json || '[]');
    const answers = JSON.parse(row.answers_json || '[]');
    const cursorIdx = Number(row.cursor_idx) || 0;
    const completed = row.status !== 'active' || cursorIdx >= queue.length;
    const correctCount = answers.filter((a) => a.correct).length;
    return {
      sprint_id: row.id,
      preset: row.preset,
      silent: Boolean(row.silent),
      review_only: Boolean(row.review_only),
      scope: row.scope || 'course',
      cursor_idx: cursorIdx,
      completed_count: Number(row.completed_count) || 0,
      total_count: queue.length,
      retries_used: Number(row.retries_used) || 0,
      status: row.status,
      started_at: row.started_at,
      completed_at: row.completed_at,
      completed,
      current_item: completed ? null : publicSprintItem(queue[cursorIdx], cursorIdx, queue.length),
      progress: {
        completed_count: Number(row.completed_count) || 0,
        total_count: queue.length,
        retries_used: Number(row.retries_used) || 0,
        correct_count: correctCount,
        wrong_count: answers.length - correctCount,
      },
    };
  }

  function getActiveSprint() {
    const row = db.prepare(`
      SELECT * FROM micro_sprint_sessions
      WHERE status = 'active'
      ORDER BY started_at DESC
      LIMIT 1
    `).get();
    if (!row) return null;
    const summary = rowToActiveSummary(row);
    return {
      ...summary,
      daily_sprints: dailySprintSummary({ includeActive: false }),
    };
  }

  function dailySprintSummary({ includeActive = true } = {}) {
    const settings = currentSettings();
    const goal = Math.max(1, Number(settings.daily_sprint_goal) || 4);
    const doneToday = countCompletedSprintsToday(db);
    let active = null;
    if (includeActive) {
      const row = db.prepare(`
        SELECT id, preset, silent, review_only, scope, cursor_idx, completed_count, total_count, retries_used, status
        FROM micro_sprint_sessions
        WHERE status = 'active'
        ORDER BY started_at DESC
        LIMIT 1
      `).get();
      if (row) {
        active = {
          sprint_id: row.id,
          preset: row.preset,
          completed_count: Number(row.completed_count) || 0,
          total_count: Number(row.total_count) || 0,
          silent: Boolean(row.silent),
        };
      }
    }
    return { done_today: doneToday, goal, active };
  }

  function startSprint({
    preset = '5m',
    silent = false,
    reviewOnly = false,
    review_only: reviewOnlySnake,
    scope = 'course',
    requestId = null,
  } = {}) {
    const cfg = SPRINT_PRESETS[preset] || SPRINT_PRESETS['5m'];
    const useReviewOnly = Boolean(reviewOnly ?? reviewOnlySnake);
    const useSilent = Boolean(silent);
    const safeScope = scope === 'l98' ? 'l98' : 'course';
    const settings = currentSettings();
    const states = getAllStates(db);
    const data = knownData();
    const nowDate = now();

    // 1. 选出词汇候选切片
    const wordQueueMode = useReviewOnly ? 'review' : 'mixed';
    const targetWordSlice = cfg.key === '2m' ? cfg.words : (cfg.words + cfg.l3);
    const plannedWords = wordPlanner.buildWordQueue(wordQueueMode, Math.max(5, targetWordSlice + 4), {
      scope: safeScope,
      ttsEnabled: !useSilent,
    });

    const wordItems = [];
    const seenWordIds = new Set();
    const excludeLemmas = new Set();
    for (const pItem of plannedWords.queue || []) {
      if (wordItems.length >= targetWordSlice) break;
      if (!pItem?.word_id || seenWordIds.has(pItem.word_id)) continue;
      const word = content.wordById.get(pItem.word_id);
      if (!word) continue;
      const st = states.get(word.id) || getState(db, word.id);
      const wantL3 = cfg.l3 > 0 && wordItems.length >= cfg.words;
      const builtItem = buildWordSprintItem(word, st, pItem, {
        silent: useSilent,
        allowL3: wantL3,
        lexicon: data.lexicon,
        knownWords: data.knownWords,
        settings,
      });
      if (!builtItem) continue;
      seenWordIds.add(word.id);
      excludeLemmas.add(normalizeKey(word.lemma));
      wordItems.push(builtItem);
    }

    // 2. 选出动词变位切片（跳过已入选的同词元）
    let verbItems = [];
    const needVerbs = cfg.key === '2m'
      ? (wordItems.length === 0 ? cfg.total : 0)
      : Math.max(cfg.verbs, cfg.total - wordItems.length);
    if (needVerbs > 0) {
      const pickedVerbs = conjugation.pickSmartDueQuestions({
        limit: needVerbs,
        excludeLemmas,
        silent: useSilent,
        reviewOnly: useReviewOnly,
        includeContext: true,
        newVerbCap: useReviewOnly ? 0 : 2,
        allowPracticeFallback: true,
        now: nowDate,
      });
      verbItems = (pickedVerbs.questions || []).map((vq) => ({
        item_id: `sp_${crypto.randomUUID()}`,
        kind: 'verb',
        verb_id: vq.verb_id,
        lemma: vq.lemma,
        lesson: vq.lesson,
        person: vq.person,
        display_subject: vq.display_subject,
        subject_label: vq.subject_label,
        group: vq.group,
        reflexive: vq.reflexive,
        prompt: vq.prompt,
        expected: vq.expected,
        accepted: vq.accepted || [],
        note: vq.note || '',
        question_type: vq.question_type || (useSilent ? 'verb_mcq' : 'conjugation_type'),
        sentence: vq.sentence || null,
        zh: vq.zh || null,
        tts_text: vq.tts_text || null,
        options: vq.options || null,
        stability_days: 0,
        silent: useSilent,
        is_retry: false,
        retry_of: null,
      }));
    }

    // 若动词不够且预设总量未满，尝试从未选词汇池补齐（非 2m 单焦点情况下不浪费碎片容量）
    const combinedRaw = cfg.key === '2m'
      ? (wordItems.length ? wordItems.slice(0, cfg.total) : verbItems.slice(0, cfg.total))
      : [];

    if (cfg.key !== '2m') {
      if (wordItems.length + verbItems.length < cfg.total) {
        for (const pItem of plannedWords.queue || []) {
          if (wordItems.length + verbItems.length >= cfg.total) break;
          if (!pItem?.word_id || seenWordIds.has(pItem.word_id)) continue;
          const word = content.wordById.get(pItem.word_id);
          if (!word) continue;
          const st = states.get(word.id) || getState(db, word.id);
          const builtItem = buildWordSprintItem(word, st, pItem, {
            silent: useSilent,
            allowL3: false,
            lexicon: data.lexicon,
            knownWords: data.knownWords,
            settings,
          });
          if (!builtItem) continue;
          seenWordIds.add(word.id);
          wordItems.push(builtItem);
        }
      }

      if (cfg.twoStage) {
        // 5m 两段平滑：单词先、动词后
        combinedRaw.push(...wordItems, ...verbItems);
      } else {
        // 10m 全交错：按 3 词 + 1 动词比例均匀交织
        let wi = 0;
        let vi = 0;
        while (wi < wordItems.length || vi < verbItems.length) {
          for (let k = 0; k < 3 && wi < wordItems.length; k += 1) {
            combinedRaw.push(wordItems[wi++]);
          }
          if (vi < verbItems.length) combinedRaw.push(verbItems[vi++]);
        }
      }
    }

    const finalQueue = applyPeakEndOrder(combinedRaw.slice(0, cfg.total), { twoStage: cfg.twoStage });
    if (!finalQueue.length) {
      throw Object.assign(new Error('no_sprint_items'), { status: 400 });
    }

    // 结束旧的未完成 sprint（同一时间只保留一个 active 微冲刺）
    db.prepare(`
      UPDATE micro_sprint_sessions SET status = 'abandoned' WHERE status = 'active'
    `).run();

    const sprintId = `ms_${crypto.randomUUID()}`;
    const startedAt = nowDate.toISOString();
    db.prepare(`
      INSERT INTO micro_sprint_sessions (
        id, preset, silent, review_only, scope, queue_json, cursor_idx, completed_count,
        total_count, retries_used, answers_json, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 0, '[]', 'active', ?)
    `).run(
      sprintId,
      cfg.key,
      useSilent ? 1 : 0,
      useReviewOnly ? 1 : 0,
      safeScope,
      JSON.stringify(finalQueue),
      finalQueue.length,
      startedAt,
    );

    logger?.info('sprint.start', {
      module: 'sprint',
      requestId,
      data: {
        sprint_id: sprintId,
        preset: cfg.key,
        silent: useSilent,
        review_only: useReviewOnly,
        scope: safeScope,
        total_count: finalQueue.length,
        words: finalQueue.filter((i) => i.kind === 'word').length,
        verbs: finalQueue.filter((i) => i.kind === 'verb').length,
      },
    });

    return {
      sprint_id: sprintId,
      preset: cfg.key,
      silent: useSilent,
      review_only: useReviewOnly,
      scope: safeScope,
      total_count: finalQueue.length,
      completed_count: 0,
      retries_used: 0,
      current_item: publicSprintItem(finalQueue[0], 0, finalQueue.length),
      daily_sprints: dailySprintSummary({ includeActive: false }),
      meta: {
        day_start: dayStartIso(nowDate),
        word_count: finalQueue.filter((i) => i.kind === 'word').length,
        verb_count: finalQueue.filter((i) => i.kind === 'verb').length,
      },
    };
  }

  function nextSprintItem(sprintId) {
    const row = db.prepare('SELECT * FROM micro_sprint_sessions WHERE id = ?').get(sprintId);
    if (!row) throw Object.assign(new Error('sprint_not_found'), { status: 404 });
    const summary = rowToActiveSummary(row);
    return {
      ...summary,
      daily_sprints: dailySprintSummary({ includeActive: false }),
    };
  }

  async function answerSprintItem({
    sprint_id: sprintId,
    item_id: itemId,
    answer = '',
    active_ms: activeMs = null,
    was_interrupted: wasInterrupted = false,
    is_touch: isTouch = false,
    hint_used: hintUsed = false,
    requestId = null,
  } = {}) {
    const row = db.prepare('SELECT * FROM micro_sprint_sessions WHERE id = ?').get(sprintId);
    if (!row) throw Object.assign(new Error('sprint_not_found'), { status: 404 });
    if (row.status !== 'active') throw Object.assign(new Error('sprint_not_active'), { status: 400 });

    const queue = JSON.parse(row.queue_json || '[]');
    const answers = JSON.parse(row.answers_json || '[]');
    let cursorIdx = Number(row.cursor_idx) || 0;
    if (cursorIdx >= queue.length) throw Object.assign(new Error('sprint_completed'), { status: 400 });

    const item = queue[cursorIdx];
    if (itemId && item.item_id !== itemId) {
      throw Object.assign(new Error('sprint_item_out_of_order'), { status: 400 });
    }

    const answerNow = now();
    const day = today(answerNow);
    const settings = currentSettings();
    const answerText = String(answer ?? '').trim().slice(0, 200);

    let result;
    let srsInfo = null;
    let verbSrsInfo = null;

    if (item.kind === 'verb') {
      if (item.is_retry) {
        result = gradeVerb({
          expected: item.expected,
          accepted: item.accepted,
          person: item.person,
          reflexive: item.reflexive,
          display_subject: item.display_subject,
        }, answerText);
        verbSrsInfo = { applied: false, retry: true };
      } else {
        const recorded = conjugation.recordVerbFsrsAnswer({
          question: item,
          rawAnswer: answerText,
          activeMs,
          wasInterrupted,
          isTouch,
          now: answerNow,
        });
        result = recorded.result;
        verbSrsInfo = recorded.verb_srs;
      }
      db.prepare(`
        INSERT OR IGNORE INTO conjugation_sessions (id, verb_ids_json, mode, questions_json, answers_json, created_at)
        VALUES (?, '[]', 'sprint', '[]', '[]', ?)
      `).run(sprintId, answerNow.toISOString());
      db.prepare(`
        INSERT INTO conjugation_answers (session_id, verb_id, person, answer, expected, correct, feedback_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sprintId,
        item.verb_id,
        item.person,
        answerText,
        item.expected,
        result.correct ? 1 : 0,
        result.feedback_type || (result.correct ? 'correct' : 'wrong'),
        answerNow.toISOString(),
      );
    } else {
      const word = content.wordById.get(item.word_id);
      if (!word) throw Object.assign(new Error('word_not_found'), { status: 404 });
      const gradeSpec = {
        ...(item.grade_key || {}),
        type: item.question_type,
        entry: word,
      };
      result = gradeWord(gradeSpec, answerText);
      const stateBefore = getState(db, word.id);
      const latencyValid = !wasInterrupted;
      const effectiveActiveMs = Number.isFinite(Number(activeMs)) ? Math.round(Number(activeMs)) : null;
      const targetLen = String(result.expected || word.lemma || '').length;
      const { effort } = classifyLatency({
        activeMs: effectiveActiveMs,
        latencyValid,
        questionType: item.question_type,
        targetLength: targetLen,
        isTouch: Boolean(isTouch),
      });
      const baseState = stateBefore.introduced_at
        ? stateBefore
        : introduce(stateBefore, { now: answerNow, day });
      const applySrsNow = !item.practice && !item.is_retry;
      const skipSrsReason = item.is_retry
        ? '本轮重练题：仅巩固记忆，不重复调整复习间隔'
        : (item.practice ? '未到期巩固练习：不改变原定复习间隔' : null);
      const applied = applyAnswer(baseState, {
        correct: result.correct,
        questionType: item.question_type,
        hintUsed: Boolean(hintUsed),
        feedbackType: result.feedback_type,
        effort,
        now: answerNow,
        day,
        applySrs: applySrsNow,
        skipSrsReason,
        engine: settings.srs_engine || 'fsrs',
        desiredRetention: Number(settings.fsrs_retention) || DEFAULT_RETENTION,
      });
      saveState(db, applied.state);
      logAttempt(db, {
        request_id: requestId,
        session_id: sprintId,
        word_id: word.id,
        question_type: item.question_type,
        layer: applied.layer,
        prompt: item.payload?.prompt || word.sense_zh || '',
        answer: answerText,
        normalized_answer: normalizeKey(answerText),
        correct: result.correct ? 1 : 0,
        expected: result.expected,
        hint_used: hintUsed ? 1 : 0,
        is_new: stateBefore.introduced_at ? 0 : 1,
        feedback_type: result.feedback_type,
        local_date: day,
        response_ms: effectiveActiveMs,
        active_ms: effectiveActiveMs,
        latency_valid: latencyValid,
        effort: result.correct && !hintUsed ? effort : null,
      });
      if (applySrsNow) {
        logReview(db, {
          word_id: word.id,
          request_id: requestId,
          session_id: sprintId,
          question_type: item.question_type,
          correct: result.correct ? 1 : 0,
          hint_used: hintUsed ? 1 : 0,
          stage_before: stateBefore.stage,
          stage_after: applied.state.stage,
          interval_before: stateBefore.interval_index,
          interval_after: applied.state.interval_index,
          due_after: applied.state.due_at,
          reason: applied.reason,
          local_date: day,
          response_ms: effectiveActiveMs,
        });
      }
      recomputeUserProgress(db, { date: day, goal: Number(settings.daily_new_limit) || 10 });
      srsInfo = {
        applied: applySrsNow,
        reason: applied.reason,
        due_at: applied.state.due_at,
        stability_days: applied.state.stability_days,
        stage: applied.state.stage,
      };
    }

    answers.push({
      item_id: item.item_id,
      kind: item.kind,
      lemma: item.lemma,
      question_type: item.question_type,
      correct: Boolean(result.correct),
      expected: result.expected,
      user_answer: truncate(answerText, 120),
      is_retry: Boolean(item.is_retry),
    });

    let retriesUsed = Number(row.retries_used) || 0;
    let reQueued = false;
    if (!result.correct && !item.is_retry && retriesUsed < MAX_SPRINT_RETRIES) {
      retriesUsed += 1;
      reQueued = true;
      const retryItem = {
        ...item,
        item_id: `sp_${crypto.randomUUID()}`,
        is_retry: true,
        retry_of: item.item_id,
      };
      // 插入到后面 2–3 题内（若队列足够长，保留最后 1 题 Peak-End 位置不动）
      const rawInsert = cursorIdx + 3;
      const maxIdx = queue.length > cursorIdx + 2 ? queue.length - 1 : queue.length;
      const insertAt = Math.min(rawInsert, maxIdx);
      queue.splice(insertAt, 0, retryItem);
    }

    cursorIdx += 1;
    const completedCount = answers.length;
    const completed = cursorIdx >= queue.length;
    const completedAt = completed ? answerNow.toISOString() : null;
    const nextStatus = completed ? 'completed' : 'active';

    db.prepare(`
      UPDATE micro_sprint_sessions
      SET queue_json = ?,
          cursor_idx = ?,
          completed_count = ?,
          total_count = ?,
          retries_used = ?,
          answers_json = ?,
          status = ?,
          completed_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(queue),
      cursorIdx,
      completedCount,
      queue.length,
      retriesUsed,
      JSON.stringify(answers),
      nextStatus,
      completedAt,
      sprintId,
    );

    const correctCount = answers.filter((a) => a.correct).length;
    const wrongCount = answers.length - correctCount;
    const summary = completed ? {
      answered: answers.length,
      correct: correctCount,
      wrong: wrongCount,
      accuracy: answers.length ? Math.round((correctCount / answers.length) * 100) : 0,
      words_answered: answers.filter((a) => a.kind === 'word').length,
      verbs_answered: answers.filter((a) => a.kind === 'verb').length,
      retries_used: retriesUsed,
    } : null;

    return {
      correct: Boolean(result.correct),
      feedback_type: result.feedback_type,
      message: result.message || '',
      expected: result.expected,
      accepted: result.accepted || item.grade_key?.accepted || item.accepted || [],
      user_answer: answerText,
      srs: srsInfo,
      verb_srs: verbSrsInfo,
      re_queued: reQueued,
      completed,
      progress: {
        completed_count: completedCount,
        total_count: queue.length,
        retries_used: retriesUsed,
        correct_count: correctCount,
        wrong_count: wrongCount,
      },
      next_item: completed ? null : publicSprintItem(queue[cursorIdx], cursorIdx, queue.length),
      summary,
      daily_sprints: dailySprintSummary({ includeActive: false }),
    };
  }

  function abandonSprint(sprintId) {
    if (!sprintId) {
      db.prepare("UPDATE micro_sprint_sessions SET status = 'abandoned' WHERE status = 'active'").run();
      return { ok: true };
    }
    const res = db.prepare("UPDATE micro_sprint_sessions SET status = 'abandoned' WHERE id = ? AND status = 'active'").run(sprintId);
    return { ok: true, abandoned: Number(res.changes || 0) > 0 };
  }

  return {
    getActiveSprint,
    startSprint,
    nextSprintItem,
    answerSprintItem,
    abandonSprint,
    dailySprintSummary,
  };
}
