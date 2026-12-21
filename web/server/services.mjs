/**
 * 应用服务层：会话、判分、SRS、解锁、统计、导入导出。
 * HTTP 层只做路由与请求校验，业务规则集中在这里。
 */
import crypto from 'node:crypto';
import {
  getSettings, setSetting, getAllStates, getState, saveState, logReview, logAttempt,
  countIntroducedToday, countReviewsToday, exportAll, importAll, resetProgress, localDate,
  initializeXV1, recomputeUserProgress, getUserProgress, countCompletedToday,
  repairStageZero, ensureWordOrder,
} from './db.mjs';
import {
  applyAnswer, introduce, triagePlace, practiceFlag, nextDueLabel, intervalForIndex, layerOf,
} from './srs.mjs';
import { classifyLatency, staggeredTriageDue, DEFAULT_RETENTION } from './fsrs.mjs';
import {
  buildQuestion, chooseType, chooseConstrainedType, knownWordsFor, newWordL2Type, findDiscoverSentence,
} from './questions.mjs';
import { gradeWord, localFreeWriteCheck } from './grading.mjs';
import { normalizeKey, truncate } from './text.mjs';
import { safeJsonObject, shuffle } from './utils.mjs';
import { hydrateContentFromDb } from './content.mjs';
import { isNounAnswerEntry, nounArticleHint, nounFeedbackVariants } from './nouns.mjs';
import { isPossessiveEntry, possessiveContextStatus } from './possessive.mjs';
import { createActivityRegistry, ACTIVITY_IDS } from './activities.mjs';
import { createConjugationService } from './conjugation.mjs';
import {
  resolveWordEligibility, isKnownForActivities, planLayersFor,
  CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, SUPPLEMENTARY_VERBS_LESSON,
  isBlockedSupplementaryWord, isSupplementaryNounWord,
} from './eligibility.mjs';
import { SESSION_PLAN_RULES, REVIEW_STALE_RULES, planQuotas, createWordPlanner, scheduleRetryInQueue, computeErrorDiagnostics } from './word-plan.mjs';
import { createLegacyVerbService } from './verb-legacy.mjs';
import { canonicalWordSpeech, normalizeFrenchForSpeech } from './french-speech.mjs';
import { buildMatchPairs } from './duolingo-questions.mjs';
import { buildPrepositionContrastPair } from './contrast-questions.mjs';
import { createSprintService } from './sprint.mjs';

export { SESSION_PLAN_RULES, REVIEW_STALE_RULES };

const MAX_ANSWER_LENGTH = 300;

function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function intervalLabel(index) {
  const ms = intervalForIndex(index);
  if (ms < 60 * 60 * 1000) return `${Math.round(ms / 60000)} 分钟`;
  if (ms < 24 * 60 * 60 * 1000) return `${Math.round(ms / 3600000)} 小时`;
  return `${Math.round(ms / 86400000)} 天`;
}

