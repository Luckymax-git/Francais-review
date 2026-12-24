/** 单词卡栏目：新词呈现、L1/L2/L3 题型、判分反馈、SRS 信息。 */
import { get, post } from '../api.js';
import {
  el, icon, pageHead, emptyState, errorBox, toast, setBusy, stageLabel,
  questionTypeLabel, layerBadge, pct, skeletonPage,
} from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import {
  renderAudioBar, prefetchAudio, stopActiveAudio, clearPrimaryAudio,
  playFrench, getVoice, getSavedRate,
} from '../audio.js';
import { renderDiffView, createTypeToConfirm } from '../diff.js';

const SHORT_INPUT_TYPES = new Set(['dictation', 'audio_dictation', 'form_transform', 'context_fill', 'tile_spell']);

const FRENCH_ATTRS = {
  lang: 'fr',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  autocomplete: 'off',
};

function isChoiceQuestion(q) {
  return q?.type === 'mcq_zh_fr'
    || q?.type === 'mcq_fr_zh'
    || q?.type === 'audio_mcq'
    || q?.type === 'context_discover'
    || q?.type === 'triage_mcq'
    || q?.type === 'cloze'
    || q?.type === 'gender_article_drill';
}

function normalizeForCompare(value) {
  return String(value || '').trim().toLowerCase().replace(/[.!?]+$/, '');
}

