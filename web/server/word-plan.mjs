/**
 * 单词会话排题与配额计划（从 services.mjs 剥离，消除上帝模块）。
 * 统一依赖 eligibility.mjs 做词条准入判定，输出会话队列与可观测计划元数据。
 */
import { getAllStates, countIntroducedToday, countReviewsToday, localDate } from './db.mjs';
import { chooseConstrainedType, buildQuestion } from './questions.mjs';
import { canContrastPair } from './contrast-questions.mjs';
import { isDue, nextDueLabel } from './srs.mjs';
import { retrievability, initFsrsState } from './fsrs.mjs';
import { comparisonKey, normalizeKey, stripAccents } from './text.mjs';
import { canonicalWordSpeech } from './french-speech.mjs';
import {
  resolveWordEligibility, SUPPLEMENTARY_NOUNS_LESSON, isSupplementaryNounWord, isBlockedSupplementaryWord,
} from './eligibility.mjs';
import { shuffle } from './utils.mjs';

function posBucket(word) {
  const raw = String(word?.pos_raw || '').trim().toLowerCase();
  if (!raw) return 'none';
  if (raw.startsWith('n.')) return 'n';
  if (raw.startsWith('v.')) return 'v';
  if (raw.startsWith('adj')) return 'adj';
  if (raw.startsWith('adv')) return 'adv';
  return raw.split('.')[0];
}

/**
 * M3-A 软反语义聚类排题（Soft Diversity Scorer）：
 * - 永不做硬过滤：即使 L98 全是名词或课尾只剩单一词性/子类，也只会平滑降级，绝不死锁或丢词；
 * - 依次错开：词性 (POS) > 语义子类 (note，如蔬菜/厨具) > 名词阴阳性 > 首字母；
 * - 使用滑动窗口 (windowSize=12) 保持高紧急度到期词靠前，同时消除连续同类词扎堆。
 */
export function scoreAntiClustering(items, wordById, { windowSize = 12 } = {}) {
  if (!Array.isArray(items) || items.length <= 2 || !wordById) return items ? [...items] : [];
  const remaining = [...items];
  const out = [];

  const penaltyAgainst = (candWord, prevWord, weight) => {
    if (!candWord || !prevWord) return 0;
    let p = 0;
    if (posBucket(candWord) === posBucket(prevWord)) p -= 3 * weight;
    const nA = String(candWord.note || '').trim();
    const nB = String(prevWord.note || '').trim();
    if (nA && nB && nA === nB) p -= 3 * weight;
    if (posBucket(candWord) === 'n' && candWord.gender && candWord.gender === prevWord.gender) p -= 1 * weight;
    const initA = stripAccents(String(candWord.lemma || '')).slice(0, 1).toLowerCase();
    const initB = stripAccents(String(prevWord.lemma || '')).slice(0, 1).toLowerCase();
    if (initA && initB && initA === initB) p -= 0.5 * weight;
    return p;
  };

  while (remaining.length) {
    if (out.length === 0) {
      out.push(remaining.shift());
      continue;
    }
    const prev1 = wordById.get(out[out.length - 1]?.word_id);
    const prev2 = out.length >= 2 ? wordById.get(out[out.length - 2]?.word_id) : null;
    const span = Math.min(remaining.length, Math.max(2, windowSize));
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < span; i += 1) {
      const candItem = remaining[i];
      const candWord = wordById.get(candItem?.word_id);
      const score = penaltyAgainst(candWord, prev1, 1)
        + penaltyAgainst(candWord, prev2, 0.5)
        - i * 0.05; // 轻微保持原紧急度先后顺序
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    out.push(remaining.splice(bestIdx, 1)[0]);
  }
  return out;
}

export const ERROR_CATEGORIES = [
  { key: 'gender', label: '阴阳性' },
  { key: 'accent', label: '重音' },
  { key: 'spelling', label: '拼写' },
  { key: 'verb_person', label: '动词人称' },
  { key: 'preposition', label: '介词' },
];
const ERROR_CATEGORY_LABELS = Object.fromEntries(ERROR_CATEGORIES.map((c) => [c.key, c.label]));

/**
 * M2：错题延迟复测队列插入（彻底消除 0 间隔复考）：
 * - 剩余 ≥ minGap 时，优先插在接近 targetGap 且不与紧邻项同 word_id 的位置；
 * - 队尾不足 minGap 时，自动从 spacerCandidates 补插 1–2 道轻垫片后再放 retryItem；
 * - 极端情况无可用垫片时放弃本次插入（返回 inserted: false），决不 0 间隔连考。
 */
export function scheduleRetryInQueue(
  queue,
  pointer,
  retryItem,
  {
    minGap = 2,
    targetGap = 4,
    spacerCandidates = [],
    recentWordIds = new Set(),
    spacerLayer = 2,
    spacerLayers = [2, 1],
  } = {},
) {
  if (!Array.isArray(queue) || !retryItem) return { inserted: false, reason: 'invalid_args', gap: 0, spacersAdded: 0 };
  const safePointer = Math.max(0, Math.min(Number(pointer) || 0, queue.length));
  const remaining = queue.length - safePointer;
  const wordId = retryItem.word_id;

  const isSafeSlot = (idx) => {
    const prev = idx > 0 ? queue[idx - 1]?.word_id : null;
    const next = idx < queue.length ? queue[idx]?.word_id : null;
    return (!wordId || (prev !== wordId && next !== wordId));
  };

  if (remaining >= minGap) {
    const maxPos = Math.min(safePointer + targetGap, queue.length);
    const minPos = safePointer + minGap;
    for (let idx = maxPos; idx >= minPos; idx -= 1) {
      if (isSafeSlot(idx)) {
        queue.splice(idx, 0, retryItem);
        return { inserted: true, insertAt: idx, gap: idx - safePointer, spacersAdded: 0 };
      }
    }
  }

  // 队尾剩余不足 minGap（或所有常规槽位紧邻同词）：补插轻垫片隔开
  const needed = Math.max(remaining < minGap ? (minGap - remaining) : 1, 0);
  const tailId = queue.length > 0 ? queue[queue.length - 1]?.word_id : null;
  const upcomingIds = new Set(queue.slice(safePointer).map((item) => item?.word_id).filter(Boolean));
  const pool = (spacerCandidates || []).filter((w) => (
    w && w.id && w.id !== wordId && w.id !== tailId && !upcomingIds.has(w.id)
  ));
  const orderedPool = [
    ...pool.filter((w) => !recentWordIds.has(w.id)),
    ...pool.filter((w) => recentWordIds.has(w.id)),
  ];

  const chosen = [];
  for (const cand of orderedPool) {
    if (chosen.length >= needed) break;
    if (chosen.some((c) => c.id === cand.id)) continue;
    chosen.push(cand);
  }

  if (remaining + chosen.length < minGap) {
    return { inserted: false, reason: 'insufficient_gap', gap: 0, spacersAdded: 0 };
  }

  for (const w of chosen) {
    queue.push({
      word_id: w.id,
      lesson_id: w.lesson_id,
      source: 'spacer',
      practice: true,
      plan_layer: spacerLayer,
      plan_layers: spacerLayers,
    });
  }
  const insertAt = queue.length;
  queue.push(retryItem);
  return {
    inserted: true,
    insertAt,
    gap: insertAt - safePointer,
    spacersAdded: chosen.length,
  };
}

