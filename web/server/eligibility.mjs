/**
 * P1：单词准入的单一判决函数（纯函数，无 IO、无 SQL）。
 *
 * 之前"这个词能不能排题"散落在 services.buildWordQueue / newWordPool / practice 循环 /
 * conjugation JOIN / activities knownVocabulary 五六处，且有三套微妙的 "known" 定义。
 * 现在统一为 resolveWordEligibility 一个返回值；后续任何准入规则只改这里。
 *
 * 返回：
 *   queue: 'new' | 'review' | 'practice' | 'none' —— 同一时刻一个词最多属于一个队列
 *   layers: 可出题型层级（新词为 [1]，其余按阶段）
 *   knownForActivities: 是否算"活动已知词汇"——**不受课锁/解锁影响**（x-v8 规则在此固化：
 *     上锁课的已学词仍可作为活动阅读/介词填空的词汇）。
 *   reason: 为什么（locked_lesson / not_due / stage_zero / ...），便于调试与测试断言。
 */

export const CLOTHING_DRILL_LESSON = 97;
export const SUPPLEMENTARY_NOUNS_LESSON = 98;
export const SUPPLEMENTARY_VERBS_LESSON = 99;

/** 第 98 课补充名词：可进入正常背诵，但背诵优先级始终最低。 */
export function isSupplementaryNounWord(word) {
  return Boolean(word) && Number(word.lesson_id) === SUPPLEMENTARY_NOUNS_LESSON;
}

/** 仅屏蔽补充动词（第 99 课）；第 98 课补充名词可背诵且进入活动词表。 */
export function isBlockedSupplementaryWord(word) {
  return Boolean(word) && word.source === 'supplementary' && !isSupplementaryNounWord(word);
}

/** 阶段 → 可出题型层级（与 services.planLayersFor 同源，别再复制第三份）。 */
export function planLayersFor(stage) {
  if (stage >= 2) return [3, 2];
  if (stage === 1) return [2, 1];
  return [1];
}

function lessonFlag(lesson, key) {
  if (!lesson) return false;
  if (key === 'archived') return Boolean(lesson.archived_at || lesson.archived);
  if (key === 'locked') return Boolean(lesson.learning_locked_at || lesson.learning_locked);
  if (key === 'unlocked') return Boolean(lesson.unlocked);
  return false;
}

/**
 * @param {object} word  词条（需要 lesson_id、source）
 * @param {object|null} lesson  课次行（unlocked / learning_locked[_at] / archived[_at] / id）
 * @param {object|null} state  user_word_state（introduced_at / known / srs_enabled / stage / due_at）
 * @param {object} settings  需要 review_known_lessons
 * @param {Date} nowDate  当前时间
 */
export function resolveWordEligibility(word, lesson, state, settings = {}, nowDate = new Date()) {
  const knownForActivities = Boolean(state?.known || state?.introduced_at);
  const base = { knownForActivities, layers: [] };

  if (!word) return { ...base, queue: 'none', reason: 'no_word' };
  if (isBlockedSupplementaryWord(word)) {
    // 补充动词（第 99 课）只进变位库，不进单词卡/复习/练习队列；第 98 课补充名词允许正常背诵。
    return { ...base, queue: 'none', reason: 'supplementary' };
  }
  if (!lesson) return { ...base, queue: 'none', reason: 'no_lesson' };
  if (lessonFlag(lesson, 'archived')) return { ...base, queue: 'none', reason: 'archived_lesson' };
  if (lessonFlag(lesson, 'locked')) return { ...base, queue: 'none', reason: 'locked_lesson' };
  if (!lessonFlag(lesson, 'unlocked')) return { ...base, queue: 'none', reason: 'lesson_not_unlocked' };

  const introduced = Boolean(state?.introduced_at);
  if (!introduced) {
    // 新词只来自第 5 课及以后的开放课；第 1-4 课是预设熟词，无新词概念。
    if (Number(lesson.id) <= 4) return { ...base, queue: 'none', reason: 'preset_lesson_no_new' };
    return { ...base, queue: 'new', layers: [1], reason: 'ok_new' };
  }

  // 已学词：先判到期复习（与 services.isReviewableDue 同口径）。
  // 注意：预设熟词课（1-4）在 review_known_lessons 关闭时只是"不到期复习"，
  // 不排除练习池——练习补足不受该设置限制（保持既有行为）。
  const presetKnown = Number(word.lesson_id) <= 4 && Boolean(state?.known);
  const srsEligible = Boolean(state?.srs_enabled) || (presetKnown && Boolean(settings.review_known_lessons));
  const dueNow = state?.due_at
    ? new Date(state.due_at).getTime() <= nowDate.getTime()
    : presetKnown; // 预设熟词没有 due_at 视为到期（可复习）
  if (srsEligible && dueNow) {
    const stage = Number(state?.stage) || 0;
    return { ...base, queue: 'review', layers: planLayersFor(stage), reason: 'ok_due' };
  }

  // 非到期：阶段 ≥1 的词可作练习补足；阶段 0（刚学）等下次到期。
  const stage = Number(state?.stage) || 0;
  if (stage >= 1) return { ...base, queue: 'practice', layers: planLayersFor(stage), reason: 'ok_practice' };
  return { ...base, queue: 'none', reason: 'stage_zero' };
}

/** 活动已知词汇的口径（不含课锁过滤）——供 knownData/activities 复用。 */
export function isKnownForActivities(state) {
  return Boolean(state?.known || state?.introduced_at);
}
