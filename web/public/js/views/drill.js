/**
 * 第 97 课衣物/颜色/花纹材质与尺寸感觉 — 无记忆曲线两阶段速背听写视图。
 * 阶段 0：展示 10–15 词 + 后台并发预生成全部中法音频
 * 阶段 1：随机仅播法语，各对 2 次即逐词升级
 * 阶段 2：随机仅播中文或仅播法语，连对 20 题或全批无错通关即结束。
 */
import { get, post } from '../api.js';
import {
  el, icon, pageHead, toast, setBusy, confirmDialog, skeletonPage,
} from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { renderDiffView } from '../diff.js';
import {
  playBilingualAudio, preloadAudioBlob, stopActiveAudio,
  getVoice, getSavedRate, tierForRate, RATE_OPTIONS, normalizeRate,
} from '../audio.js';

const FRENCH_ATTRS = {
  lang: 'fr',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  autocomplete: 'off',
};

const RULE_BADGE_TEXT = {
  noun_article: '必带冠词',
  color_pair: '必写阴阳性',
  color_single: '颜色单式',
  relaxed_phrase: '可省介词/性数',
};

function formatDuration(ms) {
  const secs = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

export class DrillView {
  constructor(ctx, { onBack = null } = {}) {
    this.ctx = ctx;
    this.onBack = onBack;
    this.cache = ctx.cache.drill ||= {
      phase: 'dashboard',
      lessonId: 97,
      catalog: null,
      selectedCategory: 'all',
      showAllCats: false,
      batchCount: 12,
      onlyUncleared: true,
      sessionId: null,
      previewWords: [],
      progress: null,
      question: null,
      feedback: null,
      summary: null,
      audioPrep: { done: 0, total: 0, ready: false, failed: 0, runId: 0 },
      lastAutoplayedQid: null,
    };
    if (!this.cache.lessonId) this.cache.lessonId = 97;
    this.container = null;
    this.busy = false;
    this.mounted = false;
    this.keyHandler = null;
    this.prepStatusNode = null;
    this.prepFillNode = null;
  }

  backBar() {
    if (typeof this.onBack !== 'function') return null;
    return el('div', { class: 'activity-back-row' },
      el('button', {
        class: 'btn btn-quiet btn-sm',
        type: 'button',
        onclick: () => {
          stopActiveAudio();
          this.onBack();
        },
      }, '← 返回活动目录'),
    );
  }

  async mount(container) {
    this.container = container;
    this.mounted = true;
    this.keyHandler = (e) => this.onKeydown(e);
    document.addEventListener('keydown', this.keyHandler);

    if (this.cache.phase === 'dictation' && this.cache.sessionId && this.cache.question) {
      this.render();
      return;
    }
    if (this.cache.phase === 'preview' && this.cache.sessionId && this.cache.previewWords?.length) {
      this.render();
      return;
    }
    if (this.cache.phase === 'summary' && this.cache.summary) {
      this.render();
      return;
    }

    await this.loadCatalog({ lessonId: this.cache.lessonId || 97 });
  }

  unmount() {
    this.mounted = false;
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    stopActiveAudio();
  }

  async loadCatalog({ lessonId = this.cache.lessonId || 97, silent = false } = {}) {
    if (!silent && this.container) {
      this.container.replaceChildren(skeletonPage());
    }
    try {
      const lid = Number(lessonId) === 98 ? 98 : 97;
      const { data } = await get(`/api/drill/catalog?lesson_id=${lid}`);
      this.cache.lessonId = lid;
      this.cache.catalog = data;
      this.cache.phase = 'dashboard';
      if (this.mounted) this.render();
    } catch (error) {
      toast(error?.message || '加载速背词库失败', { type: 'err' });
    }
  }

  onKeydown(event) {
    if (!this.mounted) return;
    if (this.cache.phase !== 'dictation' || !this.cache.question) return;
    const target = event.target;
    const isTyping = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (event.altKey && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      this.playCurrentPrompt();
      return;
    }
    if (!isTyping && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      this.playCurrentPrompt();
      return;
    }
    if (event.key === 'Enter' && this.cache.feedback && !this.busy) {
      event.preventDefault();
      this.advanceNext();
    }
  }

  playCurrentPrompt({ text = null, lang = null, hAspire = false } = {}) {
    const q = this.cache.question;
    const playText = text || q?.audio_text;
    const playLang = lang || q?.voice_lang || 'fr';
    if (!playText) return;
    const voice = playLang === 'zh' ? 'zh_xiaoxiao' : getVoice(this.ctx);
    const rate = getSavedRate(this.ctx);
    playBilingualAudio({
      text: playText,
      lang: playLang,
      voice,
      rate,
      hAspire: playLang === 'fr' ? Boolean(hAspire || q?.h_aspire) : false,
      scope: 'word',
      onState: (st) => {
        const btn = this.container?.querySelector('#drill-play-btn');
        if (!btn) return;
        btn.classList.toggle('loading', st === 'loading');
        btn.classList.toggle('playing', st === 'playing');
        btn.classList.toggle('error', st === 'error');
      },
    });
  }

  async startNewSession({ wordIds = null, triggerBtn = null } = {}) {
    if (this.busy) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    stopActiveAudio();
    try {
      const payload = {
        lesson_id: Number(this.cache.lessonId) === 98 ? 98 : 97,
        category: this.cache.selectedCategory || 'all',
        count: Number(this.cache.batchCount) || 12,
        only_uncleared: Boolean(this.cache.onlyUncleared),
      };
      if (Array.isArray(wordIds) && wordIds.length) {
        payload.word_ids = wordIds;
      }
      const { data } = await post('/api/drill/start', payload);
      this.cache.sessionId = data.session_id;
      this.cache.previewWords = data.words || [];
      this.cache.progress = data.progress;
      this.cache.question = null;
      this.cache.feedback = null;
      this.cache.summary = null;
      this.cache.lastAutoplayedQid = null;
      this.cache.phase = 'preview';
      this.render();
      this.startBackgroundAudioPrep(this.cache.previewWords);
    } catch (error) {
      toast(error?.message || '开启速背失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  startBackgroundAudioPrep(words = []) {
    const runId = (this.cache.audioPrep?.runId || 0) + 1;
    const tasks = [];
    const frVoice = getVoice(this.ctx);
    const rate = getSavedRate(this.ctx);
    const tier = tierForRate(rate);

    for (const w of words) {
      if (w.fr_speech) {
        tasks.push({ text: w.fr_speech, voice: frVoice, rate, hAspire: Boolean(w.h_aspire), scope: 'word', tier });
      }
      if (w.zh_speech) {
        tasks.push({ text: w.zh_speech, voice: 'zh_xiaoxiao', rate: 1, hAspire: false, scope: 'word', tier: 'normal' });
      }
    }

    this.cache.audioPrep = { done: 0, total: tasks.length, ready: tasks.length === 0, failed: 0, runId };
    this.updatePrepDom();
    if (!tasks.length) return;

    // 后端并发预热（每次最多 36 条单词，严格不含整句）
    for (let i = 0; i < tasks.length; i += 36) {
      const chunk = tasks.slice(i, i + 36).map((t) => ({
        text: t.text,
        voice: t.voice,
        tier: t.tier,
        h_aspire: t.hAspire,
        scope: 'word',
      }));
      post('/api/tts/prefetch', { items: chunk, voice: frVoice }).catch(() => {});
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < tasks.length) {
        if (!this.mounted || this.cache.audioPrep.runId !== runId) return;
        const idx = cursor;
        cursor += 1;
        const task = tasks[idx];
        const res = await preloadAudioBlob(task);
        if (!this.mounted || this.cache.audioPrep.runId !== runId) return;
        this.cache.audioPrep.done += 1;
        if (!res.ok) this.cache.audioPrep.failed += 1;
        if (this.cache.audioPrep.done >= this.cache.audioPrep.total) {
          this.cache.audioPrep.ready = true;
        }
        this.updatePrepDom();
      }
    };
    const concurrency = Math.min(3, tasks.length);
    for (let i = 0; i < concurrency; i += 1) {
      worker().catch(() => {});
    }
  }

  updatePrepDom() {
    const prep = this.cache.audioPrep || { done: 0, total: 0, ready: true, failed: 0 };
    const ratio = prep.total > 0 ? Math.min(100, Math.round((prep.done / prep.total) * 100)) : 100;
    if (this.prepFillNode) {
      this.prepFillNode.style.width = `${ratio}%`;
    }
    if (this.prepStatusNode) {
      if (prep.ready) {
        this.prepStatusNode.textContent = prep.failed > 0
          ? `中法音频缓存完成（${prep.total - prep.failed}/${prep.total} 成功，其余将在播放时兜底）`
          : `全部 ${prep.total} 条中法双语音频已预生成并缓存在本地 ✓`;
      } else {
        this.prepStatusNode.textContent = `正在后台生成中法音频：${prep.done} / ${prep.total}（可边看词表边等，或直接开始）`;
      }
    }
  }

  async enterDictation(triggerBtn = null) {
    if (this.busy || !this.cache.sessionId) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    stopActiveAudio();
    try {
      const { data } = await post('/api/drill/next', { session_id: this.cache.sessionId });
      this.cache.progress = data.progress;
      if (data.done) {
        this.cache.summary = data.summary;
        this.cache.question = null;
        this.cache.phase = 'summary';
      } else {
        this.cache.question = data.question;
        this.cache.feedback = null;
        this.cache.phase = 'dictation';
      }
      if (this.mounted) this.render();
    } catch (error) {
      toast(error?.message || '进入听写失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async submitAnswer(answerRaw, triggerBtn = null) {
    if (this.busy || !this.cache.sessionId || !this.cache.question || this.cache.feedback) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post('/api/drill/answer', {
        session_id: this.cache.sessionId,
        question_id: this.cache.question.question_id,
        answer: answerRaw,
      });
      this.cache.feedback = data;
      this.cache.progress = data.progress;
      if (data.summary) this.cache.summary = data.summary;
      if (this.mounted) this.render();
      if (!data.correct && data.fr_speech) {
        setTimeout(() => {
          if (this.mounted && this.cache.phase === 'dictation' && this.cache.feedback) {
            this.playCurrentPrompt({
              text: data.fr_speech,
              lang: 'fr',
              hAspire: Boolean(this.cache.question?.h_aspire),
            });
          }
        }, 60);
      }
    } catch (error) {
      toast(error?.message || '提交失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async advanceNext(triggerBtn = null) {
    if (this.busy || !this.cache.sessionId) return;
    stopActiveAudio();
    if (this.cache.feedback?.done && this.cache.summary) {
      this.cache.question = null;
      this.cache.feedback = null;
      this.cache.phase = 'summary';
      this.render();
      return;
    }
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post('/api/drill/next', { session_id: this.cache.sessionId });
      this.cache.progress = data.progress;
      if (data.done) {
        this.cache.summary = data.summary;
        this.cache.question = null;
        this.cache.feedback = null;
        this.cache.phase = 'summary';
      } else {
        this.cache.question = data.question;
        this.cache.feedback = null;
        this.cache.phase = 'dictation';
      }
      if (this.mounted) this.render();
    } catch (error) {
      toast(error?.message || '加载下一题失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async handleResetProgress() {
    const lid = Number(this.cache.lessonId) === 98 ? 98 : 97;
    const cat = this.cache.selectedCategory || 'all';
    const total = this.cache.catalog?.total || (lid === 98 ? 257 : 81);
    const label = cat === 'all' ? `第 ${lid} 课全部 ${total} 词` : `「${cat}」分类`;
    const ok = await confirmDialog({
      title: `重置${label}过关记录？`,
      body: '重置后这批词将重新回到待背状态，不会删除任何音频缓存。',
      confirmLabel: '确认重置',
      danger: true,
    });
    if (!ok) return;
    try {
      const { data } = await post('/api/drill/reset', { lesson_id: lid, category: cat });
      this.cache.catalog = data;
      toast(`已重置${label}过关进度`, { type: 'ok' });
      if (this.mounted) this.render();
    } catch (error) {
      toast(error?.message || '重置失败', { type: 'err' });
    }
  }

  /* ------------------------------ 渲染分发 ------------------------------ */

  render() {
    if (!this.container) return;
    if (this.cache.phase === 'preview') return this.renderPreview();
    if (this.cache.phase === 'dictation') return this.renderDictation();
    if (this.cache.phase === 'summary') return this.renderSummary();
    return this.renderDashboard();
  }

  renderDashboard() {
    const catalog = this.cache.catalog;
    if (!catalog) {
      this.loadCatalog({ lessonId: this.cache.lessonId || 97 });
      return;
    }
    const lid = Number(catalog.lesson_id || this.cache.lessonId || 97);
    const selectedCat = this.cache.selectedCategory || 'all';
    const allCategories = catalog.categories || [];
    const showAllCats = Boolean(this.cache.showAllCats) || allCategories.length <= 8;
    const visibleCats = showAllCats ? allCategories : allCategories.slice(0, 8);
    const catMeta = selectedCat === 'all'
      ? { name: '全部词汇', total: catalog.total, cleared: catalog.cleared_total, uncleared: catalog.uncleared_total }
      : (allCategories.find((c) => c.name === selectedCat) || { name: selectedCat, total: 0, cleared: 0, uncleared: 0 });
    const countChoices = [10, 12, 15];

    const lessons = catalog.lessons || [
      { id: 97, title: '第 97 课 · 衣物颜色描述', total: 81, cleared_total: 0 },
      { id: 98, title: '第 98 课 · 生活补充名词', total: 257, cleared_total: 0 },
    ];
    const lessonSwitch = el('div', { class: 'pill-strip', role: 'group', 'aria-label': '切换速背课次', style: 'margin-bottom:12px' },
      ...lessons.map((l) => el('button', {
        type: 'button',
        class: `pill-btn ${Number(l.id) === lid ? 'active' : ''}`,
        onclick: () => {
          if (Number(l.id) === lid) return;
          this.cache.selectedCategory = 'all';
          this.cache.showAllCats = false;
          this.loadCatalog({ lessonId: l.id, silent: true });
        },
      }, l.id === 97
        ? `第 97 课 · 衣物颜色描述（${l.cleared_total}/${l.total}）`
        : `第 98 课 · 生活补充名词（${l.cleared_total}/${l.total}）`)),
    );

    const lockBanner = el('div', { class: 'card card-tight drill-lock-banner' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:10px;align-items:center' },
          el('span', { class: 'badge badge-l3', html: `${icon('lock', 14)} 已脱离常规 SRS` }),
          el('span', { class: 'muted tiny' }, catalog.l98_lock_reason || '第 97、98 课均不与常规课程混背，统一在此速背通关'),
        ),
        el('span', { class: 'badge badge-ok' }, '无记忆曲线 · 强效听写过关模式'),
      ),
    );

    const rulesCard = el('div', { class: 'card card-tight' },
      el('div', { class: 'eyebrow' }, '背诵流程（3 步极速通关）'),
      el('div', { class: 'drill-steps-grid', style: 'margin-top:10px' },
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '0. 词表先览 + 预生成音频'),
          el('p', { class: 'muted tiny' }, '一次展示 10–15 词及中文释义，后台并发合成全部法语+中文音频。'),
        ),
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '1. 第 1 阶段 · 听法语对 2 次'),
          el('p', { class: 'muted tiny' }, '仅播法语读音默写法语；每个词累计对满 2 次即自动升级。'),
        ),
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '2. 第 2 阶段 · 听中默法 / 听法默中'),
          el('p', { class: 'muted tiny' }, '随机仅播中文默法语，或仅播法语默中文；连对 20 题或全批过关即通关。'),
        ),
      ),
    );

    const ruleDesc = lid === 98
      ? '判分规则：第 98 课 257 个生活补充名词均按「名词必带正确性数冠词」判分（兼容 un/une 与 le/la/les，元音/哑音 h 需用不定冠词，h aspiré 不省音；所有重音严格判错）。'
      : '判分规则：衣物必须带冠词（un/une/le/la/des/les）；9 个变位颜色必须写全阴阳性（如 blanc, blanche）；花纹材质与尺寸无需冠词、介词和阴阳性；所有重音严格判错。';

    const pickerCard = el('div', { class: 'card drill-picker-card' },
      lessonSwitch,
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        el('div', {},
          el('div', { class: 'eyebrow' }, lid === 98 ? '第 98 课分类补充名词库（21 类）' : '第 97 课分类词汇库（覆盖第 9 课同类词）'),
          el('h2', { style: 'font-size:20px;margin-top:4px' },
            `${catMeta.name} · 总 ${catMeta.total} 词（已过关 ${catMeta.cleared} · 剩余 ${catMeta.uncleared}）`),
          el('p', { class: 'muted tiny', style: 'margin-top:6px' }, ruleDesc),
        ),
        el('button', {
          class: 'btn btn-quiet',
          type: 'button',
          onclick: () => this.handleResetProgress(),
        }, '重置本课记录'),
      ),
      el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择词汇分类', style: 'margin-top:14px' },
        el('button', {
          type: 'button',
          class: `pill-btn ${selectedCat === 'all' ? 'active' : ''}`,
          onclick: () => { this.cache.selectedCategory = 'all'; this.renderDashboard(); },
        }, `全部（${catalog.cleared_total}/${catalog.total}）`),
        ...visibleCats.map((c) => el('button', {
          type: 'button',
          class: `pill-btn ${selectedCat === c.name ? 'active' : ''}`,
          onclick: () => { this.cache.selectedCategory = c.name; this.renderDashboard(); },
        }, `${c.name}（${c.cleared}/${c.total}）`)),
        allCategories.length > 8 ? el('button', {
          type: 'button',
          class: 'pill-btn',
          onclick: () => { this.cache.showAllCats = !this.cache.showAllCats; this.renderDashboard(); },
        }, this.cache.showAllCats ? '收起分类' : `展开全部分类（${allCategories.length}）`) : null,
      ),
      el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap;align-items:center;margin-top:14px' },
        el('span', { class: 'muted tiny' }, '每组词数：'),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '每组词数' },
          ...countChoices.map((n) => el('button', {
            type: 'button',
            class: `pill-btn ${Number(this.cache.batchCount) === n ? 'active' : ''}`,
            onclick: () => { this.cache.batchCount = n; this.renderDashboard(); },
          }, `${n} 词`)),
        ),
        el('button', {
          type: 'button',
          class: `pill-btn ${this.cache.onlyUncleared ? 'active' : ''}`,
          'aria-pressed': String(Boolean(this.cache.onlyUncleared)),
          onclick: () => { this.cache.onlyUncleared = !this.cache.onlyUncleared; this.renderDashboard(); },
        }, this.cache.onlyUncleared ? '优先未过关词 ✓' : '全部随机抽取'),
      ),
      el('div', { class: 'row', style: 'margin-top:18px;gap:12px;flex-wrap:wrap;align-items:center' },
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          onclick: (e) => this.startNewSession({ triggerBtn: e.currentTarget }),
        }, `开始速背「${catMeta.name}」`),
        catMeta.uncleared === 0 && catMeta.total > 0
          ? el('span', { class: 'badge badge-ok' }, '本分类全部词已过关！点击仍可整组随机重刷')
          : null,
      ),
    );

    const previewTable = el('details', { class: 'card card-tight' },
      el('summary', { class: 'drill-summary-toggle' },
        `查看「${catMeta.name}」词表（${catMeta.total} 词）`),
      el('div', { class: 'drill-catalog-grid', style: 'margin-top:12px' },
        ...catalog.items
          .filter((it) => selectedCat === 'all' || it.category === selectedCat)
          .map((it) => el('div', { class: `drill-catalog-row ${it.cleared ? 'cleared' : ''}` },
            el('div', {},
              el('span', { class: 'drill-fr-word', lang: 'fr' }, it.answer_display),
              it.in_l9 ? el('span', { class: 'badge', style: 'margin-left:6px' }, 'L9') : null,
              it.cleared ? el('span', { class: 'badge badge-ok', style: 'margin-left:6px' }, '已过关') : null,
            ),
            el('div', { class: 'muted tiny' }, `${it.sub_group} · ${it.sense_zh}`),
          )),
      ),
    );

    const page = el('div', { class: 'page' },
      this.backBar(),
      pageHead({
        eyebrow: '活动 · 词汇速背',
        title: `第 ${lid} 课词汇速背`,
        sub: '无记忆曲线 · 展示预热 + 两阶段中法听写默写',
      }),
      lockBanner,
      pickerCard,
      rulesCard,
      previewTable,
    );
    this.container.replaceChildren(page);
  }

  renderPreview() {
    const words = this.cache.previewWords || [];
    const prep = this.cache.audioPrep || { done: 0, total: 0, ready: false, failed: 0 };
    const ratio = prep.total > 0 ? Math.min(100, Math.round((prep.done / prep.total) * 100)) : 100;

    this.prepStatusNode = el('div', { class: 'muted tiny', id: 'drill-audio-text' },
      prep.ready
        ? `全部 ${prep.total} 条中法双语音频已预生成并缓存在本地 ✓`
        : `正在后台生成中法音频：${prep.done} / ${prep.total}（可边看词表边等，或直接开始）`);
    this.prepFillNode = el('div', { class: 'progress-fill', id: 'drill-audio-bar', style: `width:${ratio}%` });

    const prepCard = el('div', { class: 'card card-tight drill-prep-card' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'eyebrow' }, `阶段 0 · 先认读本组 ${words.length} 个词`),
          this.prepStatusNode,
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('button', {
            class: 'btn btn-quiet',
            type: 'button',
            onclick: () => {
              stopActiveAudio();
              this.cache.phase = 'dashboard';
              this.renderDashboard();
            },
          }, '重选分类'),
          el('button', {
            class: 'btn btn-primary',
            type: 'button',
            onclick: (e) => this.enterDictation(e.currentTarget),
          }, '记好了，进入第 1 阶段听写 →'),
        ),
      ),
      el('div', { class: 'progress-track', style: 'margin-top:10px' }, this.prepFillNode),
    );

    const cards = el('div', { class: 'drill-word-grid' },
      ...words.map((w, idx) => el('div', { class: 'card card-tight drill-word-card' },
        el('div', { class: 'row-between', style: 'gap:8px;align-items:flex-start' },
          el('div', {},
            el('div', { class: 'tiny muted' }, `#${idx + 1} · ${w.category} · ${w.sub_group}`),
            el('div', { class: 'drill-word-fr', lang: 'fr' }, w.answer_display),
            el('div', { class: 'drill-word-zh' }, w.sense_zh),
          ),
          el('div', { class: 'row', style: 'gap:6px' },
            el('button', {
              class: 'btn btn-quiet drill-mini-play',
              type: 'button',
              title: '试听法语读音',
              onclick: () => playBilingualAudio({
                text: w.fr_speech,
                lang: 'fr',
                voice: getVoice(this.ctx),
                rate: getSavedRate(this.ctx),
                hAspire: Boolean(w.h_aspire),
                scope: 'word',
              }),
            }, el('span', { html: icon('volume', 14) }), ' 法'),
            el('button', {
              class: 'btn btn-quiet drill-mini-play',
              type: 'button',
              title: '试听中文读音',
              onclick: () => playBilingualAudio({
                text: w.zh_speech,
                lang: 'zh',
                voice: 'zh_xiaoxiao',
                scope: 'word',
              }),
            }, el('span', { html: icon('volume', 14) }), ' 中'),
          ),
        ),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;margin-top:8px' },
          el('span', { class: 'badge' }, RULE_BADGE_TEXT[w.grading_rule] || '默写'),
          w.in_l9 ? el('span', { class: 'badge badge-l3' }, '第 9 课同类') : null,
          w.note ? el('span', { class: 'tiny muted' }, w.note) : null,
        ),
      )),
    );

    const bottomBar = el('div', { class: 'card card-tight row-between', style: 'gap:12px;flex-wrap:wrap;align-items:center' },
      el('span', { class: 'muted tiny' }, '提示：第一阶段听法语默法语对 2 次即升级；第二阶段随机听中文默法语或听法语默中文，连对 20 题或全批过关即结束。'),
      el('button', {
        class: 'btn btn-primary btn-lg',
        type: 'button',
        onclick: (e) => this.enterDictation(e.currentTarget),
      }, '开始听写默写 →'),
    );

    const lid = Number(this.cache.lessonId) === 98 ? 98 : 97;
    const page = el('div', { class: 'page' },
      this.backBar(),
      pageHead({
        eyebrow: `词汇速背 · 第 ${lid} 课`,
        title: '词表预览与音频准备',
        sub: `第 ${lid} 课 · 本组共 ${words.length} 词`,
      }),
      prepCard,
      cards,
      bottomBar,
    );
    this.container.replaceChildren(page);
  }

  renderDictation() {
    const q = this.cache.question;
    const progress = this.cache.progress || {
      total_words: 0, stage1_remaining: 0, stage2_upgraded: 0,
      stage2_cleared: 0, stage2_streak: 0, target_streak: 20,
    };
    const fb = this.cache.feedback;
    if (!q) return this.renderDashboard();

    const isZhPrompt = q.voice_lang === 'zh';
    const answerZh = q.answer_lang === 'zh';
    const stageBadge = q.stage === 1
      ? el('span', { class: 'badge' }, `第 1 阶段 · 听法语默法语（本词已对 ${q.stage1_correct}/2）`)
      : el('span', { class: `badge ${isZhPrompt ? 'badge-l3' : 'badge-ok'}` },
        answerZh ? '第 2 阶段 · 听法语默中文' : '第 2 阶段 · 听中文默法语');

    const streakPct = Math.min(100, Math.round((progress.stage2_streak / Math.max(1, progress.target_streak)) * 100));
    const clearedPct = progress.total_words > 0
      ? Math.min(100, Math.round((progress.stage2_cleared / progress.total_words) * 100))
      : 0;

    const currentRate = getSavedRate(this.ctx);
    const speedBar = el('div', { class: 'speed-pills', role: 'group', 'aria-label': '朗读语速' },
      ...RATE_OPTIONS.map((opt) => {
        const active = opt.value === currentRate;
        return el('button', {
          type: 'button',
          class: `speed-pill ${active ? 'active' : ''}`,
          'aria-pressed': String(active),
          onclick: () => {
            const next = normalizeRate(opt.value);
            try { localStorage.setItem('fr_tts_rate', String(next)); } catch { /* ignore */ }
            if (this.ctx?.state?.bootstrap?.settings) {
              this.ctx.state.bootstrap.settings.tts_rate = next;
            }
            this.renderDictation();
            this.playCurrentPrompt();
          },
        }, opt.label);
      }),
    );

    const statusCard = el('div', { class: 'card card-tight' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          stageBadge,
          el('span', { class: 'tiny muted' }, `${q.category} · ${q.sub_group}`),
        ),
        el('div', { class: 'row', style: 'gap:8px;align-items:center' },
          speedBar,
          el('button', {
            class: 'btn btn-quiet',
            type: 'button',
            onclick: () => {
              stopActiveAudio();
              this.cache.phase = 'preview';
              this.renderPreview();
            },
          }, '回看词表'),
        ),
      ),
      el('div', { class: 'drill-dual-bars', style: 'margin-top:12px' },
        el('div', {},
          el('div', { class: 'row-between tiny muted', style: 'margin-bottom:4px' },
            el('span', {}, '二阶段连续不错'),
            el('strong', {}, `${progress.stage2_streak} / ${progress.target_streak}`),
          ),
          el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: `width:${streakPct}%` })),
        ),
        el('div', {},
          el('div', { class: 'row-between tiny muted', style: 'margin-bottom:4px' },
            el('span', {}, '全批二阶段通关'),
            el('strong', {}, `${progress.stage2_cleared} / ${progress.total_words}（一阶段剩 ${progress.stage1_remaining}）`),
          ),
          el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill drill-fill-ok', style: `width:${clearedPct}%` })),
        ),
      ),
    );

    const playBtnLabel = isZhPrompt
      ? '播放中文语音 · 请默写法语（按 R 重播）'
      : (answerZh ? '播放法语读音 · 请默写中文意思（按 R 重播）' : '播放法语读音 · 请默写法语（按 R 重播）');

    const playBtn = el('button', {
      id: 'drill-play-btn',
      type: 'button',
      class: 'btn btn-primary drill-hero-audio-btn',
      onclick: () => this.playCurrentPrompt(),
    },
    el('span', { html: icon('volume', 22), 'aria-hidden': 'true' }),
    el('span', {}, playBtnLabel));

    const inputAttrs = answerZh
      ? { lang: 'zh-CN' }
      : FRENCH_ATTRS;

    const input = el('input', {
      id: 'drill-input',
      type: 'text',
      class: 'text-input drill-answer-input',
      placeholder: answerZh ? '请在此默写中文意思…' : '请在此默写法语拼写…',
      disabled: Boolean(fb),
      value: fb ? (fb.user_answer || '') : '',
      ...inputAttrs,
    });

    const submitBtn = el('button', {
      type: 'submit',
      class: 'btn btn-primary btn-lg',
      disabled: Boolean(fb),
    }, '提交答案');

    const form = el('form', {
      class: 'drill-answer-form',
      onsubmit: (e) => {
        e.preventDefault();
        if (!this.cache.feedback) this.submitAnswer(input.value, submitBtn);
      },
    }, input, submitBtn);

    const kbd = answerZh ? null : attachSoftKeyboard(input, { label: '法语重音键盘' });

    let feedbackNode = null;
    if (fb) {
      const nextBtn = el('button', {
        type: 'button',
        class: 'btn btn-primary btn-lg',
        style: 'margin-top:12px',
        onclick: (e) => this.advanceNext(e.currentTarget),
      }, fb.done ? '🎉 已通关！查看结算 (Enter)' : '下一题 (Enter) →');

      const wrongCompareNode = !fb.correct
        ? (fb.answer_lang === 'zh'
          ? el('div', { class: 'diff-box' },
            el('div', { class: 'diff-row' },
              el('span', { class: 'diff-label' }, '你的输入'),
              el('span', { class: 'diff-del' }, fb.user_answer || '（未填）'),
            ),
            el('div', { class: 'diff-row' },
              el('span', { class: 'diff-label' }, '正确意思'),
              el('span', { class: 'diff-ins' }, fb.sense_zh),
            ),
          )
          : renderDiffView({ actual: fb.user_answer, expected: fb.expected }))
        : null;

      feedbackNode = el('div', { class: `alert-box ${fb.correct ? 'ok' : 'err'}`, style: 'margin-top:16px' },
        el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('strong', { style: 'font-size:17px' }, fb.correct ? '✓ 回答正确' : '✗ 回答有误'),
          fb.upgraded ? el('span', { class: 'badge badge-ok' }, '✨ 已对 2 次，升级至第 2 阶段！') : null,
        ),
        fb.message ? el('p', { style: 'margin-top:6px' }, fb.message) : null,
        el('div', { class: 'drill-feedback-answer', style: 'margin-top:10px' },
          el('span', { class: 'drill-word-fr', lang: 'fr' }, fb.expected_fr || fb.expected),
          el('span', { class: 'muted', style: 'margin-left:10px' }, fb.sense_zh),
          fb.note ? el('span', { class: 'tiny muted', style: 'margin-left:8px' }, `(${fb.note})`) : null,
        ),
        wrongCompareNode,
        nextBtn,
      );
    }

    const questionCard = el('div', { class: 'card drill-question-card' },
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
        el('span', { class: 'badge' }, q.rule_hint),
        q.in_l9 ? el('span', { class: 'badge badge-l3' }, '含第 9 课') : null,
      ),
      el('div', { class: 'drill-audio-hero' }, playBtn),
      form,
      !fb && kbd ? el('div', { class: 'drill-kbd-wrap' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, kbd.toggle, kbd.shortcutToggle),
        kbd.shortcutHint,
        kbd.panel,
      ) : null,
      feedbackNode,
    );

    const page = el('div', { class: 'page' },
      this.backBar(),
      statusCard,
      questionCard,
    );
    this.container.replaceChildren(page);

    if (!fb) {
      setTimeout(() => {
        if (input.isConnected && !input.disabled) input.focus({ preventScroll: true });
      }, 20);
      if (this.cache.lastAutoplayedQid !== q.question_id) {
        this.cache.lastAutoplayedQid = q.question_id;
        setTimeout(() => {
          if (this.mounted && this.cache.question?.question_id === q.question_id && !this.cache.feedback) {
            this.playCurrentPrompt();
          }
        }, 40);
      }
    }
  }

  renderSummary() {
    const summary = this.cache.summary;
    if (!summary) return this.renderDashboard();

    const reasonText = summary.finish_reason === 'streak_20'
      ? `二阶段连续 ${summary.target_streak} 题不错，达成连胜通关！`
      : `本组全部 ${summary.total_words} 个词在二阶段无错通关！`;

    const wrongWords = summary.wrong_words || [];

    const summaryCard = el('div', { class: 'card' },
      el('div', { class: 'eyebrow' }, '本组速背通关'),
      el('h2', { style: 'font-size:24px;margin-top:4px' }, reasonText),
      el('div', { class: 'stat-grid', style: 'margin-top:16px' },
        el('div', { class: 'stat ok' },
          el('div', { class: 'stat-value' }, summary.total_words),
          el('div', { class: 'stat-label' }, '通关词数'),
        ),
        el('div', { class: 'stat accent' },
          el('div', { class: 'stat-value' }, `${summary.accuracy}%`),
          el('div', { class: 'stat-label' }, '总准确率'),
        ),
        el('div', { class: 'stat gold' },
          el('div', { class: 'stat-value' }, summary.stage2_streak),
          el('div', { class: 'stat-label' }, '二阶段连对'),
        ),
        el('div', { class: 'stat' },
          el('div', { class: 'stat-value' }, formatDuration(summary.duration_ms)),
          el('div', { class: 'stat-label' }, '本组用时'),
        ),
      ),
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-top:18px' },
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          onclick: (e) => this.startNewSession({ triggerBtn: e.currentTarget }),
        }, '继续背下一组 →'),
        wrongWords.length > 0 ? el('button', {
          class: 'btn btn-quiet btn-lg',
          type: 'button',
          onclick: (e) => this.startNewSession({
            wordIds: wrongWords.map((w) => w.word_id),
            triggerBtn: e.currentTarget,
          }),
        }, `只重刷本组错词（${wrongWords.length} 词）`) : null,
        el('button', {
          class: 'btn btn-quiet',
          type: 'button',
          onclick: () => this.loadCatalog({ lessonId: this.cache.lessonId || 97 }),
        }, '返回分类首页'),
      ),
    );

    const wrongCard = el('div', { class: 'card card-tight' },
      el('div', { class: 'eyebrow' }, wrongWords.length ? `本组出错词清单（${wrongWords.length} 词）` : '零失误表现'),
      wrongWords.length
        ? el('div', { class: 'drill-catalog-grid', style: 'margin-top:10px' },
          ...wrongWords.map((w) => el('div', { class: 'drill-catalog-row' },
            el('div', {},
              el('span', { class: 'drill-fr-word', lang: 'fr' }, w.answer_display),
              el('span', { class: 'badge badge-l3', style: 'margin-left:8px' }, `错 ${w.wrongs} 次`),
            ),
            el('div', { class: 'muted tiny' }, w.sense_zh),
          )))
        : el('p', { class: 'muted', style: 'margin-top:8px' }, '本组全程零错误，记忆非常扎实！'),
    );

    const lid = Number(summary.lesson_id || this.cache.lessonId || 97);
    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar(),
      pageHead({
        eyebrow: `词汇速背 · 第 ${lid} 课`,
        title: '通关结算',
        sub: `第 ${lid} 课 · 已记录过关词`,
      }),
      summaryCard,
      wrongCard,
    ));
  }
}