function classifyQuestionAttemptError(feedbackType, questionType) {
  const ft = String(feedbackType || '').toLowerCase();
  if (['gender', 'article', 'elision', 'number', 'feminine', 'pair'].includes(ft)) return 'gender';
  if (ft === 'accent') return 'accent';
  if (['subject', 'reflexive'].includes(ft) || (questionType === 'form_transform' && ft === 'subject')) return 'verb_person';
  if (ft === 'preposition') return 'preposition';
  return 'spelling';
}

/**
 * 聚合近 N 天跨三栏目（单词 / 动词变位 / 活动）的 5 大错因分布与 Top 10 顽固词。
 */
export function computeErrorDiagnostics({
  db, content, lessons = [], states = new Map(), nowDate = new Date(), timeZone = 'Asia/Shanghai', windowDays = 14,
}) {
  const cutoffDate = localDate(new Date(nowDate.getTime() - Math.max(0, windowDays - 1) * 86400000), timeZone);
  const cutoffIso = `${cutoffDate}T00:00:00.000Z`;
  const counts = { gender: 0, accent: 0, spelling: 0, verb_person: 0, preposition: 0 };
  const wordStats = new Map(); // word_id -> { wrong14d, total14d, cats: Record<string, number> }
  const verbErrorWords = new Map(); // word_id -> count
  const weakPrepositions = new Map(); // preposition -> count

  const ensureWordStat = (wordId) => {
    if (!wordStats.has(wordId)) {
      wordStats.set(wordId, { wrong14d: 0, total14d: 0, cats: { gender: 0, accent: 0, spelling: 0, verb_person: 0, preposition: 0 } });
    }
    return wordStats.get(wordId);
  };

  try {
    const attemptRows = db.prepare(`
      SELECT word_id, question_type, correct, feedback_type
      FROM question_attempts
      WHERE local_date >= ?
    `).all(cutoffDate);
    for (const row of attemptRows) {
      const wid = String(row.word_id || '');
      const isWord = wid && !wid.startsWith('verb:') && !wid.startsWith('contrast:');
      if (isWord) {
        const ws = ensureWordStat(wid);
        ws.total14d += 1;
        if (!row.correct) {
          const cat = classifyQuestionAttemptError(row.feedback_type, row.question_type);
          counts[cat] += 1;
          ws.wrong14d += 1;
          ws.cats[cat] = (ws.cats[cat] || 0) + 1;
        }
      } else if (!row.correct) {
        const cat = classifyQuestionAttemptError(row.feedback_type, row.question_type);
        counts[cat] += 1;
      }
    }
  } catch { /* ignore */ }

  try {
    const conjRows = db.prepare(`
      SELECT ca.verb_id, ca.answer, ca.expected, ca.feedback_type, v.lemma
      FROM conjugation_answers ca
      LEFT JOIN verbs v ON v.id = ca.verb_id
      WHERE ca.correct = 0 AND ca.created_at >= ?
    `).all(cutoffIso);
    for (const row of conjRows) {
      const isAccent = row.feedback_type === 'accent'
        || (!row.feedback_type && row.answer && row.expected
          && stripAccents(comparisonKey(row.answer)) === stripAccents(comparisonKey(row.expected))
          && comparisonKey(row.answer) !== comparisonKey(row.expected));
      const cat = isAccent ? 'accent' : 'verb_person';
      counts[cat] += 1;
      const word = row.lemma ? content.wordByLemma?.get(normalizeKey(row.lemma)) : null;
      if (word) {
        verbErrorWords.set(word.id, (verbErrorWords.get(word.id) || 0) + 1);
        const ws = ensureWordStat(word.id);
        ws.wrong14d += 1;
        ws.cats[cat] = (ws.cats[cat] || 0) + 1;
      }
    }
  } catch { /* ignore */ }

  try {
    const actRows = db.prepare(`
      SELECT a.error_type, i.activity_id, i.answer, i.target
      FROM activity_attempts a
      JOIN activity_items i ON i.id = a.item_id
      WHERE a.correct = 0 AND a.local_date >= ?
    `).all(cutoffDate);
    for (const row of actRows) {
      if (row.activity_id === 'measure-words') {
        if (row.error_type === '阴阳性') counts.gender += 1;
        else if (row.error_type === '重音') counts.accent += 1;
        else counts.spelling += 1;
      } else {
        if (row.error_type === '重音') counts.accent += 1;
        else {
          counts.preposition += 1;
          const prep = String(row.target || row.answer || '').trim();
          if (prep) weakPrepositions.set(prep, (weakPrepositions.get(prep) || 0) + 1);
        }
      }
    }
  } catch { /* ignore */ }

  const totalErrors = Object.values(counts).reduce((a, b) => a + b, 0);
  const categories = ERROR_CATEGORIES.map((c) => ({
    key: c.key,
    label: c.label,
    count: counts[c.key] || 0,
    pct: totalErrors ? Math.round(((counts[c.key] || 0) / totalErrors) * 100) : 0,
  }));

  const archivedLessons = new Set((lessons || []).filter((l) => l.archived).map((l) => l.id));
  const lockedLessons = new Set((lessons || []).filter((l) => l.learning_locked).map((l) => l.id));
  const stubbornCandidates = [];
  const wordCategoryMap = new Map();

  for (const word of content.words || []) {
    if (isBlockedSupplementaryWord(word)) continue;
    if (archivedLessons.has(word.lesson_id)) continue;
    const state = states.get(word.id);
    const ws = wordStats.get(word.id);
    const wrong14d = ws?.wrong14d || 0;
    const lapses = Number(state?.lapses || 0);
    if (wrong14d === 0 && lapses === 0) continue;

    let topCat = null;
    let topVal = 0;
    if (ws) {
      for (const c of ERROR_CATEGORIES) {
        if ((ws.cats[c.key] || 0) > topVal) {
          topVal = ws.cats[c.key];
          topCat = c.key;
        }
      }
    }
    if (!topCat) {
      topCat = ['m', 'f'].includes(String(word.gender || '')) && String(word.pos_raw || '').startsWith('n.')
        ? 'gender'
        : 'spelling';
    }
    wordCategoryMap.set(word.id, topCat);

    const total14d = ws?.total14d || 0;
    const accuracy14d = total14d > 0 ? Math.max(0, Math.round(((total14d - Math.min(total14d, wrong14d)) / total14d) * 100)) : null;
    const speech = canonicalWordSpeech(word);
    stubbornCandidates.push({
      word_id: word.id,
      lemma: word.lemma,
      answer_display: word.answer_display || word.lemma,
      sense_zh: word.sense_zh,
      lesson_id: word.lesson_id,
      locked: lockedLessons.has(word.lesson_id),
      stage: Number(state?.stage || 0),
      lapses,
      wrong_14d: wrong14d,
      total_14d: total14d,
      accuracy_14d: accuracy14d,
      score: wrong14d * 3 + lapses * 2,
      top_error_category: topCat,
      top_error_label: ERROR_CATEGORY_LABELS[topCat] || '拼写',
      due_label: state?.introduced_at ? nextDueLabel(state.due_at, nowDate) : '未开始',
      audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire } : undefined,
    });
  }

  stubbornCandidates.sort((a, b) => (
    b.score - a.score || b.wrong_14d - a.wrong_14d || b.lapses - a.lapses || String(a.lemma).localeCompare(String(b.lemma))
  ));
  const stubbornWords = stubbornCandidates.slice(0, 10).map(({ score: _score, locked: _locked, ...rest }) => rest);

  const sortedPreps = [...weakPrepositions.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const hasLearnableWords = (content.words || []).some((w) => (
    !isBlockedSupplementaryWord(w) && !archivedLessons.has(w.lesson_id) && !lockedLessons.has(w.lesson_id)
    && Boolean(states.get(w.id)?.introduced_at)
  ));

  return {
    window_days: windowDays,
    cutoff_date: cutoffDate,
    total_errors: totalErrors,
    categories,
    stubborn_words: stubbornWords,
    can_start_weakness: hasLearnableWords || totalErrors > 0,
    // 内部排题用信号
    _word_scores: new Map(stubbornCandidates.map((item) => [item.word_id, item])),
    _word_categories: wordCategoryMap,
    _verb_error_words: verbErrorWords,
    _weak_prepositions: sortedPreps,
  };
}