export function createServices({ content, db, logger, llm, secrets = null, tts = null, timeZone = 'Asia/Shanghai', now = () => new Date() }) {
  const sessions = new Map();
  const pending = new Map();
  const activityRegistries = new Map();
  const conjugation = createConjugationService({ db, content, logger, now });

  function currentSettings() {
    return getSettings(db);
  }

  function today(nowDate = now()) {
    return localDate(nowDate, timeZone);
  }

  function llmAvailable() {
    const settings = currentSettings();
    if (settings.llm_mode === 'disabled') return false;
    return llm.available();
  }

  function llmStatus() {
    return llmInfo();
  }

  function saveApiKey(apiKey, { provider = 'gemini', requestId } = {}) {
    if (!secrets) {
      const error = new Error('secrets_unavailable');
      error.status = 500;
      throw error;
    }
    const targetProvider = String(provider || 'gemini').trim().toLowerCase() === 'deepseek' ? 'deepseek' : 'gemini';
    if (apiKey === undefined || apiKey === null || String(apiKey).trim() === '') {
      // 空输入 = 不修改，不能清空已有 Key。
      return { changed: false, llm: llmInfo() };
    }
    try {
      secrets.setApiKey(apiKey, targetProvider);
    } catch (error) {
      const invalid = new Error(error.message || 'invalid_api_key');
      invalid.status = 400;
      throw invalid;
    }
    logger?.info('settings.api_key.save', {
      module: 'settings', requestId,
      data: { provider: targetProvider, has_key: true, source: secrets.status(targetProvider).source },
    });
    resetAllActivityBlocks();
    return { changed: true, llm: llmInfo() };
  }

  function deleteApiKey({ provider = 'gemini', requestId } = {}) {
    if (!secrets) {
      const error = new Error('secrets_unavailable');
      error.status = 500;
      throw error;
    }
    const targetProvider = String(provider || 'gemini').trim().toLowerCase() === 'deepseek' ? 'deepseek' : 'gemini';
    secrets.deleteApiKey(targetProvider);
    resetAllActivityBlocks();
    logger?.info('settings.api_key.delete', {
      module: 'settings', requestId,
      data: { provider: targetProvider, has_key: secrets.status(targetProvider).has_key },
    });
    return { changed: true, llm: llmInfo() };
  }

  async function testApiKey({ provider = null, requestId } = {}) {
    const targetProvider = (provider === 'gemini' || provider === 'deepseek') ? provider : null;
    const settings = currentSettings();
    const isEnabled = settings.llm_mode !== 'disabled'
      && (targetProvider ? llm.available(targetProvider) : llm.available());
    if (!isEnabled) {
      const result = { ok: false, provider: targetProvider || llm.activeProvider?.() || 'gemini', error_type: 'not_configured', latency_ms: 0 };
      logger?.info('settings.api_key.test', {
        module: 'settings', requestId,
        data: { provider: result.provider, status: 'not_configured', latency_ms: 0 },
      });
      return { ...result, llm: llmInfo() };
    }
    const result = await llm.testConnection({ provider: targetProvider, requestId });
    logger?.info('settings.api_key.test', {
      module: 'settings', requestId,
      data: {
        provider: result.provider || targetProvider || 'gemini',
        status: result.ok ? 'ok' : 'failed',
        latency_ms: result.latency_ms,
        error_type: result.error_type || null,
      },
    });
    return { ...result, llm: llmInfo() };
  }

  function llmInfo() {
    const settings = currentSettings();
    const disabled = settings.llm_mode === 'disabled';
    const keyStatus = secrets?.status() || {
      has_key: Boolean(llm.available() && llm.mode() === 'live'),
      source: 'none',
      hint: '',
      providers: {
        gemini: { has_key: Boolean(llm.available('gemini')), source: 'none', hint: '' },
        deepseek: { has_key: Boolean(llm.available('deepseek')), source: 'none', hint: '' },
      },
    };
    const pStatus = llm.providerStatus?.() || {
      active_provider: 'gemini',
      preference: settings.llm_provider || 'auto',
      vision_available: llm.available(),
      providers: {
        gemini: { model: llm.model, supports_vision: true, available: llm.available() },
        deepseek: { model: 'deepseek-chat', supports_vision: false, available: false },
      },
    };
    const gKey = keyStatus.providers?.gemini || { has_key: keyStatus.has_key, source: keyStatus.source, hint: keyStatus.hint };
    const dKey = keyStatus.providers?.deepseek || { has_key: false, source: 'none', hint: '' };
    return {
      mode: disabled ? 'disabled' : llm.mode(),
      available: !disabled && llm.available(),
      has_key: Boolean(keyStatus.has_key),
      key_source: keyStatus.source,
      key_hint: keyStatus.hint,
      model: llm.model,
      provider: pStatus.active_provider,
      provider_preference: settings.llm_provider || pStatus.preference || 'auto',
      vision_available: !disabled && Boolean(pStatus.vision_available),
      providers: {
        gemini: {
          id: 'gemini',
          label: 'Google Gemini',
          model: pStatus.providers?.gemini?.model || llm.model,
          supports_vision: true,
          has_key: Boolean(gKey.has_key),
          key_source: gKey.source || 'none',
          key_hint: gKey.hint || '',
        },
        deepseek: {
          id: 'deepseek',
          label: 'DeepSeek',
          model: pStatus.providers?.deepseek?.model || 'deepseek-chat',
          supports_vision: false,
          has_key: Boolean(dKey.has_key),
          key_source: dKey.source || 'none',
          key_hint: dKey.hint || '',
        },
      },
      prompt_version: llm.promptVersion,
      enrich_prompt_version: llm.enrichPromptVersion,
      usage_today: llm.usageToday(),
      usage_month: llm.usageMonth ? llm.usageMonth() : null,
      limits: llm.limits || null,
      privacy: '自由造句、文章听写、错题解释和词库补全会把相关内容发送给所选大模型（Gemini / DeepSeek）；可在设置中切换为“仅本地”，此时不调用 LLM。',
    };
  }

  function knownData() {
    const states = getAllStates(db);
    // P1：活动已知词汇口径统一到 eligibility（known || introduced，不受课锁影响）。
    const knownIds = new Set();
    for (const [id, state] of states) if (isKnownForActivities(state)) knownIds.add(id);
    const knownWords = content.words.filter((w) => knownIds.has(w.id) && !isBlockedSupplementaryWord(w));
    const lexicon = content.buildLexicon({ knownWordIds: knownIds });
    return { states, knownIds, knownWords, lexicon };
  }

  function normalizeActivityId(raw = 'prepositions') {
    const id = raw === 'preposition-cloze' ? 'prepositions' : String(raw || 'prepositions');
    if (!ACTIVITY_IDS.includes(id)) {
      throw Object.assign(new Error('activity_not_found'), { status: 404 });
    }
    return id;
  }

  function getActivities(rawId = 'prepositions') {
    const id = normalizeActivityId(rawId);
    if (!activityRegistries.has(id)) {
      activityRegistries.set(id, createActivityRegistry({ db, content, logger, llm, timeZone, activityId: id }));
    }
    return activityRegistries.get(id);
  }

  function resetAllActivityBlocks() {
    for (const reg of activityRegistries.values()) reg.resetGenerationBlock?.();
  }

  function listActivities() {
    const data = knownData();
    return ACTIVITY_IDS.map((id) => {
      const reg = getActivities(id);
      const info = reg.list()[0];
      const buffer = reg.buffer(id === 'prepositions' ? data.lexicon : null);
      return { ...info, buffer };
    });
  }

  function lessonsWithProgress() {
    const states = getAllStates(db);
    const rows = db.prepare('SELECT * FROM lessons ORDER BY id').all();
    return rows.filter((lesson) => ![CLOTHING_DRILL_LESSON, SUPPLEMENTARY_VERBS_LESSON].includes(Number(lesson.id))).map((lesson) => {
      const words = content.lessonWords(lesson.id);
      const introduced = words.filter((w) => states.get(w.id)?.introduced_at).length;
      const known = words.filter((w) => states.get(w.id)?.known).length;
      const stage1 = words.filter((w) => (states.get(w.id)?.stage || 0) >= 1).length;
      const stage2 = words.filter((w) => (states.get(w.id)?.stage || 0) >= 2).length;
      const sentenceReady = words.filter((w) => states.get(w.id)?.sentence_ready).length;
      return {
        id: lesson.id,
        title: lesson.title,
        theme: lesson.theme,
        grammar_tags: JSON.parse(lesson.grammar_tags || '[]'),
        unlocked: Boolean(lesson.unlocked) && !lesson.archived_at,
        unlocked_at: lesson.unlocked_at,
        unlock_source: lesson.unlock_source,
        archived: Boolean(lesson.archived_at),
        archived_at: lesson.archived_at || null,
        // x-v8：学习锁独立于解锁/归档，只暂停排题，不影响编辑和历史。
        learning_locked: Boolean(lesson.learning_locked_at),
        learning_locked_at: lesson.learning_locked_at || null,
        learning_lock_reason: lesson.learning_lock_reason || null,
        learning_locked_by: lesson.learning_locked_by || null,
        learning_lock_updated_at: lesson.learning_lock_updated_at || null,
        learning_lock_updated_by: lesson.learning_lock_updated_by || null,
        word_count: words.length,
        introduced,
        known,
        stage1,
        stage2,
        sentence_ready: sentenceReady,
        preset_known: lesson.id <= 4 && words.length > 0 && known === words.length,
        supplementary_nouns: Number(lesson.id) === SUPPLEMENTARY_NOUNS_LESSON,
        // x-v2 学习进度按“已开始学习的新词数”计算，不再只看阶段 1。
        progress: words.length ? Math.round((introduced / words.length) * 100) : 0,
      };
    });
  }

  const wordPlanner = createWordPlanner({
    db, content, logger, currentSettings, knownData, lessonsWithProgress, llmAvailable, now, today,
  });
  const { buildWordQueue } = wordPlanner;

  const sprint = createSprintService({
    db, content, logger, conjugation, wordPlanner, currentSettings, knownData, llmAvailable, now, today,
  });

  function sessionProgress(session) {
    const remaining = Math.max(0, session.queue.length - session.pointer);
    const dueRemaining = session.queue.slice(session.pointer).filter((i) => i.source === 'due').length;
    const newRemaining = session.queue.slice(session.pointer).filter((i) => i.source === 'new').length;
    return {
      answered: session.answered,
      limit: session.limit,
      remaining,
      due_remaining: dueRemaining,
      new_remaining: newRemaining,
      // 学新词三段式：按词计进度（present 已确认的词数 / 计划词数）。
      words_done: session.presented?.size || 0,
      words_planned: session.meta?.words_planned || null,
      correct: session.stats.correct,
      wrong: session.stats.wrong,
      fallback_count: session.fallbacks?.length || 0,
    };
  }

  function saveSessionPlan(session) {
    const { meta, queue } = session;
    try {
      db.prepare(`
        INSERT INTO session_plans (
          session_id, section, created_at, session_limit, total, new_count, due_count, practice_count,
          l3_count, l2_count, l1_count, l3_quota, new_quota, meta_json
        ) VALUES (?, 'words', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        session.id, session.startedAt, meta.session_limit || session.limit, queue.length,
        meta.new_count || 0, meta.due_count || 0, meta.practice_count || 0,
        meta.l3_count || 0, meta.l2_count || 0, meta.l1_count || 0,
        meta.l3_quota || 0, meta.new_quota || 0, JSON.stringify(meta),
      );
    } catch (error) {
      logger?.warn('session.plan.save_failed', {
        module: 'words', sessionId: session.id, data: { error: truncate(error.message, 120) },
      });
    }
  }

  /** P3：会话结束（或提前中止）时把题型回退明细写回 session_plans.meta_json。 */
  function flushSessionFallbacks(session) {
    if (!session.fallbacks?.length) return;
    try {
      const row = db.prepare('SELECT id, meta_json FROM session_plans WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(session.id);
      if (!row) return;
      const meta = safeJsonObject(row.meta_json);
      meta.fallback_count = session.fallbacks.length;
      meta.fallback_detail = session.fallbacks.slice(0, 50);
      db.prepare('UPDATE session_plans SET meta_json = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
    } catch (error) {
      logger?.warn('session.plan.fallback_flush_failed', {
        module: 'words', sessionId: session.id, data: { error: truncate(error.message, 120) },
      });
    }
  }

  function startWords({
    requestId, mode = 'mixed', words = null, focusCategory = null,
    scope = 'auto', category = null, lessonId = null, discover = false, capabilities = {},
  }) {
    // 词数成为会话参数：非法/缺省回落到 session_limit（默认词数语义）。
    const parsedWords = Number(words);
    const wordCount = Number.isFinite(parsedWords) && parsedWords > 0 ? Math.round(parsedWords) : null;
    const ttsEnabled = Boolean(capabilities?.tts && tts?.isAvailable?.());
    const { queue, meta } = buildWordQueue(mode, wordCount, {
      ttsEnabled, focusCategory, scope, category, lessonId,
    });
    const session = {
      id: randomId('sess'),
      section: 'words',
      queue,
      pointer: 0,
      answered: 0,
      // 计分题硬上限 = buildWordQueue 按词数推导（含三段式注入与重试余量）。
      limit: meta.session_limit,
      capabilities: { tts: ttsEnabled },
      options: {
        scope: meta.scope || scope || 'auto',
        category: category || null,
        lessonId: lessonId || null,
        discover: Boolean(discover),
      },
      newBatch: [],
      discoverDone: new Set(),
      triageStats: { fast: 0, slow: 0, gap: 0, dueBuckets: {} },
      lastAnswers: new Map(),
      srsApplied: new Set(),
      retries: new Map(),
      presented: new Set(),
      deferred: new Map(),
      possessiveWarned: new Set(),
      fallbacks: [],
      l2Given: new Set(),
      recentWordIds: [],
      stats: { correct: 0, wrong: 0, byType: {} },
      meta,
      startedAt: now().toISOString(),
      finished: false,
    };
    sessions.set(session.id, session);
    const emptyReason = meta.empty_reason || null;
    logger?.info('session.plan.new_quota', {
      module: 'words', requestId, sessionId: session.id,
      message: '会话新词配额固化',
      data: {
        new_quota: meta.new_quota, new_count: meta.new_count, old_target: meta.old_target,
        old_count: meta.old_count, session_limit: meta.session_limit,
        daily_new_goal: meta.daily_new_goal,
      },
    });
    logger?.info('session.plan.l3_quota', {
      module: 'words', requestId, sessionId: session.id,
      message: '会话 L3 配额固化',
      data: {
        l3_quota: meta.l3_quota, l3_count: meta.l3_count, l3_available: meta.l3_available,
        l3_shortfall: meta.l3_shortfall, practice_count: meta.practice_count,
      },
    });
    logger?.info('session.start', {
      module: 'words', requestId, sessionId: session.id,
      message: '单词会话开始',
      data: {
        queue: queue.length, words_planned: meta.words_planned,
        due: meta.due_count, new: meta.new_count,
        practice: meta.practice_count, l3: meta.l3_count, l1: meta.l1_count, l2: meta.l2_count,
        new_lessons: meta.new_lessons, review_known_lessons: meta.review_known_lessons,
        new_words_today: meta.new_words_today, daily_goal: meta.daily_new_goal,
        locked_lessons: meta.locked_lessons?.map((lesson) => lesson.id) || [],
      },
    });
    if (queue.length > 0) saveSessionPlan(session);
    const messages = {
      all_lessons_locked: '当前没有可学习的课：所有课次的学习入口都已上锁。请联系管理员解锁。',
      no_open_lessons: '当前没有开放学习的课次。前一课全部生词学完后会自动解锁下一课。',
      no_new_content: meta.mode === 'new'
        ? '当前没有可学的新词：开放课程的新词都已学完。等下一课解锁或再来。'
        : '当前开放课程的新词都已学完，也没有到期复习。等下一课解锁或明天再来。',
      no_due: '当前没有到期复习，也没有可用的练习词。可以选「学新词」，或稍后再来。',
      no_weakness: '当前还没有可强化的错题或已学词，先去学习一轮单词吧。',
    };
    return {
      session_id: session.id,
      section: 'words',
      total: queue.length,
      limit: session.limit,
      meta,
      done: queue.length === 0,
      empty_reason: emptyReason,
      message: emptyReason ? messages[emptyReason] : '',
      l3_notice: meta.l3_shortfall ? 'L3 内容不足：本次只能安排较少的语境填词/中翻法，管理员可查看内容缺口。' : '',
    };
  }

  function pickDeferral(session, item) {
    const count = session.deferred.get(item.word_id) || 0;
    if (count >= 2) return false;
    session.deferred.set(item.word_id, count + 1);
    session.queue.push({ ...item, source: item.source === 'new' ? 'new' : item.source });
    return true;
  }

  function prefetchAudioList(session) {
    if (!session.capabilities?.tts) return [];
    const seen = new Set();
    const out = [];
    for (const item of session.queue.slice(session.pointer, session.pointer + 5)) {
      if (out.length >= 3) break;
      const w = content.wordById.get(item.word_id);
      if (!w || seen.has(w.id)) continue;
      seen.add(w.id);
      const speech = canonicalWordSpeech(w);
      if (speech.text) out.push({ text: speech.text, h_aspire: speech.h_aspire, tier: 'normal' });
    }
    return out;
  }

  function nextWord(sessionId, { requestId }) {
    const session = sessions.get(sessionId);
    if (!session || session.section !== 'words') throw new Error('session_not_found');
    if (session.finished) return { done: true, progress: sessionProgress(session), summary: sessionSummary(session) };
    const data = knownData();
    const ttsEnabled = Boolean(session.capabilities?.tts);
    let guard = 0;
    while (session.pointer < session.queue.length && session.answered < session.limit && guard < 1000) {
      guard += 1;
      const item = session.queue[session.pointer];
      session.pointer += 1;

      if (item.force_type === 'match_pairs') {
        const batchWords = (item.batch_word_ids || [])
          .map((id) => content.wordById.get(id))
          .filter(Boolean);
        const builtMatch = buildMatchPairs(batchWords, data.knownWords);
        if (!builtMatch) continue;
        const questionId = randomId('q');
        pending.set(questionId, {
          sessionId,
          wordId: builtMatch.key.word_id,
          key: builtMatch.key,
          type: 'match_pairs',
          hintUsed: false,
          zhHintUsed: false,
          source: item.source || 'match_pairs',
          practice: true,
          plan_layer: 1,
          plan_type: 'match_pairs',
          fallback_from: null,
          force_type: 'match_pairs',
          createdAt: Date.now(),
        });
        logger?.info('question.render', {
          module: 'words', requestId, sessionId,
          message: '渲染多词快配板',
          data: { question_type: 'match_pairs', word_id: builtMatch.key.word_id, pair_count: builtMatch.payload.pair_count },
        });
        return {
          done: false,
          question: { ...builtMatch.payload, question_id: questionId },
          progress: sessionProgress(session),
          prefetch_audio: prefetchAudioList(session),
        };
      }

      if (item.force_type === 'contrast_pair' && !item.word_id) {
        const builtContrast = buildPrepositionContrastPair({ focusPreposition: item.preposition_focus || null });
        if (!builtContrast) continue;
        const questionId = randomId('q');
        pending.set(questionId, {
          sessionId,
          wordId: null,
          key: builtContrast.key,
          type: 'contrast_pair',
          hintUsed: false,
          zhHintUsed: false,
          source: item.source || 'weakness',
          practice: true,
          plan_layer: 2,
          plan_type: 'contrast_pair',
          fallback_from: null,
          force_type: 'contrast_pair',
          createdAt: Date.now(),
        });
        return {
          done: false,
          question: { ...builtContrast.payload, question_id: questionId },
          progress: sessionProgress(session),
          prefetch_audio: prefetchAudioList(session),
        };
      }

      const word = content.wordById.get(item.word_id);
      if (!word) continue;
      // x-v5：主有形容词缺语境时只保留认读，不生成“猜 mon/ma/mes”的题。
      if (isPossessiveEntry(word) && !session.possessiveWarned.has(word.id)) {
        const status = possessiveContextStatus(word);
        if (!status.complete) {
          session.possessiveWarned.add(word.id);
          logger?.warn('question.possessive.context_missing', {
            module: 'words', requestId, sessionId,
            message: '主有形容词缺语境，跳过默写',
            data: { word_id: word.id, missing: status.missing, lemma: word.lemma },
          });
        }
      }
      const state = data.states.get(word.id) || getState(db, word.id);
      if (!state.introduced_at && item.source !== 'triage' && item.plan_type !== 'triage_mcq') {
        const discoverLexicon = session.options?.discover
          ? content.buildLexicon({ maxLesson: Number(word.lesson_id) || 6 })
          : data.lexicon;
        const useDiscover = Boolean(
          session.options?.discover
          && currentSettings().discover_first_encounter !== false
          && !session.discoverDone?.has(word.id)
          && findDiscoverSentence(word, content, discoverLexicon),
        );
        const firstType = useDiscover ? 'context_discover' : 'present';
        let built = buildQuestion({
          word, state, type: firstType, content,
          lexicon: firstType === 'context_discover' ? discoverLexicon : data.lexicon,
          knownWords: data.knownWords,
        });
        let actualFirstType = firstType;
        if (!built && firstType === 'context_discover') {
          actualFirstType = 'present';
          built = buildQuestion({
            word, state, type: 'present', content, lexicon: data.lexicon, knownWords: data.knownWords,
          });
        }
        if (!built) continue;
        const questionId = randomId('q');
        pending.set(questionId, {
          sessionId, wordId: word.id, key: built.key, type: actualFirstType,
          source: item.source || 'new', hintUsed: false, zhHintUsed: false, createdAt: Date.now(),
        });
        if (actualFirstType === 'context_discover') session.discoverDone?.add(word.id);
        session.presented.add(word.id);
        logger?.info('question.render', {
          module: 'words', requestId, sessionId,
          message: actualFirstType === 'context_discover' ? '语境首遇探索' : '呈现新词',
          data: { question_type: actualFirstType, word_id: word.id, layer: actualFirstType === 'context_discover' ? 1 : 0, options_count: built.payload.options?.length || 0 },
        });
        return {
          done: false,
          question: { ...built.payload, question_id: questionId },
          progress: sessionProgress(session),
          prefetch_audio: prefetchAudioList(session),
        };
      }
      // x-v8：题型在会话计划时已固化；渲染时只在同一层级内回退，避免阶段 2 的词退回 L1。
      // P3：plan_layer 只用于配额记账；实际题型（entry.type）用于判分与阶段推进。
      // 实际层级 ≠ 计划层级时记录 fallback（session.fallbacks + 看板可观测）。
      const planType = item.force_type || item.plan_type || null;
      let type = planType;
      let built = type
        ? buildQuestion({
          word, state, type, content, lexicon: data.lexicon, knownWords: data.knownWords,
          contrastCategory: item.contrast_category || null,
          prepositionFocus: item.preposition_focus || null,
        })
        : null;
      if (!built && Array.isArray(item.prefer_types)) {
        for (const pref of item.prefer_types) {
          const candidate = buildQuestion({ word, state, type: pref, content, lexicon: data.lexicon, knownWords: data.knownWords });
          if (candidate) {
            type = pref;
            built = candidate;
            break;
          }
        }
      }
      if (!built) {
        const layers = item.plan_layers
          || (item.force_type ? null : planLayersFor(state.stage));
        if (layers) {
          const choice = chooseConstrainedType({
            word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
            llmEnabled: llmAvailable(), ttsEnabled, layers, rng: Math.random, today: today(),
            lastQuestionType: state?.last_question_type || null,
          });
          if (choice) {
            type = choice.type;
            built = buildQuestion({
              word, state, type, content, lexicon: data.lexicon, knownWords: data.knownWords,
            });
          }
        } else if (!type) {
          type = chooseType({
            word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
            llmEnabled: llmAvailable(), ttsEnabled, rng: Math.random, today: today(),
          });
          if (type) {
            built = buildQuestion({
              word, state, type, content, lexicon: data.lexicon, knownWords: data.knownWords,
            });
          }
        }
      }
      if (!built && item.force_type) {
        // 新词首次学习后的 L1 回退：不占“复习 L1 最多 2 题”的额度。
        type = chooseType({
          word, state, content, lexicon: data.lexicon, knownWords: data.knownWords,
          llmEnabled: llmAvailable(), ttsEnabled, rng: Math.random, today: today(),
        });
        if (type) {
          built = buildQuestion({
            word, state, type, content, lexicon: data.lexicon, knownWords: data.knownWords,
          });
        }
      }
      // P3：同层换题型（如 mcq→cloze，都在 L2）不改记账层，不算 fallback；
      // 层级变化（如计划的 L1 mcq 退成 L2 默写）才是 fallback，逐题记录。
      let fallbackFrom = null;
      if (built && item.plan_layer != null && type && layerOf(type) !== item.plan_layer) {
        fallbackFrom = planType || `layer:${item.plan_layer}`;
        session.fallbacks.push({
          word_id: word.id, plan_type: planType, actual_type: type,
          plan_layer: item.plan_layer, actual_layer: layerOf(type), reason: 'distractor_or_content_short',
        });
        logger?.info('question.render.fallback', {
          module: 'words', requestId, sessionId,
          message: '题型回退：实际层级与计划层级不一致',
          data: {
            word_id: word.id, plan_type: planType, actual_type: type,
            plan_layer: item.plan_layer, actual_layer: layerOf(type), source: item.source,
          },
        });
      }
      if (!type || !built) {
        if (!pickDeferral(session, item)) logger?.info('question.render.skipped', {
          module: 'words', requestId, sessionId,
          data: { word_id: word.id, reason: 'no_available_type', stage: state.stage, plan_layer: item.plan_layer ?? null },
        });
        continue;
      }
      const questionId = randomId('q');
      pending.set(questionId, {
        sessionId, wordId: word.id, key: built.key, type, hintUsed: false, zhHintUsed: false,
        source: item.source || 'new', practice: Boolean(item.practice),
        fast_track: Boolean(item.fast_track),
        plan_layer: item.plan_layer ?? null, plan_type: planType, fallback_from: fallbackFrom,
        force_type: item.force_type || null,
        retry_for: item.retry_for || null,
        createdAt: Date.now(),
      });
      logger?.info('question.render', {
        module: 'words', requestId, sessionId,
        message: '渲染题目',
        data: {
          question_type: type, word_id: word.id, layer: built.payload.layer,
          stage: state.stage, options_count: built.payload.options?.length || 0,
          distractor_scope: built.payload.distractor_scope || 'strict',
          plan_layer: item.plan_layer ?? null, practice: Boolean(item.practice),
        },
      });
      return {
        done: false,
        question: { ...built.payload, question_id: questionId },
        progress: sessionProgress(session),
        prefetch_audio: prefetchAudioList(session),
      };
    }
    session.finished = true;
    flushSessionFallbacks(session);
    return { done: true, progress: sessionProgress(session), summary: sessionSummary(session) };
  }

  function sessionSummary(session) {
    const byWords = session.meta?.mode === 'new';
    const isTriage = session.meta?.mode === 'triage';
    const triage = isTriage ? {
      fast: session.triageStats?.fast || 0,
      slow: session.triageStats?.slow || 0,
      gap: session.triageStats?.gap || 0,
      forecast_days: Object.entries(session.triageStats?.dueBuckets || {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, count]) => ({ date, count })),
    } : undefined;
    return {
      answered: session.answered,
      correct: session.stats.correct,
      wrong: session.stats.wrong,
      by_type: session.stats.byType,
      words_done: session.presented?.size || 0,
      triage,
      message: isTriage
        ? `摸底完成 ${session.answered} 词：熟悉跳级 ${triage.fast} 词、眼熟巩固 ${triage.slow} 词、盲区精学 ${triage.gap} 词。`
        : (byWords
          ? `本次学了 ${session.presented?.size || 0} 个新词，答题 ${session.answered} 道，正确 ${session.stats.correct} 题。`
          : (session.answered === 0 ? '本次没有作答。' : `本次完成 ${session.answered} 题，正确 ${session.stats.correct} 题。`)),
    };
  }

  function revealWord(questionId, { requestId, sessionId }) {
    const entry = pending.get(questionId);
    if (!entry) throw new Error('question_not_found');
    entry.hintUsed = true;
    const question = entry.key;
    const word = content.wordById.get(entry.wordId) || question.entry || null;
    const expected = question.expected_display || question.entry?.answer_display || '';
    const alternatives = entry.type === 'dictation' && isNounAnswerEntry(word)
      ? nounFeedbackVariants(word).filter((item) => normalizeKey(item) !== normalizeKey(expected))
      : [];
    logger?.info('answer.reveal', {
      module: 'words', requestId, sessionId: sessionId || entry.sessionId,
      data: { question_type: entry.type, word_id: entry.wordId, expected },
    });
    return {
      expected,
      alternatives,
      article_hint: entry.type === 'dictation' && isNounAnswerEntry(word) ? nounArticleHint(word) : '',
      note: question.entry?.note || '',
      hint_used: true,
    };
  }

  function zhHintWord(questionId, { requestId, sessionId }) {
    const entry = pending.get(questionId);
    if (!entry) throw new Error('question_not_found');
    entry.zhHintUsed = true;
    const word = content.wordById.get(entry.wordId) || entry.key?.entry || null;
    logger?.info('answer.zh_hint', {
      module: 'words', requestId, sessionId: sessionId || entry.sessionId,
      data: { question_type: entry.type, word_id: entry.wordId },
    });
    return {
      sense_zh: word?.sense_zh || '',
      pos_label: word?.pos_label || '',
      zh_hint_used: true,
    };
  }

  function recordEffort({ session_id: sessionId, attempt_id: attemptId, effort }, { requestId }) {
    if (!['hard', 'normal', 'easy'].includes(effort)) {
      throw Object.assign(new Error('invalid_effort'), { status: 400 });
    }
    const session = sessions.get(sessionId);
    if (!session || session.section !== 'words') throw new Error('session_not_found');
    const rec = session.lastAnswers?.get(String(attemptId));
    if (!rec) throw Object.assign(new Error('attempt_not_found'), { status: 404 });
    const applied = applyAnswer(rec.stateBefore, { ...rec.applyOpts, effort });
    saveState(db, applied.state);
    try {
      db.prepare('UPDATE question_attempts SET effort = ? WHERE id = ?').run(effort, Number(attemptId));
    } catch { /* ignore */ }
    logger?.info('srs.effort_adjust', {
      module: 'words', requestId, sessionId,
      data: { word_id: rec.wordId, attempt_id: attemptId, effort, interval_index: applied.state.interval_index },
    });
    return {
      ok: true,
      effort,
      srs: {
        applied: true,
        plan_practice: false,
        plan_layer: rec.planLayer ?? null,
        stage_before: applied.before.stage,
        stage_after: applied.state.stage,
        interval_index: applied.state.interval_index,
        interval_label: intervalLabel(applied.state.interval_index),
        due_at: applied.state.due_at,
        due_label: nextDueLabel(applied.state.due_at, now()),
        lapses: applied.state.lapses,
        sentence_ready: Boolean(applied.state.sentence_ready),
        productive: Boolean(applied.state.productive),
        practice: practiceFlag(applied.state),
        reason: applied.reason,
      },
    };
  }

  function targetExtraForms(entry) {
    const forms = [];
    if (!entry || !entry.pos_raw?.startsWith('v.')) return forms;
    const verbs = content.verbsByLemma.get(normalizeKey(entry.lemma)) || [];
    for (const verb of verbs) {
      forms.push(verb.lemma, ...verb.forms);
      if (verb.reflexive) forms.push(...verb.forms.map((f) => f.replace(/^(m'|t'|s'|nous |vous |se )/, '')));
    }
    return forms;
  }

  function queueNewWordVerificationBatch(session, wordEntry, { forceFlush = false } = {}) {
    if (!wordEntry) return;
    const lockedLessonRow = db.prepare('SELECT learning_locked_at FROM lessons WHERE id = ?').get(wordEntry.lesson_id);
    if (lockedLessonRow?.learning_locked_at) return;
    session.newBatch ||= [];
    if (!session.newBatch.some((b) => b.word_id === wordEntry.id)) {
      session.newBatch.push({ word_id: wordEntry.id, lesson_id: wordEntry.lesson_id });
    }
    const nextQueued = session.queue[session.pointer];
    const shouldFlush = forceFlush || session.newBatch.length >= 3 || !nextQueued || nextQueued.source !== 'new';
    if (shouldFlush && session.newBatch.length > 0) {
      const batch = [...session.newBatch];
      const ttsOn = Boolean(session.capabilities?.tts);
      const round1 = shuffle(batch).map((b) => ({
        word_id: b.word_id,
        lesson_id: b.lesson_id,
        source: 'new_quiz_1',
        plan_layers: [1],
        prefer_types: ttsOn && Math.random() < 0.5 ? ['audio_mcq', 'mcq_fr_zh'] : ['mcq_fr_zh'],
      }));
      const insertItems = [...round1];
      const knownTotal = knownData().knownWords.length;
      if (batch.length >= 2 && knownTotal >= 4) {
        insertItems.push({
          word_id: batch[0].word_id,
          lesson_id: batch[0].lesson_id,
          batch_word_ids: batch.map((b) => b.word_id),
          source: 'match_pairs',
          force_type: 'match_pairs',
          practice: true,
          plan_layer: 1,
        });
      }
      const round2 = shuffle(batch).map((b) => ({
        word_id: b.word_id,
        lesson_id: b.lesson_id,
        source: 'new_quiz_2',
        plan_layers: [1],
        prefer_types: ['mcq_zh_fr', 'audio_mcq', 'mcq_fr_zh'],
      }));
      insertItems.push(...round2);
      session.queue.splice(session.pointer, 0, ...insertItems);
      session.newBatch = [];
    }
  }

  async function answerWord(payload, { requestId }) {
    const {
      session_id: sessionId,
      question_id: questionId,
      answer = '',
      revealed = false,
      zh_hint_used: zhHintFlag = false,
      response_ms: responseMs = null,
      active_ms: activeMs = null,
      was_interrupted: wasInterrupted = false,
      is_touch: isTouch = false,
      dont_know: dontKnow = false,
      fast_track_l2: fastTrackL2 = false,
      effort = null,
      ack = false,
    } = payload;
    const session = sessions.get(sessionId);
    if (!session || session.section !== 'words') throw new Error('session_not_found');
    const entry = pending.get(questionId);
    if (!entry || entry.sessionId !== sessionId) throw new Error('question_not_found');
    const isStructuredAnswer = entry.type === 'match_pairs'
      || entry.type === 'contrast_pair'
      || (entry.type === 'tile_spell' && Array.isArray(answer));
    const answerText = typeof answer === 'string' ? answer : JSON.stringify(answer);
    if (answerText.length > (entry.type === 'match_pairs' ? 2000 : MAX_ANSWER_LENGTH)) {
      throw new Error('answer_too_long');
    }

    logger?.info('answer.submit', {
      module: 'words', requestId, sessionId,
      message: '收到作答',
      data: {
        question_type: entry.type,
        word_id: entry.wordId,
        answer_length: answerText.length,
        normalized_answer: isStructuredAnswer ? '' : normalizeKey(answerText),
        ack: Boolean(ack),
      },
    });

    if (entry.type === 'present') {
      if (!ack) throw new Error('presentation_requires_ack');
      const day = today();
      const state = introduce(getState(db, entry.wordId), { now: now(), day });
      const writeStarted = Date.now();
      saveState(db, state);
      logger?.info('db.write', {
        module: 'words', requestId, sessionId,
        data: { table: 'user_word_state', operation: 'upsert', transaction_id: sessionId, duration_ms: Date.now() - writeStarted },
      });
      session.presented.add(entry.wordId);
      pending.delete(questionId);
      const wordEntry = content.wordById.get(entry.wordId) || entry.key?.entry || null;
      const lockedLessonRow = db.prepare('SELECT learning_locked_at FROM lessons WHERE id = ?').get(wordEntry?.lesson_id);
      if (lockedLessonRow?.learning_locked_at) {
        logger?.info('new_word.quiz_skipped', {
          module: 'words', requestId, sessionId,
          data: { word_id: entry.wordId, lesson_id: wordEntry?.lesson_id, reason: 'lesson_learning_locked' },
        });
      } else if (fastTrackL2 && wordEntry) {
        // 线下学过快车道：跳过 2 次 L1，直接排入 1 道 L2（拼写/性数）校验，通过即直通 Stage 1。
        const l2Data = knownData();
        const l2Choice = newWordL2Type({
          word: wordEntry, state, content, lexicon: l2Data.lexicon,
          ttsEnabled: Boolean(session.capabilities?.tts), rng: Math.random,
        });
        session.queue.splice(session.pointer, 0, {
          word_id: entry.wordId,
          lesson_id: wordEntry.lesson_id,
          source: 'fast_track_l2',
          fast_track: true,
          plan_type: l2Choice?.type || 'dictation',
          plan_layer: 2,
          plan_layers: [2, 1],
        });
      } else {
        queueNewWordVerificationBatch(session, wordEntry);
      }
      const progress = recomputeUserProgress(db, { date: day, goal: Number(currentSettings().daily_new_limit) || 10 });
      logger?.info('new_word.start', {
        module: 'words', requestId, sessionId,
        data: {
          word_id: entry.wordId, lesson_id: wordEntry?.lesson_id,
          new_words_today: progress.new_words_today, total_learned: progress.total_learned,
        },
      });
      logger?.info('progress.update', {
        module: 'words', requestId, sessionId,
        data: {
          new_words_today: progress.new_words_today, total_learned: progress.total_learned,
          mastered_total: progress.mastered_total, daily_goal: progress.daily_new_goal,
        },
      });
      return {
        presentation: true,
        introduced: true,
        word: {
          id: entry.wordId,
          lemma: wordEntry?.lemma,
          sense_zh: wordEntry?.sense_zh,
          answer_display: wordEntry?.answer_display,
        },
        progress: {
          ...sessionProgress(session),
          new_words_today: progress.new_words_today,
          total_learned: progress.total_learned,
          mastered_total: progress.mastered_total,
          daily_new_goal: progress.daily_new_goal,
        },
      };
    }

    const word = entry.wordId ? (content.wordById.get(entry.wordId) || entry.key?.entry || null) : null;
    if (!word && entry.type !== 'contrast_pair') throw new Error('word_not_found');

    // M2：无词条绑定的介词 contrast_pair（仅记录作答统计与错因，不写 user_word_state）
    if (!word && entry.type === 'contrast_pair') {
      const day = today();
      const result = gradeWord({
        type: 'contrast_pair',
        ...entry.key,
      }, answer);
      logAttempt(db, {
        request_id: requestId, session_id: sessionId,
        word_id: entry.key?.contrast_id || 'contrast:preposition',
        question_type: 'contrast_pair',
        layer: 2,
        prompt: entry.key?.expected_display || '',
        answer: answerText,
        normalized_answer: '',
        correct: result.correct ? 1 : 0,
        expected: result.expected,
        hint_used: 0,
        is_new: 0,
        feedback_type: result.feedback_type,
        local_date: day,
        response_ms: responseMs,
      });
      pending.delete(questionId);
      session.answered += 1;
      if (result.correct) session.stats.correct += 1;
      else session.stats.wrong += 1;
      session.stats.byType[entry.type] = (session.stats.byType[entry.type] || 0) + 1;
      return {
        correct: result.correct,
        feedback_type: result.feedback_type,
        message: result.message,
        expected: result.expected,
        slot_results: result.slot_results,
        srs: { applied: false, plan_practice: true, plan_layer: 2 },
        progress: sessionProgress(session),
      };
    }

    const stateBefore = getState(db, entry.wordId);
    const day = today();
    const answerNow = now();
    const settings = currentSettings();
    const latencyValid = !wasInterrupted;
    const effectiveActiveMs = Number.isFinite(Number(activeMs)) ? Number(activeMs) : (Number.isFinite(Number(responseMs)) ? Number(responseMs) : null);

    // M3-A：语境首遇探索（context_discover）：不计入 SRS 或 Stage 0 推进，展开词卡后照常排入脱离句子的 L1 校验。
    if (entry.type === 'context_discover') {
      const result = gradeWord({
        type: 'context_discover',
        entry: word,
        correct_option: entry.key.correct_option,
        expected_display: entry.key.expected_display,
      }, answer);
      const introState = stateBefore.introduced_at
        ? stateBefore
        : introduce(stateBefore, { now: answerNow, day });
      const applied = applyAnswer(introState, {
        correct: result.correct,
        questionType: 'context_discover',
        now: answerNow,
        day,
        applySrs: false,
      });
      saveState(db, applied.state);
      logAttempt(db, {
        request_id: requestId, session_id: sessionId, word_id: word.id, question_type: 'context_discover',
        layer: 1, prompt: entry.key.reveal_card?.sentence_fr || word.lemma,
        answer: answerText, normalized_answer: normalizeKey(answerText),
        correct: result.correct ? 1 : 0, expected: result.expected,
        hint_used: 0, is_new: 1, feedback_type: result.feedback_type, local_date: day,
        response_ms: responseMs, active_ms: effectiveActiveMs, latency_valid: latencyValid,
      });
      pending.delete(questionId);
      session.answered += 1;
      session.presented.add(word.id);
      if (result.correct) session.stats.correct += 1;
      else session.stats.wrong += 1;
      session.stats.byType.context_discover = (session.stats.byType.context_discover || 0) + 1;
      queueNewWordVerificationBatch(session, word);
      const progress = recomputeUserProgress(db, { date: day, goal: Number(settings.daily_new_limit) || 15 });
      const speech = canonicalWordSpeech(word);
      return {
        correct: result.correct,
        feedback_type: result.feedback_type,
        message: result.message,
        expected: result.expected,
        reveal_card: entry.key.reveal_card,
        feedback_audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire, scope: 'word' } : undefined,
        can_adjust_effort: false,
        word: { id: word.id, lemma: word.lemma, sense_zh: word.sense_zh, pos_label: word.pos_label, lesson_id: word.lesson_id },
        srs: {
          applied: false,
          plan_practice: true,
          plan_layer: 1,
          stage_before: applied.before.stage,
          stage_after: applied.state.stage,
          interval_index: applied.state.interval_index,
          interval_label: intervalLabel(applied.state.interval_index),
          due_at: applied.state.due_at,
          due_label: nextDueLabel(applied.state.due_at, answerNow),
          lapses: applied.state.lapses,
          reason: applied.reason,
        },
        progress: {
          ...sessionProgress(session),
          new_words_today: progress.new_words_today,
          total_learned: progress.total_learned,
          mastered_total: progress.mastered_total,
          daily_new_goal: progress.daily_new_goal,
        },
      };
    }

    // M3-A：线下课程课后摸底（triage_mcq）三档分流（秒答跳 Stage 1 错峰 / 眼熟次日 / 盲区入 Stage 0）。
    if (entry.type === 'triage_mcq') {
      const result = dontKnow
        ? { correct: false, feedback_type: 'dont_know', message: '已记入盲区精学清单。', expected: entry.key.expected_display, warning: null }
        : gradeWord({
          type: 'triage_mcq',
          entry: word,
          correct_option: entry.key.correct_option,
          expected_display: entry.key.expected_display,
        }, answer);
      const lat = classifyLatency({
        activeMs: effectiveActiveMs,
        latencyValid,
        questionType: 'triage_mcq',
        isTouch,
      });
      let outcome = 'gap';
      if (result.correct && !dontKnow) {
        const ms = effectiveActiveMs;
        if (latencyValid && (lat.effort === 'easy' || (ms !== null && ms > 0 && ms <= 4200))) {
          outcome = 'fast';
        } else {
          outcome = 'slow';
        }
      }
      const stats = (session.triageStats ||= { fast: 0, slow: 0, gap: 0, dueBuckets: {} });
      const idx = outcome === 'fast' ? stats.fast : stats.slow;
      const dueAt = staggeredTriageDue({
        now: answerNow,
        index: idx,
        total: Math.max(6, session.queue.length),
        tier: outcome,
      });
      stats[outcome] += 1;
      const bucketDate = dueAt.slice(0, 10);
      stats.dueBuckets[bucketDate] = (stats.dueBuckets[bucketDate] || 0) + 1;

      const placed = triagePlace(stateBefore, { outcome, now: answerNow, day, dueAt });
      saveState(db, placed.state);
      if (outcome === 'fast') {
        try {
          db.prepare(`
            INSERT INTO drill_cleared (word_id, cleared_count, last_cleared_at)
            VALUES (?, 1, ?)
            ON CONFLICT(word_id) DO UPDATE SET
              cleared_count = drill_cleared.cleared_count + 1,
              last_cleared_at = excluded.last_cleared_at
          `).run(word.id, placed.state.updated_at || new Date().toISOString());
        } catch { /* ignore if drill_cleared not initialized */ }
      }
      const attemptId = logAttempt(db, {
        request_id: requestId, session_id: sessionId, word_id: word.id, question_type: 'triage_mcq',
        layer: 1, prompt: word.lemma, answer: dontKnow ? '[dont_know]' : answerText,
        normalized_answer: dontKnow ? '' : normalizeKey(answerText),
        correct: result.correct ? 1 : 0, expected: result.expected,
        hint_used: 0, is_new: 1, feedback_type: result.feedback_type, local_date: day,
        response_ms: responseMs, active_ms: effectiveActiveMs, latency_valid: latencyValid,
        effort: outcome === 'fast' ? 'easy' : (outcome === 'slow' ? 'normal' : null),
      });
      logReview(db, {
        word_id: word.id, request_id: requestId, session_id: sessionId, question_type: 'triage_mcq',
        correct: result.correct, stage_before: placed.before.stage, stage_after: placed.state.stage,
        interval_before: placed.before.interval_index, interval_after: placed.state.interval_index,
        due_before: placed.before.due_at, due_after: placed.state.due_at,
        lapses: placed.state.lapses, reason: placed.reason, local_date: day,
      });
      pending.delete(questionId);
      session.answered += 1;
      session.presented.add(word.id);
      if (result.correct) session.stats.correct += 1;
      else session.stats.wrong += 1;
      session.stats.byType.triage_mcq = (session.stats.byType.triage_mcq || 0) + 1;
      const newlyUnlocked = ensureLessonUnlocks(requestId);
      const progress = recomputeUserProgress(db, { date: day, goal: Number(settings.daily_new_limit) || 15 });
      const speech = canonicalWordSpeech(word);
      return {
        correct: result.correct,
        triage_outcome: outcome,
        feedback_type: result.feedback_type,
        message: result.message,
        expected: result.expected,
        reveal_card: entry.key.reveal_card,
        feedback_audio: speech.text ? { text: speech.text, h_aspire: speech.h_aspire, scope: 'word' } : undefined,
        attempt_id: attemptId || undefined,
        can_adjust_effort: false,
        word: { id: word.id, lemma: word.lemma, sense_zh: word.sense_zh, pos_label: word.pos_label, lesson_id: word.lesson_id },
        srs: {
          applied: true,
          plan_practice: false,
          plan_layer: 1,
          stage_before: placed.before.stage,
          stage_after: placed.state.stage,
          interval_index: placed.state.interval_index,
          interval_label: intervalLabel(placed.state.interval_index),
          due_at: placed.state.due_at,
          due_label: nextDueLabel(placed.state.due_at, answerNow),
          lapses: placed.state.lapses,
          sentence_ready: Boolean(placed.state.sentence_ready),
          productive: Boolean(placed.state.productive),
          reason: placed.reason,
        },
        newly_unlocked: newlyUnlocked,
        progress: {
          ...sessionProgress(session),
          new_words_today: progress.new_words_today,
          total_learned: progress.total_learned,
          mastered_total: progress.mastered_total,
          daily_new_goal: progress.daily_new_goal,
        },
      };
    }

    const isNew = stateBefore.introduced_on === day;
    const hintUsed = entry.hintUsed || Boolean(revealed);
    const zhHintUsed = entry.zhHintUsed || Boolean(zhHintFlag);
    const autoLatency = classifyLatency({
      activeMs: effectiveActiveMs,
      latencyValid,
      questionType: entry.type,
      targetLength: String(entry.key?.expected_display || word.answer_display || word.lemma || '').length,
      isTouch,
    });
    const safeEffort = ['hard', 'normal', 'easy'].includes(effort) ? effort : autoLatency.effort;
    let result;
    let freeScore = null;
    let llmMeta = null;

    if (entry.type === 'free_write') {
      const local = localFreeWriteCheck(answer, word, {
        extraTargetForms: targetExtraForms(word),
        promptText: entry.key?.prompt || '',
      });
      if (!llmAvailable()) {
        logAttempt(db, {
          request_id: requestId, session_id: sessionId, word_id: word.id, question_type: entry.type,
          layer: 3, prompt: '', answer, normalized_answer: normalizeKey(answer), correct: 0,
          expected: '', hint_used: hintUsed ? 1 : 0, is_new: isNew ? 1 : 0,
          feedback_type: 'llm_unavailable', local_date: day,
        });
        pending.delete(questionId);
        session.answered += 1;
        session.stats.wrong += 1;
        logger?.warn('grading.local', {
          module: 'words', requestId, sessionId,
          data: { question_type: entry.type, word_id: word.id, correct: false, error_type: 'llm_unavailable' },
        });
        return {
          correct: false,
          feedback_type: 'llm_unavailable',
          message: 'AI 评分暂不可用。答案已保存，本次不推进间隔重复；本地检查结果如下。',
          expected: '',
          target_display: word.lemma,
          local_check: local,
          srs_applied: false,
          word: { id: word.id, lemma: word.lemma, sense_zh: word.sense_zh, pos_label: word.pos_label },
          progress: sessionProgress(session),
        };
      }
      const graded = await llm.gradeFreeWrite({
        text: answer,
        entry: { ...word },
        localCheck: local,
        requestId,
        sessionId,
      }).catch((error) => {
        logger?.warn('llm.grade.failed', {
          module: 'words', requestId, sessionId,
          data: { error: truncate(error.message, 120) },
        });
        return null;
      });
      if (!graded) {
        logAttempt(db, {
          request_id: requestId, session_id: sessionId, word_id: word.id, question_type: entry.type,
          layer: 3, prompt: '', answer, normalized_answer: normalizeKey(answer), correct: 0,
          expected: '', hint_used: hintUsed ? 1 : 0, is_new: isNew ? 1 : 0,
          feedback_type: 'llm_unavailable', local_date: day,
        });
        pending.delete(questionId);
        session.answered += 1;
        session.stats.wrong += 1;
        return {
          correct: false,
          feedback_type: 'llm_unavailable',
          message: 'AI 评分暂不可用。答案已保存，本次不推进间隔重复；本地检查结果如下。',
          expected: '',
          target_display: word.lemma,
          local_check: local,
          srs_applied: false,
          word: { id: word.id, lemma: word.lemma, sense_zh: word.sense_zh, pos_label: word.pos_label },
          progress: sessionProgress(session),
        };
      }
      const score = Number(graded.data?.score) || 0;
      const pass = Boolean(graded.data?.pass)
        && score >= 80
        && local.ok
        && graded.data?.used_target === true;
      result = {
        correct: pass,
        feedback_type: pass ? 'correct' : 'llm_wrong',
        message: graded.data?.feedback_zh || '',
        expected: '',
        warning: null,
      };
      freeScore = score;
      llmMeta = {
        available: graded.available,
        mock: Boolean(graded.mock),
        cached: Boolean(graded.cached),
        score,
        dimensions: graded.data?.dimensions,
        used_target: graded.data?.used_target,
        errors: graded.data?.errors,
        corrected: graded.data?.corrected,
        local_check: local,
        pass,
      };
      logger?.info('grading.local', {
        module: 'words', requestId, sessionId,
        data: {
          question_type: entry.type, word_id: word.id, correct: pass,
          score, local_ok: local.ok, local_reasons: local.reasons,
        },
      });
    } else {
      result = gradeWord({
        type: entry.type,
        entry: word,
        accepted: entry.key.accepted,
        correct_option: entry.key.correct_option,
        expected_display: entry.key.expected_display,
        spoken_form: entry.key.spoken_form,
        verbMeta: entry.key.verbMeta,
        pairs: entry.key.pairs,
        pair: entry.key.pair,
        note: entry.key.note || word.note,
        options: entry.key.options,
      }, answer);
      logger?.info('grading.local', {
        module: 'words', requestId, sessionId,
        data: {
          question_type: entry.type, word_id: word.id, correct: result.correct,
          expected: result.expected, actual: answerText,
          normalized: isStructuredAnswer ? '' : normalizeKey(answerText), error_type: result.feedback_type,
        },
      });
      // x-v5：记录冠词变体接受与拒绝，便于调试主有/名词判分规则。
      if (result.noun) {
        const matched = result.noun.matched_variant;
        if (result.noun.accepted && matched
          && normalizeKey(matched) !== normalizeKey(entry.key.expected_display || word.answer_display)) {
          logger?.info('grading.noun.article_variant', {
            module: 'words', requestId, sessionId,
            message: '接受另一种冠词形式',
            data: {
              word_id: word.id, matched_variant: matched,
              expected: entry.key.expected_display || word.answer_display,
              accepted_variants: result.noun.accepted_variants,
            },
          });
        } else if (!result.noun.accepted
          && ['article', 'gender', 'number', 'elision', 'pair'].includes(result.feedback_type)) {
          logger?.info('grading.noun.article_rejected', {
            module: 'words', requestId, sessionId,
            message: '冠词形式被拒绝',
            data: {
              word_id: word.id, actual: normalizeKey(answer),
              error_type: result.feedback_type,
              gender_correct: result.noun.gender_correct,
              number_correct: result.noun.number_correct,
              accepted_variants: result.noun.accepted_variants,
            },
          });
        }
      }
    }

    const applySrsNow = !entry.practice && !session.srsApplied.has(word.id);
    if (applySrsNow) session.srsApplied.add(word.id);

    const applyOpts = {
      correct: result.correct,
      questionType: entry.type,
      hintUsed,
      zhHintUsed,
      feedbackType: result.feedback_type,
      effort: safeEffort,
      freeScore,
      now: answerNow,
      day,
      applySrs: applySrsNow,
      practice: Boolean(entry.practice),
      fastTrack: Boolean(entry.fast_track),
      engine: settings.srs_engine || 'fsrs',
      desiredRetention: Number(settings.fsrs_retention) || DEFAULT_RETENTION,
    };
    const applied = applyAnswer(stateBefore, applyOpts);
    const writeStarted = Date.now();
    saveState(db, applied.state);
    const attemptId = logAttempt(db, {
      request_id: requestId, session_id: sessionId, word_id: word.id, question_type: entry.type,
      layer: applied.layer, prompt: entry.key.item?.sentence || entry.key.entry?.sense_zh || '',
      answer: answerText, normalized_answer: isStructuredAnswer ? '' : normalizeKey(answerText), correct: result.correct ? 1 : 0,
      expected: result.expected, hint_used: hintUsed ? 1 : 0, is_new: isNew ? 1 : 0,
      feedback_type: result.feedback_type, local_date: day,
      response_ms: responseMs, active_ms: effectiveActiveMs, latency_valid: latencyValid,
      effort: result.correct && !hintUsed ? safeEffort : null,
      zh_hint_used: zhHintUsed ? 1 : 0,
    });
    if (applySrsNow && result.correct && !hintUsed && !entry.practice && attemptId) {
      session.lastAnswers ||= new Map();
      session.lastAnswers.set(String(attemptId), {
        attemptId, wordId: word.id, stateBefore, applyOpts, planLayer: entry.plan_layer ?? null,
      });
    }
    logReview(db, {
      word_id: word.id, request_id: requestId, session_id: sessionId, question_type: entry.type,
      correct: result.correct, stage_before: applied.before.stage, stage_after: applied.state.stage,
      interval_before: applied.before.interval_index, interval_after: applied.state.interval_index,
      due_before: applied.before.due_at, due_after: applied.state.due_at,
      lapses: applied.state.lapses,
      reason: `${applied.reason}${applySrsNow ? '' : '；非首题，不改间隔'}${hintUsed ? '；使用了答案提示' : ''}`,
      local_date: day,
    });
    logger?.info('db.write', {
      module: 'words', requestId, sessionId,
      data: {
        table: 'user_word_state', operation: 'upsert', transaction_id: sessionId,
        duration_ms: Date.now() - writeStarted,
      },
    });
    logger?.info('srs.update', {
      module: 'words', requestId, sessionId,
      message: 'SRS 更新',
      data: {
        word_id: word.id, apply_srs: applySrsNow,
        stage_before: applied.before.stage, stage_after: applied.state.stage,
        interval_before: applied.before.interval_index, interval_after: applied.state.interval_index,
        interval_label: intervalLabel(applied.state.interval_index),
        due_before: applied.before.due_at, due_after: applied.state.due_at,
        lapses: applied.state.lapses, hint_used: hintUsed, reason: applied.reason,
      },
    });

    pending.delete(questionId);
    session.answered += 1;
    session.recentWordIds ||= [];
    session.recentWordIds.push(word.id);
    if (session.recentWordIds.length > 6) session.recentWordIds.shift();
    if (result.correct) session.stats.correct += 1;
    else session.stats.wrong += 1;
    session.stats.byType[entry.type] = (session.stats.byType[entry.type] || 0) + 1;

    // 类 Duolingo 渐进漏斗：第 4 步（new_quiz_2 反向辨义）答对后，间隔数题注入带支架的轻产出（不出纯手打盲拼）。
    const isNewQuiz2Hit = entry.source === 'new_quiz_2'
      || (entry.source === 'retry' && entry.retry_for === 'new_quiz_2');
    if (result.correct && !hintUsed && isNewQuiz2Hit && session.meta?.mode === 'new'
      && !session.l2Given?.has(word.id)) {
      session.l2Given?.add(word.id);
      const l2Data = knownData();
      const l2 = newWordL2Type({
        word, state: stateBefore, content, lexicon: l2Data.lexicon,
        ttsEnabled: Boolean(session.capabilities?.tts), rng: Math.random,
      });
      if (l2) {
        const insertAt = Math.min(session.pointer + 2, session.queue.length);
        session.queue.splice(insertAt, 0, {
          word_id: word.id, lesson_id: word.lesson_id, source: 'new_l2',
          practice: true, plan_type: l2.type, plan_layer: 2, plan_layers: [1],
        });
        logger?.info('new_word.l2_scheduled', {
          module: 'words', requestId, sessionId,
          data: { word_id: word.id, plan_type: l2.type, insert_at: insertAt },
        });
      } else {
        logger?.info('new_word.l2_skipped', {
          module: 'words', requestId, sessionId,
          data: { word_id: word.id, reason: 'no_l2_content' },
        });
      }
    }

    // M2：答错或使用答案提示答对：至少隔 2 题（目标 +4）延迟复测，队尾自动垫片隔开，绝不 0 间隔复考。
    // M3-A 修复：轻量练习垫片（source === 'spacer'）不再触发连环 retry 与滚雪球垫片；
    // spacerPool 也严格尊重 scope 与 review_known_lessons 设置并随机打乱，避免总是从 L1 前几个虚词开始排。
    if (entry.source !== 'spacer' && entry.type !== 'match_pairs' && entry.type !== 'contrast_pair'
      && (!result.correct || (result.correct && hintUsed))) {
      const lessonRow = db.prepare('SELECT learning_locked_at FROM lessons WHERE id = ?').get(word.lesson_id);
      const lessonLocked = Boolean(lessonRow?.learning_locked_at);
      if (lessonLocked) {
        logger?.info('srs.requeue.skipped', {
          module: 'words', requestId, sessionId,
          data: { word_id: word.id, lesson_id: word.lesson_id, reason: 'lesson_learning_locked' },
        });
      } else {
        const retries = session.retries.get(word.id) || 0;
        const retryCap = session.meta?.mode === 'new' ? 3 : 2;
        if (retries < retryCap) {
          const lockedIds = new Set(
            db.prepare('SELECT id FROM lessons WHERE learning_locked_at IS NOT NULL OR archived_at IS NOT NULL OR unlocked = 0')
              .all().map((r) => Number(r.id)),
          );
          const sessScope = session.options?.scope || 'auto';
          const allowPresetKnown = Boolean(settings.review_known_lessons);
          const basePool = knownData().knownWords.filter((w) => {
            if (w.id === word.id || lockedIds.has(Number(w.lesson_id)) || isBlockedSupplementaryWord(w)) return false;
            if (sessScope === 'course' && Number(w.lesson_id) === SUPPLEMENTARY_NOUNS_LESSON) return false;
            if (sessScope === 'l98' && Number(w.lesson_id) !== SUPPLEMENTARY_NOUNS_LESSON) return false;
            return true;
          });
          const recentLearnedPool = basePool.filter((w) => Number(w.lesson_id) >= 5);
          const eligiblePool = (!allowPresetKnown && recentLearnedPool.length >= 2) ? recentLearnedPool : basePool;
          const isContentWord = (w) => {
            const p = String(w.pos_raw || '').toLowerCase();
            return !p.startsWith('prép') && !p.startsWith('art') && !p.startsWith('conj') && !p.startsWith('pron');
          };
          const contentSpacers = shuffle(eligiblePool.filter(isContentWord));
          const otherSpacers = shuffle(eligiblePool.filter((w) => !isContentWord(w)));
          const spacerPool = [...contentSpacers, ...otherSpacers];
          const retryFor = ['new_quiz_1', 'new_quiz_2', 'new_l2'].includes(entry.source) ? entry.source : (entry.retry_for || null);
          const isNewMode = session.meta?.mode === 'new';
          const retryItem = {
            word_id: word.id, lesson_id: word.lesson_id, source: 'retry',
            // 非到期 L3 练习的错题重试仍不得更新 SRS；看提示复测同样只做巩固。
            practice: Boolean(entry.practice || hintUsed),
            plan_layer: entry.plan_layer ?? null,
            plan_layers: isNewMode ? [1] : undefined,
            force_type: ['new_quiz_1', 'new_quiz_2', 'new_l2'].includes(entry.source) ? entry.type : (entry.force_type || undefined),
            retry_for: retryFor,
          };
          const scheduled = scheduleRetryInQueue(session.queue, session.pointer, retryItem, {
            minGap: 2,
            targetGap: 4,
            spacerCandidates: spacerPool,
            recentWordIds: new Set(session.recentWordIds || []),
            spacerLayer: isNewMode ? 1 : 2,
            spacerLayers: isNewMode ? [1] : [2, 1],
          });
          if (scheduled.inserted) {
            session.retries.set(word.id, retries + 1);
            const neededTotal = session.answered + (session.queue.length - session.pointer);
            const maxSessionLimit = (session.meta?.session_limit || session.limit) + 6;
            if (neededTotal > session.limit) {
              session.limit = Math.min(maxSessionLimit, neededTotal);
            }
            logger?.debug('srs.requeue', {
              module: 'words', requestId, sessionId,
              data: {
                word_id: word.id, insert_at: scheduled.insertAt, gap: scheduled.gap,
                spacers_added: scheduled.spacersAdded, retry: retries + 1,
                practice: Boolean(entry.practice || hintUsed), hint_retest: Boolean(result.correct && hintUsed),
              },
            });
          } else {
            logger?.debug('srs.requeue.skipped', {
              module: 'words', requestId, sessionId,
              data: { word_id: word.id, reason: scheduled.reason },
            });
          }
        }
      }
    }

    if (applied.advancedStage) {
      logger?.info('stage.transition', {
        module: 'words', requestId, sessionId,
        data: {
          word_id: word.id, from: applied.before.stage, to: applied.state.stage,
          reason: applied.reason, question_type: entry.type,
        },
      });
    }
    const progress = recomputeUserProgress(db, {
      date: day, goal: Number(currentSettings().daily_new_limit) || 10,
    });
    logger?.info('progress.update', {
      module: 'words', requestId, sessionId,
      data: {
        new_words_today: progress.new_words_today,
        total_learned: progress.total_learned,
        mastered_total: progress.mastered_total,
        daily_goal: progress.daily_new_goal,
      },
    });

    const newlyUnlocked = ensureLessonUnlocks(requestId);
    const stateAfter = applied.state;
    const hAspire = Boolean(word.h_aspire || word.h_aspire_state === 'true');
    const feedbackAudioText = (() => {
      if (entry.type === 'match_pairs') return '';
      if ((entry.type === 'cloze' || entry.type === 'context_fill') && entry.key.item?.sentence) {
        return normalizeFrenchForSpeech(entry.key.item.sentence.replace('___', entry.key.expected_display || ''), { hAspire });
      }
      if ((entry.type === 'word_order' || entry.type === 'translate') && entry.key.expected_display) {
        return normalizeFrenchForSpeech(entry.key.expected_display, { hAspire });
      }
      if (entry.type === 'free_write' && llmMeta?.corrected) {
        return normalizeFrenchForSpeech(llmMeta.corrected, { hAspire });
      }
      // 所有非句子单词题（包含 gender_article_drill / form_transform / tile_spell / audio_dictation / mcq / dictation）
      // 一律严格复用该词条的唯一标准单词音频，绝不额外生成缓存。
      return canonicalWordSpeech(word).text;
    })();
    const response = {
      correct: result.correct,
      feedback_type: result.feedback_type,
      message: result.message,
      warning: result.warning || null,
      expected: result.expected,
      user_answer: isStructuredAnswer ? undefined : answerText,
      slot_results: result.slot_results,
      reveal_fr: entry.key.reveal_fr || undefined,
      feedback_audio: feedbackAudioText ? { text: feedbackAudioText, h_aspire: hAspire } : undefined,
      attempt_id: attemptId || undefined,
      can_adjust_effort: Boolean(applySrsNow && result.correct && !hintUsed && !entry.practice && attemptId),
      target_display: entry.type === 'free_write' ? word.lemma : undefined,
      note: result.note || word.note || '',
      llm: llmMeta,
      word: { id: word.id, lemma: word.lemma, sense_zh: word.sense_zh, pos_label: word.pos_label, lesson_id: word.lesson_id },
      srs: {
        applied: applySrsNow,
        plan_practice: Boolean(entry.practice),
        plan_layer: entry.plan_layer ?? null,
        stage_before: applied.before.stage,
        stage_after: stateAfter.stage,
        interval_index: stateAfter.interval_index,
        interval_label: intervalLabel(stateAfter.interval_index),
        due_at: stateAfter.due_at,
        due_label: nextDueLabel(stateAfter.due_at, now()),
        lapses: stateAfter.lapses,
        sentence_ready: Boolean(stateAfter.sentence_ready),
        productive: Boolean(stateAfter.productive),
        practice: practiceFlag(stateAfter),
        reason: applied.reason,
      },
      newly_unlocked: newlyUnlocked,
      progress: {
        ...sessionProgress(session),
        new_words_today: progress.new_words_today,
        total_learned: progress.total_learned,
        mastered_total: progress.mastered_total,
        daily_new_goal: progress.daily_new_goal,
      },
    };
    // x-v5 判分接口增量字段：名词接受集合 / 主有形容词语境。
    if (result.noun) {
      Object.assign(response, {
        accepted: result.noun.accepted,
        matched_variant: result.noun.matched_variant,
        accepted_variants: result.noun.accepted_variants,
        gender_correct: result.noun.gender_correct,
        number_correct: result.noun.number_correct,
        article_hint: nounArticleHint(word),
      });
    }
    if (result.possessive) {
      Object.assign(response, {
        expected_form: result.possessive.expected_form,
        context_provided: result.possessive.context_provided,
        accepted: result.possessive.accepted,
        possessive_context: result.possessive.prompt_context_zh,
      });
    }
    return response;
  }

  function lessonAllIntroduced(lesson, states) {
    // x-v6：归档课不阻塞后续课解锁。
    if (lesson.archived_at) return true;
    const words = content.lessonWords(lesson.id);
    return words.length > 0 && words.every((w) => states.get(w.id)?.introduced_at);
  }

  function ensureLessonUnlocks(requestId) {
    const settings = currentSettings();
    if (!settings.auto_unlock) return [];
    const unlockedNow = [];
    const lessons = db.prepare('SELECT * FROM lessons ORDER BY id').all()
      .filter((lesson) => ![CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, SUPPLEMENTARY_VERBS_LESSON].includes(Number(lesson.id)));
    const states = getAllStates(db);
    let guard = 0;
    while (guard < lessons.length) {
      guard += 1;
      let changed = false;
      for (let i = 0; i < lessons.length - 1; i += 1) {
        const next = lessons[i + 1];
        if (next.unlocked || next.archived_at) continue;
        const prior = lessons.filter((lesson) => lesson.id < next.id);
        if (!prior.length || !prior.every((lesson) => lesson.unlocked || lesson.archived_at)) continue;
        if (!prior.every((lesson) => lessonAllIntroduced(lesson, states))) continue;
        db.prepare("UPDATE lessons SET unlocked = 1, unlocked_at = ?, unlock_source = 'auto' WHERE id = ?")
          .run(new Date().toISOString(), next.id);
        next.unlocked = 1;
        unlockedNow.push({ id: next.id, title: next.title });
        changed = true;
        logger?.info('lesson.auto_unlock', {
          module: 'words', requestId,
          data: { from_lesson: prior[prior.length - 1].id, to_lesson: next.id, reason: 'all_new_words_introduced' },
        });
      }
      if (!changed) break;
    }
    return unlockedNow;
  }

  function unlockLesson(lessonId, { requestId }) {
    // 解锁规则收紧：唯一解锁方式是前一课所有生词学完（ensureLessonUnlocks 自动解锁）。
    // 手动级联解锁已停用；保留函数以兼容旧调用点，直接按自动规则重算。
    void lessonId; void requestId;
    ensureLessonUnlocks(requestId);
    return lessonsWithProgress();
  }

  /* ---------------------- x-v8 学习锁（不是编辑锁） ---------------------- */

  function lessonRowOf(lessonId) {
    const id = Number(lessonId);
    if (!Number.isInteger(id)) throw Object.assign(new Error('invalid_lesson'), { status: 400 });
    const row = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
    if (!row) throw Object.assign(new Error('lesson_not_found'), { status: 404 });
    return row;
  }

  /** 进行中的会话：内存里的单词会话 + SQL 里未完成的变位会话。 */
  function activeSessionsForLesson(lessonId) {
    const id = Number(lessonId);
    let wordSessions = 0;
    for (const session of sessions.values()) {
      if (session.section !== 'words' || session.finished) continue;
      if (session.queue.slice(session.pointer).some((item) => Number(item.lesson_id) === id)) wordSessions += 1;
    }
    let verbSessions = 0;
    try {
      for (const row of db.prepare('SELECT questions_json FROM conjugation_sessions WHERE completed_at IS NULL').all()) {
        let questions = [];
        try { questions = JSON.parse(row.questions_json || '[]'); } catch { questions = []; }
        if (questions.some((question) => Number(question.lesson) === id)) verbSessions += 1;
      }
    } catch { /* 会话表不可用时只统计单词会话 */ }
    return { word_sessions: wordSessions, verb_sessions: verbSessions, total: wordSessions + verbSessions };
  }

  function lockLessonLearning(lessonId, { reason = '', actor = null, requestId } = {}) {
    const row = lessonRowOf(lessonId);
    if (row.archived_at) throw Object.assign(new Error('lesson_archived'), { status: 400 });
    const at = now().toISOString();
    db.prepare(`
      UPDATE lessons SET
        learning_locked_at = COALESCE(learning_locked_at, ?),
        learning_lock_reason = ?,
        learning_locked_by = ?,
        learning_lock_updated_at = ?,
        learning_lock_updated_by = ?
      WHERE id = ?
    `).run(at, String(reason || '').slice(0, 300) || null, actor, at, actor, row.id);
    const updated = lessonRowOf(row.id);
    logger?.info('lesson.learning.lock', {
      module: 'admin', requestId,
      message: '课次学习入口上锁（不删除数据、不禁止编辑）',
      data: {
        lesson_id: row.id, title: row.title, reason: updated.learning_lock_reason || null,
        actor, locked_at: updated.learning_locked_at,
      },
    });
    return {
      ok: true,
      lesson_id: row.id,
      learning_locked: true,
      learning_locked_at: updated.learning_locked_at,
      learning_lock_reason: updated.learning_lock_reason,
      learning_locked_by: updated.learning_locked_by,
      active_sessions: activeSessionsForLesson(row.id),
      warning: '上锁后该课暂停新词、复习和变位排题；今日复习会减少。已学知识仍可用于活动阅读/介词填空。',
    };
  }

  function unlockLessonLearning(lessonId, { actor = null, requestId } = {}) {
    const row = lessonRowOf(lessonId);
    if (!row.learning_locked_at) {
      return {
        ok: true, already_unlocked: true, lesson_id: row.id, learning_locked: false,
        active_sessions: activeSessionsForLesson(row.id),
      };
    }
    const at = now().toISOString();
    db.prepare(`
      UPDATE lessons SET
        learning_locked_at = NULL,
        learning_lock_reason = NULL,
        learning_locked_by = NULL,
        learning_lock_updated_at = ?,
        learning_lock_updated_by = ?
      WHERE id = ?
    `).run(at, actor, row.id);
    logger?.info('lesson.learning.unlock', {
      module: 'admin', requestId,
      message: '课次学习入口解锁（SRS/阶段/答题记录保留，逾期词按逾期处理）',
      data: { lesson_id: row.id, title: row.title, actor, unlocked_at: at },
    });
    return {
      ok: true, already_unlocked: false, lesson_id: row.id, learning_locked: false,
      learning_lock_updated_at: at, learning_lock_updated_by: actor,
      active_sessions: activeSessionsForLesson(row.id),
    };
  }

  /** x-v7 变位库准入：canonical + 对应词条 sentence_ready；supplementary 标记已学习后进入。 */
  function verbPool() {
    const states = getAllStates(db);
    const archivedLessons = new Set(
      db.prepare('SELECT id FROM lessons WHERE archived_at IS NOT NULL').all().map((row) => row.id),
    );
    // x-v8：学习锁课次的动词不进入新的变位会话；已创建会话仍可完成。
    const learningLockedLessons = new Set(
      db.prepare('SELECT id FROM lessons WHERE learning_locked_at IS NOT NULL').all().map((row) => row.id),
    );
    const pool = {
      total: content.verbs.length,
      eligible: 0,
      excluded_supplementary: 0,
      excluded_not_ready: 0,
      excluded_no_word: 0,
      excluded_archived: 0,
      excluded_learning_locked: 0,
      verbs: [],
    };
    for (const verb of content.verbs) {
      const supplementary = verb.source === 'supplementary' || Boolean(verb.supplementary);
      if (archivedLessons.has(Number(verb.lesson))) {
        pool.excluded_archived += 1;
        continue;
      }
      if (learningLockedLessons.has(Number(verb.lesson))) {
        pool.excluded_learning_locked += 1;
        continue;
      }
      const word = content.wordByLemma.get(normalizeKey(verb.lemma))
        || db.prepare('SELECT * FROM word_senses WHERE lemma = ? AND deleted_at IS NULL LIMIT 1').get(verb.lemma);
      if (!word) {
        pool.excluded_no_word += 1;
        continue;
      }
      const state = states.get(word.id);
      const ready = supplementary
        ? Boolean(state?.introduced_at || state?.known)
        : Boolean(state?.sentence_ready);
      if (!ready) {
        pool.excluded_not_ready += 1;
        continue;
      }
      pool.eligible += 1;
      pool.verbs.push({ id: verb.id, lemma: verb.lemma, lesson: verb.lesson, supplementary });
    }
    // x-v7：管理员新增的补充动词只存在 SQL；加入可用于变位会话的池。
    const knownIds = new Set(content.verbs.map((verb) => verb.id));
    const extra = db.prepare('SELECT * FROM verbs ORDER BY lesson, lemma').all()
      .filter((verb) => !knownIds.has(verb.id));
    for (const verb of extra) {
      pool.total += 1;
      if (archivedLessons.has(Number(verb.lesson))) {
        pool.excluded_archived += 1;
        continue;
      }
      if (learningLockedLessons.has(Number(verb.lesson))) {
        pool.excluded_learning_locked += 1;
        continue;
      }
      const word = content.wordByLemma.get(normalizeKey(verb.lemma))
        || db.prepare('SELECT * FROM word_senses WHERE lemma = ? AND deleted_at IS NULL LIMIT 1').get(verb.lemma);
      if (!word) { pool.excluded_no_word += 1; continue; }
      const state = states.get(word.id);
      const supplementary = verb.source === 'supplementary' || Boolean(verb.supplementary);
      const ready = supplementary
        ? Boolean(state?.introduced_at || state?.known)
        : Boolean(state?.sentence_ready);
      if (!ready) { pool.excluded_not_ready += 1; continue; }
      const forms = db.prepare("SELECT COUNT(*) AS n FROM verb_forms WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'").get(verb.id)?.n || 0;
      if (Number(forms) < 6) { pool.excluded_not_ready += 1; continue; }
      pool.eligible += 1;
      pool.verbs.push({ id: verb.id, lemma: verb.lemma, lesson: verb.lesson, supplementary: true });
    }
    return pool;
  }

  function bootstrap() {
    ensureLessonUnlocks(null);
    const settings = currentSettings();
    const lessons = lessonsWithProgress();
    const states = getAllStates(db);
    const nowDate = now();
    const day = today(nowDate);
    let dueCount = 0;
    let introduced = 0;
    let known = 0;
    let sentenceReady = 0;
    let productive = 0;
    let lapsed = 0;
    const visibleLessons = lessons.filter((lesson) => !lesson.archived);
    const allLessonsLocked = visibleLessons.length > 0 && visibleLessons.every((lesson) => lesson.learning_locked);
    const lockedLessons = visibleLessons
      .filter((lesson) => lesson.learning_locked)
      .map((lesson) => ({
        id: lesson.id, title: lesson.title, reason: lesson.learning_lock_reason || '',
        locked_at: lesson.learning_locked_at, locked_by: lesson.learning_locked_by || null,
      }));
    // x-v8：学习锁的课不进入新词/复习/变位/L3 排题，但仍计入累计已学与活动已知词汇。
    const unlocked = new Set(
      lessons.filter((l) => l.unlocked && !l.learning_locked).map((l) => l.id),
    );
    const textbookNewCandidates = lessons
      .filter((lesson) => lesson.unlocked && !lesson.learning_locked && lesson.id >= 5
        && ![CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, SUPPLEMENTARY_VERBS_LESSON].includes(Number(lesson.id)))
      .flatMap((lesson) => content.lessonWords(lesson.id).filter((w) => (
        !isBlockedSupplementaryWord(w) && !states.get(w.id)?.introduced_at
      )));
    const suppNounLesson = lessons.find((lesson) => (
      Number(lesson.id) === SUPPLEMENTARY_NOUNS_LESSON && lesson.unlocked && !lesson.learning_locked
    ));
    const suppNounNewCandidates = suppNounLesson
      ? content.lessonWords(SUPPLEMENTARY_NOUNS_LESSON).filter((w) => !states.get(w.id)?.introduced_at)
      : [];
    const suppNounsPaused = textbookNewCandidates.length > 0 && suppNounNewCandidates.length > 0;
    for (const word of content.words) {
      if (isBlockedSupplementaryWord(word)) continue;
      const state = states.get(word.id);
      if (!state?.introduced_at) continue;
      // 累计已学/已掌握包含上锁课（学习锁只暂停排题，不抹掉学习历史）。
      introduced += 1;
      if (state.known) known += 1;
      if (state.sentence_ready) sentenceReady += 1;
      if (state.productive) productive += 1;
      if (state.lapses >= 4) lapsed += 1;
      // 到期数只统计当前可排题的课次（有教材新词时第 98 课暂停，不计入到期）。
      if (!unlocked.has(word.lesson_id)) continue;
      if (suppNounsPaused && isSupplementaryNounWord(word)) continue;
      const presetKnown = word.lesson_id <= 4 && Boolean(state.known);
      const reviewable = state.srs_enabled || (presetKnown && settings.review_known_lessons);
      const inReviewScope = word.lesson_id > 4 || settings.review_known_lessons;
      if (inReviewScope && reviewable) {
        if (state.due_at) {
          if (new Date(state.due_at).getTime() <= nowDate.getTime()) dueCount += 1;
        } else if (presetKnown) {
          dueCount += 1;
        }
      }
    }
    const newCandidates = textbookNewCandidates.length > 0 ? textbookNewCandidates : suppNounNewCandidates;
    const newLessons = [...new Set(newCandidates.map((w) => w.lesson_id))].sort((a, b) => a - b);
    const newToday = countIntroducedToday(db, day);
    const goal = Number(settings.daily_new_limit) || 10;
    const progress = recomputeUserProgress(db, { date: day, goal });
    // L3 内容缺口：sentence_ready 但没有任何 L3 内容的词（LLM 关闭时才算缺口）。
    const l3 = { ready: 0, with_content: 0, gap: 0 };
    const llmOn = llmAvailable();
    for (const word of content.words) {
      if (isBlockedSupplementaryWord(word)) continue;
      if (!unlocked.has(word.lesson_id)) continue;
      const state = states.get(word.id);
      if (!state?.introduced_at || !state.sentence_ready) continue;
      l3.ready += 1;
      const bank = content.bankByWord.get(word.id);
      const hasBankL3 = Boolean(bank && (bank.context_fill.length || bank.translate.length));
      if (hasBankL3 || llmOn) l3.with_content += 1;
    }
    l3.gap = Math.max(0, l3.ready - l3.with_content);
    // M3-A：计算主课程（L1-L9）与第 98 课补充名词独立专区摘要
    const isWordDue = (word, state) => {
      if (!state?.introduced_at || !unlocked.has(word.lesson_id)) return false;
      const presetKnown = word.lesson_id <= 4 && Boolean(state.known);
      const reviewable = state.srs_enabled || (presetKnown && settings.review_known_lessons);
      const inReviewScope = word.lesson_id > 4 || settings.review_known_lessons;
      if (!inReviewScope || !reviewable) return false;
      if (state.due_at) return new Date(state.due_at).getTime() <= nowDate.getTime();
      return presetKnown;
    };
    const courseTotals = { total: 0, introduced: 0, due: 0, new_available: textbookNewCandidates.length, mastered: 0 };
    const l98CatMap = new Map();
    const l98Summary = { total: 0, introduced: 0, due: 0, new_available: suppNounNewCandidates.length, mastered: 0, unlocked: Boolean(suppNounLesson), categories: [] };
    for (const word of content.words) {
      if (isBlockedSupplementaryWord(word)) continue;
      const st = states.get(word.id);
      const dueFlag = isWordDue(word, st);
      if (Number(word.lesson_id) === SUPPLEMENTARY_NOUNS_LESSON) {
        l98Summary.total += 1;
        if (st?.introduced_at) l98Summary.introduced += 1;
        if (st?.sentence_ready) l98Summary.mastered += 1;
        if (dueFlag) l98Summary.due += 1;
        const catName = String(word.note || '').trim() || '其他';
        if (!l98CatMap.has(catName)) l98CatMap.set(catName, { name: catName, total: 0, introduced: 0, due: 0, unlearned: 0 });
        const cEntry = l98CatMap.get(catName);
        cEntry.total += 1;
        if (st?.introduced_at) cEntry.introduced += 1;
        else cEntry.unlearned += 1;
        if (dueFlag) cEntry.due += 1;
      } else {
        courseTotals.total += 1;
        if (st?.introduced_at) courseTotals.introduced += 1;
        if (st?.sentence_ready) courseTotals.mastered += 1;
        if (dueFlag) courseTotals.due += 1;
      }
    }
    l98Summary.categories = [...l98CatMap.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const triageLessons = lessons
      .filter((l) => l.unlocked && !l.learning_locked && l.id >= 5
        && ![CLOTHING_DRILL_LESSON, SUPPLEMENTARY_NOUNS_LESSON, SUPPLEMENTARY_VERBS_LESSON].includes(Number(l.id)))
      .map((l) => ({
        id: l.id,
        title: l.title,
        theme: l.theme,
        total: l.word_count,
        unlearned: Math.max(0, l.word_count - l.introduced),
      }))
      .filter((l) => l.unlearned > 0);

    return {
      today: day,
      timezone: timeZone,
      settings,
      lessons,
      course_totals: courseTotals,
      l98_summary: l98Summary,
      triage_lessons: triageLessons,
      learning_locked_lessons: lockedLessons,
      all_lessons_locked: allLessonsLocked,
      totals: {
        words: content.words.filter((word) => !isBlockedSupplementaryWord(word)).length,
        introduced,
        total_learned: introduced,
        known,
        sentence_ready: sentenceReady,
        mastered_total: sentenceReady,
        productive,
        due: dueCount,
        new_available: newCandidates.length,
        practice: lapsed,
        archived_lessons: lessons.filter((lesson) => lesson.archived).length,
        learning_locked: lockedLessons.length,
      },
      progress: {
        new_words_today: newToday,
        new_words_completed_today: progress.new_words_completed_today,
        total_learned: introduced,
        mastered_total: sentenceReady,
        daily_new_goal: goal,
        goal_met: newToday >= goal,
      },
      daily: {
        new_limit: goal,
        new_goal: goal,
        new_used: newToday,
        review_limit: settings.daily_review_limit,
        review_used: countReviewsToday(db, day),
      },
      current_lesson: newLessons[0] || null,
      new_lessons: newLessons,
      supplementary_nouns_paused: suppNounsPaused,
      session_plan: planQuotas(settings),
      l3,
      verb_pool: verbPool(),
      verb_srs: conjugation.verbDueSummary({ now: nowDate }),
      sprint: sprint.dailySprintSummary(),
      llm: llmInfo(),
      tts: tts ? tts.status() : { available: false },
      activities: listActivities(),
      debug: {
        server_enabled: logger?.isDebug() || false,
        verbose: logger?.isVerbose() || false,
        client_url_hint: '?debug=1',
      },
      content: {
        words_total: content.words.length,
        cloze_items: content.bank.cloze.length,
        word_order_items: content.bank.word_order.length,
        context_fill_items: content.bank.context_fill.length,
        translate_items: content.bank.translate.length,
        preposition_seed_items: content.prepositionSeed.items?.length || 0,
        l3_ready_words: l3.ready,
        l3_gap: l3.gap,
      },
    };
  }

  function progressReport() {
    const lessons = lessonsWithProgress();
    const states = getAllStates(db);
    const stageCounts = { 0: 0, 1: 0, 2: 0 };
    let known = 0;
    let sentenceReady = 0;
    let productive = 0;
    let practice = 0;
    for (const word of content.words) {
      const state = states.get(word.id);
      if (!state?.introduced_at) continue;
      if (state.known) known += 1;
      stageCounts[state.stage] = (stageCounts[state.stage] || 0) + 1;
      if (state.sentence_ready) sentenceReady += 1;
      if (state.productive) productive += 1;
      if (state.lapses >= 4) practice += 1;
    }
    const recent = db.prepare(`
      SELECT re.word_id, re.correct, re.question_type, re.stage_after, re.local_date, w.lemma
      FROM review_events re LEFT JOIN word_senses w ON w.id = re.word_id
      ORDER BY re.id DESC LIMIT 12
    `).all();
    const diag = computeErrorDiagnostics({
      db, content, lessons, states, nowDate: now(), timeZone, windowDays: 14,
    });
    return {
      lessons,
      stages: stageCounts,
      known,
      sentence_ready: sentenceReady,
      productive,
      practice,
      progress: recomputeUserProgress(db, {
        date: today(), goal: Number(currentSettings().daily_new_limit) || 10,
      }),
      recent,
      diagnostics: {
        window_days: diag.window_days,
        cutoff_date: diag.cutoff_date,
        total_errors: diag.total_errors,
        categories: diag.categories,
        stubborn_words: diag.stubborn_words,
        can_start_weakness: diag.can_start_weakness,
      },
      activity: {
        items: db.prepare('SELECT COUNT(*) AS n FROM activity_items').get().n,
        attempts: db.prepare('SELECT COUNT(*) AS n FROM activity_attempts').get().n,
        correct: db.prepare('SELECT COUNT(*) AS n FROM activity_attempts WHERE correct = 1').get().n,
      },
    };
  }

  function updateSettings(patch, { requestId } = {}) {
    const current = currentSettings();
    const next = { ...current };
    const numeric = [
      ['daily_new_limit', 1, 100],
      ['daily_review_limit', 1, 300],
      ['session_limit', 1, 100],
      ['daily_sprint_goal', 1, 20],
    ];
    for (const [key, min, max] of numeric) {
      if (patch[key] === undefined) continue;
      const value = Number(patch[key]);
      if (!Number.isFinite(value)) throw new Error(`invalid_${key}`);
      next[key] = Math.max(min, Math.min(max, Math.round(value)));
    }
    if (patch.auto_unlock !== undefined) next.auto_unlock = Boolean(patch.auto_unlock);
    if (patch.review_known_lessons !== undefined) next.review_known_lessons = Boolean(patch.review_known_lessons);
    if (patch.show_answer_hint !== undefined) next.show_answer_hint = Boolean(patch.show_answer_hint);
    if (patch.debug_enabled !== undefined) next.debug_enabled = Boolean(patch.debug_enabled);
    if (patch.audio_autoplay !== undefined) next.audio_autoplay = Boolean(patch.audio_autoplay);
    if (patch.accent_shortcuts !== undefined) next.accent_shortcuts = Boolean(patch.accent_shortcuts);
    if (patch.keyboard_shortcuts !== undefined) {
      next.keyboard_shortcuts = Boolean(patch.keyboard_shortcuts);
      next.accent_shortcuts = next.keyboard_shortcuts;
    }
    if (patch.type_to_confirm !== undefined) next.type_to_confirm = Boolean(patch.type_to_confirm);
    if (patch.discover_first_encounter !== undefined) next.discover_first_encounter = Boolean(patch.discover_first_encounter);
    if (patch.srs_engine !== undefined) {
      if (!['fsrs', 'legacy'].includes(patch.srs_engine)) throw new Error('invalid_srs_engine');
      next.srs_engine = patch.srs_engine;
    }
    if (patch.fsrs_retention !== undefined) {
      const r = Number(patch.fsrs_retention);
      if (!Number.isFinite(r) || r < 0.75 || r > 0.97) throw new Error('invalid_fsrs_retention');
      next.fsrs_retention = Math.round(r * 100) / 100;
    }
    if (patch.tts_voice !== undefined) {
      if (!['denise', 'henri', 'eloise'].includes(patch.tts_voice)) throw new Error('invalid_tts_voice');
      next.tts_voice = patch.tts_voice;
    }
    if (patch.tts_rate !== undefined) {
      const rate = Number(patch.tts_rate);
      if (![0.65, 0.8, 1, 1.15].includes(rate)) throw new Error('invalid_tts_rate');
      next.tts_rate = rate;
    }
    if (patch.llm_mode !== undefined) {
      if (!['auto', 'disabled'].includes(patch.llm_mode)) throw new Error('invalid_llm_mode');
      next.llm_mode = patch.llm_mode;
      // 重新启用 LLM 时解除“未配置/无权限”造成的生成阻断。
      if (patch.llm_mode === 'auto') resetAllActivityBlocks();
    }
    if (patch.llm_provider !== undefined) {
      if (!['auto', 'gemini', 'deepseek'].includes(patch.llm_provider)) throw new Error('invalid_llm_provider');
      next.llm_provider = patch.llm_provider;
      resetAllActivityBlocks();
    }
    if (patch.current_lesson !== undefined) {
      next.current_lesson = patch.current_lesson === null ? null : Number(patch.current_lesson);
    }
    for (const key of Object.keys(current)) {
      if (next[key] !== current[key]) setSetting(db, key, next[key]);
    }
    logger?.info('settings.update', {
      module: 'settings', requestId,
      data: { changed: Object.keys(patch), llm_mode: next.llm_mode, debug_enabled: next.debug_enabled },
    });
    return currentSettings();
  }

  // ---------- 动词变位 ----------
  // x-v3：已学习/未学习动词表与持久化练习会话。
  function conjugationVerbs(options = {}) {
    return conjugation.listVerbs(options);
  }

  function createConjugationSession(payload, { requestId } = {}) {
    return conjugation.createSession(payload, { requestId });
  }

  function getConjugationSession(sessionId, { requestId } = {}) {
    return conjugation.getSession(sessionId, { requestId });
  }

  function answerConjugationSession(sessionId, payload, { requestId } = {}) {
    return conjugation.answerSession(sessionId, payload, { requestId });
  }

  const { startVerbs, nextVerb, answerVerb } = createLegacyVerbService({
    db, content, logger, sessions, pending, verbPool, now, today,
  });

  // ---------- 活动 ----------
  async function activityNext({ activityId = 'prepositions', requestId, sessionId }) {
    const data = knownData();
    return getActivities(activityId).next({ knownIds: data.knownIds, requestId, sessionId });
  }

  async function activityPool({ activityId = 'prepositions', requestId }) {
    const data = knownData();
    return getActivities(activityId).pool({ knownIds: data.knownIds, requestId });
  }

  function activityConfig(activityId = 'prepositions') {
    return getActivities(activityId).getConfig();
  }

  /** x-v9：活动缓冲数量/低水位/生成状态。 */
  function activityBuffer(activityId = 'prepositions') {
    const id = normalizeActivityId(activityId);
    const data = knownData();
    return getActivities(id).buffer(id === 'prepositions' ? data.lexicon : null);
  }

  /** x-v9：手动触发一个后台补题批次（最多一个在飞批次）。 */
  function activityPrefetch({ activityId = 'prepositions', requestId } = {}) {
    const data = knownData();
    return getActivities(activityId).prefetch({ knownIds: data.knownIds, requestId });
  }

  /** x-v8：活动复杂度/覆盖/拒绝统计。 */
  function activityQuality(activityId = 'prepositions') {
    return getActivities(activityId).quality();
  }

  function saveActivityConfig(payload, { activityId = 'prepositions', requestId, actor, applyMode }) {
    return getActivities(activityId).saveConfig({
      prepositions: payload.prepositions,
      answers: payload.answers,
      weights: payload.weights,
      requestId, actor, applyMode,
    });
  }

  function rebuildActivityBuffer({ activityId = 'prepositions', requestId }) {
    return getActivities(activityId).rebuildBuffer({ requestId });
  }

  async function activityAnswer({ activityId = 'prepositions', item_id: itemId, answer, requestId, sessionId }) {
    const data = knownData();
    return getActivities(activityId).answer({
      itemId, answer, knownIds: data.knownIds, requestId, sessionId,
    });
  }

  function exportData() {
    return exportAll(db);
  }

  function importData(payload, { requestId }) {
    importAll(db, payload);
    // x-v5：旧备份没有主有语境字段时，导入后进入待审核，不生成歧义默写题。
    db.prepare(`
      UPDATE word_senses SET review_status = 'needs_review'
      WHERE pos_raw LIKE 'adj.poss.%' AND (
        possessive_person IS NULL OR possessor_number IS NULL OR possessed_number IS NULL
        OR (possessor_number = 'sg' AND possessed_number = 'sg' AND possessed_gender IS NULL)
        OR (possessor_number = 'sg' AND possessed_number = 'sg' AND possessed_gender = 'f'
            AND starts_with_vowel_or_mute_h IS NULL)
      )
    `).run();
    hydrateContentFromDb(content, db);
    sessions.clear();
    pending.clear();
    logger?.info('data.import', { module: 'settings', requestId, data: { tables: Object.keys(payload.tables || {}) } });
    return bootstrap();
  }

  function resetData({ requestId }) {
    resetProgress(db);
    initializeXV1(db, content, { force: true });
    sessions.clear();
    pending.clear();
    logger?.warn('data.reset', { module: 'settings', requestId, data: { baseline: 'x-v1' } });
    return bootstrap();
  }

  function clientLog(payload, { requestId }) {
    logger?.info(payload.event || 'frontend.log', {
      module: 'frontend',
      requestId: payload.request_id || requestId,
      sessionId: payload.session_id,
      route: payload.route,
      message: payload.message || '',
      data: payload.data || {},
    });
    return { ok: true };
  }

  function cleanupSessions(maxAgeMs = 2 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [id, session] of sessions) {
      if (new Date(session.startedAt).getTime() < cutoff) {
        sessions.delete(id);
        for (const [qid, entry] of pending) if (entry.sessionId === id) pending.delete(qid);
      }
    }
    for (const [qid, entry] of pending) {
      if (entry.createdAt < cutoff) pending.delete(qid);
    }
  }

  function verbDueSummary() {
    return conjugation.verbDueSummary();
  }

  function getActiveSprint() {
    return sprint.getActiveSprint();
  }

  function startSprint(payload = {}) {
    return sprint.startSprint(payload);
  }

  function nextSprintItem(sprintId) {
    return sprint.nextSprintItem(sprintId);
  }

  function answerSprintItem(payload = {}) {
    return sprint.answerSprintItem(payload);
  }

  function abandonSprint(sprintId) {
    return sprint.abandonSprint(sprintId);
  }

  return {
    bootstrap,
    progressReport,
    startWords,
    nextWord,
    answerWord,
    revealWord,
    zhHintWord,
    recordEffort,
    startVerbs,
    nextVerb,
    answerVerb,
    conjugationVerbs,
    verbDueSummary,
    createConjugationSession,
    getConjugationSession,
    answerConjugationSession,
    getActiveSprint,
    startSprint,
    nextSprintItem,
    answerSprintItem,
    abandonSprint,
    listActivities,
    activityNext,
    activityPool,
    activityAnswer,
    activityConfig,
    activityQuality,
    activityBuffer,
    activityPrefetch,
    saveActivityConfig,
    rebuildActivityBuffer,
    updateSettings,
    unlockLesson,
    ensureLessonUnlocks,
    lockLessonLearning,
    unlockLessonLearning,
    activeSessionsForLesson,
    lessonsWithProgress,
    exportData,
    importData,
    resetData,
    clientLog,
    cleanupSessions,
    getActivities,
    llmInfo,
    llmStatus,
    saveApiKey,
    deleteApiKey,
    testApiKey,
    verbPool,
    sessions,
    pending,
  };
}
