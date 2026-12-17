/** M3-B：统一碎片化微冲刺视图（2m / 5m / 10m、通勤静音、峰终重排、断点续练、单词+动词交错）。 */
import { get, post } from '../api.js';
import {
  el, icon, pageHead, toast, setBusy, errorBox, pct, confirmDialog,
  questionTypeLabel, layerBadge, skeletonPage,
} from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { renderAudioBar, stopActiveAudio, clearPrimaryAudio } from '../audio.js';
import { renderDiffView } from '../diff.js';

const FRENCH_ATTRS = {
  lang: 'fr', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', autocomplete: 'off',
};

const PRESETS = [
  { key: '2m', title: '2 分钟 · 极速单点', desc: '约 5 题，只练一种题源，适合等电梯/排队' },
  { key: '5m', title: '5 分钟 · 黄金微冲刺', desc: '约 10 题，7 词 + 3 动词两段过渡（推荐）' },
  { key: '10m', title: '10 分钟 · 深度混练', desc: '约 18 题，单词、动词语境与产出全覆盖' },
];

const CHOICE_WORD_TYPES = new Set([
  'mcq_fr_zh', 'mcq_zh_fr', 'audio_mcq', 'gender_article_drill', 'cloze', 'triage_mcq', 'context_discover', 'contrast_pair',
]);

function renderSentenceWithBlank(sentence, className = 'verb-context-sentence') {
  const text = String(sentence || '');
  const parts = text.split('___');
  if (parts.length <= 1) {
    return el('div', { class: className, lang: 'fr' }, text);
  }
  const nodes = [];
  parts.forEach((seg, idx) => {
    if (seg) nodes.push(document.createTextNode(seg));
    if (idx < parts.length - 1) nodes.push(el('span', { class: 'verb-blank' }, '___'));
  });
  return el('div', { class: className, lang: 'fr' }, ...nodes);
}

function renderEnergyBar(done, goal) {
  const safeGoal = Math.max(1, Math.min(20, Number(goal) || 4));
  const safeDone = Math.max(0, Number(done) || 0);
  const segs = [];
  for (let i = 0; i < safeGoal; i += 1) {
    segs.push(el('span', {
      class: `sprint-energy-seg${i < safeDone ? ' filled' : ''}`,
      title: `微冲刺 ${i + 1}/${safeGoal}`,
    }));
  }
  return el('div', { class: 'sprint-energy-wrap' },
    el('div', { class: 'sprint-energy-bars', role: 'img', 'aria-label': `今日微冲刺能量 ${safeDone}/${safeGoal}` }, ...segs),
    el('span', { class: 'tiny muted' }, `今日 ${safeDone} / ${safeGoal} 次微冲刺`),
  );
}