/**
 * x-v8 会话结构（默认 20 词）：
 * - 新词最多 4（20%），每日软目标不改变混合会话上限；
 * - 旧词/练习至少 16；
 * - 有合格词时 L3 至少 3（15%）；
 * - L1 复习热身最多 2；新词首次学习后的 L1 不占该额度。
 */
export const SESSION_PLAN_RULES = {
  new_ratio: 0.2,
  new_max: 4,
  l3_ratio: 0.15,
  l1_review_max: 2,
};

/**
 * 复习模式熟词降频：
 * - “最近学的词”= introduced_at 在 RECENT_WINDOW 内；更早且已到 L3 阶段的算熟词；
 * - 熟词每次复习会话最多 CAP 个直接排入，其余只在排不满时补位。
 */
export const REVIEW_STALE_RULES = {
  recent_window_days: 21,
  stale_cap: 5,
};

export function planQuotas(settings) {
  const sessionLimit = Math.max(1, Math.min(100, Number(settings.session_limit) || 20));
  const newQuota = Math.max(0, Math.min(
    SESSION_PLAN_RULES.new_max,
    Math.floor(sessionLimit * SESSION_PLAN_RULES.new_ratio),
  ));
  return {
    sessionLimit,
    newQuota,
    oldTarget: sessionLimit - newQuota,
    l3Quota: Math.max(0, Math.floor(sessionLimit * SESSION_PLAN_RULES.l3_ratio)),
    l1ReviewMax: SESSION_PLAN_RULES.l1_review_max,
  };
}

export function rotateByLesson(items, maxConsecutive = 2) {
  const remaining = [...items];
  const out = [];
  let lastLesson = null;
  let run = 0;
  while (remaining.length) {
    let index = remaining.findIndex((item) => !(item.lesson_id === lastLesson && run >= maxConsecutive));
    if (index === -1) index = 0;
    const [item] = remaining.splice(index, 1);
    if (item.lesson_id === lastLesson) run += 1;
    else { lastLesson = item.lesson_id; run = 1; }
    out.push(item);
  }
  return out;
}

