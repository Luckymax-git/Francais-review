/**
 * FSRS-Lite 混合间隔重复调度器与抗噪作答耗时分级（M3-A）。
 * 使用 FSRS-4.5 大规模公开验证默认权重，避免单用户小样本在线拟合过拟合。
 * 纯函数实现，无数据库或 IO 依赖，便于单元测试注入假时钟。
 */

export const INTERVAL_DAYS = [10 / 1440, 1, 2, 4, 7, 15, 30, 60, 120];
export const TEN_MINUTES_DAYS = 10 / 1440;
export const MAX_STABILITY_DAYS = 180;
export const DEFAULT_RETENTION = 0.88;

// FSRS-4.5 标准默认权重
const W = [
  0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234,
  1.616, 0.1544, 1.0824, 1.9813, 0.0953, 0.2975, 2.2042, 0.2407,
  2.9466, 0.5034, 0.6567,
];

const FIRST_REP_S = { 1: TEN_MINUTES_DAYS, 2: 0.5, 3: 1.0, 4: 3.2 };

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function roundDays(days) {
  return Math.round(days * 10000) / 10000;
}

/**
 * FSRS 幂律遗忘曲线：R(t, S) = (1 + (19/81) * (t / S)) ^ (-0.5)
 */
export function retrievability(stabilityDays, elapsedDays) {
  const s = Number(stabilityDays);
  const t = Number(elapsedDays);
  if (!Number.isFinite(s) || s <= 0) return 0;
  if (!Number.isFinite(t) || t <= 0) return 1;
  return Math.pow(1 + (19 / 81) * (t / s), -0.5);
}

/**
 * 遗忘曲线反函数：给定稳定性 S 与目标保留率 desiredRetention，返回最优复习间隔（天）。
 */
export function nextIntervalDaysFor(stabilityDays, desiredRetention = DEFAULT_RETENTION, maxDays = MAX_STABILITY_DAYS) {
  const r = clamp(Number(desiredRetention) || DEFAULT_RETENTION, 0.75, 0.97);
  const s = Math.max(TEN_MINUTES_DAYS, Number(stabilityDays) || TEN_MINUTES_DAYS);
  const days = s * (81 / 19) * (Math.pow(r, -2) - 1);
  return clamp(days, TEN_MINUTES_DAYS, maxDays);
}

/**
 * 将连续稳定性（天）映射回最接近的 INTERVAL_DAYS 档位（0..8），用于兼容旧统计与前端展示。
 */