export class WordsView {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = ctx.cache.words ||= {};
    this.container = null;
    this.busy = false;
    this.keyHandler = null;
    this.visibilityHandler = null;
    this.blurHandler = null;
    this.focusHandler = null;
    this.timer = { accumMs: 0, segStart: null, interrupted: false };
  }

  startActiveTimer() {
    const visible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
    this.timer = {
      accumMs: 0,
      segStart: visible ? Date.now() : null,
      interrupted: !visible,
    };
  }

  pauseActiveTimer() {
    if (this.timer.segStart !== null) {
      this.timer.accumMs += Math.max(0, Date.now() - this.timer.segStart);
      this.timer.segStart = null;
    }
    if (this.cache.question && !this.cache.feedback) {
      this.timer.interrupted = true;
    }
  }

  resumeActiveTimer() {
    if (this.timer.segStart === null && this.cache.question && !this.cache.feedback
      && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      this.timer.segStart = Date.now();
    }
  }

  collectTiming() {
    const responseMs = this.cache.questionShownAt ? Math.max(0, Date.now() - this.cache.questionShownAt) : null;
    const running = this.timer.segStart !== null ? Math.max(0, Date.now() - this.timer.segStart) : 0;
    const activeMs = Math.round(this.timer.accumMs + running);
    return {
      response_ms: responseMs,
      active_ms: activeMs,
      was_interrupted: Boolean(this.timer.interrupted),
      is_touch: Boolean(window.matchMedia?.('(pointer: coarse)').matches),
    };
  }

  async mount(container) {
    this.container = container;
    this.keyHandler = (event) => this.onKeydown(event);
    this.visibilityHandler = () => {
      if (document.visibilityState === 'hidden') this.pauseActiveTimer();
      else this.resumeActiveTimer();
    };
    this.blurHandler = () => this.pauseActiveTimer();
    this.focusHandler = () => this.resumeActiveTimer();
    document.addEventListener('keydown', this.keyHandler);
    document.addEventListener('visibilitychange', this.visibilityHandler);
    window.addEventListener('blur', this.blurHandler);
    window.addEventListener('focus', this.focusHandler);
    const pendingStart = this.ctx.cache.pendingStart;
    if (pendingStart) {
      this.ctx.cache.pendingStart = null;
      this.clearSession();
      this.renderLoadingQuestion();
      await this.startSession(pendingStart.mode || 'weakness', {
        words: pendingStart.words || 10,
        focusCategory: pendingStart.focusCategory || null,
      });
      return;
    }
    if (this.cache.sessionId && !this.cache.done && this.cache.question) {
      this.render();
    } else if (this.cache.sessionId && !this.cache.done) {
      this.container.replaceChildren(skeletonPage());
      await this.fetchNext();
    } else {
      this.renderDashboard();
      this.refreshCourseDrill();
    }
  }

  async refreshCourseDrill() {
    if (this.cache.courseDrillLoading) return;
    this.cache.courseDrillLoading = true;
    try {
      const { data } = await get('/api/drill/catalog?lesson_id=course');
      this.cache.courseDrill = data;
      if (this.container?.isConnected && !this.cache.sessionId && !this.cache.question) {
        this.renderDashboard();
      }
    } catch {
      /* ignore background refresh failure */
    } finally {
      this.cache.courseDrillLoading = false;
    }
  }

  unmount() {
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    if (this.visibilityHandler) document.removeEventListener('visibilitychange', this.visibilityHandler);
    if (this.blurHandler) window.removeEventListener('blur', this.blurHandler);
    if (this.focusHandler) window.removeEventListener('focus', this.focusHandler);
    this.pauseActiveTimer();
    stopActiveAudio();
    clearPrimaryAudio();
  }

  setCache(patch) {
    Object.assign(this.cache, patch);
  }

  clearSession() {
    this.ctx.cache.words = {};
    this.cache = this.ctx.cache.words;
  }

  /* ------------------------------ 仪表盘 ------------------------------ */
  renderDashboard() {
    const { bootstrap } = this.ctx.state;
    const totals = bootstrap.totals;
    const courseTotals = bootstrap.course_totals || {
      total: totals.words,
      introduced: totals.introduced,
      mastered: totals.sentence_ready,
      due: totals.due,
      new_available: totals.new_available,
    };
    const courseDrill = this.cache.courseDrill || null;
    if (!courseDrill && !this.cache.courseDrillLoading) {
      this.refreshCourseDrill();
    }
    const triageLessons = bootstrap.triage_lessons || [];
    const daily = bootstrap.daily;
    const progress = bootstrap.progress || {};
    const newLessons = (bootstrap.new_lessons || [])
      .map((id) => bootstrap.lessons.find((lesson) => lesson.id === id && lesson.id !== 98))
      .filter(Boolean);
    const goal = Number(progress.daily_new_goal || daily.new_goal || daily.new_limit) || 10;
    const todayNew = Number(progress.new_words_today ?? daily.new_used) || 0;
    const totalLearned = Number(courseTotals.introduced) || 0;
    const allLocked = Boolean(bootstrap.all_lessons_locked);

    const lockedLessons = bootstrap.learning_locked_lessons || [];
    const rawMainLessons = [
      ...newLessons.map((l) => ({ ...l, locked: false, reason: '' })),
      ...lockedLessons
        .filter((l) => Number(l.id) < 90)
        .map((l) => ({ ...l, locked: true, progress: l.progress ?? 0, introduced: l.introduced ?? 0, word_count: l.word_count ?? 0 })),
    ].sort((a, b) => Number(a.id) - Number(b.id));

    const drillByLessonId = new Map((courseDrill?.lessons || []).map((l) => [Number(l.id), l]));
    const mainLessonRows = (courseDrill?.lessons?.length
      ? courseDrill.lessons
      : rawMainLessons.map((l) => ({
        id: Number(l.id),
        title: l.title || `第 ${l.id} 课`,
        theme: l.theme || '',
        total: Number(l.word_count) || 0,
        cleared_total: 0,
        uncleared_total: Number(l.word_count) || 0,
      }))
    ).map((dl) => {
      const bMeta = rawMainLessons.find((r) => Number(r.id) === Number(dl.id)) || {};
      const cleared = Number(dl.cleared_total) || 0;
      const total = Number(dl.total) || Number(bMeta.word_count) || 0;
      const uncleared = Math.max(0, total - cleared);
      const pctVal = total > 0 ? Math.min(100, Math.round((cleared / total) * 100)) : 0;
      return {
        id: Number(dl.id),
        title: dl.title || bMeta.title || `第 ${dl.id} 课`,
        theme: dl.theme || bMeta.theme || '',
        total,
        cleared,
        uncleared,
        pctVal,
        locked: Boolean(bMeta.locked),
      };
    });

    const courseDrillTotal = courseDrill
      ? Number(courseDrill.total) || 0
      : mainLessonRows.reduce((acc, r) => acc + r.total, 0);
    const courseDrillCleared = courseDrill
      ? Number(courseDrill.cleared_total) || 0
      : mainLessonRows.reduce((acc, r) => acc + r.cleared, 0);
    const courseDrillPct = courseDrillTotal > 0 ? Math.min(100, Math.round((courseDrillCleared / courseDrillTotal) * 100)) : 0;

    const l98Summary = courseDrill?.l98_summary || { total: 426, cleared_total: 0, category_count: 31 };
    const l98Total = Number(l98Summary.total) || 426;
    const l98Cleared = Number(l98Summary.cleared_total) || 0;
    const l98Cats = Number(l98Summary.category_count) || 31;

    const openDrillLesson = (lessonId, { autoStart = false, count = null, onlyUncleared = true, focusPicker = false } = {}) => {
      this.ctx.cache.pendingDrill = {
        lessonId: Number(lessonId) || 98,
        autoStart: Boolean(autoStart),
        count: count ? Number(count) : undefined,
        onlyUncleared: Boolean(onlyUncleared),
        focusPicker: Boolean(focusPicker),
      };
      this.ctx.cache.activities = { ...(this.ctx.cache.activities || {}), activeId: 'drill' };
      this.ctx.navigate('activities');
    };

    if (!mainLessonRows.some((r) => r.id === Number(this.cache.drillLessonId))) {
      const firstUncleared = mainLessonRows.find((r) => r.uncleared > 0) || mainLessonRows[mainLessonRows.length - 1] || mainLessonRows[0];
      this.cache.drillLessonId = firstUncleared ? firstUncleared.id : 1;
    }
    if (!this.cache.drillCount) this.cache.drillCount = 12;
    if (this.cache.drillOnlyUncleared === undefined) this.cache.drillOnlyUncleared = true;

    const selectedMain = mainLessonRows.find((r) => r.id === Number(this.cache.drillLessonId)) || mainLessonRows[0] || {
      id: 1, title: '第 1 课', theme: '', total: 0, cleared: 0, uncleared: 0, pctVal: 0,
    };

    const stats = el('div', { class: 'stat-grid' },
      el('div', { class: 'stat ok' },
        el('div', { class: 'stat-value mono' }, `${courseDrillCleared}/${courseDrillTotal}`),
        el('div', { class: 'stat-label' }, '主课速背通关'),
      ),
      el('div', { class: 'stat accent' },
        el('div', { class: 'stat-value mono' }, `${mainLessonRows.length} 课`),
        el('div', { class: 'stat-label' }, '主课程全转速背'),
      ),
      el('div', { class: 'stat gold' },
        el('div', { class: 'stat-value mono' }, totalLearned),
        el('div', { class: 'stat-label' }, '摸底已评估'),
      ),
      el('div', { class: 'stat' },
        el('div', { class: 'stat-value mono' }, `${l98Cleared}/${l98Total}`),
        el('div', { class: 'stat-label' }, '98 课专项速背'),
      ),
    );

    const courseHeroCard = el('section', { class: 'card deck-card is-sage', 'aria-label': '主课程词汇速背' },
      el('div', {},
        el('div', { class: 'row-between', style: 'gap:8px;align-items:flex-start' },
          el('div', {},
            el('div', { class: 'eyebrow' }, `主课程词汇速背 · 第 1–${mainLessonRows.length ? mainLessonRows[mainLessonRows.length - 1].id : 11} 课`),
            el('h2', { class: 'section-title' }, `${selectedMain.title} · ${selectedMain.cleared}/${selectedMain.total} 词`),
          ),
          el('span', { class: `badge ${selectedMain.uncleared === 0 && selectedMain.total > 0 ? 'badge-ok' : 'badge-l1'}` },
            selectedMain.uncleared > 0 ? `待背 ${selectedMain.uncleared}` : '本课已清零 ✓'),
        ),
        el('p', { class: 'muted tiny', style: 'margin-top:4px' },
          selectedMain.theme ? `${selectedMain.theme} · 两阶段听写速通（原记忆曲线已停用，保留摸底）。` : '两阶段中法听写速通（原记忆曲线已停用，保留摸底）。'),
        el('div', { class: 'progress-track', style: 'margin-top:10px' },
          el('div', { class: 'progress-fill drill-fill-ok', style: `width:${selectedMain.pctVal}%` }),
        ),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择速背主课', style: 'margin-top:10px' },
          ...mainLessonRows.map((row) => el('button', {
            type: 'button',
            class: `pill-btn ${row.id === selectedMain.id ? 'active' : ''}`,
            onclick: () => { this.cache.drillLessonId = row.id; this.renderDashboard(); },
          }, row.uncleared > 0 ? `L${row.id} · 剩 ${row.uncleared}` : `L${row.id} ✓`)),
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px' },
          el('div', { class: 'segmented-tabs', role: 'group', 'aria-label': '每组词数' },
            ...[10, 12, 15].map((n) => el('button', {
              type: 'button',
              class: `segmented-tab ${Number(this.cache.drillCount) === n ? 'active' : ''}`,
              onclick: () => { this.cache.drillCount = n; this.renderDashboard(); },
            }, `${n} 词`)),
          ),
          el('button', {
            type: 'button',
            class: `pill-btn ${this.cache.drillOnlyUncleared ? 'active' : ''}`,
            'aria-pressed': String(Boolean(this.cache.drillOnlyUncleared)),
            onclick: () => { this.cache.drillOnlyUncleared = !this.cache.drillOnlyUncleared; this.renderDashboard(); },
          }, this.cache.drillOnlyUncleared ? '只背未过关 ✓' : '整课抽取'),
        ),
      ),
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:10px' },
        el('button', {
          class: 'btn btn-primary btn-sm',
          style: 'flex:1;min-width:150px',
          type: 'button',
          disabled: selectedMain.total === 0,
          onclick: () => openDrillLesson(selectedMain.id, {
            autoStart: true,
            count: this.cache.drillCount,
            onlyUncleared: this.cache.drillOnlyUncleared,
          }),
        }, el('span', { html: icon('play', 15), 'aria-hidden': 'true' }), `开始第 ${selectedMain.id} 课速背 (${this.cache.drillCount} 词)`),
        el('button', {
          class: 'btn btn-quiet btn-sm',
          type: 'button',
          onclick: () => openDrillLesson(selectedMain.id, { autoStart: false, focusPicker: true }),
        }, '自选单词 / 词表 →'),
      ),
    );

    // 线下已学 · 课后摸底速通（保留摸底测试，秒答词同步记入速背已过关）
    let triageCard = null;
    if (!allLocked && triageLessons.length > 0) {
      if (!triageLessons.some((l) => l.id === this.cache.triageLessonId)) {
        this.cache.triageLessonId = triageLessons[triageLessons.length - 1].id;
      }
      const selectedTriageLesson = triageLessons.find((l) => l.id === this.cache.triageLessonId) || triageLessons[0];
      const countChoices = [
        { key: 15, label: '15 词' },
        { key: 30, label: '30 词' },
        { key: 'all', label: `全部 (${selectedTriageLesson.unlearned})` },
      ];
      if (!this.cache.triageCount) this.cache.triageCount = 15;
      const triagePlanned = this.cache.triageCount === 'all'
        ? Math.max(5, Math.min(100, selectedTriageLesson.unlearned))
        : Number(this.cache.triageCount);

      triageCard = el('div', { class: 'card deck-card triage-box' },
        el('div', {},
          el('div', { class: 'row-between', style: 'gap:8px' },
            el('div', { class: 'eyebrow' }, '线下同步 · 保留摸底测试'),
            el('span', { class: 'badge badge-l1' }, `第 ${selectedTriageLesson.id} 课`),
          ),
          el('h3', { class: 'deck-card-title', style: 'margin-top:2px' }, '课后摸底速通'),
          el('p', { class: 'muted tiny', style: 'margin-top:4px;line-height:1.55' },
            '跳过展示卡直接盲测分级：秒答熟悉词同步标记为速背已过关，盲区词留待速背专攻。'),
          el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择摸底课次', style: 'margin-top:10px' },
            ...triageLessons.map((lesson) => el('button', {
              type: 'button',
              class: `pill-btn ${lesson.id === selectedTriageLesson.id ? 'active' : ''}`,
              onclick: () => { this.cache.triageLessonId = lesson.id; this.renderDashboard(); },
            }, `L${lesson.id} · 剩 ${lesson.unlearned}`)),
          ),
          el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择摸底词数', style: 'margin-top:8px' },
            ...countChoices.map((choice) => el('button', {
              type: 'button',
              class: `pill-btn ${this.cache.triageCount === choice.key ? 'active' : ''}`,
              onclick: () => { this.cache.triageCount = choice.key; this.renderDashboard(); },
            }, choice.label)),
          ),
        ),
        el('div', { style: 'margin-top:6px' },
          el('button', {
            class: 'btn btn-primary btn-sm btn-block',
            type: 'button',
            onclick: () => this.startSession('triage', {
              scope: 'course',
              lessonId: selectedTriageLesson.id,
              words: triagePlanned,
            }),
          }, `开始第 ${selectedTriageLesson.id} 课摸底 (${triagePlanned} 词)`),
        ),
      );
    }

    const l98Card = el('section', { class: 'card deck-card l98-box', 'aria-label': '词汇速背入口' },
      el('div', {},
        el('div', { class: 'row-between', style: 'gap:8px' },
          el('div', { class: 'eyebrow' }, '专项速背 · 第 98 课'),
          el('span', { class: 'badge badge-l2' }, `${l98Cats} 个小分类`),
        ),
        el('h3', { class: 'deck-card-title', style: 'margin-top:2px' },
          `第 98 课分类速背（${l98Total} 词 · 已过关 ${l98Cleared}）`),
        el('p', { class: 'muted tiny', style: 'margin-top:4px;line-height:1.55' },
          '含住所家具方位介词、衣物颜色及生活补充名词，采用无记忆曲线两阶段中法听写速通模式（法译中支持全拼免切输入法）。'),
      ),
      el('div', { style: 'margin-top:6px' },
        el('button', {
          class: 'btn btn-primary btn-sm btn-block',
          type: 'button',
          onclick: () => openDrillLesson(98, { autoStart: false }),
        }, '前往「第 98 课分类速背」 →'),
      ),
    );

    const lessonCard = mainLessonRows.length ? el('section', { class: 'card fluide-table-card', 'aria-label': '课程总览' },
      el('div', { class: 'fluide-table-head' },
        el('div', {},
          el('div', { class: 'eyebrow', style: 'margin-bottom:2px' }, '主课程速背总览 · 第 1–11 课'),
          el('h2', { class: 'section-title', style: 'margin:0' }, '各课速背进度与入口'),
        ),
        el('span', { class: 'badge mono' }, `主课速背过关 ${courseDrillCleared}/${courseDrillTotal} (${courseDrillPct}%)`),
      ),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'fluide-table' },
          el('thead', {}, el('tr', {},
            el('th', {}, '课程名称'),
            el('th', {}, '速背进度'),
            el('th', {}, '已过关'),
            el('th', {}, '操作'),
          )),
          el('tbody', {},
            ...mainLessonRows.map((lesson) => el('tr', {},
              el('td', {},
                el('strong', { style: 'font-family:var(--fr)' }, lesson.title),
                lesson.theme ? el('span', { class: 'muted tiny', style: 'margin-left:8px' }, lesson.theme) : null,
              ),
              el('td', {},
                el('div', { class: 'fluide-progress-cell' },
                  el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill drill-fill-ok', style: `width:${lesson.pctVal}%` })),
                  el('span', { class: 'tiny mono muted' }, `${lesson.pctVal}%`),
                ),
              ),
              el('td', { class: 'mono tiny' }, lesson.total ? `${lesson.cleared}/${lesson.total}` : '—'),
              el('td', {},
                el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap;align-items:center' },
                  lesson.cleared >= lesson.total && lesson.total > 0
                    ? el('span', { class: 'badge badge-ok' }, '已清零 ✓')
                    : el('span', { class: 'badge' }, '速背中'),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-quiet btn-sm',
                    onclick: () => openDrillLesson(lesson.id, { autoStart: false, focusPicker: true }),
                  }, '自选词'),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-quiet btn-sm',
                    onclick: () => openDrillLesson(lesson.id, { autoStart: false }),
                  }, '速背 →'),
                ),
              ),
            )),
          ),
        ),
      ),
    ) : el('div', { class: 'card card-tight' },
      el('p', { class: 'muted' }, '当前暂无主课程词条。'),
    );

    const secondaryCard = triageCard ? l98Card : null;
    const heroPair = triageCard
      ? el('div', { class: 'words-hero-grid' }, courseHeroCard, triageCard)
      : el('div', { class: 'words-hero-grid' }, courseHeroCard, l98Card);

    const body = el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '单词工作台 · 速背模式',
        title: '主课单词速背与摸底',
        actions: el('span', { class: `badge ${courseDrillCleared >= courseDrillTotal && courseDrillTotal > 0 ? 'badge-ok' : 'badge-l1'} mono` },
          `主课过关 ${courseDrillCleared}/${courseDrillTotal} · 今日摸底 ${todayNew}/${goal}`),
      }),
      heroPair,
      stats,
      secondaryCard,
      lessonCard,
    );

    this.container.replaceChildren(body);
    void drillByLessonId;
  }

  async startSession(mode = 'mixed', opts = {}) {
    if (this.busy) return;
    this.busy = true;
    try {
      // 词数来自仪表盘输入框（夹在 5–100；缺省回落默认词数）。
      const input = this.container?.querySelector('#words-count');
      const words = opts.words
        ? Math.max(5, Math.min(100, Math.round(Number(opts.words))))
        : (input ? Math.max(5, Math.min(100, Math.round(Number(input.value) || 20))) : undefined);
      const ttsAvailable = Boolean(this.ctx.state.bootstrap?.tts?.available);
      const { data, requestId } = await post('/api/sessions/words/start', {
        mode,
        words,
        scope: opts.scope || undefined,
        category: opts.category || undefined,
        lesson_id: opts.lessonId || undefined,
        discover: Boolean(opts.discover),
        focus_category: opts.focusCategory || undefined,
        capabilities: { tts: ttsAvailable },
      });
      this.ctx.debug?.log('INFO', 'frontend.session.start', { request_id: requestId, total: data.total, words }, 'words');
      if (data.done) {
        this.setCache({ done: true, message: data.message, emptyReason: data.empty_reason });
        this.renderEmptySession();
        return;
      }
      this.setCache({
        sessionId: data.session_id,
        total: data.total,
        limit: data.limit,
        meta: data.meta,
        l3Notice: data.l3_notice || '',
        progress: null,
        question: null,
        feedback: null,
        summary: null,
        answered: 0,
      });
      if (data.l3_notice) toast(data.l3_notice, { type: 'warn', timeout: 7000 });
      this.busy = false;
      await this.fetchNext();
    } catch (error) {
      this.renderError(error);
    } finally {
      this.busy = false;
    }
  }

  renderEmptySession() {
    const message = this.cache.message || '今天没有可以学习的卡片。';
    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: '单词卡', title: '本次没有排到题' }),
      emptyState({
        icon: 'check',
        title: '暂时没有卡片',
        body: message,
        action: el('button', { class: 'btn btn-primary', type: 'button', onclick: () => { this.clearSession(); this.renderDashboard(); } }, '返回'),
      }),
    ));
  }

  /* ------------------------------ 题目 ------------------------------ */
  async fetchNext() {
    if (!this.cache.sessionId) { this.renderDashboard(); return; }
    if (this.busy) return;
    this.busy = true;
    this.renderLoadingQuestion();
    try {
      const { data } = await post('/api/sessions/words/next', { session_id: this.cache.sessionId });
      if (data.done) {
        this.setCache({ done: true, summary: data.summary, progress: data.progress, question: null });
        this.renderSummary();
        return;
      }
      this.setCache({
        question: data.question,
        progress: data.progress,
        feedback: null,
        revealed: false,
        zhHint: null,
        zhHintUsed: false,
        effortAdjusted: null,
        questionShownAt: Date.now(),
        answer: '',
        selected: null,
        placed: [],
        tilePlaced: [],
        tileKeyboard: false,
        contrastSelected: { a: null, b: null },
        contrastSlot: 'a',
        confirmDone: true,
        matchLeft: null,
        matchMatched: [],
        matchPairsLog: [],
        matchMistakes: 0,
        matchWrongWordIds: [],
        matchWrongPair: null,
        presented: null,
      });
      if (data.prefetch_audio?.length) prefetchAudio(data.prefetch_audio, { ctx: this.ctx });
      this.startActiveTimer();
      this.render();
      this.ctx.debug?.log('INFO', 'frontend.question', {
        type: data.question.type, word_id: data.question.word_id, layer: data.question.layer,
      }, 'words');
    } catch (error) {
      this.renderError(error);
    } finally {
      this.busy = false;
    }
  }

  renderLoadingQuestion() {
    this.container.replaceChildren(el('div', { class: 'page stack' },
      el('div', { class: 'skeleton skeleton-title' }),
      el('div', { class: 'skeleton skeleton-card' }),
    ));
  }

  renderError(error) {
    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: '单词卡', title: '加载失败' }),
      errorBox(error, () => this.fetchNext()),
    ));
  }

  render() {
    const q = this.cache.question;
    if (!q) { this.renderDashboard(); return; }
    if (q.type === 'present') { this.renderPresentation(q); return; }

    const progress = this.cache.progress || { answered: 0, limit: this.cache.limit || 20 };
    const planMeta = this.cache.meta || {};
    // 学新词按词计进度（words_done/words_planned），复习与混合维持题数口径。
    const byWords = planMeta.mode === 'new' && progress.words_planned;
    const totalForBar = byWords
      ? Math.max(1, progress.words_planned)
      : Math.max(1, Math.min(progress.limit, this.cache.total || progress.limit));
    const answered = byWords ? (progress.words_done || 0) : (progress.answered || 0);
    const unit = byWords ? '词' : '';

    const head = el('div', { class: 'session-bar' },
      el('div', { class: 'session-bar-progress' },
        el('div', { class: 'progress-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(totalForBar), 'aria-valuenow': String(answered), 'aria-label': '本次会话进度' },
          el('div', { class: 'progress-fill', style: `width:${pct(answered, totalForBar)}%` }),
        ),
        el('div', { class: 'session-count mono' }, `${answered} / ${totalForBar}${unit}`),
      ),
      el('button', {
        class: 'btn btn-quiet btn-sm', type: 'button',
        onclick: () => { this.clearSession(); this.renderDashboard(); this.ctx.refreshBootstrap?.({ silent: true }); },
      }, '← 结束本次'),
    );

    const meta = el('div', { class: 'question-meta' },
      layerBadge(q.layer),
      el('span', { class: 'question-type' }, q.possessive_context ? '主有形容词默写' : questionTypeLabel(q.type)),
      q.lesson_id ? el('span', { class: 'badge' }, `第 ${q.lesson_id} 课`) : null,
      planMeta.mode === 'weakness' ? el('span', { class: 'badge badge-l3' }, '错题强化') : null,
      q.content_status === 'partial' ? el('span', { class: 'badge badge-partial', title: '该词的句库内容尚未覆盖，只开放四选一和默写' }, '内容准备中') : null,
      q.possessive_context?.context_provided === false
        ? el('span', { class: 'badge badge-partial', title: '管理员补全拥有者/名词性数/元音开头信息后才会出默写题' }, '主有语境待补全')
        : null,
    );

    const prompt = this.renderPrompt(q);
    const answerArea = this.renderAnswerArea(q);
    const actions = this.renderActions(q);
    const feedback = this.cache.feedback ? this.renderFeedback(this.cache.feedback) : null;

    const card = el('section', { class: 'card question-card', 'aria-label': '当前题目' },
      meta, prompt, answerArea, actions, feedback,
    );

    this.container.replaceChildren(el('div', { class: 'page' }, head, card));
    this.afterRender(q);
  }

  onAudioRateChange(rate) {
    post('/api/settings', { tts_rate: rate }).catch(() => {});
  }

  renderPrompt(q) {
    const wrap = el('div', {});
    const setPrompt = (label, node, ...extras) => {
      wrap.append(
        el('div', { class: 'prompt-label' }, label),
        node,
        ...extras.filter(Boolean),
      );
    };

    if (q.type === 'mcq_zh_fr' || q.type === 'dictation') {
      const extras = [el('div', { class: 'prompt-pos' }, q.pos_label || '')];
      if (q.fallback) {
        extras.push(el('div', { class: 'prompt-hint' },
          el('span', {}, '暂缺同词性的四选一干扰项，先做默写；四选一就绪后会自动补上。')));
      }
      if (q.possessive_context?.answer_hint) {
        extras.push(el('div', { class: 'prompt-hint' },
          el('span', {}, q.possessive_context.answer_hint)));
      }
      if (q.usage_hint) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, q.usage_hint)));
      }
      if (q.article_hint) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, q.article_hint)));
      }
      setPrompt(q.possessive_context ? '语境' : '中文释义', el('div', { class: 'prompt-zh' }, q.prompt), ...extras);
    } else if (q.type === 'mcq_fr_zh') {
      const bar = q.audio?.text
        ? renderAudioBar({ text: q.audio.text, hAspire: q.audio.h_aspire, scope: 'word', autoPlay: false, ctx: this.ctx, onRateChange: (r) => this.onAudioRateChange(r) })
        : null;
      setPrompt('法语', el('div', { class: 'prompt-fr', lang: 'fr' }, q.prompt), bar, el('div', { class: 'prompt-pos' }, q.pos_label || ''));
    } else if (q.type === 'context_discover') {
      const sentNode = el('div', { class: 'discover-sentence', lang: 'fr' });
      const segs = Array.isArray(q.sentence_segments) ? q.sentence_segments : [{ text: q.sentence || '', highlight: false }];
      for (const seg of segs) {
        if (seg.highlight) sentNode.append(el('mark', { class: 'discover-target' }, seg.text));
        else sentNode.append(document.createTextNode(seg.text));
      }
      const sentBar = q.sentence_audio?.text
        ? renderAudioBar({
          text: q.sentence_audio.text,
          scope: 'sentence',
          autoPlay: false,
          compact: true,
          primary: false,
          label: '朗读整句（按需）',
          ctx: this.ctx,
          onRateChange: (r) => this.onAudioRateChange(r),
        })
        : null;
      setPrompt('语境首遇 · 先猜词义', sentNode, sentBar, el('div', { class: 'prompt-hint' }, el('span', {}, q.prompt || '结合句子语境猜出高亮生词的意思')));
    } else if (q.type === 'triage_mcq') {
      const bar = q.audio?.text
        ? renderAudioBar({ text: q.audio.text, hAspire: q.audio.h_aspire, scope: 'word', autoPlay: false, ctx: this.ctx, onRateChange: (r) => this.onAudioRateChange(r) })
        : null;
      setPrompt('课后摸底速通', el('div', { class: 'prompt-fr', lang: 'fr' }, q.prompt), bar,
        el('div', { class: 'prompt-pos' }, q.pos_label || ''),
        el('div', { class: 'prompt-hint' }, el('span', {}, '秒答熟悉直接跳级 Stage 1，真不会可直接点下方「不认识」')));
    } else if (q.type === 'audio_mcq') {
      const bar = q.audio?.text
        ? renderAudioBar({ text: q.audio.text, hAspire: q.audio.h_aspire, autoPlay: !this.cache.feedback, ctx: this.ctx, onRateChange: (r) => this.onAudioRateChange(r) })
        : null;
      setPrompt('听音辨义', el('div', { class: 'prompt-zh', style: 'font-size:21px' }, '听法语读音，选出正确中文释义'), bar, el('div', { class: 'prompt-pos' }, q.pos_label || ''));
    } else if (q.type === 'audio_dictation') {
      const bar = q.audio?.text
        ? renderAudioBar({ text: q.audio.text, hAspire: q.audio.h_aspire, autoPlay: !this.cache.feedback, ctx: this.ctx, onRateChange: (r) => this.onAudioRateChange(r) })
        : null;
      const extras = [bar, el('div', { class: 'prompt-pos' }, q.pos_label || '')];
      if (q.disambig_zh) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, el('strong', {}, '同音消歧：'), q.disambig_zh)));
      }
      if (this.cache.zhHint) {
        extras.push(el('div', { class: 'prompt-hint' },
          el('span', {}, el('strong', {}, '中文提示：'), this.cache.zhHint),
          el('span', { class: 'badge badge-partial', style: 'margin-left:8px' }, '已用中文提示')));
      }
      if (q.article_hint) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, q.article_hint)));
      }
      setPrompt('听音默写', el('div', { class: 'prompt-zh', style: 'font-size:21px' }, '听法语读音，写出完整拼写（含冠词/重音）'), ...extras);
    } else if (q.type === 'match_pairs') {
      setPrompt('词义快配', el('div', { class: 'prompt-zh', style: 'font-size:20px' }, q.prompt || '法中词义快配（点法语可听读音）'));
    } else if (q.type === 'tile_spell') {
      const extras = [el('div', { class: 'prompt-pos' }, q.pos_label || '')];
      if (q.usage_hint) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, q.usage_hint)));
      }
      if (q.article_hint) {
        extras.push(el('div', { class: 'prompt-hint' }, el('span', {}, q.article_hint)));
      }
      setPrompt('词块拼词', el('div', { class: 'prompt-zh' }, q.prompt), ...extras);
    } else if (q.type === 'gender_article_drill') {
      setPrompt('性数与限定词速配',
        this.sentenceWithBlank(q.sentence),
        el('div', { class: 'prompt-zh-line' }, q.prompt));
    } else if (q.type === 'form_transform') {
      setPrompt('词形变化与配合',
        this.sentenceWithBlank(q.sentence),
        el('div', { class: 'prompt-hint' },
          el('span', {}, el('strong', {}, '原形：'), q.lemma),
          el('span', {}, ' · '),
          el('span', {}, q.target_desc || '')),
        q.zh ? el('div', { class: 'prompt-zh-line' }, q.zh) : null);
    } else if (q.type === 'contrast_pair') {
      setPrompt('最小对比辨析',
        el('div', { class: 'prompt-zh', style: 'font-size:21px' }, q.prompt || '对比辨析'),
        q.hint ? el('div', { class: 'prompt-hint' }, el('span', {}, q.hint)) : null,
        q.pos_label ? el('div', { class: 'prompt-pos' }, q.pos_label) : null);
    } else if (q.type === 'cloze') {
      setPrompt('选词填空', this.sentenceWithBlank(q.prompt), q.zh ? el('div', { class: 'prompt-zh-line' }, q.zh) : null);
    } else if (q.type === 'word_order') {
      setPrompt('把词块排成一句法语', el('div', { class: 'prompt-zh', style: 'font-size:22px' }, q.zh || q.prompt));
    } else if (q.type === 'context_fill') {
      setPrompt('语境填词', this.sentenceWithBlank(q.prompt),
        el('div', { class: 'prompt-hint' },
          el('span', {}, el('strong', {}, '原形：'), q.lemma),
          el('span', {}, ' · '),
          el('span', {}, q.hint || ''),
        ),
        q.zh ? el('div', { class: 'prompt-zh-line' }, q.zh) : null,
      );
    } else if (q.type === 'translate') {
      setPrompt('把下面这句话译成法语', el('div', { class: 'prompt-zh' }, q.prompt));
    } else if (q.type === 'free_write') {
      setPrompt('自由造句', el('div', { class: 'prompt-zh', style: 'font-size:21px' }, q.prompt),
        el('div', { class: 'prompt-pos' }, `目标词：${q.target_lemma} · ${q.target_sense}`));
    } else {
      setPrompt('题目', el('div', { class: 'prompt-fr' }, q.prompt || ''));
    }
    return wrap;
  }

  sentenceWithBlank(sentence) {
    const parts = String(sentence || '').split('___');
    const node = el('div', { class: 'prompt-sentence', lang: 'fr' });
    parts.forEach((part, index) => {
      node.append(document.createTextNode(part));
      if (index < parts.length - 1) node.append(el('span', { class: 'blank', 'aria-label': '空格' }, '\u00a0'));
    });
    return node;
  }

  renderAnswerArea(q) {
    if (q.type === 'match_pairs') {
      return this.renderMatchPairs(q);
    }
    if (q.type === 'contrast_pair') {
      return this.renderContrastPair(q);
    }
    if (q.type === 'tile_spell' && !this.cache.tileKeyboard) {
      return this.renderTileSpell(q);
    }
    if (isChoiceQuestion(q)) {
      return this.renderOptions(q);
    }
    if (q.type === 'word_order') {
      return this.renderChunks(q);
    }
    if (q.type === 'free_write') {
      return this.renderInput(q, { multiline: true, placeholder: '用目标词写一句法语…' });
    }
    const area = this.renderInput(q, {
      multiline: false,
      placeholder: q.type === 'context_fill' || q.type === 'translate' || q.type === 'form_transform'
        ? '输入法语答案…' : '输入完整答案…',
    });
    if (q.type === 'tile_spell' && this.cache.tileKeyboard && !this.cache.feedback) {
      area.append(el('div', { class: 'tile-spell-switch' },
        el('button', {
          class: 'btn btn-quiet btn-sm', type: 'button',
          onclick: () => { this.setCache({ tileKeyboard: false }); this.render(); },
        }, '切回词块点选')));
    }
    return area;
  }

  renderOptions(q) {
    const wrap = el('div', { class: 'options', role: 'radiogroup', 'aria-label': '选项' });
    const opts = q.options || [];
    const zhOptions = ['mcq_fr_zh', 'audio_mcq', 'context_discover', 'triage_mcq'].includes(q.type);
    opts.forEach((option, index) => {
      const button = el('button', {
        class: 'option',
        type: 'button',
        role: 'radio',
        'data-option': option,
        'aria-checked': String(this.cache.selected === option),
        onclick: () => this.selectOption(option),
      },
      el('span', { class: 'option-key', 'aria-hidden': 'true' }, String(index + 1)),
      el('span', {
        class: `option-text ${zhOptions ? '' : 'fr'}`,
        ...(zhOptions ? {} : { lang: 'fr' }),
      }, option));
      if (this.cache.selected === option) button.classList.add('selected');
      if (this.cache.feedback) {
        const expected = this.cache.feedback.expected;
        const isCorrectOption = normalizeForCompare(option) === normalizeForCompare(expected);
        const isSelected = this.cache.selected === option;
        if (isCorrectOption) button.classList.add('correct');
        else if (isSelected) button.classList.add('wrong');
        button.disabled = true;
        button.setAttribute('aria-checked', String(isSelected));
      }
      wrap.append(button);
    });
    return wrap;
  }

  selectOption(option) {
    if (this.cache.feedback) return;
    const q = this.cache.question;
    this.setCache({ selected: option });
    for (const node of this.container.querySelectorAll('.option')) {
      const selected = node.dataset.option === String(option);
      node.classList.toggle('selected', selected);
      node.setAttribute('aria-checked', String(selected));
    }
    const submit = document.getElementById('submit-answer');
    if (submit) {
      submit.disabled = false;
      // 选中后聚焦提交按钮：Enter 可直接提交（否则焦点留在选项上，Enter 只会重选）。
      submit.focus({ preventScroll: true });
    }
    this.ctx.debug?.log('INFO', 'frontend.option.select', { question_id: q?.question_id, option }, 'words');
  }

  renderChunks(q) {
    const placed = this.cache.placed || [];
    const chunks = q.chunks || [];
    const remaining = chunks.filter((chunk) => !placed.includes(chunk));
    const wrap = el('div', { class: 'chunk-area' });

    const line = el('div', { class: `chunk-line ${placed.length ? 'filled' : ''}`, 'aria-label': '已排列的句子' });
    if (!placed.length) line.append(el('span', { class: 'chunk-placeholder' }, '点击下方词块，按顺序排列'));
    placed.forEach((chunk) => {
      line.append(el('button', {
        class: 'chunk placed', type: 'button', lang: 'fr',
        onclick: () => {
          if (this.cache.feedback) return;
          this.setCache({ placed: placed.filter((c) => c !== chunk) });
          this.render();
        },
      }, chunk));
    });

    const bank = el('div', { class: 'chunk-bank', 'aria-label': '可选词块' });
    remaining.forEach((chunk) => {
      bank.append(el('button', {
        class: 'chunk', type: 'button', lang: 'fr',
        onclick: () => {
          if (this.cache.feedback) return;
          this.setCache({ placed: [...placed, chunk] });
          this.render();
        },
      }, chunk));
    });

    wrap.append(el('div', { class: 'chunk-label' }, '你的句子'), line, el('div', { class: 'chunk-label', style: 'margin-top:14px' }, '词块'), bank);
    return wrap;
  }

  renderInput(q, { multiline = false, placeholder = '' } = {}) {
    const value = this.cache.answer || '';
    const disabled = Boolean(this.cache.feedback);
    const input = el(multiline ? 'textarea' : 'input', {
      class: 'answer-input',
      type: multiline ? undefined : 'text',
      placeholder,
      value,
      disabled,
      ...FRENCH_ATTRS,
      'aria-label': '法语答案输入框',
    });
    if (multiline) input.rows = 3;
    input.addEventListener('input', () => {
      this.cache.answer = input.value;
      const submit = document.getElementById('submit-answer');
      if (submit) submit.disabled = !input.value.trim();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !multiline && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        this.submit();
      }
    });
    if (!disabled && window.matchMedia?.('(pointer: fine)').matches) {
      setTimeout(() => input.focus({ preventScroll: true }), 30);
    }

    const shortcutsSetting = this.ctx.state.bootstrap?.settings?.keyboard_shortcuts
      ?? this.ctx.state.bootstrap?.settings?.accent_shortcuts;
    const kbd = attachSoftKeyboard(input, {
      label: 'é 法语字符',
      shortcutsEnabled: typeof shortcutsSetting === 'boolean' ? shortcutsSetting : null,
      onShortcutsToggle: (on) => {
        if (this.ctx.state.bootstrap?.settings) {
          this.ctx.state.bootstrap.settings.keyboard_shortcuts = on;
          this.ctx.state.bootstrap.settings.accent_shortcuts = on;
        }
        post('/api/settings', { keyboard_shortcuts: on, accent_shortcuts: on }).catch(() => {});
      },
    });
    const tools = el('div', { class: 'input-tools' }, kbd.toggle, kbd.shortcutToggle);
    const wrap = el('div', { class: 'answer-area' }, input, tools, kbd.shortcutHint, kbd.panel);
    wrap.__input = input;
    wrap.__kbd = kbd;
    return wrap;
  }

  renderMatchPairs(q) {
    const matchedIds = new Set(this.cache.matchMatched || []);
    const selectedLeft = this.cache.matchLeft || null;
    const wrongPair = this.cache.matchWrongPair || null;
    const doneCount = matchedIds.size;
    const totalPairs = q.pair_count || (q.left || []).length || 0;

    const handleLeft = (item) => {
      if (this.cache.feedback || this.busy || matchedIds.has(item.pair_key)) return;
      if (item.audio?.text && this.ctx.state.bootstrap?.tts?.available) {
        playFrench({
          text: item.audio.text,
          hAspire: Boolean(item.audio.h_aspire),
          voice: getVoice(this.ctx),
          rate: getSavedRate(this.ctx),
        }).catch(() => {});
      }
      this.setCache({ matchLeft: item });
      this.render();
    };

    const handleRight = (rightItem) => {
      if (this.cache.feedback || this.busy || matchedIds.has(rightItem.pair_key)) return;
      if (!selectedLeft) {
        toast('先点选左侧法语词条，再配对中文释义。', { timeout: 1500 });
        return;
      }
      if (selectedLeft.pair_key === rightItem.pair_key) {
        const nextMatched = [...matchedIds, selectedLeft.pair_key];
        const nextLog = [...(this.cache.matchPairsLog || []), { left_id: selectedLeft.pair_key, right_id: rightItem.pair_key }];
        this.setCache({
          matchLeft: null,
          matchMatched: nextMatched,
          matchPairsLog: nextLog,
          matchWrongPair: null,
        });
        this.render();
        if (nextMatched.length >= totalPairs) {
          this.submitMatchPairs();
        }
        return;
      }
      const wrongIds = [...new Set([...(this.cache.matchWrongWordIds || []), selectedLeft.pair_key])];
      this.setCache({
        matchMistakes: (this.cache.matchMistakes || 0) + 1,
        matchWrongWordIds: wrongIds,
        matchWrongPair: { left: selectedLeft.id, right: rightItem.id },
        matchLeft: null,
      });
      this.render();
      setTimeout(() => {
        if (this.cache.question?.question_id === q.question_id && this.cache.matchWrongPair) {
          this.setCache({ matchWrongPair: null });
          this.render();
        }
      }, 450);
    };

    const leftCol = el('div', { class: 'match-col', 'aria-label': '法语词条' },
      ...(q.left || []).map((item) => {
        const matched = matchedIds.has(item.pair_key);
        const selected = selectedLeft?.id === item.id;
        const wrong = wrongPair?.left === item.id;
        return el('button', {
          class: `match-item fr ${selected ? 'selected' : ''} ${matched ? 'matched' : ''} ${wrong ? 'wrong-shake' : ''}`.trim(),
          type: 'button',
          lang: 'fr',
          disabled: matched || Boolean(this.cache.feedback),
          onclick: () => handleLeft(item),
        },
        el('span', {}, item.text),
        item.audio?.text ? el('span', { class: 'muted', html: icon('volume', 15), 'aria-hidden': 'true' }) : null);
      }),
    );

    const rightCol = el('div', { class: 'match-col', 'aria-label': '中文释义' },
      ...(q.right || []).map((item) => {
        const matched = matchedIds.has(item.pair_key);
        const wrong = wrongPair?.right === item.id;
        return el('button', {
          class: `match-item ${matched ? 'matched' : ''} ${wrong ? 'wrong-shake' : ''}`.trim(),
          type: 'button',
          disabled: matched || Boolean(this.cache.feedback),
          onclick: () => handleRight(item),
        }, el('span', {}, item.text));
      }),
    );

    return el('div', { class: 'match-area' },
      el('div', { class: 'match-meta' },
        el('span', {}, `已配对 ${doneCount} / ${totalPairs}`),
        this.cache.matchMistakes ? el('span', { class: 'badge badge-partial' }, `误点 ${this.cache.matchMistakes} 次`) : null,
      ),
      el('div', { class: 'match-grid' }, leftCol, rightCol),
    );
  }

  async submitMatchPairs() {
    if (this.busy || this.cache.feedback) return;
    const q = this.cache.question;
    if (!q || q.type !== 'match_pairs') return;
    const timing = this.collectTiming();
    this.pauseActiveTimer();
    this.busy = true;
    try {
      const { data } = await post('/api/sessions/words/answer', {
        session_id: this.cache.sessionId,
        question_id: q.question_id,
        answer: {
          matches: this.cache.matchPairsLog || [],
          mistakes: this.cache.matchMistakes || 0,
          wrong_word_ids: this.cache.matchWrongWordIds || [],
        },
        ...timing,
      });
      const typeToConfirmOn = this.ctx.state.bootstrap?.settings?.type_to_confirm !== false;
      const willConfirm = !data.correct
        && data.feedback_type !== 'llm_unavailable'
        && SHORT_INPUT_TYPES.has(q?.type)
        && Boolean(data.expected)
        && typeToConfirmOn;
      this.setCache({
        feedback: data,
        progress: data.progress || this.cache.progress,
        revealed: true,
        responseMs: timing.response_ms,
        confirmDone: !willConfirm,
      });
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
    }
  }

  renderTileSpell(q) {
    const placed = this.cache.tilePlaced || [];
    const placedIds = new Set(placed.map((t) => t.id));
    const remaining = (q.tiles || []).filter((t) => !placedIds.has(t.id));
    const assembled = placed.map((t) => t.text).join('').replace(/\s+/g, ' ').trim();
    const locked = Boolean(this.cache.feedback);

    const preview = el('div', { class: `tile-spell-preview ${placed.length ? 'filled' : ''}`, 'aria-label': '已拼词块' });
    if (!placed.length) {
      preview.append(el('span', { class: 'chunk-placeholder' }, '按顺序点选下方词块/音节，拼出完整法语'));
    } else {
      preview.append(el('div', { class: 'tile-spell-word', lang: 'fr' }, assembled));
      placed.forEach((tile) => {
        preview.append(el('button', {
          class: `tile-chip placed ${tile.article ? 'article' : ''}`.trim(),
          type: 'button',
          lang: 'fr',
          disabled: locked,
          onclick: () => {
            if (locked) return;
            this.setCache({ tilePlaced: placed.filter((t) => t.id !== tile.id) });
            this.render();
          },
        }, tile.label || tile.text.trim()));
      });
    }

    const bank = el('div', { class: 'chunk-bank', 'aria-label': '可用音节词块' },
      ...remaining.map((tile) => el('button', {
        class: `tile-chip ${tile.article ? 'article' : ''}`.trim(),
        type: 'button',
        lang: 'fr',
        disabled: locked,
        onclick: () => {
          if (locked) return;
          this.setCache({ tilePlaced: [...placed, tile] });
          this.render();
        },
      }, tile.label || tile.text.trim())),
    );

    const switchRow = !locked && q.allow_keyboard_fallback
      ? el('div', { class: 'tile-spell-switch' },
        el('button', {
          class: 'btn btn-quiet btn-sm', type: 'button',
          onclick: () => { this.setCache({ tileKeyboard: true, answer: assembled }); this.render(); },
        }, '已记住？切到键盘直接拼'))
      : null;

    return el('div', { class: 'chunk-area' },
      el('div', { class: 'chunk-label' }, '已拼结果（点击词块可退回）'),
      preview,
      el('div', { class: 'chunk-label', style: 'margin-top:14px' }, '音节 / 冠词块'),
      bank,
      switchRow,
    );
  }

  selectContrastOption(slotId, option) {
    if (this.cache.feedback) return;
    const prev = this.cache.contrastSelected || { a: null, b: null };
    const next = { ...prev, [slotId]: option };
    const nextActive = slotId === 'a' && !next.b ? 'b' : (slotId === 'b' && !next.a ? 'a' : slotId);
    this.setCache({ contrastSelected: next, contrastSlot: nextActive });
    this.render();
    if (next.a && next.b) {
      document.getElementById('submit-answer')?.focus({ preventScroll: true });
    }
  }

  renderContrastPair(q) {
    const selected = this.cache.contrastSelected || { a: null, b: null };
    const activeSlot = this.cache.contrastSlot || 'a';
    const hasFeedback = Boolean(this.cache.feedback);
    const slotResultMap = new Map((this.cache.feedback?.slot_results || []).map((r) => [r.id, r]));
    const ttsAvailable = Boolean(this.ctx.state.bootstrap?.tts?.available);

    const grid = el('div', { class: 'contrast-grid', role: 'group', 'aria-label': '最小对比辨析槽位' },
      ...(q.slots || []).map((slot, sIdx) => {
        const chosen = selected[slot.id] || '';
        const res = slotResultMap.get(slot.id);
        const isActive = !hasFeedback && activeSlot === slot.id;
        const slotCls = [
          'contrast-slot',
          isActive ? 'active' : '',
          res ? (res.correct ? 'slot-ok' : 'slot-bad') : '',
        ].filter(Boolean).join(' ');

        const parts = String(slot.sentence || '').split('___');
        const sentNode = el('div', { class: 'contrast-sentence', lang: 'fr' });
        parts.forEach((part, idx) => {
          sentNode.append(document.createTextNode(part));
          if (idx < parts.length - 1) {
            sentNode.append(el('span', { class: `blank ${chosen ? 'filled' : ''}`.trim() }, chosen || '\u00a0'));
          }
        });

        return el('div', {
          class: slotCls,
          dataset: { slotId: slot.id },
          onclick: () => {
            if (!hasFeedback && this.cache.contrastSlot !== slot.id) {
              this.setCache({ contrastSlot: slot.id });
              this.render();
            }
          },
        },
        el('div', { class: 'contrast-slot-head' },
          el('span', { class: 'badge' }, sIdx === 0 ? '空位 A' : '空位 B'),
          ttsAvailable && slot.audio?.text ? el('button', {
            class: 'btn btn-quiet btn-sm',
            type: 'button',
            style: 'min-height:28px;padding:2px 8px',
            'aria-label': '朗读该词',
            onclick: (event) => {
              event.stopPropagation();
              playFrench({
                text: slot.audio.text,
                hAspire: Boolean(slot.audio.h_aspire),
                voice: getVoice(this.ctx),
                rate: getSavedRate(this.ctx),
              }).catch(() => {});
            },
          }, el('span', { html: icon('volume', 14), 'aria-hidden': 'true' })) : null,
          res ? el('span', { class: `badge ${res.correct ? 'badge-ok' : 'badge-bad'}` }, res.correct ? '✓ 正确' : `✗ 应为 ${res.expected}`) : null,
        ),
        sentNode,
        slot.zh ? el('div', { class: 'contrast-zh' }, slot.zh) : null,
        el('div', { class: 'contrast-options', role: 'radiogroup', 'aria-label': `空位 ${slot.id.toUpperCase()} 选项` },
          ...(slot.options || []).map((opt, oIdx) => {
            const isPicked = chosen === opt;
            const isRightOpt = res && normalizeForCompare(opt) === normalizeForCompare(res.expected);
            const chipCls = [
              'contrast-chip',
              isPicked ? 'selected' : '',
              res && isRightOpt ? 'correct' : '',
              res && isPicked && !isRightOpt ? 'wrong' : '',
            ].filter(Boolean).join(' ');
            return el('button', {
              class: chipCls,
              type: 'button',
              lang: 'fr',
              disabled: hasFeedback,
              'aria-checked': String(isPicked),
              onclick: (event) => {
                event.stopPropagation();
                this.selectContrastOption(slot.id, opt);
              },
            },
            isActive ? el('span', { class: 'option-key', 'aria-hidden': 'true' }, String(oIdx + 1)) : null,
            el('span', {}, opt));
          }),
        ));
      }),
    );
    return grid;
  }

  renderActions(q) {
    const hasFeedback = Boolean(this.cache.feedback);
    if (q.type === 'match_pairs') return el('div', { class: 'actions' });
    const isMcq = isChoiceQuestion(q);
    const isContrast = q.type === 'contrast_pair';
    const isWordOrder = q.type === 'word_order';
    const isTileSpell = q.type === 'tile_spell' && !this.cache.tileKeyboard;
    const canSubmit = !hasFeedback && (isContrast ? Boolean(this.cache.contrastSelected?.a && this.cache.contrastSelected?.b)
      : isMcq ? Boolean(this.cache.selected)
        : isWordOrder ? (this.cache.placed || []).length === (q.chunks || []).length
          : isTileSpell ? (this.cache.tilePlaced || []).length > 0
            : Boolean((this.cache.answer || '').trim()));

    const actions = el('div', { class: 'actions' });
    if (!hasFeedback) {
      if (q.type === 'triage_mcq' && q.allow_dont_know) {
        actions.append(el('button', {
          class: 'btn btn-quiet', type: 'button', id: 'triage-dont-know',
          onclick: () => this.submitDontKnow(),
        }, '不认识 / 跳过 (0)'));
      }
      if (q.type === 'audio_dictation' && !this.cache.zhHint) {
        actions.append(el('button', {
          class: 'btn btn-quiet', type: 'button', id: 'zh-hint-btn',
          onclick: () => this.fetchZhHint(),
        }, '看中文提示'));
      }
      if (!isMcq && !isContrast) {
        actions.append(el('button', {
          class: 'btn btn-quiet', type: 'button',
          onclick: () => this.reveal(),
        }, el('span', { html: icon('eye', 17), 'aria-hidden': 'true' }), '显示答案'));
      }
      actions.append(el('span', { class: 'spacer' }));
      actions.append(el('button', {
        class: 'btn btn-primary btn-lg', type: 'button', id: 'submit-answer',
        disabled: !canSubmit,
        onclick: () => this.submit(),
      }, '提交答案'));
    }
    return actions;
  }

  async fetchZhHint() {
    const q = this.cache.question;
    if (!q || this.cache.zhHint || this.cache.feedback) return;
    try {
      const { data } = await post('/api/sessions/words/zh-hint', {
        session_id: this.cache.sessionId, question_id: q.question_id,
      });
      this.setCache({ zhHint: data.sense_zh || '', zhHintUsed: true });
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  async reveal() {
    const q = this.cache.question;
    if (!q || this.cache.revealed || this.cache.feedback) return;
    try {
      const { data } = await post('/api/sessions/words/reveal', {
        session_id: this.cache.sessionId, question_id: q.question_id,
      });
      this.setCache({ revealed: true, revealData: data });
      const area = this.container.querySelector('.actions');
      if (area) {
        const hint = el('div', { class: 'prompt-hint', style: 'margin-top:14px' },
          el('div', {}, el('strong', {}, '答案：'), data.expected),
          data.alternatives?.length ? el('div', {}, `也接受：${data.alternatives.join(' / ')}`) : null,
          data.article_hint ? el('div', {}, data.article_hint) : null,
          data.note ? el('div', { class: 'small muted' }, data.note) : null,
          el('span', { class: 'badge badge-partial' }, '本次不计入“无提示正确”'),
        );
        area.parentElement.insertBefore(hint, area);
      }
      this.ctx.debug?.log('INFO', 'frontend.reveal', { question_id: q.question_id }, 'words');
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  async submit() {
    if (this.busy || this.cache.feedback) return;
    const q = this.cache.question;
    const isMcq = isChoiceQuestion(q);
    const isContrast = q.type === 'contrast_pair';
    const isWordOrder = q.type === 'word_order';
    const isTileSpell = q.type === 'tile_spell' && !this.cache.tileKeyboard;
    const answer = isContrast ? { a: this.cache.contrastSelected?.a || '', b: this.cache.contrastSelected?.b || '' }
      : isMcq ? this.cache.selected
        : isWordOrder ? (this.cache.placed || []).join(' ')
          : isTileSpell ? (this.cache.tilePlaced || []).map((t) => t.text)
            : this.cache.answer || '';
    const hasAnswer = isContrast ? Boolean(answer.a && answer.b)
      : (Array.isArray(answer) ? answer.length > 0 : Boolean(answer && String(answer).trim()));
    if (!hasAnswer) {
      toast('请先作答。');
      return;
    }
    const timing = this.collectTiming();
    this.pauseActiveTimer();
    this.busy = true;
    const submitButton = document.getElementById('submit-answer');
    setBusy(submitButton, true, '判分中…');
    try {
      const { data, requestId } = await post('/api/sessions/words/answer', {
        session_id: this.cache.sessionId,
        question_id: q.question_id,
        answer,
        revealed: Boolean(this.cache.revealed),
        zh_hint_used: Boolean(this.cache.zhHintUsed),
        ...timing,
      });
      this.ctx.debug?.log('INFO', 'frontend.answer', {
        request_id: requestId, word_id: q.word_id, type: q.type, correct: data.correct,
      }, 'words');
      if (data.presentation) {
        this.setCache({ question: null, presented: data });
        this.busy = false;
        await this.fetchNext();
        return;
      }
      const typeToConfirmOn = this.ctx.state.bootstrap?.settings?.type_to_confirm !== false;
      const willConfirm = !data.correct
        && data.feedback_type !== 'llm_unavailable'
        && SHORT_INPUT_TYPES.has(q?.type)
        && Boolean(data.expected)
        && typeToConfirmOn;
      this.setCache({
        feedback: data,
        progress: data.progress || this.cache.progress,
        revealed: true,
        responseMs: timing.response_ms,
        confirmDone: !willConfirm,
      });
      this.render();
      if (data.newly_unlocked?.length) {
        toast(`已解锁：${data.newly_unlocked.map((l) => l.title).join('、')}`, { type: 'ok', timeout: 5000 });
        this.ctx.refreshBootstrap?.({ silent: true });
      }
      if (data.srs?.sentence_ready && !data.srs?.productive) {
        // 仅在刚进入阶段 2 时提示
        if (data.srs.stage_before === 1) {
          toast('这个词现在可以进入自由造句了（sentence_ready）。', { type: 'ok', timeout: 5000 });
        }
      }
    } catch (error) {
      this.ctx.debug?.log('ERROR', 'frontend.answer.failed', { message: error.message, code: error.code }, 'words');
      if (error.code === 'session_not_found' || error.code === 'question_not_found') {
        toast(error.message, { type: 'err' });
        this.clearSession();
        this.renderDashboard();
      } else {
        toast(error.message, { type: 'err' });
      }
    } finally {
      this.busy = false;
      if (submitButton?.isConnected) setBusy(submitButton, false);
    }
  }

  async submitDontKnow() {
    if (this.busy || this.cache.feedback) return;
    const q = this.cache.question;
    if (!q || q.type !== 'triage_mcq') return;
    const timing = this.collectTiming();
    this.pauseActiveTimer();
    this.busy = true;
    try {
      const { data } = await post('/api/sessions/words/answer', {
        session_id: this.cache.sessionId,
        question_id: q.question_id,
        answer: '',
        dont_know: true,
        ...timing,
      });
      this.setCache({
        feedback: data,
        progress: data.progress || this.cache.progress,
        revealed: true,
        responseMs: timing.response_ms,
        confirmDone: true,
      });
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
    }
  }

  renderPresentation(q) {
    const word = q.word || {};
    const progress = this.cache.progress || { answered: 0, limit: this.cache.limit || 20 };
    const genderBadge = q.gender === 'm'
      ? el('span', { class: 'badge gender-badge-m' }, '阳性 m.')
      : q.gender === 'f'
        ? el('span', { class: 'badge gender-badge-f' }, '阴性 f.')
        : ['epicene', 'both'].includes(q.gender)
          ? el('span', { class: 'badge' }, '阴阳同形')
          : null;
    const audioBar = renderAudioBar({
      text: q.audio?.text || q.answer_format || word.lemma,
      hAspire: Boolean(q.audio?.h_aspire),
      autoPlay: true,
      ctx: this.ctx,
      onRateChange: (r) => this.onAudioRateChange(r),
    });
    const exampleNode = q.example?.fr
      ? el('div', { class: 'example-box' },
        el('div', { class: 'example-head' },
          el('span', { class: 'tiny muted' }, '语境例句'),
          renderAudioBar({
            text: q.example.fr,
            hAspire: false,
            autoPlay: false,
            compact: true,
            primary: false,
            label: '听例句',
            ctx: this.ctx,
            onRateChange: (r) => this.onAudioRateChange(r),
          }),
        ),
        el('div', { class: 'example-fr', lang: 'fr' }, q.example.fr),
        q.example.zh ? el('div', { class: 'example-zh small muted' }, q.example.zh) : null,
      )
      : null;

    const body = el('section', { class: 'card question-card', 'aria-label': '新词学习' },
      el('div', { class: 'question-meta' },
        el('span', { class: 'badge badge-l1' }, '新词'),
        el('span', { class: 'badge' }, `第 ${q.lesson_id} 课`),
        genderBadge,
        q.content_status === 'partial' ? el('span', { class: 'badge badge-partial' }, '内容准备中') : null,
        q.possessive_context?.context_provided === false
          ? el('span', { class: 'badge badge-partial' }, '主有语境待补全')
          : null,
      ),
      el('div', { class: 'prompt-fr', lang: 'fr' }, q.answer_format || word.lemma),
      audioBar,
      el('div', { class: 'prompt-zh-line' }, `${q.prompt} · ${q.pos_label || ''}`),
      exampleNode,
      q.possessive_context
        ? el('div', { class: 'prompt-hint' },
          el('span', {}, `语境：${q.possessive_context.prompt_context_zh}`),
          q.possessive_context.note ? el('span', {}, ` · ${q.possessive_context.note}`) : null)
        : null,
      q.article_hint ? el('div', { class: 'prompt-hint' }, el('span', {}, q.article_hint)) : null,
      (() => {
        const labels = { m: '阳性', f: '阴性', epicene: '阴阳同形', both: '阴阳同形', none: '不适用', unknown: '未知' };
        const label = labels[q.gender];
        return label ? el('div', { class: 'prompt-pos' }, `性别：${label}`) : null;
      })(),
      q.note ? el('div', { class: 'prompt-hint' }, el('span', {}, q.note)) : null,
      el('div', { class: 'actions' },
        el('button', {
          class: 'btn btn-quiet', type: 'button', id: 'ack-fast-track',
          onclick: () => this.ackPresentation({ fastTrackL2: true }),
        }, '线下学过 · 直接考拼写'),
        el('span', { class: 'spacer' }),
        el('button', {
          class: 'btn btn-primary btn-lg', type: 'button', id: 'ack-word',
          onclick: () => this.ackPresentation({ fastTrackL2: false }),
        }, '开始记忆'),
      ),
    );
    // 学新词按词计进度（呈现卡阶段 words_done 即已确认词数）。
    const presentByWords = this.cache.meta?.mode === 'new' && progress.words_planned;
    const presentDone = presentByWords ? (progress.words_done || 0) : (progress.answered || 0);
    const presentTotal = presentByWords
      ? Math.max(1, progress.words_planned)
      : Math.max(1, this.cache.total || 20);
    this.container.replaceChildren(el('div', { class: 'page' },
      el('div', { class: 'session-bar' },
        el('div', { class: 'session-bar-progress' },
          el('div', { class: 'progress-track' },
            el('div', { class: 'progress-fill', style: `width:${pct(presentDone, presentTotal)}%` }),
          ),
          el('div', { class: 'session-count mono' }, presentByWords
            ? `${presentDone} / ${presentTotal} 词`
            : `${presentDone} 题已答`),
        ),
        el('button', {
          class: 'btn btn-quiet btn-sm', type: 'button',
          onclick: () => { this.clearSession(); this.renderDashboard(); this.ctx.refreshBootstrap?.({ silent: true }); },
        }, '← 结束本次'),
      ),
      body,
    ));
    setTimeout(() => document.getElementById('ack-word')?.focus({ preventScroll: true }), 30);
  }

  async ackPresentation({ fastTrackL2 = false } = {}) {
    if (this.busy) return;
    this.busy = true;
    const button = document.getElementById(fastTrackL2 ? 'ack-fast-track' : 'ack-word');
    setBusy(button, true, '记录中…');
    try {
      const q = this.cache.question;
      await post('/api/sessions/words/answer', {
        session_id: this.cache.sessionId,
        question_id: q.question_id,
        ack: true,
        fast_track_l2: Boolean(fastTrackL2),
      });
      this.ctx.refreshBootstrap?.({ silent: true }).catch(() => {});
      this.setCache({ question: null });
      this.busy = false;
      await this.fetchNext();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
      if (button?.isConnected) setBusy(button, false);
    }
  }

  async adjustEffort(effort) {
    const data = this.cache.feedback;
    if (!data?.attempt_id || !data?.can_adjust_effort) return;
    if (this.cache.effortAdjusted === effort) return;
    try {
      const { data: res } = await post('/api/sessions/words/effort', {
        session_id: this.cache.sessionId,
        attempt_id: data.attempt_id,
        effort,
      });
      this.cache.effortAdjusted = effort;
      if (res.srs) this.cache.feedback.srs = res.srs;
      this.render();
      toast(effort === 'hard' ? '已标记为“有点吃力”，将优先复习' : '已标记为“秒答”，间隔已快进', { type: 'ok', timeout: 2200 });
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  renderFeedback(data) {
    const q = this.cache.question;
    const ok = data.correct;
    const cls = ok ? 'ok' : data.feedback_type === 'llm_unavailable' ? 'warn' : 'bad';
    const wrongLabels = {
      gender: '冠词性别不对',
      number: '单复数不对',
      article: '冠词用法不对',
      elision: '省音不对',
      pair: '形式不完整',
      accent: '重音不对',
      preposition: '介词搭配有误',
      verb_person: '动词人称有误',
      match_mistakes: '配对有误',
      context_missing: '缺少主有语境',
    };
    const headLabel = ok
      ? '答对了'
      : data.feedback_type === 'llm_unavailable'
        ? 'AI 评分暂不可用'
        : (wrongLabels[data.feedback_type] || '再想想');
    const variants = Array.isArray(data.accepted_variants) ? data.accepted_variants.filter(Boolean) : [];
    const expectedKey = normalizeForCompare(data.expected);
    const alternatives = variants.filter((item) => normalizeForCompare(item) !== expectedKey);
    const shouldAutoPlay = !['audio_mcq', 'audio_dictation'].includes(q?.type) || !ok;
    const audioBar = data.feedback_audio?.text
      ? renderAudioBar({
        text: data.feedback_audio.text,
        hAspire: Boolean(data.feedback_audio.h_aspire),
        autoPlay: shouldAutoPlay,
        compact: true,
        primary: true,
        label: '听读音',
        ctx: this.ctx,
        onRateChange: (r) => this.onAudioRateChange(r),
      })
      : null;

    const showEasy = Boolean(data.can_adjust_effort && (this.cache.responseMs ?? 9999) < 4000 && (data.srs?.stage_before ?? 0) >= 1);
    const effortBar = data.can_adjust_effort
      ? el('div', { class: 'effort-row' },
        el('span', { class: 'tiny muted' }, '记忆难度：'),
        el('button', {
          class: `effort-pill ${this.cache.effortAdjusted === 'hard' ? 'active' : ''}`,
          type: 'button',
          onclick: () => this.adjustEffort('hard'),
        }, 'H 有点吃力'),
        showEasy ? el('button', {
          class: `effort-pill ${this.cache.effortAdjusted === 'easy' ? 'active' : ''}`,
          type: 'button',
          onclick: () => this.adjustEffort('easy'),
        }, 'E 秒答') : null,
      )
      : null;

    const requireConfirm = !ok
      && data.feedback_type !== 'llm_unavailable'
      && SHORT_INPUT_TYPES.has(q?.type)
      && Boolean(data.expected)
      && this.ctx.state.bootstrap?.settings?.type_to_confirm !== false
      && this.cache.confirmDone === false;

    const nextBtn = el('button', {
      class: 'btn btn-primary', type: 'button', id: 'next-question',
      disabled: requireConfirm,
      onclick: () => this.fetchNext(),
    }, '下一题', el('span', { html: icon('arrow', 18), 'aria-hidden': 'true' }));

    const unlockNext = () => {
      this.setCache({ confirmDone: true });
      nextBtn.disabled = false;
      nextBtn.focus({ preventScroll: true });
    };

    const confirmObj = requireConfirm
      ? createTypeToConfirm({
        expected: data.expected,
        acceptedVariants: variants,
        ctx: this.ctx,
        onConfirm: unlockNext,
        onSkip: unlockNext,
        onShortcutsToggle: (on) => {
          if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
          post('/api/settings', { accent_shortcuts: on }).catch(() => {});
        },
      })
      : null;

    const triageBadges = {
      fast: el('span', { class: 'badge badge-ok' }, '秒答熟悉 · 跳级 Stage 1'),
      slow: el('span', { class: 'badge badge-partial' }, '眼熟 · 次日巩固'),
      gap: el('span', { class: 'badge badge-bad' }, '盲区 · 10分钟精学'),
    };
    const revealCardNode = data.reveal_card ? el('div', { class: 'reveal-card' },
      el('div', { class: 'reveal-card-head' },
        el('strong', { lang: 'fr', style: 'font-size:18px' }, data.reveal_card.answer_format || data.reveal_card.lemma),
        data.reveal_card.pos_label ? el('span', { class: 'badge' }, data.reveal_card.pos_label) : null,
        data.triage_outcome ? triageBadges[data.triage_outcome] : null,
      ),
      el('div', { style: 'margin-top:4px' }, data.reveal_card.sense_zh || ''),
      data.reveal_card.sentence_zh ? el('div', { class: 'small muted', style: 'margin-top:4px' }, `句意：${data.reveal_card.sentence_zh}`) : null,
      data.reveal_card.example?.fr ? el('div', { class: 'small muted', style: 'margin-top:4px', lang: 'fr' }, `例句：${data.reveal_card.example.fr}${data.reveal_card.example.zh ? `（${data.reveal_card.example.zh}）` : ''}`) : null,
      data.reveal_card.note ? el('div', { class: 'tiny muted', style: 'margin-top:4px' }, data.reveal_card.note) : null,
    ) : null;

    const feedback = el('section', { class: `feedback ${cls}`, 'aria-live': 'polite', tabindex: '-1' },
      el('div', { class: 'feedback-head' },
        el('span', { class: 'feedback-icon', html: ok ? icon('check', 22) : icon('x', 22) }),
        el('span', {}, headLabel),
      ),
      data.message ? el('div', { class: 'feedback-body' }, data.message) : null,
      revealCardNode,
      (() => {
        if (ok || data.feedback_type === 'llm_unavailable') return null;
        const actualText = data.user_answer ?? (
          q?.type === 'tile_spell' && !this.cache.tileKeyboard
            ? (this.cache.tilePlaced || []).map((t) => t.text).join('').replace(/\s+/g, ' ').trim()
            : this.cache.answer
        ) ?? '';
        if (q?.type === 'free_write' && data.llm?.corrected) {
          return renderDiffView({ actual: actualText, expected: data.llm.corrected });
        }
        if (['dictation', 'audio_dictation', 'form_transform', 'context_fill', 'tile_spell', 'translate'].includes(q?.type) && data.expected) {
          return renderDiffView({ actual: actualText, expected: data.expected, acceptedVariants: variants });
        }
        return null;
      })(),
      data.reveal_fr ? el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '法语词形'),
        el('strong', { lang: 'fr' }, data.reveal_fr),
      ) : null,
      data.expected ? el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '正确答案'),
        el('strong', { lang: 'fr' }, data.expected),
      ) : data.target_display ? el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '目标词'),
        el('strong', { lang: 'fr' }, data.target_display),
      ) : null,
      audioBar,
      confirmObj ? confirmObj.node : null,
      alternatives.length ? el('div', { class: 'feedback-variants small muted' },
        el('span', {}, '也接受：'),
        el('span', { lang: 'fr' }, alternatives.join(' / ')),
      ) : null,
      data.note ? el('div', { class: 'small muted', style: 'margin-top:8px' }, data.note) : null,
      this.renderLlmFeedback(data.llm),
      data.srs ? this.renderSrsInfo(data.srs) : null,
      effortBar,
      el('div', { class: 'feedback-actions' },
        nextBtn,
      ),
    );
    return feedback;
  }

  renderLlmFeedback(llm) {
    if (!llm) return null;
    const lines = [];
    if (typeof llm.score === 'number') {
      lines.push(el('div', { class: 'row', style: 'gap:8px;margin-top:10px' },
        el('span', { class: llm.pass ? 'badge badge-ok' : 'badge badge-bad' }, `${llm.score} 分`),
        llm.mock ? el('span', { class: 'badge badge-partial' }, '模拟评分') : null,
        llm.cached ? el('span', { class: 'badge' }, '缓存') : null,
        llm.used_target ? el('span', { class: 'badge badge-ok' }, '使用了目标词') : el('span', { class: 'badge badge-bad' }, '未使用目标词'),
      ));
    }
    if (llm.dimensions) {
      lines.push(el('div', { class: 'srs-info' },
        el('span', {}, el('b', {}, '任务'), ` ${llm.dimensions.task}/30`),
        el('span', {}, el('b', {}, '语法'), ` ${llm.dimensions.grammar}/35`),
        el('span', {}, el('b', {}, '语义'), ` ${llm.dimensions.semantics}/20`),
        el('span', {}, el('b', {}, '自然度'), ` ${llm.dimensions.naturalness}/15`),
      ));
    }
    if (llm.local_check && !llm.local_check.ok) {
      const reasonLabels = {
        empty: '句子为空',
        too_long: '句子太长',
        punctuation_only: '只有标点或空白',
        copied_prompt: '不能直接复制题干',
      };
      lines.push(el('div', { class: 'small muted', style: 'margin-top:8px' },
        `提交检查：${llm.local_check.reasons.map((r) => reasonLabels[r] || r).join('；')}`));
    }
    if (llm.corrected) {
      lines.push(el('div', { class: 'why-unique', style: 'margin-top:8px' },
        el('b', {}, '参考写法：'), el('span', { lang: 'fr' }, llm.corrected)));
    }
    if (!lines.length) return null;
    return el('div', {}, ...lines);
  }

  renderSrsInfo(srs) {
    return el('div', { class: 'srs-info' },
      el('span', {}, el('b', {}, '阶段'), ` ${stageLabel(srs.stage_before)} → ${stageLabel(srs.stage_after)}`),
      !srs.plan_practice && srs.due_label ? el('span', {}, el('b', {}, '下次复习'), ` ${srs.due_label}`) : null,
      srs.sentence_ready ? el('span', { class: 'badge badge-ok' }, '可造句') : null,
      srs.productive ? el('span', { class: 'badge badge-l3' }, '已能产出') : null,
      srs.practice ? el('span', { class: 'badge badge-bad' }, '加练') : null,
    );
  }

  renderSummary() {
    const summary = this.cache.summary || {};
    const isWeakness = this.cache.meta?.mode === 'weakness';
    const isTriage = this.cache.meta?.mode === 'triage' && summary.triage;
    const triageSection = isTriage ? el('div', { class: 'card card-tight triage-forecast', style: 'margin-top:16px' },
      el('div', { class: 'eyebrow' }, '摸底分流结果 & 未来 4 天复习量预测'),
      el('div', { class: 'stat-grid', style: 'margin-top:10px' },
        el('div', { class: 'stat ok' }, el('div', { class: 'stat-value' }, summary.triage.fast), el('div', { class: 'stat-label' }, '秒答跳级 (Stage 1)')),
        el('div', { class: 'stat gold' }, el('div', { class: 'stat-value' }, summary.triage.slow), el('div', { class: 'stat-label' }, '眼熟次日巩固')),
        el('div', { class: 'stat accent' }, el('div', { class: 'stat-value' }, summary.triage.gap), el('div', { class: 'stat-label' }, '真盲区精学')),
      ),
      (summary.triage.forecast_days || []).length ? el('div', { class: 'pill-strip', style: 'margin-top:12px' },
        ...summary.triage.forecast_days.map((d) => el('span', { class: 'badge' }, `${d.date}：+${d.count} 词`)),
      ) : null,
    ) : null;

    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: isWeakness ? '错题强化' : (isTriage ? '课后摸底' : '本次会话'), title: '完成', sub: summary.message || '' }),
      el('div', { class: 'stat-grid' },
        el('div', { class: 'stat' }, el('div', { class: 'stat-value' }, summary.answered ?? 0), el('div', { class: 'stat-label' }, '作答')),
        el('div', { class: 'stat ok' }, el('div', { class: 'stat-value' }, summary.correct ?? 0), el('div', { class: 'stat-label' }, '正确')),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value' }, summary.wrong ?? 0), el('div', { class: 'stat-label' }, '错误')),
      ),
      triageSection,
      el('div', { class: 'row', style: 'margin-top:20px' },
        isWeakness ? el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            const focusCategory = this.cache.meta?.focus_category || null;
            this.clearSession();
            this.startSession('weakness', { words: 10, focusCategory });
          },
        }, '再来 10 题强化') : null,
        (isTriage && summary.triage.gap > 0) ? el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            this.clearSession();
            this.startSession('review', { scope: 'course', words: Math.max(5, Math.min(20, summary.triage.gap)) });
          },
        }, `立刻复习刚标出的盲区（${summary.triage.gap} 词）`) : null,
        el('button', { class: isWeakness ? 'btn' : 'btn btn-primary', type: 'button', onclick: () => { this.clearSession(); this.renderDashboard(); this.ctx.refreshBootstrap?.({ silent: true }); } }, '返回单词页'),
        el('a', { class: 'btn', href: '#/progress' }, '查看进度诊断'),
      ),
    ));
    this.ctx.refreshBootstrap?.({ silent: true });
  }

  afterRender(q) {
    if (this.cache.feedback) {
      const feedback = this.container.querySelector('.feedback');
      if (feedback) {
        setTimeout(() => {
          if (this.cache.confirmDone !== false) {
            const next = document.getElementById('next-question');
            next?.focus({ preventScroll: true });
          }
          feedback.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 50);
      }
    }
  }

  onKeydown(event) {
    if (!this.container?.isConnected) return;
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const onButton = target instanceof HTMLElement && Boolean(target.closest('button'));
    const activeQ = this.cache.question;
    // 已选好选项（或词块拼词已放置至少 1 块、或双空对比均已选）但还没提交时，Enter 直接提交。
    const readyToSubmit = Boolean(this.cache.selected)
      || (activeQ?.type === 'contrast_pair' && Boolean(this.cache.contrastSelected?.a && this.cache.contrastSelected?.b))
      || (activeQ?.type === 'tile_spell' && !this.cache.tileKeyboard && (this.cache.tilePlaced || []).length > 0);
    if (event.key === 'Enter' && !this.cache.feedback && !typing && !onButton
      && readyToSubmit && !this.cache.done) {
      const submit = document.getElementById('submit-answer');
      if (submit && !submit.disabled) {
        event.preventDefault();
        submit.click();
        return;
      }
    }
    if (event.key === 'Backspace' && !this.cache.feedback && !typing
      && activeQ?.type === 'tile_spell' && !this.cache.tileKeyboard
      && (this.cache.tilePlaced || []).length > 0) {
      event.preventDefault();
      this.setCache({ tilePlaced: this.cache.tilePlaced.slice(0, -1) });
      this.render();
      return;
    }
    if (event.key === 'Enter' && this.cache.feedback && this.cache.confirmDone !== false && !typing && !onButton) {
      event.preventDefault();
      this.fetchNext();
      return;
    }
    if (typing) return;
    if (this.cache.feedback?.can_adjust_effort && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key.toLowerCase() === 'h') {
        event.preventDefault();
        this.adjustEffort('hard');
        return;
      }
      if (event.key.toLowerCase() === 'e' && (this.cache.responseMs ?? 9999) < 4000 && (this.cache.feedback.srs?.stage_before ?? 0) >= 1) {
        event.preventDefault();
        this.adjustEffort('easy');
        return;
      }
    }
    const q = this.cache.question;
    if (!q) return;
    if (q.type === 'contrast_pair' && !this.cache.feedback) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Tab') {
        event.preventDefault();
        const nextSlot = (this.cache.contrastSlot || 'a') === 'a' ? 'b' : 'a';
        this.setCache({ contrastSlot: nextSlot });
        this.render();
        return;
      }
      if (/^[1-4]$/.test(event.key)) {
        const slotId = this.cache.contrastSlot || 'a';
        const slot = (q.slots || []).find((s) => s.id === slotId);
        const option = slot?.options?.[Number(event.key) - 1];
        if (option) {
          event.preventDefault();
          this.selectContrastOption(slotId, option);
        }
        return;
      }
    }
    if (q.type === 'triage_mcq' && q.allow_dont_know && event.key === '0' && !this.cache.feedback) {
      event.preventDefault();
      this.submitDontKnow();
      return;
    }
    if (isChoiceQuestion(q) && /^[1-4]$/.test(event.key)) {
      const options = q.options || [];
      const option = options[Number(event.key) - 1];
      if (option && !this.cache.feedback) {
        event.preventDefault();
        this.selectOption(option);
      }
    }
  }
}