export class SprintView {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = ctx.cache.sprint ||= {
      preset: '5m',
      silent: false,
      reviewOnly: false,
      scope: 'course',
    };
    this.container = null;
    this.sprint = null;
    this.currentItem = null;
    this.feedback = null;
    this.summary = null;
    this.busy = false;
    this.answer = '';
    this.dom = {};
    this.keyHandler = null;
    this.activeTimer = { elapsedMs: 0, lastTick: 0, interrupted: false };
    this.visHandler = null;
    this.blurHandler = null;
    this.focusHandler = null;
  }

  async mount(container) {
    this.container = container;
    this.bindTimerEvents();
    this.keyHandler = (e) => this.onKeydown(e);
    document.addEventListener('keydown', this.keyHandler);

    const pending = this.ctx.cache.pendingSprintStart;
    if (pending) {
      delete this.ctx.cache.pendingSprintStart;
      this.cache.preset = pending.preset || this.cache.preset || '5m';
      this.cache.silent = Boolean(pending.silent);
      this.cache.reviewOnly = Boolean(pending.reviewOnly);
      this.cache.scope = pending.scope || 'course';
      this.renderSkeleton('正在生成碎片微冲刺队列…');
      await this.startSprint(pending);
      return;
    }

    this.renderSkeleton('正在检查进行中的微冲刺…');
    try {
      const { data } = await get('/api/sprint/active');
      if (data?.active && !data.active.completed && data.active.current_item) {
        this.sprint = data.active;
        this.currentItem = data.active.current_item;
        this.feedback = null;
        this.summary = null;
        this.resetItemTimer();
        this.renderActive();
        return;
      }
    } catch { /* fallback to setup */ }
    this.renderSetup();
  }

  unmount() {
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    if (this.visHandler) document.removeEventListener('visibilitychange', this.visHandler);
    if (this.blurHandler) window.removeEventListener('blur', this.blurHandler);
    if (this.focusHandler) window.removeEventListener('focus', this.focusHandler);
    stopActiveAudio();
    clearPrimaryAudio();
  }

  bindTimerEvents() {
    this.visHandler = () => {
      if (document.visibilityState === 'hidden') {
        this.pauseTimer(true);
      } else {
        this.resumeTimer();
      }
    };
    this.blurHandler = () => this.pauseTimer(true);
    this.focusHandler = () => this.resumeTimer();
    document.addEventListener('visibilitychange', this.visHandler);
    window.addEventListener('blur', this.blurHandler);
    window.addEventListener('focus', this.focusHandler);
  }

  resetItemTimer() {
    this.activeTimer = {
      elapsedMs: 0,
      lastTick: document.visibilityState === 'hidden' ? 0 : performance.now(),
      interrupted: document.visibilityState === 'hidden',
    };
  }

  pauseTimer(markInterrupted = false) {
    if (this.activeTimer.lastTick > 0) {
      this.activeTimer.elapsedMs += Math.max(0, performance.now() - this.activeTimer.lastTick);
      this.activeTimer.lastTick = 0;
    }
    if (markInterrupted) this.activeTimer.interrupted = true;
  }

  resumeTimer() {
    if (this.activeTimer.lastTick === 0 && !this.feedback) {
      this.activeTimer.lastTick = performance.now();
    }
  }

  collectTiming() {
    this.pauseTimer(false);
    return {
      active_ms: Math.round(this.activeTimer.elapsedMs),
      was_interrupted: Boolean(this.activeTimer.interrupted),
      is_touch: Boolean(window.matchMedia?.('(pointer: coarse)').matches),
    };
  }

  renderSkeleton(sub = '加载中…') {
    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: '微冲刺', title: '碎片时间微冲刺', sub }),
      skeletonPage(),
    ));
  }

  renderSetup() {
    const boot = this.ctx.state.bootstrap || {};
    const sprintMeta = boot.sprint || { done_today: 0, goal: Number(boot.settings?.daily_sprint_goal) || 4 };
    const dueWords = Number(boot.course_totals?.due ?? boot.totals?.due ?? 0);
    const dueVerbs = Number(boot.verb_srs?.due_count ?? 0);

    const presetCards = PRESETS.map((p) => {
      const selected = this.cache.preset === p.key;
      return el('button', {
        type: 'button',
        class: `deck-card ${selected ? 'is-selected' : ''}`,
        onclick: () => { this.cache.preset = p.key; this.renderSetup(); },
      },
      el('div', { class: 'deck-card-head' },
        el('div', { class: 'deck-card-title' }, p.title),
        selected ? el('span', { class: 'badge badge-l1' }, '已选 ✓') : null,
      ),
      el('div', { class: 'tiny muted', style: 'line-height:1.55' }, p.desc));
    });

    const togglePill = (label, active, onClick) => el('button', {
      type: 'button',
      class: `pill-btn${active ? ' active' : ''}`,
      'aria-pressed': String(Boolean(active)),
      onclick: onClick,
    }, label);

    const startBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-lg',
      onclick: () => this.startSprint({
        preset: this.cache.preset,
        silent: this.cache.silent,
        reviewOnly: this.cache.reviewOnly,
        scope: this.cache.scope,
      }, startBtn),
    }, el('span', { html: icon('play', 18), 'aria-hidden': 'true' }), '立即开始微冲刺');

    const body = el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '碎片化微冲刺',
        title: '见缝插针练一局',
        sub: `当前到期：主课词汇 ${dueWords} · 动词卡片 ${dueVerbs}`,
        actions: renderEnergyBar(sprintMeta.done_today, sprintMeta.goal),
      }),
      el('section', { class: 'card' },
        el('div', { class: 'eyebrow' }, '选择微冲刺时长与题量'),
        el('div', { class: 'deck-grid', style: 'margin-top:10px' }, ...presetCards),
        el('div', { class: 'pill-strip', style: 'margin-top:16px' },
          togglePill(this.cache.silent ? '通勤静音：开（纯点击）' : '通勤静音：关', this.cache.silent, () => {
            this.cache.silent = !this.cache.silent;
            this.renderSetup();
          }),
          togglePill(this.cache.reviewOnly ? '仅复习到期：开' : '仅复习到期：关', this.cache.reviewOnly, () => {
            this.cache.reviewOnly = !this.cache.reviewOnly;
            this.renderSetup();
          }),
          togglePill(this.cache.scope === 'l98' ? '范围：L98 补充名词' : '范围：主课程', this.cache.scope === 'l98', () => {
            this.cache.scope = this.cache.scope === 'l98' ? 'course' : 'l98';
            this.renderSetup();
          }),
        ),
        el('div', { class: 'row-between', style: 'margin-top:20px;gap:12px;flex-wrap:wrap' },
          el('a', { class: 'btn btn-quiet', href: '#/words' }, '← 返回单词主页'),
          startBtn,
        ),
      ),
    );
    this.container.replaceChildren(body);
  }

  async startSprint(opts = {}, button = null) {
    if (this.busy) return;
    this.busy = true;
    if (button) setBusy(button, true, '准备队列…');
    try {
      const { data } = await post('/api/sprint/start', {
        preset: opts.preset || this.cache.preset || '5m',
        silent: Boolean(opts.silent ?? this.cache.silent),
        review_only: Boolean(opts.reviewOnly ?? this.cache.reviewOnly),
        scope: opts.scope || this.cache.scope || 'course',
      });
      this.sprint = data;
      this.currentItem = data.current_item;
      this.feedback = null;
      this.summary = null;
      this.answer = '';
      this.resetItemTimer();
      this.busy = false;
      if (button?.isConnected) setBusy(button, false);
      this.renderActive();
    } catch (error) {
      toast(`无法开始微冲刺：${error.message}`, { type: 'err', timeout: 5000 });
      this.renderSetup();
    } finally {
      this.busy = false;
      if (button?.isConnected) setBusy(button, false);
    }
  }

  async abandonSprint() {
    if (!this.sprint?.sprint_id) { this.renderSetup(); return; }
    const ok = await confirmDialog({
      title: '放弃当前微冲刺？',
      body: '已作答的单词和动词 FSRS 记录已自动保存；剩余题目将被取消。',
      confirmLabel: '放弃并返回',
      cancelLabel: '继续练习',
      danger: true,
    });
    if (!ok) return;
    try {
      await post('/api/sprint/abandon', { sprint_id: this.sprint.sprint_id });
    } catch { /* ignore */ }
    this.sprint = null;
    this.currentItem = null;
    this.feedback = null;
    this.summary = null;
    await this.ctx.refreshBootstrap?.({ silent: true });
    this.renderSetup();
  }

  renderActive() {
    if (!this.currentItem) {
      if (this.summary) this.renderSummary();
      else this.renderSetup();
      return;
    }

    const item = this.currentItem;
    const total = Number(this.sprint.total_count ?? item.total) || 1;
    const done = Number(this.sprint.completed_count ?? item.index) || 0;
    const isVerb = item.kind === 'verb';
    const isSilent = Boolean(this.sprint.silent);

    const head = el('div', { class: 'session-bar' },
      el('div', { class: 'session-bar-progress' },
        el('div', { class: 'progress-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(done) },
          el('div', { class: 'progress-fill', style: `width:${pct(done, total)}%` }),
        ),
        el('div', { class: 'session-count mono' }, `${done} / ${total}`),
      ),
      el('button', {
        class: 'btn btn-quiet btn-sm', type: 'button',
        onclick: () => this.abandonSprint(),
      }, '← 结束微冲刺'),
    );

    const meta = el('div', { class: 'question-meta' },
      el('span', { class: `badge ${isVerb ? 'badge-l2' : 'badge-l1'}` }, isVerb ? '动词变位' : '词汇记忆'),
      !isVerb && item.layer ? layerBadge(item.layer) : null,
      el('span', { class: 'question-type' }, questionTypeLabel(item.question_type)),
      item.is_retry ? el('span', { class: 'badge badge-partial' }, '本轮重练') : null,
      isSilent ? el('span', { class: 'badge' }, '静音纯点击') : null,
      item.lesson_id ? el('span', { class: 'badge' }, `第 ${item.lesson_id} 课`) : null,
    );

    const promptNode = this.renderItemPrompt(item, isSilent);
    const answerNode = this.renderItemInput(item);
    const feedbackNode = this.feedback ? this.renderFeedback(this.feedback, item) : null;

    const card = el('section', { class: 'card question-card', 'aria-label': '微冲刺题目' },
      meta,
      promptNode,
      answerNode,
      feedbackNode,
    );

    this.container.replaceChildren(el('div', { class: 'page' }, head, card));

    if (!this.feedback && this.dom.input && window.matchMedia?.('(pointer: fine)').matches) {
      setTimeout(() => this.dom.input.focus({ preventScroll: true }), 25);
    }
  }

  renderItemPrompt(item, isSilent) {
    if (item.kind === 'verb') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, item.question_type === 'verb_mcq' ? '选择正确变位' : '填写动词变位'),
        item.sentence
          ? renderSentenceWithBlank(item.sentence)
          : el('div', { class: 'prompt-fr', lang: 'fr' }, item.prompt),
        item.zh ? el('div', { class: 'prompt-pos', style: 'margin-top:6px' }, item.zh) : null,
        el('div', { class: 'prompt-pos' }, `主语：${item.subject_label} · 原形：${item.lemma}`),
      );
    }

    const qType = item.question_type;
    if (qType === 'context_discover') {
      const segs = Array.isArray(item.sentence_segments) ? item.sentence_segments : [{ text: item.sentence || '', highlight: false }];
      const sentNode = el('div', { class: 'discover-sentence', lang: 'fr' },
        ...segs.map((seg) => (seg.highlight ? el('mark', { class: 'discover-target' }, seg.text) : document.createTextNode(seg.text))),
      );
      return el('div', {},
        el('div', { class: 'prompt-label' }, '语境首遇'),
        sentNode,
        item.sentence_zh ? el('div', { class: 'prompt-pos', style: 'margin-top:6px' }, item.sentence_zh) : null,
      );
    }

    if (qType === 'audio_mcq' || qType === 'audio_dictation') {
      const bar = !isSilent && item.audio?.text
        ? renderAudioBar({
          text: item.audio.text, hAspire: item.audio.h_aspire, scope: 'word',
          autoPlay: true, ctx: this.ctx,
          onRateChange: (r) => post('/api/settings', { tts_rate: r }).catch(() => {}),
        })
        : null;
      return el('div', {},
        el('div', { class: 'prompt-label' }, '听法语读音作答'),
        bar || el('div', { class: 'prompt-fr', lang: 'fr' }, item.prompt || item.lemma),
        item.pos_label ? el('div', { class: 'prompt-pos' }, item.pos_label) : null,
      );
    }

    if (qType === 'cloze' && item.sentence) {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '选词填空'),
        renderSentenceWithBlank(item.sentence),
        item.zh ? el('div', { class: 'prompt-pos', style: 'margin-top:6px' }, item.zh) : null,
      );
    }

    if (qType === 'translate') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '把下面这句话译成法语'),
        el('div', { class: 'prompt-zh' }, item.prompt || item.zh || ''),
      );
    }

    if (qType === 'context_fill') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '语境填词'),
        renderSentenceWithBlank(item.sentence || item.prompt),
        (item.lemma || item.hint)
          ? el('div', { class: 'prompt-hint' },
            item.lemma ? el('span', {}, el('strong', {}, '原形：'), item.lemma) : null,
            (item.lemma && item.hint) ? el('span', {}, ' · ') : null,
            item.hint ? el('span', {}, item.hint) : null,
          )
          : null,
        item.zh ? el('div', { class: 'prompt-pos', style: 'margin-top:6px' }, item.zh) : null,
      );
    }

    if (qType === 'word_order') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '把词块排成一句法语'),
        el('div', { class: 'prompt-zh', style: 'font-size:22px' }, item.zh || item.prompt || ''),
        Array.isArray(item.chunks) && item.chunks.length
          ? el('div', { class: 'prompt-hint' }, el('span', { lang: 'fr' }, `词块：${item.chunks.join(' / ')}`))
          : null,
      );
    }

    if (qType === 'form_transform') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '词形变化'),
        item.sentence
          ? renderSentenceWithBlank(item.sentence)
          : el('div', { class: 'prompt-zh' }, item.prompt || ''),
        (item.lemma || item.target_desc || item.hint)
          ? el('div', { class: 'prompt-hint' },
            item.lemma ? el('span', {}, el('strong', {}, '原形：'), item.lemma) : null,
            (item.lemma && (item.target_desc || item.hint)) ? el('span', {}, ' · ') : null,
            (item.target_desc || item.hint) ? el('span', {}, item.target_desc || item.hint) : null,
          )
          : null,
        item.zh ? el('div', { class: 'prompt-pos', style: 'margin-top:6px' }, item.zh) : null,
        item.pos_label ? el('div', { class: 'prompt-pos' }, item.pos_label) : null,
      );
    }

    if (qType === 'tile_spell') {
      const tileLabels = Array.isArray(item.tiles)
        ? item.tiles.map((t) => (typeof t === 'string' ? t : (t.label || t.text || '').trim())).filter(Boolean)
        : [];
      return el('div', {},
        el('div', { class: 'prompt-label' }, '词块拼词'),
        el('div', { class: 'prompt-zh' }, item.prompt || ''),
        item.pos_label ? el('div', { class: 'prompt-pos' }, item.pos_label) : null,
        tileLabels.length
          ? el('div', { class: 'prompt-hint' }, el('span', { lang: 'fr' }, `可用词块：${tileLabels.join(' / ')}`))
          : null,
      );
    }

    if (qType === 'contrast_pair') {
      return el('div', {},
        el('div', { class: 'prompt-label' }, '最小对比辨析'),
        el('div', { class: 'prompt-zh', style: 'font-size:21px' }, item.prompt || '对比辨析'),
        item.hint ? el('div', { class: 'prompt-hint' }, el('span', {}, item.hint)) : null,
        item.pos_label ? el('div', { class: 'prompt-pos' }, item.pos_label) : null,
      );
    }

    const isFrenchPrompt = ['mcq_fr_zh', 'triage_mcq', 'gender_article_drill'].includes(qType);
    return el('div', {},
      el('div', { class: 'prompt-label' }, isFrenchPrompt ? '法语' : '中文释义'),
      el('div', { class: isFrenchPrompt ? 'prompt-fr' : 'prompt-zh', lang: isFrenchPrompt ? 'fr' : undefined }, item.prompt || item.lemma || ''),
      !isSilent && isFrenchPrompt && item.audio?.text
        ? renderAudioBar({
          text: item.audio.text, hAspire: item.audio.h_aspire, scope: 'word',
          autoPlay: false, compact: true, ctx: this.ctx,
        })
        : null,
      item.pos_label ? el('div', { class: 'prompt-pos' }, item.pos_label) : null,
      item.usage_hint ? el('div', { class: 'prompt-hint' }, el('span', {}, item.usage_hint)) : null,
    );
  }

  renderItemInput(item) {
    this.dom = {};
    const isMcq = (item.kind === 'verb' && item.question_type === 'verb_mcq')
      || (item.kind === 'word' && CHOICE_WORD_TYPES.has(item.question_type) && Array.isArray(item.options) && item.options.length > 0);

    if (isMcq) {
      const options = item.options || [];
      const isFrenchOption = item.kind === 'verb' || ['mcq_zh_fr', 'cloze', 'gender_article_drill'].includes(item.question_type);
      const grid = el('div', { class: item.kind === 'verb' ? 'options verb-mcq-grid' : 'options', role: 'group', 'aria-label': '选项' });
      options.forEach((opt, idx) => {
        const label = typeof opt === 'string' ? opt : (opt.label || opt.text || String(opt));
        const val = typeof opt === 'string' ? opt : (opt.value ?? label);
        const btn = el('button', {
          type: 'button',
          class: 'option',
          disabled: Boolean(this.feedback),
          onclick: () => this.submitAnswer(val, btn),
        },
        el('span', { class: 'option-key', 'aria-hidden': 'true' }, String(idx + 1)),
        el('span', {
          class: isFrenchOption ? 'option-text fr' : 'option-text',
          lang: isFrenchOption ? 'fr' : undefined,
        }, label));
        if (this.feedback) {
          if (String(val).toLowerCase() === String(this.feedback.expected || '').toLowerCase()) btn.classList.add('correct');
          else if (String(val) === String(this.feedback.user_answer || '')) btn.classList.add('wrong');
        }
        grid.append(btn);
      });
      this.dom.optionButtons = [...grid.querySelectorAll('button')];
      return grid;
    }

    const input = el('input', {
      class: 'answer-input',
      type: 'text',
      value: this.feedback ? (this.feedback.user_answer || this.answer) : this.answer,
      disabled: Boolean(this.feedback),
      placeholder: item.kind === 'verb' ? '只填谓语部分…' : '输入法语答案…',
      ...FRENCH_ATTRS,
      oninput: (e) => {
        this.answer = e.target.value;
        if (this.dom.submit) this.dom.submit.disabled = !e.target.value.trim() || Boolean(this.feedback);
      },
    });
    const submit = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-lg',
      disabled: !this.answer.trim() || Boolean(this.feedback),
      onclick: () => this.submitAnswer(this.answer, submit),
    }, this.feedback ? '已提交' : '提交答案');
    const kbd = attachSoftKeyboard(input, {
      label: 'à ç é 字符',
      shortcutsEnabled: this.ctx.state.bootstrap?.settings?.accent_shortcuts,
      onShortcutsToggle: (on) => {
        if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
        post('/api/settings', { accent_shortcuts: on }).catch(() => {});
      },
    });
    this.dom.input = input;
    this.dom.submit = submit;
    return el('div', { class: 'answer-area' },
      input,
      !this.feedback ? el('div', { class: 'input-tools' }, kbd.toggle, kbd.shortcutToggle) : null,
      !this.feedback ? kbd.shortcutHint : null,
      !this.feedback ? kbd.panel : null,
      !this.feedback ? el('div', { class: 'actions', style: 'margin-top:10px' }, el('span', { class: 'spacer' }), submit) : null,
    );
  }

  renderFeedback(feedback, item) {
    const isSilent = Boolean(this.sprint?.silent);
    const srsReason = feedback.verb_srs?.reason || feedback.srs?.reason || '';
    const rawMsg = String(feedback.message || '').trim();
    const redundantExpectedMsg = feedback.expected && rawMsg === `正确答案是「${feedback.expected}」。`;
    const bodyMessage = redundantExpectedMsg ? '' : rawMsg;

    const diffNode = !feedback.correct && feedback.expected && !Array.isArray(item.options)
      ? renderDiffView({
        actual: feedback.user_answer || '',
        expected: feedback.expected,
        acceptedVariants: feedback.accepted || [],
      })
      : null;

    const onRateChange = (r) => post('/api/settings', { tts_rate: r }).catch(() => {});
    // 句子朗读严格按需触发、scope: 'sentence'，静音模式下隐藏音频避免误触
    let feedbackAudio = null;
    if (!isSilent) {
      if (item.kind === 'verb' && item.tts_text) {
        feedbackAudio = renderAudioBar({
          text: item.tts_text,
          scope: 'sentence',
          autoPlay: false,
          compact: true,
          label: '听整句例句',
          ctx: this.ctx,
          onRateChange,
        });
      } else if (item.kind === 'word') {
        const isSentenceWord = ['translate', 'word_order', 'context_fill', 'cloze'].includes(item.question_type);
        if (isSentenceWord && feedback.expected) {
          const sentenceTts = item.question_type === 'cloze' && item.sentence
            ? item.sentence.replace('___', feedback.expected)
            : feedback.expected;
          feedbackAudio = renderAudioBar({
            text: sentenceTts,
            scope: 'sentence',
            autoPlay: false,
            compact: true,
            label: '听整句读音',
            ctx: this.ctx,
            onRateChange,
          });
        } else {
          const zhExpectedTypes = new Set(['mcq_fr_zh', 'audio_mcq', 'triage_mcq', 'context_discover']);
          const wordTts = item.audio?.text || (!zhExpectedTypes.has(item.question_type) ? feedback.expected : '');
          if (wordTts) {
            feedbackAudio = renderAudioBar({
              text: wordTts,
              hAspire: item.audio?.h_aspire,
              scope: 'word',
              autoPlay: false,
              compact: true,
              label: '听读音',
              ctx: this.ctx,
              onRateChange,
            });
          }
        }
      }
    }

    const nextBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary',
      id: 'sprint-next',
      onclick: () => this.advance(),
    }, feedback.completed ? '查看结算' : '下一题',
    el('span', { html: icon('arrow', 18), 'aria-hidden': 'true' }));

    return el('section', { class: `feedback ${feedback.correct ? 'ok' : 'bad'}`, 'aria-live': 'polite' },
      el('div', { class: 'feedback-head' },
        el('span', { class: 'feedback-icon', html: feedback.correct ? icon('check', 22) : icon('x', 22) }),
        el('span', {}, feedback.correct ? '答对了' : '再记一下'),
        feedback.re_queued ? el('span', { class: 'badge badge-partial' }, '已排入本轮稍后重练') : null,
      ),
      bodyMessage ? el('div', { class: 'feedback-body' }, bodyMessage) : null,
      diffNode,
      el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '参考答案'),
        el('strong', { lang: 'fr' }, feedback.expected || ''),
      ),
      feedbackAudio,
      srsReason ? el('div', { class: 'tiny muted', style: 'margin-top:6px' }, srsReason) : null,
      el('div', { class: 'feedback-actions' }, nextBtn, el('span', { class: 'next-hint' }, '按 Enter 继续')),
    );
  }

  async submitAnswer(rawAnswer, triggerBtn = null) {
    if (this.busy || this.feedback || !this.currentItem) return;
    const answer = String(rawAnswer ?? '').trim();
    if (!answer) return;
    this.busy = true;
    const timing = this.collectTiming();
    if (triggerBtn) setBusy(triggerBtn, true, '判分中…');
    for (const btn of this.dom.optionButtons || []) {
      if (btn && btn !== triggerBtn) btn.disabled = true;
    }
    try {
      const { data } = await post('/api/sprint/answer', {
        sprint_id: this.sprint.sprint_id,
        item_id: this.currentItem.item_id,
        answer,
        ...timing,
      });
      this.feedback = data;
      this.sprint = {
        ...this.sprint,
        completed_count: data.progress.completed_count,
        total_count: data.progress.total_count,
        retries_used: data.progress.retries_used,
        daily_sprints: data.daily_sprints,
      };
      if (data.completed) {
        this.summary = data.summary;
        await this.ctx.refreshBootstrap?.({ silent: true });
      }
      this.busy = false;
      this.renderActive();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
      if (!this.feedback) {
        if (triggerBtn?.isConnected) setBusy(triggerBtn, false);
        for (const btn of this.dom.optionButtons || []) {
          if (btn?.isConnected) btn.disabled = false;
        }
      }
    }
  }

  advance() {
    if (!this.feedback) return;
    if (this.feedback.completed) {
      this.currentItem = null;
      this.feedback = null;
      this.renderSummary();
      return;
    }
    this.currentItem = this.feedback.next_item;
    this.feedback = null;
    this.answer = '';
    this.resetItemTimer();
    this.renderActive();
  }

  renderSummary() {
    const s = this.summary || { answered: 0, correct: 0, accuracy: 0, words_answered: 0, verbs_answered: 0, retries_used: 0 };
    const daily = this.sprint?.daily_sprints || this.ctx.state.bootstrap?.sprint || { done_today: 1, goal: 4 };
    const body = el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '微冲刺完成',
        title: '这一小段完成得很漂亮！',
        sub: `单词 ${s.words_answered} 题 · 动词 ${s.verbs_answered} 题 · 重练 ${s.retries_used} 次`,
      }),
      el('div', { class: 'card' },
        renderEnergyBar(daily.done_today, daily.goal),
        el('div', { class: 'stat-grid', style: 'margin-top:16px' },
          el('div', { class: 'stat' }, el('div', { class: 'stat-value mono' }, s.answered), el('div', { class: 'stat-label' }, '完成题数')),
          el('div', { class: 'stat ok' }, el('div', { class: 'stat-value mono' }, s.correct), el('div', { class: 'stat-label' }, '答对')),
          el('div', { class: 'stat accent' }, el('div', { class: 'stat-value mono' }, `${s.accuracy}%`), el('div', { class: 'stat-label' }, '正确率')),
        ),
        el('div', { class: 'row', style: 'margin-top:18px' },
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            onclick: () => this.startSprint({
              preset: this.cache.preset,
              silent: this.cache.silent,
              reviewOnly: this.cache.reviewOnly,
              scope: this.cache.scope,
            }),
          }, '再来一局'),
          el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => this.renderSetup() }, '切换时长'),
          el('a', { class: 'btn btn-quiet', href: '#/words' }, '回单词主页'),
        ),
      ),
    );
    this.container.replaceChildren(body);
  }

  onKeydown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (this.feedback) {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.advance();
      }
      return;
    }
    if (this.currentItem && ['1', '2', '3', '4'].includes(event.key) && this.dom.optionButtons?.length) {
      if (document.activeElement?.tagName === 'INPUT') return;
      const idx = Number(event.key) - 1;
      const btn = this.dom.optionButtons[idx];
      if (btn && !btn.disabled) {
        event.preventDefault();
        btn.click();
      }
      return;
    }
    if (event.key === 'Enter' && this.dom.input && document.activeElement === this.dom.input) {
      event.preventDefault();
      this.submitAnswer(this.answer, this.dom.submit);
    }
  }
}