export function mapStabilityToIntervalIndex(stabilityDays) {
  const s = Number(stabilityDays);
  if (!Number.isFinite(s) || s <= 0) return -1;
  if (s < 0.35) return 0;
  let bestIdx = 1;
  let bestDist = Infinity;
  const logS = Math.log(s);
  for (let i = 1; i < INTERVAL_DAYS.length; i += 1) {
    const dist = Math.abs(logS - Math.log(INTERVAL_DAYS[i]));
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * 与数据库 Migration v20 同源的确定性状态初始化 / 回填。
 */
export function initFsrsState(state) {
  const s = state || {};
  const existingS = Number(s.stability_days);
  const existingD = Number(s.difficulty);
  if (Number.isFinite(existingS) && existingS > 0 && Number.isFinite(existingD) && existingD >= 1) {
    return {
      stability_days: existingS,
      difficulty: clamp(existingD, 1.0, 10.0),
      reps: Math.max(0, Number(s.reps) || 0),
      last_review_at: s.last_review_at || s.last_answer_at || s.introduced_at || null,
    };
  }
  const idx = Number(s.interval_index ?? -1);
  const sDays = idx <= 0 ? INTERVAL_DAYS[0] : INTERVAL_DAYS[Math.min(idx, INTERVAL_DAYS.length - 1)];
  const rawDiff = 5.0 + (Number(s.lapses) || 0) * 0.8 - (Number(s.stage) >= 2 ? 0.5 : 0);
  return {
    stability_days: sDays,
    difficulty: Math.round(clamp(rawDiff, 1.0, 10.0) * 100) / 100,
    reps: Math.max(0, Number(s.reps ?? s.correct_total) || 0),
    last_review_at: s.last_review_at || s.last_answer_at || s.introduced_at || null,
  };
}

function initialDifficulty(rating) {
  const r = clamp(Number(rating) || 3, 1, 4);
  return clamp(W[4] - Math.exp(W[5] * (r - 1)) + 1, 1.0, 10.0);
}

function nextDifficulty(difficulty, rating) {
  const r = clamp(Number(rating) || 3, 1, 4);
  const d0Good = initialDifficulty(3);
  const delta = -W[6] * (r - 3);
  const updated = difficulty + delta * ((10 - difficulty) / 9);
  const meanReverted = W[7] * d0Good + (1 - W[7]) * updated;
  return Math.round(clamp(meanReverted, 1.0, 10.0) * 100) / 100;
}

/**
 * 计算一次作答后的 FSRS-Lite 新状态。
 * @param {{ state: object, rating: 1|2|3|4, hintUsed?: boolean, feedbackType?: string|null, now?: Date, desiredRetention?: number, maxStabilityDays?: number }} opts
 */
export function updateFsrsState({
  state,
  rating,
  hintUsed = false,
  feedbackType = null,
  now = new Date(),
  desiredRetention = DEFAULT_RETENTION,
  maxStabilityDays = MAX_STABILITY_DAYS,
}) {
  const init = initFsrsState(state);
  const nowIso = now.toISOString();
  const currentS = init.stability_days;
  const currentD = init.difficulty;
  const reps = init.reps;

  // 1. 看答案提示：禁止推进稳定性，重置到 10 分钟并保留待无提示复测。
  if (hintUsed) {
    return {
      stability_days: roundDays(TEN_MINUTES_DAYS),
      difficulty: Math.round(clamp(currentD + 0.15, 1.0, 10.0) * 100) / 100,
      reps,
      lapses: Number(state?.lapses) || 0,
      interval_index: 0,
      due_at: new Date(now.getTime() + TEN_MINUTES_DAYS * 86400000).toISOString(),
      last_review_at: nowIso,
      retrievability_now: 1,
      reason: '使用了答案提示，稳定性重置（10 分钟后复测）',
    };
  }

  const lastMs = init.last_review_at ? new Date(init.last_review_at).getTime() : now.getTime();
  const elapsedDays = Number.isFinite(lastMs) ? Math.max(0, (now.getTime() - lastMs) / 86400000) : 0;
  const rNow = retrievability(currentS, elapsedDays);

  // 2. 答错（rating === 1）
  if (rating === 1) {
    const isMinorSlip = ['accent', 'spacing'].includes(feedbackType) && currentS >= 2;
    const lapses = (Number(state?.lapses) || 0) + 1;
    if (isMinorSlip) {
      const nextS = clamp(Math.max(1.0, currentS * 0.7), 1.0, maxStabilityDays);
      const nextD = Math.round(clamp(currentD + 0.2, 1.0, 10.0) * 100) / 100;
      const intervalDays = Math.max(1.0, nextIntervalDaysFor(nextS, desiredRetention, maxStabilityDays));
      return {
        stability_days: roundDays(nextS),
        difficulty: nextD,
        reps: reps + 1,
        lapses,
        interval_index: mapStabilityToIntervalIndex(nextS),
        due_at: new Date(now.getTime() + intervalDays * 86400000).toISOString(),
        last_review_at: nowIso,
        retrievability_now: rNow,
        reason: `重音/排版小失误，FSRS 稳定性温和下调至 ${nextS.toFixed(1)} 天`,
      };
    }

    if (currentS < 4) {
      return {
        stability_days: roundDays(TEN_MINUTES_DAYS),
        difficulty: nextDifficulty(currentD, 1),
        reps: reps + 1,
        lapses,
        interval_index: 0,
        due_at: new Date(now.getTime() + TEN_MINUTES_DAYS * 86400000).toISOString(),
        last_review_at: nowIso,
        retrievability_now: rNow,
        reason: '短期词遗忘，稳定性回到 10 分钟',
      };
    }

    const forgetS = W[11]
      * Math.pow(currentD, -W[12])
      * (Math.pow(currentS + 1, W[13]) - 1)
      * Math.exp((1 - rNow) * W[14]);
    const minFloor = currentS >= 10 ? 1.0 : TEN_MINUTES_DAYS;
    const nextS = clamp(forgetS, minFloor, Math.max(minFloor, currentS * 0.6));
    const intervalDays = nextS >= 1.0
      ? Math.max(1.0, nextIntervalDaysFor(nextS, desiredRetention, maxStabilityDays))
      : TEN_MINUTES_DAYS;
    return {
      stability_days: roundDays(nextS),
      difficulty: nextDifficulty(currentD, 1),
      reps: reps + 1,
      lapses,
      interval_index: mapStabilityToIntervalIndex(nextS),
      due_at: new Date(now.getTime() + intervalDays * 86400000).toISOString(),
      last_review_at: nowIso,
      retrievability_now: rNow,
      reason: `长期词遗忘，FSRS 稳定性衰减至 ${nextS.toFixed(1)} 天`,
    };
  }

  // 3. 答对（rating = 2 Hard / 3 Good / 4 Easy）
  const r = clamp(Number(rating) || 3, 2, 4);
  let nextS;
  let nextD;

  if (reps === 0 || !state?.introduced_at || currentS < 0.05) {
    nextS = FIRST_REP_S[r] || 1.0;
    nextD = initialDifficulty(r);
  } else {
    nextD = nextDifficulty(currentD, r);
    const hardPenalty = r === 2 ? W[15] : 1;
    const easyBonus = r === 4 ? W[16] : 1;
    const growth = Math.exp(W[8])
      * (11 - currentD)
      * Math.pow(currentS, -W[9])
      * (Math.exp((1 - rNow) * W[10]) - 1)
      * hardPenalty
      * easyBonus;
    nextS = clamp(currentS * (1 + Math.max(0.05, growth)), TEN_MINUTES_DAYS, maxStabilityDays);
    if (r === 2) {
      // 提取吃力（Hard）不应大幅推进长期稳定性
      nextS = clamp(Math.min(nextS, Math.max(0.5, currentS * 1.15)), TEN_MINUTES_DAYS, maxStabilityDays);
    }
  }

  const minCorrectDays = r === 2 ? 0.5 : 1.0;
  const intervalDays = clamp(
    Math.max(minCorrectDays, nextIntervalDaysFor(nextS, desiredRetention, maxStabilityDays)),
    TEN_MINUTES_DAYS,
    maxStabilityDays,
  );

  return {
    stability_days: roundDays(nextS),
    difficulty: nextD,
    reps: reps + 1,
    lapses: Number(state?.lapses) || 0,
    interval_index: mapStabilityToIntervalIndex(nextS),
    due_at: new Date(now.getTime() + intervalDays * 86400000).toISOString(),
    last_review_at: nowIso,
    retrievability_now: rNow,
    reason: `FSRS（${r === 4 ? '轻松' : r === 2 ? '吃力' : '标准'}）：稳定性 ${nextS.toFixed(1)} 天，约 ${Math.round(intervalDays * 10) / 10} 天后复习`,
  };
}

/**
 * 课后摸底防复习海啸错峰分布（Staggered Fuzzing）：
 * - fast：均匀铺散到 1.5 ~ 4.5 天后，防止两天后同一小时爆发 50 道拼写；
 * - slow：0.75 ~ 1.0 天（次日巩固）；
 * - gap：10 分钟后回炉。
 */
export function staggeredTriageDue({ now = new Date(), index = 0, total = 1, tier = 'fast' } = {}) {
  const safeIdx = Math.max(0, Number(index) || 0);
  if (tier === 'gap') {
    return new Date(now.getTime() + TEN_MINUTES_DAYS * 86400000).toISOString();
  }
  if (tier === 'slow') {
    const slot = (safeIdx % 4) / 3; // 0 .. 1
    const days = 0.75 + slot * 0.25; // 18h .. 24h
    return new Date(now.getTime() + days * 86400000).toISOString();
  }
  const buckets = Math.max(6, Math.min(12, Number(total) || 6));
  const frac = (safeIdx % buckets) / Math.max(1, buckets - 1);
  const days = 1.5 + frac * 3.0; // 1.5d .. 4.5d
  return new Date(now.getTime() + days * 86400000).toISOString();
}

const CHOICE_LATENCY_TYPES = new Set([
  'mcq_fr_zh', 'mcq_zh_fr', 'audio_mcq', 'gender_article_drill', 'cloze', 'triage_mcq', 'context_discover', 'verb_mcq',
]);
const TYPING_LATENCY_TYPES = new Set([
  'dictation', 'audio_dictation', 'form_transform', 'tile_spell', 'contrast_pair', 'sentence_conjugation', 'conjugation_type',
]);

/**
 * 抗噪作答速度分级：
 * - 切屏/失焦（latencyValid === false）或超过 25 秒的离群打断一律丢弃，绝不惩罚稳定性；
 * - 按题型、目标词字符长度、是否触屏归一化；
 * - 只返回 effort（easy | normal | hard），绝不把答对改成答错。
 */
export function classifyLatency({
  activeMs,
  latencyValid = true,
  questionType = 'mcq_fr_zh',
  targetLength = 6,
  isTouch = false,
} = {}) {
  const ms = Number(activeMs);
  if (!latencyValid || !Number.isFinite(ms) || ms <= 0 || ms > 25000) {
    return { effort: 'normal', usedLatency: false };
  }
  if (CHOICE_LATENCY_TYPES.has(questionType)) {
    const scale = isTouch ? 1.25 : 1.0;
    const fastMax = 3800 * scale;
    const slowMin = 11000 * scale;
    if (ms <= fastMax) return { effort: 'easy', usedLatency: true };
    if (ms >= slowMin) return { effort: 'hard', usedLatency: true };
    return { effort: 'normal', usedLatency: true };
  }
  if (TYPING_LATENCY_TYPES.has(questionType)) {
    const chars = Math.max(3, Number(targetLength) || 6);
    const expected = (2500 + 220 * chars) * (isTouch ? 1.4 : 1.0);
    if (ms <= expected * 0.75) return { effort: 'easy', usedLatency: true };
    if (ms >= expected * 1.9) return { effort: 'hard', usedLatency: true };
    return { effort: 'normal', usedLatency: true };
  }
  return { effort: 'normal', usedLatency: false };
}
