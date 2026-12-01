/**
 * 间隔重复与阶段推进（需求 2.4 / 2.5 + M3-A FSRS-Lite 双轨）。
 * 纯函数，时间由调用方注入，便于用假时钟测试。
 */
import { updateFsrsState, initFsrsState, DEFAULT_RETENTION } from './fsrs.mjs';

export const INTERVALS_MS = [
  10 * 60 * 1000,
  1 * 24 * 60 * 60 * 1000,
  2 * 24 * 60 * 60 * 1000,
  4 * 24 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
  15 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000,
  60 * 24 * 60 * 60 * 1000,
  120 * 24 * 60 * 60 * 1000,
];

export const LAYER_OF = {
  mcq_zh_fr: 1,
  mcq_fr_zh: 1,
  audio_mcq: 1,
  match_pairs: 1,
  context_discover: 1,
  triage_mcq: 1,
  dictation: 2,
  audio_dictation: 2,
  tile_spell: 2,
  gender_article_drill: 2,
  form_transform: 2,
  contrast_pair: 2,
  cloze: 2,
  word_order: 2,
  context_fill: 3,
  translate: 3,
  free_write: 3,
};

export const L1_TYPES = ['mcq_fr_zh', 'mcq_zh_fr', 'audio_mcq', 'match_pairs'];
export const L2_TYPES = [
  'dictation',
  'audio_dictation',
  'tile_spell',
  'gender_article_drill',
  'form_transform',
  'contrast_pair',
  'cloze',
  'word_order',
];
export const L3_TYPES = ['context_fill', 'translate', 'free_write'];

export function layerOf(type) {
  return LAYER_OF[type] || 1;
}

export function intervalForIndex(index) {
  if (index < 0) return INTERVALS_MS[0];
  return INTERVALS_MS[Math.min(index, INTERVALS_MS.length - 1)];
}

export function dueAfter(index, now) {
  return new Date(now.getTime() + intervalForIndex(index)).toISOString();
}