export function createWordPlanner({
  db, content, logger, currentSettings, knownData, lessonsWithProgress, llmAvailable, now, today,
}) {
  /**
   * x-v1：第 5、6 课（以及未来 ≥5 的开放课）新词混合，按课轮转，第 5 课优先。
   * 第 98 课「补充名词」优先级始终最低：只要任意开放教材课次仍有未学新词（如导入新课后），
   * 即暂停引入第 98 课新词；仅当所有开放教材课次新词均学完后才自动恢复背诵第 98 课。
   */
  function newWordPool(lessons, states, limit, { scope = 'auto', category = null, lessonId = null } = {}) {
    const settings = currentSettings();
    const nowDate = now();
    const open = lessons
      .filter((lesson) => lesson.unlocked && !lesson.learning_locked && lesson.id >= 5)
      .sort((a, b) => a.id - b.id);
    const scopedOpen = open.filter((lesson) => {
      if (scope === 'l98') return Number(lesson.id) === SUPPLEMENTARY_NOUNS_LESSON;
      if (scope === 'course') return Number(lesson.id) !== SUPPLEMENTARY_NOUNS_LESSON;
      return true;
    });
    const allPools = scopedOpen
      .map((lesson) => ({
        lesson,
        words: content.lessonWords(lesson.id).filter((w) => {
          if (scope === 'l98' && category && category !== 'all' && String(w.note || '').trim() !== category) {
            return false;
          }
          return resolveWordEligibility(w, lesson, states.get(w.id), settings, nowDate).queue === 'new';
        }),
      }))
      .filter((pool) => pool.words.length > 0);
    if (!allPools.length) return { words: [], lessons: [], suppNounsPaused: false };

    let pools;
    let suppNounsPaused = false;
    if (scope === 'l98') {
      pools = allPools;
    } else if (scope === 'course') {
      pools = allPools;
    } else {
      const textbookPools = allPools.filter((pool) => Number(pool.lesson.id) !== SUPPLEMENTARY_NOUNS_LESSON);
      const suppPools = allPools.filter((pool) => Number(pool.lesson.id) === SUPPLEMENTARY_NOUNS_LESSON);
      suppNounsPaused = textbookPools.length > 0 && suppPools.length > 0;
      pools = textbookPools.length > 0 ? textbookPools : suppPools;
    }

    const lessonIds = pools.map((pool) => pool.lesson.id);
    const focusLesson = Number(lessonId) || settings.current_lesson;
    if (focusLesson) {
      const index = pools.findIndex((pool) => pool.lesson.id === focusLesson);
      if (index > 0) pools.unshift(...pools.splice(index, 1));
    }
    const picked = [];
    let guard = 0;
    while (picked.length < limit && guard < 500) {
      guard += 1;
      let added = false;
      for (const pool of pools) {
        if (picked.length >= limit) break;
        const word = pool.words.shift();
        if (!word) continue;
        picked.push({ word_id: word.id, lesson_id: word.lesson_id, source: 'new' });
        added = true;
      }
      if (!added) break;
    }
    const diversified = scoreAntiClustering(picked, content.wordById);
    return { words: diversified, lessons: lessonIds, suppNounsPaused };
  }

  /**
   * 线下并行课程「课后摸底速通」队列（mode: 'triage'）：
   * 跳过 present，直接出 triage_mcq 盲测，用于快速分级半熟悉词汇与真盲区。
   */
  function buildTriageQueue({ lessonId = null, wordsPlanned = 20, scope = 'course', category = null } = {}) {
    const settings = currentSettings();
    const nowDate = now();
    const day = today(nowDate);
    const states = getAllStates(db);
    const lessons = lessonsWithProgress();
    const visibleLessons = lessons.filter((l) => !l.archived);
    const lockedLessons = visibleLessons.filter((l) => l.learning_locked).map((l) => ({
      id: l.id, title: l.title, reason: l.learning_lock_reason || '',
    }));
    const allLessonsLocked = visibleLessons.length > 0 && visibleLessons.every((l) => l.learning_locked);
    const eligibleLessons = lessons
      .filter((l) => l.unlocked && !l.learning_locked && (
        scope === 'l98' ? Number(l.id) === SUPPLEMENTARY_NOUNS_LESSON
          : (Number(l.id) >= 5 && Number(l.id) !== SUPPLEMENTARY_NOUNS_LESSON)
      ))
      .sort((a, b) => a.id - b.id);

    let targetLesson = lessonId
      ? eligibleLessons.find((l) => Number(l.id) === Number(lessonId))
      : eligibleLessons.find((l) => content.lessonWords(l.id).some((w) => (
        resolveWordEligibility(w, l, states.get(w.id), settings, nowDate).queue === 'new'
      )));
    if (!targetLesson && eligibleLessons.length) targetLesson = eligibleLessons[0];

    const candidates = targetLesson
      ? content.lessonWords(targetLesson.id).filter((w) => {
        if (scope === 'l98' && category && category !== 'all' && String(w.note || '').trim() !== category) {
          return false;
        }
        return resolveWordEligibility(w, targetLesson, states.get(w.id), settings, nowDate).queue === 'new';
      })
      : [];

    const maxCap = Math.max(5, Math.min(100, Math.round(Number(wordsPlanned) || 20)));
    const rawItems = candidates.slice(0, maxCap).map((w) => ({
      word_id: w.id,
      lesson_id: w.lesson_id,
      source: 'triage',
      plan_type: 'triage_mcq',
      plan_layer: 1,
      plan_layers: [1],
      practice: false,
    }));
    const queue = scoreAntiClustering(rawItems, content.wordById);
    const dailyGoal = Number(settings.daily_new_limit) || 10;
    const newUsed = countIntroducedToday(db, day);
    const reviewsToday = countReviewsToday(db, day);
    const emptyReason = queue.length === 0
      ? (allLessonsLocked ? 'all_lessons_locked' : 'no_new_content')
      : null;

    return {
      queue,
      meta: {
        mode: 'triage',
        scope,
        category: category || null,
        triage_lesson: targetLesson ? { id: targetLesson.id, title: targetLesson.title, theme: targetLesson.theme } : null,
        words_planned: maxCap,
        words_new: queue.length,
        words_old: 0,
        due_count: 0,
        new_count: queue.length,
        practice_count: 0,
        l1_count: queue.length,
        l2_count: 0,
        l3_count: 0,
        session_limit: queue.length + 10,
        daily_new_goal: dailyGoal,
        new_words_today: newUsed,
        reviews_today: reviewsToday,
        locked_lessons: lockedLessons,
        all_lessons_locked: allLessonsLocked,
        empty_reason: emptyReason,
      },
    };
  }

  function buildWeaknessQueue({ wordsPlanned = 10, focusCategory = null, ttsEnabled = false } = {}) {
    const settings = currentSettings();
    const nowDate = now();
    const day = today(nowDate);
    const states = getAllStates(db);
    const lessons = lessonsWithProgress();
    const visibleLessons = lessons.filter((lesson) => !lesson.archived);
    const lockedLessons = visibleLessons
      .filter((lesson) => lesson.learning_locked)
      .map((lesson) => ({
        id: lesson.id, title: lesson.title,
        reason: lesson.learning_lock_reason || '', locked_at: lesson.learning_locked_at,
        locked_by: lesson.learning_locked_by || null,
      }));
    const allLessonsLocked = visibleLessons.length > 0 && visibleLessons.every((lesson) => lesson.learning_locked);
    const openLessonIds = new Set(lessons.filter((l) => l.unlocked && !l.learning_locked).map((l) => l.id));
    const lessonById = new Map(lessons.map((l) => [l.id, l]));
    const data = knownData();
    const llmEnabled = llmAvailable();
    const targetCount = Math.max(5, Math.min(20, Math.round(Number(wordsPlanned) || 10)));
    const diag = computeErrorDiagnostics({ db, content, lessons, states, nowDate });

    const learnableWords = content.words.filter((w) => {
      if (isBlockedSupplementaryWord(w)) return false;
      const lesson = lessonById.get(w.lesson_id);
      if (!lesson || lesson.archived || lesson.learning_locked || !lesson.unlocked) return false;
      return Boolean(states.get(w.id)?.introduced_at);
    });

    const wordMap = new Map(learnableWords.map((w) => [w.id, w]));
    const weakEntries = [...diag._word_scores.values()]
      .filter((entry) => wordMap.has(entry.word_id))
      .sort((a, b) => {
        const focusA = focusCategory && a.top_error_category === focusCategory ? 1 : 0;
        const focusB = focusCategory && b.top_error_category === focusCategory ? 1 : 0;
        if (focusA !== focusB) return focusB - focusA;
        return b.score - a.score || b.wrong_14d - a.wrong_14d || b.lapses - a.lapses;
      });

    const queue = [];
    const usedWordIds = new Set();
    const contrastTarget = Math.min(4, Math.max(2, Math.floor(targetCount * 0.35)));
    let contrastCount = 0;

    // 1. 优先安排 1–2 道介词最小对比（若近 14 天有介词错或聚焦介词）
    const prepErrors = diag.categories.find((c) => c.key === 'preposition')?.count || 0;
    const prepQuota = (focusCategory === 'preposition' && prepErrors >= 0)
      ? Math.min(contrastTarget, 3)
      : (prepErrors > 0 ? Math.min(2, contrastTarget) : 0);
    for (let i = 0; i < prepQuota && queue.length < targetCount; i += 1) {
      const prepFocus = diag._weak_prepositions[i % Math.max(1, diag._weak_prepositions.length)] || null;
      queue.push({
        word_id: null,
        lesson_id: null,
        source: 'weakness',
        force_type: 'contrast_pair',
        contrast_category: 'preposition',
        preposition_focus: prepFocus,
        plan_type: 'contrast_pair',
        plan_layer: 2,
        plan_layers: [2],
        practice: true,
      });
      contrastCount += 1;
    }

    // 2. 为顽固词排入词条型 contrast_pair（最多达到 contrastTarget）
    for (const entry of weakEntries) {
      if (contrastCount >= contrastTarget || queue.length >= targetCount) break;
      const word = wordMap.get(entry.word_id);
      if (!word || usedWordIds.has(word.id)) continue;
      const cat = focusCategory && ['gender', 'elision', 'accent'].includes(focusCategory)
        ? focusCategory
        : (entry.top_error_category === 'spelling' ? null : entry.top_error_category);
      if (!canContrastPair(word, { knownWords: data.knownWords, errorCategory: cat })) continue;
      const state = states.get(word.id);
      usedWordIds.add(word.id);
      queue.push({
        word_id: word.id,
        lesson_id: word.lesson_id,
        source: 'weakness',
        plan_type: 'contrast_pair',
        contrast_category: cat,
        plan_layer: 2,
        plan_layers: [2, 1],
        practice: !isDue(state, nowDate),
      });
      contrastCount += 1;
    }

    // 3. 靶向 L2 强化题（优先按弱点类别选：阴阳性->性数速配/默写，重音/拼写->默写/听音默写，变位->词形变化）
    const pickTargetedType = (word, state, cat) => {
      const prefer = [];
      if (diag._verb_error_words.has(word.id) || cat === 'verb_person') prefer.push('form_transform');
      if (cat === 'gender') prefer.push('gender_article_drill', 'dictation');
      if (cat === 'accent' || cat === 'spelling') prefer.push('dictation', ...(ttsEnabled ? ['audio_dictation'] : []), 'tile_spell');
      for (const t of prefer) {
        if (buildQuestion({ word, state, type: t, content, lexicon: data.lexicon, knownWords: data.knownWords })) {
          return { type: t, layer: 2 };
        }
      }
      return chooseConstrainedType({
        word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
        llmEnabled, ttsEnabled, layers: [2, 1], allowFreeWrite: false, rng: Math.random, today: day,
      });
    };

    for (const entry of weakEntries) {
      if (queue.length >= targetCount) break;
      const word = wordMap.get(entry.word_id);
      if (!word || usedWordIds.has(word.id)) continue;
      const state = states.get(word.id);
      const choice = pickTargetedType(word, state, entry.top_error_category);
      if (!choice) continue;
      usedWordIds.add(word.id);
      queue.push({
        word_id: word.id,
        lesson_id: word.lesson_id,
        source: 'weakness',
        plan_type: choice.type,
        plan_layer: choice.layer,
        plan_layers: [2, 1],
        practice: !isDue(state, nowDate),
      });
    }

    // 4. 错题不足 10 题兜底：历史 lapses > 0 → 阶段 0/1 → 其他已学词
    if (queue.length < targetCount) {
      const fallbackPool = learnableWords
        .filter((w) => !usedWordIds.has(w.id))
        .sort((a, b) => {
          const sa = states.get(a.id);
          const sb = states.get(b.id);
          const lapseDiff = (sb?.lapses || 0) - (sa?.lapses || 0);
          if (lapseDiff !== 0) return lapseDiff;
          return (sa?.stage || 0) - (sb?.stage || 0);
        });
      for (const word of fallbackPool) {
        if (queue.length >= targetCount) break;
        const state = states.get(word.id);
        const choice = pickTargetedType(word, state, diag._word_categories.get(word.id) || null);
        if (!choice) continue;
        usedWordIds.add(word.id);
        queue.push({
          word_id: word.id,
          lesson_id: word.lesson_id,
          source: 'weakness_fill',
          plan_type: choice.type,
          plan_layer: choice.layer,
          plan_layers: [2, 1],
          practice: !isDue(state, nowDate),
        });
      }
    }

    // 把 contrast_pair 与常规 L2 题交错排布，避免同一题型扎堆
    const contrasts = queue.filter((item) => item.plan_type === 'contrast_pair');
    const drills = queue.filter((item) => item.plan_type !== 'contrast_pair');
    const interleaved = [];
    while (contrasts.length || drills.length) {
      if (drills.length) interleaved.push(drills.shift());
      if (drills.length) interleaved.push(drills.shift());
      if (contrasts.length) interleaved.push(contrasts.shift());
    }

    const dailyGoal = Number(settings.daily_new_limit) || 10;
    const newUsed = countIntroducedToday(db, day);
    const reviewsToday = countReviewsToday(db, day);
    const sessionLimit = targetCount * 2 + 8;
    const emptyReason = interleaved.length === 0
      ? (allLessonsLocked ? 'all_lessons_locked' : (openLessonIds.size === 0 ? 'no_open_lessons' : 'no_weakness'))
      : null;

    return {
      queue: interleaved,
      meta: {
        mode: 'weakness',
        focus_category: focusCategory || null,
        words_planned: targetCount,
        words_new: 0,
        words_old: interleaved.length,
        due_count: interleaved.filter((i) => !i.practice).length,
        new_count: 0,
        practice_count: interleaved.filter((i) => i.practice).length,
        contrast_count: interleaved.filter((i) => i.plan_type === 'contrast_pair').length,
        l1_count: interleaved.filter((i) => i.plan_layer === 1).length,
        l2_count: interleaved.filter((i) => i.plan_layer === 2).length,
        l3_count: 0,
        session_limit: sessionLimit,
        daily_new_goal: dailyGoal,
        new_words_today: newUsed,
        reviews_today: reviewsToday,
        locked_lessons: lockedLessons,
        all_lessons_locked: allLessonsLocked,
        empty_reason: emptyReason,
      },
    };
  }

  function buildWordQueue(mode = 'mixed', wordCount = null, {
    ttsEnabled = false, focusCategory = null, scope = 'auto', category = null, lessonId = null,
  } = {}) {
    const safeScope = ['course', 'l98', 'auto'].includes(scope) ? scope : 'auto';
    if (mode === 'weakness') {
      return buildWeaknessQueue({ wordsPlanned: wordCount || 10, focusCategory, ttsEnabled });
    }
    if (mode === 'triage') {
      return buildTriageQueue({ lessonId, wordsPlanned: wordCount || 20, scope: safeScope === 'l98' ? 'l98' : 'course', category });
    }
    const modeValid = ['new', 'review', 'mixed'].includes(mode) ? mode : 'mixed';
    const settings = currentSettings();
    const nowDate = now();
    const day = today(nowDate);
    const states = getAllStates(db);
    const lessons = lessonsWithProgress();
    const visibleLessons = lessons.filter((lesson) => !lesson.archived);
    const visibleLessonIds = new Set(visibleLessons.map((lesson) => lesson.id));
    const openLessonIds = new Set(
      lessons.filter((lesson) => lesson.unlocked && !lesson.learning_locked).map((lesson) => lesson.id),
    );
    const lockedLessons = visibleLessons
      .filter((lesson) => lesson.learning_locked)
      .map((lesson) => ({
        id: lesson.id, title: lesson.title,
        reason: lesson.learning_lock_reason || '', locked_at: lesson.learning_locked_at,
        locked_by: lesson.learning_locked_by || null,
      }));
    const allLessonsLocked = visibleLessons.length > 0 && visibleLessons.every((lesson) => lesson.learning_locked);
    const dailyGoal = Number(settings.daily_new_limit) || 10;
    const newUsed = countIntroducedToday(db, day);
    const reviewsToday = countReviewsToday(db, day);
    const reviewRemaining = Math.max(0, (Number(settings.daily_review_limit) || 60) - reviewsToday);
    const wordsPlanned = Math.max(5, Math.min(100, Math.round(Number(wordCount)
      || Number(settings.session_limit) || 20)));
    // scope='auto' 保持既有 SESSION_PLAN_RULES (new_max=4) 以兼容 xv8 契约；
    // 显式 course / l98 独立入口放宽为弹性 35% 比例，配合日常新词目标加速线下并行课推进。
    const mixedNewWords = safeScope === 'auto'
      ? Math.min(SESSION_PLAN_RULES.new_max, Math.max(1, Math.ceil(wordsPlanned * SESSION_PLAN_RULES.new_ratio)))
      : Math.max(1, Math.min(Math.max(15, dailyGoal), Math.round(wordsPlanned * 0.35)));
    const newQuota = modeValid === 'new'
      ? wordsPlanned
      : (modeValid === 'review' ? 0 : mixedNewWords);
    const oldTarget = modeValid === 'new' ? 0
      : (modeValid === 'review' ? wordsPlanned : wordsPlanned - newQuota);
    const l3Quota = modeValid === 'new' ? 0 : Math.max(1, Math.round(wordsPlanned * SESSION_PLAN_RULES.l3_ratio));
    const l1ReviewMax = SESSION_PLAN_RULES.l1_review_max;
    const sessionLimit = modeValid === 'new' ? wordsPlanned * 7 + 12
      : (modeValid === 'review' ? wordsPlanned * 2 + 8 : wordsPlanned * 3 + 8);
    const data = knownData();
    const llmEnabled = llmAvailable();

    const matchesScope = (word) => {
      if (safeScope === 'course') return Number(word.lesson_id) !== SUPPLEMENTARY_NOUNS_LESSON;
      if (safeScope === 'l98') {
        if (Number(word.lesson_id) !== SUPPLEMENTARY_NOUNS_LESSON) return false;
        if (category && category !== 'all' && String(word.note || '').trim() !== category) return false;
        return true;
      }
      return true;
    };

    const lessonById = new Map(lessons.map((lesson) => [lesson.id, lesson]));
    const hasTextbookNewWords = lessons
      .filter((lesson) => lesson.unlocked && !lesson.learning_locked && lesson.id >= 5 && lesson.id !== SUPPLEMENTARY_NOUNS_LESSON)
      .some((lesson) => content.lessonWords(lesson.id).some((w) => (
        resolveWordEligibility(w, lesson, states.get(w.id), settings, nowDate).queue === 'new'
      )));
    const due = [];
    const dueWordIds = new Set();
    for (const word of content.words) {
      if (!matchesScope(word)) continue;
      if (safeScope === 'auto' && hasTextbookNewWords && isSupplementaryNounWord(word)) continue;
      const state = states.get(word.id);
      const eligibility = resolveWordEligibility(word, lessonById.get(word.lesson_id), state, settings, nowDate);
      if (eligibility.queue !== 'review') continue;
      dueWordIds.add(word.id);
      const layers = eligibility.layers;
      const choice = chooseConstrainedType({
        word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
        llmEnabled, ttsEnabled, layers, rng: Math.random, today: day,
        lastQuestionType: state?.last_question_type || null,
      });
      if (!choice) continue;
      const fsrs = initFsrsState(state);
      const lastMs = fsrs.last_review_at ? new Date(fsrs.last_review_at).getTime() : 0;
      const elapsedDays = Number.isFinite(lastMs) && lastMs > 0 ? Math.max(0, (nowDate.getTime() - lastMs) / 86400000) : 1;
      const rNow = retrievability(fsrs.stability_days, elapsedDays);
      due.push({
        word_id: word.id,
        lesson_id: word.lesson_id,
        source: 'due',
        due_at: state.due_at || '1970-01-01T00:00:00.000Z',
        interval_index: state.interval_index,
        urgency: 1 - rNow,
        preset_known: word.lesson_id <= 4 && Boolean(state.known),
        stage: state.stage,
        plan_type: choice.type,
        plan_layer: choice.layer,
        plan_layers: layers,
        practice: false,
      });
    }
    const suppRank = (item) => (Number(item.lesson_id) === SUPPLEMENTARY_NOUNS_LESSON ? 1 : 0);
    const byUrgency = (a, b) => suppRank(a) - suppRank(b)
      || (b.urgency - a.urgency)
      || String(a.due_at).localeCompare(String(b.due_at))
      || a.lesson_id - b.lesson_id;
    due.sort(byUrgency);

    // 60% 近期巩固（近 14 天内新学 / 高遗忘 lapses≥2 / stage=0）+ 40% 老积压定额清仓
    const isRecentPriority = (item) => {
      const st = states.get(item.word_id);
      if (!st) return false;
      if ((Number(st.stage) || 0) === 0 || (Number(st.lapses) || 0) >= 2) return true;
      const introMs = new Date(st.introduced_at || 0).getTime();
      return Number.isFinite(introMs) && introMs > 0 && (nowDate.getTime() - introMs) <= 14 * 86400000;
    };
    const stratifyPool = (list) => {
      const recentBucket = list.filter(isRecentPriority).sort(byUrgency);
      const backlogBucket = list.filter((it) => !isRecentPriority(it)).sort(byUrgency);
      const merged = [];
      let ri = 0;
      let bi = 0;
      while (ri < recentBucket.length || bi < backlogBucket.length) {
        for (let k = 0; k < 3 && ri < recentBucket.length; k += 1) merged.push(recentBucket[ri++]);
        for (let k = 0; k < 2 && bi < backlogBucket.length; k += 1) merged.push(backlogBucket[bi++]);
      }
      return merged;
    };

    const staleSet = new Set();
    if (modeValid === 'review') {
      const introducedMsOf = (wordId) => {
        const ts = new Date(states.get(wordId)?.introduced_at || 0).getTime();
        return Number.isFinite(ts) ? ts : 0;
      };
      const isStale = (item) => {
        const state = states.get(item.word_id);
        if (!state) return true;
        if (item.preset_known) return true;
        if ((state.stage || 0) < 2) return false;
        return nowDate.getTime() - introducedMsOf(item.word_id) > REVIEW_STALE_RULES.recent_window_days * 24 * 3600 * 1000;
      };
      const recentDue = stratifyPool(due.filter((item) => !isStale(item)));
      const staleDue = due.filter((item) => isStale(item)).sort(byUrgency);
      const staleCapped = staleDue.slice(0, REVIEW_STALE_RULES.stale_cap);
      const staleDeferred = staleDue.slice(REVIEW_STALE_RULES.stale_cap);
      for (const item of staleDeferred) staleSet.add(item.word_id);
      due.splice(0, due.length, ...recentDue, ...staleCapped, ...staleDeferred);
    } else {
      const stratified = stratifyPool(due);
      due.splice(0, due.length, ...stratified);
    }
    const dueByLayer = { 1: [], 2: [], 3: [] };
    const textbookDue = due.filter((item) => suppRank(item) === 0);
    const suppDue = due.filter((item) => suppRank(item) === 1);
    const diversifiedDue = [
      ...scoreAntiClustering(rotateByLesson(textbookDue, 2), content.wordById),
      ...scoreAntiClustering(suppDue, content.wordById),
    ];
    for (const item of diversifiedDue) dueByLayer[item.plan_layer].push(item);

    const usage = new Map();
    try {
      for (const row of db.prepare(`
        SELECT word_id, COUNT(*) AS n, MAX(created_at) AS last_at
        FROM question_attempts WHERE word_id NOT LIKE 'verb:%' GROUP BY word_id
      `).all()) usage.set(row.word_id, row);
    } catch { /* 统计数据不可用时不影响排题 */ }
    const practiceCandidates = [];
    const l3PracticeCandidates = [];
    const freeWriteCandidates = [];
    for (const word of content.words) {
      if (!matchesScope(word)) continue;
      if (safeScope === 'auto' && hasTextbookNewWords && isSupplementaryNounWord(word)) continue;
      const state = states.get(word.id);
      const eligibility = resolveWordEligibility(word, lessonById.get(word.lesson_id), state, settings, nowDate);
      if (eligibility.queue !== 'practice') continue;
      if (dueWordIds.has(word.id)) continue;
      const base = {
        word_id: word.id, lesson_id: word.lesson_id, source: 'practice', practice: true, stage: state.stage,
      };
      let l3Choice = null;
      if (state.stage >= 2) {
        l3Choice = chooseConstrainedType({
          word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
          llmEnabled, ttsEnabled, layers: [3], allowFreeWrite: false, rng: Math.random, today: day,
          lastQuestionType: state?.last_question_type || null,
        });
        if (l3Choice) {
          l3PracticeCandidates.push({
            ...base, plan_type: l3Choice.type, plan_layer: 3, plan_layers: [3],
          });
        }
      }
      if (!l3Choice && state.stage >= 2 && llmEnabled) {
        const freeChoice = chooseConstrainedType({
          word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
          llmEnabled, ttsEnabled, layers: [3], allowFreeWrite: true, rng: Math.random, today: day,
          lastQuestionType: state?.last_question_type || null,
        });
        if (freeChoice && freeChoice.type === 'free_write') {
          freeWriteCandidates.push({
            ...base, plan_type: freeChoice.type, plan_layer: 3, plan_layers: [3],
          });
        }
      }
      const fillLayers = state.stage >= 2 ? [2] : [2, 1];
      const fillChoice = chooseConstrainedType({
        word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
        llmEnabled, ttsEnabled, layers: fillLayers, allowFreeWrite: false, rng: Math.random, today: day,
        lastQuestionType: state?.last_question_type || null,
      });
      if (fillChoice) {
        practiceCandidates.push({
          ...base, plan_type: fillChoice.type, plan_layer: fillChoice.layer, plan_layers: fillLayers,
        });
      }
    }
    const sortPractice = (pool) => shuffle(pool).sort((a, b) => {
      const suppDiff = suppRank(a) - suppRank(b);
      if (suppDiff !== 0) return suppDiff;
      const staleA = modeValid === 'review' && staleSet.has(a.word_id) ? 1 : 0;
      const staleB = modeValid === 'review' && staleSet.has(b.word_id) ? 1 : 0;
      if (staleA !== staleB) return staleA - staleB;
      const usedA = usage.get(a.word_id)?.n || 0;
      const usedB = usage.get(b.word_id)?.n || 0;
      if (usedA !== usedB) return usedA - usedB;
      const dateA = String(states.get(a.word_id)?.introduced_on || '');
      const dateB = String(states.get(b.word_id)?.introduced_on || '');
      return dateB.localeCompare(dateA);
    });
    const practicePool = sortPractice(practiceCandidates);
    const l3PracticePool = sortPractice(l3PracticeCandidates);
    const freeWritePool = sortPractice(freeWriteCandidates);

    const oldCap = modeValid === 'new' ? 0 : oldTarget;
    const selected = [];
    const used = new Set();
    const take = (item) => {
      if (!item || used.has(item.word_id) || selected.length >= oldCap) return false;
      if (modeValid === 'review' && staleSet.has(item.word_id)) return false;
      used.add(item.word_id);
      selected.push(item);
      return true;
    };
    let l3Planned = 0;
    let l1Planned = 0;
    for (const item of dueByLayer[3]) {
      if (l3Planned >= l3Quota) break;
      if (take(item)) l3Planned += 1;
    }
    if (l3Planned < l3Quota) {
      for (const item of l3PracticePool) {
        if (l3Planned >= l3Quota || selected.length >= oldCap) break;
        if (take(item)) l3Planned += 1;
      }
    }
    if (l3Planned < l3Quota && llmEnabled) {
      for (const item of freeWritePool) {
        if (l3Planned >= l3Quota || selected.length >= oldCap) break;
        if (take(item)) l3Planned += 1;
      }
    }
    for (const item of dueByLayer[3]) take(item);
    for (const item of dueByLayer[2]) take(item);
    for (const item of dueByLayer[1]) {
      if (selected.length >= oldCap || l1Planned >= l1ReviewMax) break;
      if (take(item)) l1Planned += 1;
    }
    for (const item of practicePool) {
      if (selected.length >= oldCap) break;
      if (item.plan_layer === 1 && l1Planned >= l1ReviewMax) continue;
      if (take(item) && item.plan_layer === 1) l1Planned += 1;
    }
    if (selected.length < oldCap) {
      for (const item of l3PracticePool) {
        if (selected.length >= oldCap) break;
        take(item);
      }
    }
    if (modeValid === 'review' && selected.length < oldCap) {
      for (const item of [...dueByLayer[3], ...dueByLayer[2], ...dueByLayer[1]]) {
        if (selected.length >= oldCap) break;
        if (used.has(item.word_id) || !staleSet.has(item.word_id)) continue;
        used.add(item.word_id);
        selected.push(item);
      }
    }

    const pool = newWordPool(lessons, states, newQuota, { scope: safeScope, category, lessonId });

    // M2：常规 review/mixed 会话中，若队列里有近 14 天犯过阴阳性/省音/重音错误的词，最多穿插 2–3 道 contrast_pair。
    if (modeValid !== 'new' && selected.length > 0) {
      const diag = computeErrorDiagnostics({ db, content, lessons, states, nowDate });
      let injectedContrast = 0;
      for (const item of selected) {
        if (injectedContrast >= 3) break;
        if (item.plan_layer === 3 || item.plan_type === 'contrast_pair') continue;
        const cat = diag._word_categories.get(item.word_id);
        if (!['gender', 'elision', 'accent'].includes(cat)) continue;
        const word = content.wordById.get(item.word_id);
        if (!word || !canContrastPair(word, { knownWords: data.knownWords, errorCategory: cat })) continue;
        item.plan_type = 'contrast_pair';
        item.plan_layer = 2;
        item.plan_layers = [2, 1];
        item.contrast_category = cat;
        injectedContrast += 1;
      }
    }

    const reorderedOld = scoreAntiClustering(selected, content.wordById);
    const queue = [...reorderedOld, ...pool.words];
    if (queue.length > sessionLimit) queue.length = sessionLimit;

    const newCount = queue.filter((item) => item.source === 'new').length;
    const dueCount = queue.filter((item) => item.source === 'due').length;
    const practiceCount = queue.filter((item) => item.source === 'practice').length;
    const l3Count = queue.filter((item) => item.plan_layer === 3).length;
    const l2Count = queue.filter((item) => item.plan_layer === 2).length;
    const l1Count = queue.filter((item) => item.plan_layer === 1).length;
    const l3Available = new Set([
      ...dueByLayer[3].map((item) => item.word_id),
      ...l3PracticeCandidates.map((item) => item.word_id),
      ...freeWriteCandidates.map((item) => item.word_id),
    ]).size;
    const l3Shortfall = modeValid !== 'new' && oldTarget > 0 && l3Quota > 0 && l3Count < l3Quota;
    if (l3Shortfall) {
      logger?.info('session.plan.l3_quota', {
        module: 'words',
        message: 'L3 内容不足，配额无法满足',
        data: {
          l3_quota: l3Quota, l3_planned: l3Count, l3_available: l3Available,
          locked_lessons: lockedLessons.map((lesson) => lesson.id),
          advisory: '学习端显示“L3 内容不足”，管理员看板显示内容缺口',
        },
      });
    }
    let emptyReason = null;
    if (queue.length === 0) {
      if (allLessonsLocked) emptyReason = 'all_lessons_locked';
      else if (modeValid === 'new') emptyReason = 'no_new_content';
      else if (modeValid === 'review') emptyReason = 'no_due';
      else emptyReason = openLessonIds.size === 0 || [...visibleLessonIds].length === 0 ? 'no_open_lessons' : 'no_new_content';
    }
    const ratios = (count, total) => (total ? Math.round((count / total) * 100) : 0);
    return {
      queue,
      meta: {
        mode: modeValid,
        scope: safeScope,
        category: category || null,
        anti_clustering: true,
        words_planned: wordsPlanned,
        words_new: newCount,
        words_old: dueCount + practiceCount,
        review_stale_cap: REVIEW_STALE_RULES.stale_cap,
        review_stale_in_queue: queue.filter((item) => staleSet.has(item.word_id)).length,
        due_count: dueCount,
        new_count: newCount,
        new_lessons: pool.lessons,
        supplementary_nouns_paused: safeScope === 'auto' ? hasTextbookNewWords : false,
        current_lesson: pool.lessons[0] || null,
        new_remaining: Math.max(0, dailyGoal - newUsed),
        new_words_today: newUsed,
        daily_new_goal: dailyGoal,
        goal_met: newUsed >= dailyGoal,
        review_remaining: reviewRemaining,
        introduced_today: newUsed,
        reviews_today: reviewsToday,
        review_known_lessons: Boolean(settings.review_known_lessons),
        session_limit: sessionLimit,
        old_target: oldTarget,
        old_count: dueCount + practiceCount,
        new_quota: newQuota,
        l3_quota: l3Quota,
        l1_review_max: l1ReviewMax,
        l1_count: l1Count,
        l2_count: l2Count,
        l3_count: l3Count,
        practice_count: practiceCount,
        l3_available: l3Available,
        l3_shortfall: l3Shortfall,
        locked_lessons: lockedLessons,
        all_lessons_locked: allLessonsLocked,
        empty_reason: emptyReason,
        plan_ratios: {
          new_pct: ratios(newCount, queue.length),
          old_pct: ratios(dueCount + practiceCount, queue.length),
          l3_pct: ratios(l3Count, queue.length),
        },
      },
    };
  }

  return { newWordPool, buildWordQueue };
}
