/**
 * P6（改进.md）：LLM 调用策略——重试分类 + 交互/后台优先级信号量 + 活动常量。
 * 纯逻辑、无 IO、无 db/fetch 依赖；llm.mjs 与 activities.mjs 消费。
 *
 * 背景：全局并发 3 的单一 FIFO 里，后台批量（词库补全、活动出题）会排在
 * 交互请求（造句评分、错因解释）前面，把学习端拖到超时；重试判定此前
 * 在 callChat / 补全 / 活动三处各写一份。
 */

/** 调用类别（预算与日志用）；前两类为后台，interactive 优先。 */
export const CALL_KINDS = ['interactive', 'enrich', 'activity'];

/** HTTP 状态码是否可重试：429 / 408 / 5xx。401/403/400 与其他 4xx 永不重试。 */
export function retryableHttpStatus(status) {
  const code = Number(status);
  return code === 429 || code === 408 || code >= 500;
}

/**
 * 失败分类 → { retryable, retryAfterMs }。
 * type ∈ 'http' | 'timeout' | 'rate_limited' | 'invalid_json' | 'schema_mismatch' | 其他（不可重试）。
 */
export function classifyFailure({ type, status = 0, retryAfterMs = 0 } = {}) {
  if (type === 'http') return { retryable: retryableHttpStatus(status), retryAfterMs: retryAfterMs || 0 };
  if (type === 'timeout' || type === 'invalid_json' || type === 'schema_mismatch') {
    return { retryable: true, retryAfterMs: 0 };
  }
  if (type === 'rate_limited') return { retryable: true, retryAfterMs: retryAfterMs || 0 };
  return { retryable: false, retryAfterMs: 0 }; // budget / circuit / no_key / auth
}

/**
 * 两级优先级信号量：
 * - interactive 可占满全部并发名额（保证学习端延迟）；
 * - background（enrich/activity）最多 backgroundMax 个，且仅当 interactive
 *   空闲 ≥ idleMs（最近一次 interactive 活动超过 idleMs）时才占用。
 */
export function createPrioritySemaphore({
  total = 3,
  backgroundMax = 1,
  idleMs = 500,
  nowFn = () => Date.now(),
} = {}) {
  const state = {
    inFlight: 0,
    backgroundInFlight: 0,
    lastInteractiveAt: 0,
    interactiveWaiters: [],
    backgroundWaiters: [],
  };

  const markInteractiveActivity = () => {
    state.lastInteractiveAt = nowFn();
    scheduleIdlePump();
  };
  const backgroundAllowed = () => state.inFlight < total
    && state.backgroundInFlight < backgroundMax
    && nowFn() - state.lastInteractiveAt >= idleMs;

  let idleTimer = null;
  /** 有后台等待者且被 idle 门禁挡住时，安排一次到期 pump（真实时钟用 setTimeout）。 */
  function scheduleIdlePump() {
    if (idleTimer || !state.backgroundWaiters.length) return;
    const waitMs = Math.max(0, idleMs - (nowFn() - state.lastInteractiveAt));
    idleTimer = setTimeout(() => {
      idleTimer = null;
      pump();
      if (state.backgroundWaiters.length) scheduleIdlePump();
    }, waitMs);
  }

  function pump() {
    // pump 代等待者占位（inFlight 先加再唤醒），避免唤醒协程与他人竞争同一个名额。
    while (state.interactiveWaiters.length && state.inFlight < total) {
      state.inFlight += 1;
      markInteractiveActivity();
      state.interactiveWaiters.shift()();
    }
    if (state.backgroundWaiters.length && backgroundAllowed()) {
      state.inFlight += 1;
      state.backgroundInFlight += 1;
      state.backgroundWaiters.shift()();
    }
  }

  return {
    /** kind: 'interactive' 之外均按后台处理。resolve 即表示已持有 1 个名额。 */
    async acquire(kind = 'interactive') {
      const priority = kind === 'interactive' ? 'interactive' : 'background';
      if (priority === 'interactive') {
        markInteractiveActivity();
        if (state.inFlight < total) {
          state.inFlight += 1;
          return;
        }
      } else if (backgroundAllowed()) {
        state.inFlight += 1;
        state.backgroundInFlight += 1;
        return;
      }
      await new Promise((resolve) => {
        (priority === 'interactive' ? state.interactiveWaiters : state.backgroundWaiters).push(resolve);
        if (priority === 'background') scheduleIdlePump();
      });
      // 名额已由 pump 代为占好，无需再计数。
    },
    release(kind = 'interactive') {
      const priority = kind === 'interactive' ? 'interactive' : 'background';
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (priority === 'background') state.backgroundInFlight = Math.max(0, state.backgroundInFlight - 1);
      if (priority === 'interactive') markInteractiveActivity();
      pump();
    },
    stats() {
      return {
        in_flight: state.inFlight,
        background_in_flight: state.backgroundInFlight,
        interactive_waiting: state.interactiveWaiters.length,
        background_waiting: state.backgroundWaiters.length,
      };
    },
  };
}

/** 活动生成常量唯一来源（原 activities.mjs 顶部三份散落定义）。 */
export const ACTIVITY_POLICY = {
  MAX_BATCH_ATTEMPTS: 3,
  SLOW_BATCH_MS: 20_000,
  RETRY_DELAYS: [0, 2000, 4000, 8000, 16000, 30000, 60000],
};