export function nextDueLabel(dueAt, now = new Date()) {
  if (!dueAt) return '未安排';
  const diff = new Date(dueAt).getTime() - now.getTime();
  if (diff <= 0) return '现在到期';
  const minutes = Math.round(diff / 60000);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时后`;
  const days = Math.round(hours / 24);
  return `${days} 天后`;
}

function pushUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}

/**
 * 计算一次计分作答后的新状态。
 * @param {object} state user_word_state 形状
 * @param {object} opts {correct, questionType, hintUsed, freeScore, now, day, applySrs, practice}
 *   practice=true 表示 x-v8 的“非到期 L3 练习”：不更新间隔、不改 known/srs_enabled，
 *   仅用于补足题型曝光；阶段推进仍按原规则判定。
 */
export function applyAnswer(state, {
  correct, questionType, hintUsed = false, zhHintUsed = false, feedbackType = null,
  effort = 'normal', freeScore = null, now = new Date(), day, applySrs = true, practice = false,
  engine = 'legacy', desiredRetention = DEFAULT_RETENTION, fastTrack = false, skipSrsReason = null,
}) {
  const before = {
    stage: state.stage,
    interval_index: state.interval_index,
    due_at: state.due_at,
    lapses: state.lapses,
    sentence_ready: state.sentence_ready,
    productive: state.productive,
  };
  const next = {
    ...state,
    known: practice ? state.known : 1,
    srs_enabled: practice ? state.srs_enabled : 1,
    stage_types: [...(state.stage_types || [])],
    stage_days: [...(state.stage_days || [])],
    free_pass_days: [...(state.free_pass_days || [])],
    last_question_type: questionType || state.last_question_type || null,
  };
  const layer = layerOf(questionType);
  const reason = [];
  const isDiscoverOnly = questionType === 'context_discover';

  // 1. 间隔重复：只有计分题调用这里（同会话变式题、context_discover 首遇线索猜测均不改间隔）。
  if (isDiscoverOnly) {
    reason.push('语境首遇探索：仅建立初印象与展开词卡，不推进 SRS 与阶段');
  } else if (practice) {
    reason.push('非到期 L3 练习：只补题型曝光，不更新 SRS 间隔');
  } else if (applySrs) {
    if (engine === 'fsrs') {
      const rating = !correct ? 1 : (effort === 'hard' ? 2 : (effort === 'easy' && ((state.stage || 0) >= 1 || Number(state.reps || 0) > 0) ? 4 : 3));
      const fsrsRes = updateFsrsState({
        state: next,
        rating,
        hintUsed,
        feedbackType,
        now,
        desiredRetention,
      });
      next.stability_days = fsrsRes.stability_days;
      next.difficulty = fsrsRes.difficulty;
      next.reps = fsrsRes.reps;
      next.lapses = fsrsRes.lapses;
      next.interval_index = fsrsRes.interval_index;
      next.due_at = fsrsRes.due_at;
      next.last_review_at = fsrsRes.last_review_at;
      reason.push(fsrsRes.reason);
    } else if (correct && hintUsed) {
      // M1：看过答案再提交，禁止前进间隔；强制回 10 分钟并待无提示复测。
      next.interval_index = 0;
      next.due_at = dueAfter(0, now);
      reason.push('使用了答案提示，不推进间隔（10 分钟后复测）');
    } else if (correct) {
      if (effort === 'hard') {
        next.interval_index = next.interval_index < 0 ? 0 : Math.min(next.interval_index, 1);
        next.due_at = dueAfter(next.interval_index, now);
        reason.push('提取吃力，保留短期复习间隔');
      } else if (effort === 'easy' && (state.stage || 0) >= 1) {
        if (next.interval_index < 0) next.interval_index = 1;
        else next.interval_index = Math.min(next.interval_index + 2, INTERVALS_MS.length - 1);
        next.due_at = dueAfter(next.interval_index, now);
        reason.push(`秒答快进，间隔前进到第 ${next.interval_index + 1} 格`);
      } else {
        if (next.interval_index < 0) next.interval_index = 0;
        else next.interval_index = Math.min(next.interval_index + 1, INTERVALS_MS.length - 1);
        next.due_at = dueAfter(next.interval_index, now);
        reason.push(`答对，间隔前进到第 ${next.interval_index + 1} 格`);
      }
      const fsrsMirror = initFsrsState(next);
      next.stability_days = INTERVALS_MS[next.interval_index] / 86400000;
      next.difficulty = fsrsMirror.difficulty;
      next.reps = (Number(next.reps) || 0) + 1;
      next.last_review_at = now.toISOString();
    } else {
      const prevIdx = Number(state.interval_index ?? -1);
      if (['accent', 'spacing'].includes(feedbackType) && prevIdx >= 2) {
        next.interval_index = Math.max(1, prevIdx - 1);
        next.due_at = dueAfter(next.interval_index, now);
        next.lapses = (next.lapses || 0) + 1;
        reason.push(`重音/排版小失误，间隔回退到第 ${next.interval_index + 1} 格`);
      } else if (prevIdx >= 3) {
        next.interval_index = Math.max(1, Math.floor(prevIdx / 2));
        next.due_at = dueAfter(next.interval_index, now);
        next.lapses = (next.lapses || 0) + 1;
        reason.push(`长期词答错，间隔折半回退到第 ${next.interval_index + 1} 格`);
      } else {
        next.interval_index = 0;
        next.due_at = dueAfter(0, now);
        next.lapses = (next.lapses || 0) + 1;
        reason.push('答错，间隔回到 10 分钟');
      }
      const fsrsMirror = initFsrsState(next);
      next.stability_days = INTERVALS_MS[next.interval_index] / 86400000;
      next.difficulty = fsrsMirror.difficulty;
      next.reps = (Number(next.reps) || 0) + 1;
      next.last_review_at = now.toISOString();
    }
  } else {
    reason.push(skipSrsReason || '同会话变式题：只练习和判定层级，不改变间隔');
  }

  // 2. 阶段推进：2 次不同 L1 无提示正确进入阶段 1（或至少 3 次 L1 无提示正确兜底）；
  // 阶段 1 的 2 次 L2 正确（至少 2 种题型且含默写或听音默写）进入阶段 2。
  // context_discover 严禁计入 Stage 0 推进，防止靠句意蒙对造成假会。
  if (correct && !hintUsed && !isDiscoverOnly) next.correct_total = (next.correct_total || 0) + 1;
  if (!isDiscoverOnly && state.stage === 0) {
    if (correct && !hintUsed && (layer === 1 || (fastTrack && L2_TYPES.includes(questionType)))) {
      if (fastTrack && L2_TYPES.includes(questionType)) {
        next.stage = 1;
        next.stage_correct = 1;
        next.stage_types = [questionType];
        next.stage_days = [];
        reason.push('线下学过快车道：直接通过 L2 检验，跳升阶段 1');
      } else {
        next.stage_correct = (next.stage_correct || 0) + 1;
        pushUnique(next.stage_types, questionType);
        const l1Covered = next.stage_types.filter((t) => L1_TYPES.includes(t));
        if (l1Covered.length >= 2 || next.stage_correct >= 3) {
          next.stage = 1;
          next.stage_correct = 0;
          next.stage_types = [];
          next.stage_days = [];
          reason.push('阶段 0 → 1：2 次不同 L1 辨识正确');
        } else {
          reason.push(`阶段 0 积累：L1 已通过 ${l1Covered.length}/2 种题型`);
        }
      }
    }
  } else if (!isDiscoverOnly && state.stage === 1) {
    if (correct && !hintUsed && L2_TYPES.includes(questionType)) {
      if (questionType === 'audio_dictation' && zhHintUsed) {
        reason.push('听音默写使用了中文提示，不计入纯听写阶段推进');
      } else {
        next.stage_correct = (next.stage_correct || 0) + 1;
        pushUnique(next.stage_types, questionType);
        const l2Covered = next.stage_types.filter((t) => L2_TYPES.includes(t));
        const hasDictation = l2Covered.includes('dictation') || l2Covered.includes('audio_dictation');
        if (next.stage_correct >= 2 && l2Covered.length >= 2 && hasDictation) {
          next.stage = 2;
          next.sentence_ready = 1;
          next.stage_correct = 0;
          next.stage_types = [];
          next.stage_days = [];
          reason.push('阶段 1 → 2：2 次 L2 正确，覆盖 2 种题型（含默写/听写）；sentence_ready = true');
        }
      }
    }
  }

  // 3. 自由造句：2 次 ≥80 分 → productive（x-v2 不再要求跨天）。
  if (questionType === 'free_write' && correct && typeof freeScore === 'number' && freeScore >= 80) {
    next.free_passes = (next.free_passes || 0) + 1;
    pushUnique(next.free_pass_days, day);
    if (next.free_passes >= 2 && !next.productive) {
      next.productive = 1;
      reason.push('自由造句 2 次 ≥80 分；productive = true');
    }
  }

  next.last_answer_at = now.toISOString();
  return {
    state: next,
    layer,
    reason: reason.join('；'),
    before,
    advancedStage: next.stage !== state.stage,
  };
}

/** 首次学习：登记 introduced，但不改间隔；首道题答对后才开始间隔。 */
export function introduce(state, { now = new Date(), day }) {
  const nowIso = now.toISOString();
  return {
    ...state,
    known: 1,
    srs_enabled: 1,
    introduced_at: state.introduced_at || nowIso,
    introduced_on: state.introduced_on || day,
    due_at: nowIso,
    interval_index: -1,
    stage: 0,
    stage_correct: 0,
    stage_types: [],
    stage_days: [],
    free_passes: 0,
    stability_days: state.stability_days ?? (10 / 1440),
    difficulty: state.difficulty ?? 5.0,
    reps: Number(state.reps) || 0,
    last_review_at: nowIso,
    last_answer_at: nowIso,
  };
}

/**
 * 线下课程课后摸底分流（mode: 'triage'）：
 * - fast：秒答且准确 -> 直接进入 Stage 1（最高封顶 Stage 1，绝不直通 Stage 2），错峰分散 1.5–4.5 天后 L2 复验；
 * - slow：眼熟慢答 -> 进入 Stage 1，次日巩固；
 * - gap：不认识/答错 -> Stage 0（10 分钟后回炉精学）。
 */
export function triagePlace(state, { outcome = 'gap', now = new Date(), day, dueAt = null } = {}) {
  const before = {
    stage: state.stage,
    interval_index: state.interval_index,
    due_at: state.due_at,
    lapses: state.lapses,
    sentence_ready: state.sentence_ready,
    productive: state.productive,
  };
  const nowIso = now.toISOString();
  const base = {
    ...state,
    known: 1,
    srs_enabled: 1,
    introduced_at: state.introduced_at || nowIso,
    introduced_on: state.introduced_on || day,
    sentence_ready: 0,
    stage_correct: 0,
    stage_types: [],
    stage_days: [],
    free_pass_days: [...(state.free_pass_days || [])],
    last_answer_at: nowIso,
    last_review_at: nowIso,
    last_question_type: 'triage_mcq',
  };

  let next;
  let reason;
  if (outcome === 'fast') {
    next = {
      ...base,
      stage: 1,
      interval_index: 2,
      stability_days: 2.0,
      difficulty: 4.2,
      reps: Math.max(1, (Number(state.reps) || 0) + 1),
      correct_total: (Number(state.correct_total) || 0) + 1,
      due_at: dueAt || dueAfter(2, now),
    };
    reason = '课后摸底秒答熟悉：直入 Stage 1，错峰待 L2 检验';
  } else if (outcome === 'slow') {
    next = {
      ...base,
      stage: 1,
      interval_index: 1,
      stability_days: 0.75,
      difficulty: 5.2,
      reps: Math.max(1, (Number(state.reps) || 0) + 1),
      correct_total: (Number(state.correct_total) || 0) + 1,
      due_at: dueAt || dueAfter(1, now),
    };
    reason = '课后摸底眼熟慢答：进入 Stage 1，次日巩固';
  } else {
    next = {
      ...base,
      stage: 0,
      interval_index: 0,
      stability_days: 10 / 1440,
      difficulty: 6.0,
      reps: Number(state.reps) || 0,
      due_at: dueAt || dueAfter(0, now),
    };
    reason = '课后摸底未掌握：记入 Stage 0，10 分钟后重点精学';
  }

  return {
    state: next,
    layer: 1,
    reason,
    before,
    advancedStage: next.stage !== before.stage,
  };
}

export function isDue(state, now = new Date()) {
  if (!state || !state.introduced_at) return false;
  if (!state.due_at) return false;
  return new Date(state.due_at).getTime() <= now.getTime();
}

export function practiceFlag(state) {
  return (state.lapses || 0) >= 4;
}
