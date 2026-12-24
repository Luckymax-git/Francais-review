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
  pair_form: '必写阴阳性双式',
  relaxed_phrase: '短语/动词/词条',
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
      lessonId: 98,
      catalog: null,
      selectedCategory: 'all',
      catFilter: 'all', // all | uncleared | cleared
      catSearch: '',
      wordFilter: 'all', // all | uncleared | cleared | selected
      wordSearch: '',
      selectedByLesson: {},
      lastCustomWordIds: null,
      isCustomBatch: false,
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
    this.cache.lessonId ||= 98;
    this.cache.wordFilter ||= 'all';
    this.cache.wordSearch ||= '';
    this.cache.selectedByLesson ||= {};
    this.container = null;
    this.busy = false;
    this.mounted = false;
    this.keyHandler = null;
    this.prepStatusNode = null;
    this.prepFillNode = null;
    this.pickerRefs = null;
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

    const pending = this.ctx.cache.pendingDrill;
    if (pending) {
      this.ctx.cache.pendingDrill = null;
      stopActiveAudio();
      const nextLid = pending.lessonId === 'course' ? 1 : (Number(pending.lessonId) || 98);
      if (pending.count) this.cache.batchCount = Number(pending.count);
      if (pending.onlyUncleared !== undefined) this.cache.onlyUncleared = Boolean(pending.onlyUncleared);
      this.cache.lessonId = nextLid;
      this.cache.selectedCategory = pending.category || 'all';
      this.cache.catFilter = 'all';
      this.cache.catSearch = '';
      this.cache.wordFilter = 'all';
      this.cache.wordSearch = '';
      this.cache.question = null;
      this.cache.feedback = null;
      this.cache.summary = null;
      this.cache.phase = 'dashboard';
      await this.loadCatalog({ lessonId: nextLid });
      if (pending.autoStart && this.mounted) {
        await this.startNewSession();
      } else if (pending.focusPicker && this.mounted) {
        setTimeout(() => {
          this.pickerRefs?.pickerCard?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 50);
      }
      return;
    }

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

    await this.loadCatalog({ lessonId: this.cache.lessonId || 98 });
  }

  unmount() {
    this.mounted = false;
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    stopActiveAudio();
  }

  async loadCatalog({ lessonId = this.cache.lessonId || 98, silent = false } = {}) {
    if (!silent && this.container) {
      this.container.replaceChildren(skeletonPage());
    }
    try {
      const lid = Number(lessonId) || 98;
      const { data } = await get(`/api/drill/catalog?lesson_id=${lid}`);
      this.cache.lessonId = Number(data.lesson_id) || lid;
      this.cache.catalog = data;
      this.cache.phase = 'dashboard';
      if (this.mounted) this.render();
    } catch (error) {
      toast(error?.message || '加载速背词库失败', { type: 'err' });
    }
  }

  async switchLesson(lessonId) {
    const lid = Number(lessonId) || 98;
    this.cache.lessonId = lid;
    this.cache.selectedCategory = 'all';
    this.cache.catFilter = 'all';
    this.cache.catSearch = '';
    this.cache.wordFilter = 'all';
    this.cache.wordSearch = '';
    await this.loadCatalog({ lessonId: lid });
  }

  getSelectedIds(lessonId = this.cache.lessonId || 98) {
    const lid = String(Number(lessonId) || 98);
    this.cache.selectedByLesson ||= {};
    const raw = this.cache.selectedByLesson[lid];
    return new Set(Array.isArray(raw) ? raw : []);
  }

  setSelectedIds(idSet, lessonId = this.cache.lessonId || 98) {
    const lid = String(Number(lessonId) || 98);
    this.cache.selectedByLesson ||= {};
    this.cache.selectedByLesson[lid] = [...idSet];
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
      const lid = Number(this.cache.lessonId) || 98;
      const payload = {
        lesson_id: lid,
        category: this.cache.selectedCategory || 'all',
        count: Number(this.cache.batchCount) || 12,
        only_uncleared: Boolean(this.cache.onlyUncleared),
      };
      if (Array.isArray(wordIds) && wordIds.length) {
        payload.word_ids = wordIds;
        this.cache.isCustomBatch = true;
        this.cache.lastCustomWordIds = [...wordIds];
      } else {
        this.cache.isCustomBatch = false;
        this.cache.lastCustomWordIds = null;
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
    const lid = Number(this.cache.lessonId) || 98;
    const cat = this.cache.selectedCategory || 'all';
    const total = this.cache.catalog?.total || 0;
    const label = cat === 'all' ? `第 ${lid} 课全部 ${total} 词` : `第 ${lid} 课「${cat}」`;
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

  /* ------------------------------ 词表自选速背（零闪烁局部 Patch） ------------------------------ */

  getFilteredPickerItems() {
    const catalog = this.cache.catalog;
    if (!catalog) return { baseItems: [], visibleItems: [], lid: 98, selectedCat: 'all' };
    const lid = Number(catalog.lesson_id) || Number(this.cache.lessonId) || 98;
    const selectedCat = this.cache.selectedCategory || 'all';
    const wordFilter = this.cache.wordFilter || 'all';
    const q = String(this.cache.wordSearch || '').trim().toLowerCase();
    const selectedSet = this.getSelectedIds(lid);

    const allItems = Array.isArray(catalog.items) ? catalog.items : [];
    const baseItems = wordFilter === 'selected'
      ? allItems.filter((it) => selectedSet.has(it.word_id))
      : allItems.filter((it) => selectedCat === 'all' || it.category === selectedCat);

    const visibleItems = baseItems.filter((it) => {
      if (wordFilter === 'uncleared' && it.cleared) return false;
      if (wordFilter === 'cleared' && !it.cleared) return false;
      if (wordFilter === 'selected' && !selectedSet.has(it.word_id)) return false;
      if (q) {
        const hay = `${it.answer_display || ''} ${it.sense_zh || ''} ${it.category || ''} ${it.sub_group || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return { baseItems, visibleItems, lid, selectedCat, allItems };
  }

  patchWordPickerSelectionState() {
    const refs = this.pickerRefs;
    const catalog = this.cache.catalog;
    if (!refs || !catalog) return;
    const lid = Number(catalog.lesson_id) || Number(this.cache.lessonId) || 98;
    const selectedSet = this.getSelectedIds(lid);
    const allItems = Array.isArray(catalog.items) ? catalog.items : [];
    const itemMap = new Map(allItems.map((it) => [it.word_id, it]));
    const selectedItems = [...selectedSet].map((id) => itemMap.get(id)).filter(Boolean);
    const count = selectedItems.length;

    if (refs.selectedTabBtn) {
      refs.selectedTabBtn.textContent = `已选 (${count})`;
    }

    if (refs.launchCustomBtn) {
      refs.launchCustomBtn.disabled = count === 0;
      refs.launchCustomBtn.textContent = count > 0 ? `速背已选 (${count} 词)` : '自选词速背';
      refs.launchCustomBtn.classList.toggle('btn-ok', count > 0);
    }

    if (refs.trayNode) {
      refs.trayNode.classList.toggle('has-selection', count > 0);
      const previewChips = selectedItems.slice(0, 6).map((it) => el('span', { class: 'badge badge-l1', lang: 'fr' }, it.answer_display));
      if (selectedItems.length > 6) {
        previewChips.push(el('span', { class: 'tiny muted' }, `+${selectedItems.length - 6} 词`));
      }
      const startBtn = el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: count === 0,
        onclick: (e) => {
          if (count > 0) this.startNewSession({ wordIds: selectedItems.map((x) => x.word_id), triggerBtn: e.currentTarget });
        },
      }, el('span', { html: icon('play', 14), 'aria-hidden': 'true' }), count > 0 ? `开始速背已选 (${count} 词) →` : '请先点选单词');

      const clearBtn = count > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-quiet btn-sm',
        onclick: () => this.selectPickerBatch('clear'),
      }, '清空已选') : null;

      refs.trayNode.replaceChildren(
        el('div', { class: 'drill-picker-tray-info' },
          count > 0
            ? el('strong', { style: 'font-size:14px' }, `已自选 ${count} 个单词`)
            : el('span', { class: 'muted tiny' }, '点击下方任意单词即可勾选，支持自选 1 个或多个单词针对性速背'),
          count > 0 ? el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;margin-top:6px' }, ...previewChips) : null,
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          clearBtn,
          startBtn,
        ),
      );
    }
  }

  patchWordPickerGrid() {
    const refs = this.pickerRefs;
    if (!refs?.grid) return;
    const { baseItems, visibleItems, lid } = this.getFilteredPickerItems();
    const selectedSet = this.getSelectedIds(lid);
    refs.wordBtnMap = new Map();

    if (refs.countLabel) {
      refs.countLabel.textContent = `显示 ${visibleItems.length} / ${baseItems.length} 词`;
    }

    if (refs.filterBtns) {
      const wf = this.cache.wordFilter || 'all';
      for (const [key, btn] of Object.entries(refs.filterBtns)) {
        btn.classList.toggle('active', wf === key);
      }
    }

    if (!visibleItems.length) {
      refs.grid.replaceChildren(
        el('p', { class: 'muted tiny', style: 'grid-column:1/-1;padding:12px 4px;margin:0' },
          (this.cache.wordFilter === 'selected')
            ? '当前尚未勾选任何单词；请切换回「全部」或「未过关」点击卡片勾选。'
            : '没有匹配该筛选或关键词的单词。'),
      );
      this.patchWordPickerSelectionState();
      return;
    }

    const cards = visibleItems.map((it) => {
      const isSelected = selectedSet.has(it.word_id);
      const checkNode = el('span', { class: 'drill-pick-check', 'aria-hidden': 'true' }, isSelected ? '✓' : '');
      const btn = el('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(isSelected),
        class: `drill-word-pick ${isSelected ? 'is-selected' : ''} ${it.cleared ? 'is-cleared' : ''}`.trim(),
        dataset: { wordId: it.word_id },
        onclick: () => this.togglePickWord(it.word_id),
      },
      el('div', { class: 'drill-pick-top' },
        el('span', { class: 'drill-fr-word', lang: 'fr' }, it.answer_display),
        checkNode,
      ),
      el('div', { class: 'drill-pick-zh' }, it.sense_zh),
      el('div', { class: 'drill-pick-meta' },
        el('span', { class: 'tiny muted' }, it.category || it.sub_group),
        it.cleared
          ? el('span', { class: 'badge badge-ok' }, '已过关')
          : (it.in_l9 ? el('span', { class: 'badge' }, 'L9') : null),
      ));
      refs.wordBtnMap.set(it.word_id, { btn, checkNode });
      return btn;
    });

    refs.grid.replaceChildren(...cards);
    this.patchWordPickerSelectionState();
  }

  togglePickWord(wordId) {
    const lid = Number(this.cache.lessonId) || 98;
    const selectedSet = this.getSelectedIds(lid);
    const nextSelected = !selectedSet.has(wordId);
    if (nextSelected) selectedSet.add(wordId);
    else selectedSet.delete(wordId);
    this.setSelectedIds(selectedSet, lid);

    if (this.cache.wordFilter === 'selected' && !nextSelected) {
      this.patchWordPickerGrid();
      return;
    }

    const entry = this.pickerRefs?.wordBtnMap?.get(wordId);
    if (entry) {
      entry.btn.classList.toggle('is-selected', nextSelected);
      entry.btn.setAttribute('aria-checked', String(nextSelected));
      entry.checkNode.textContent = nextSelected ? '✓' : '';
    }
    this.patchWordPickerSelectionState();
  }

  selectPickerBatch(mode) {
    const { visibleItems, lid } = this.getFilteredPickerItems();
    const selectedSet = this.getSelectedIds(lid);
    if (mode === 'clear') {
      selectedSet.clear();
    } else if (mode === 'visible') {
      for (const it of visibleItems) selectedSet.add(it.word_id);
    } else if (mode === 'uncleared') {
      for (const it of visibleItems) {
        if (!it.cleared) selectedSet.add(it.word_id);
      }
    }
    this.setSelectedIds(selectedSet, lid);
    this.patchWordPickerGrid();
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
      this.loadCatalog({ lessonId: this.cache.lessonId || 98 });
      return;
    }
    this.pickerRefs = null;
    const lid = Number(catalog.lesson_id) || Number(this.cache.lessonId) || 98;
    const isMainLesson = lid < 90;
    const selectedCat = this.cache.selectedCategory || 'all';
    const allCategories = catalog.categories || [];
    const catMeta = selectedCat === 'all'
      ? { name: isMainLesson ? '整课词表' : '全部小分类', total: catalog.total, cleared: catalog.cleared_total, uncleared: catalog.uncleared_total }
      : (allCategories.find((c) => c.name === selectedCat) || { name: selectedCat, total: 0, cleared: 0, uncleared: 0 });
    const countChoices = [10, 12, 15];

    // 清理本课已不存在的失效 ID（如重启去重或重置后保持干净）
    const validIds = new Set((catalog.items || []).map((it) => it.word_id));
    const currentSelected = this.getSelectedIds(lid);
    let cleaned = false;
    for (const id of [...currentSelected]) {
      if (!validIds.has(id)) {
        currentSelected.delete(id);
        cleaned = true;
      }
    }
    if (cleaned) this.setSelectedIds(currentSelected, lid);

    const availableLessons = Array.isArray(catalog.available_lessons) ? catalog.available_lessons : [];
    const lessonSwitchCard = availableLessons.length > 1
      ? el('section', { class: 'card card-tight', 'aria-label': '切换速背课次' },
        el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px' },
          el('span', { class: 'eyebrow' }, '选择速背课次（第 1–11 主课 / 第 98 课分类）'),
          catalog.theme ? el('span', { class: 'tiny muted', lang: 'fr' }, catalog.theme) : null,
        ),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '速背课次列表' },
          ...availableLessons.map((l) => {
            const active = Number(l.id) === lid;
            const done = l.total > 0 && l.cleared_total >= l.total;
            const label = Number(l.id) === 98
              ? `第 98 课 · 专项 (${l.cleared_total}/${l.total})`
              : `第 ${l.id} 课 (${l.cleared_total}/${l.total})${done ? ' ✓' : ''}`;
            return el('button', {
              type: 'button',
              class: `pill-btn ${active ? 'active' : ''}`,
              'aria-pressed': String(active),
              onclick: () => this.switchLesson(l.id),
            }, label);
          }),
        ),
      )
      : null;

    const rulesCard = el('div', { class: 'card card-tight' },
      el('div', { class: 'eyebrow' }, '两阶段无曲线速通规则'),
      el('div', { class: 'drill-steps-grid', style: 'margin-top:8px' },
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '0. 词表先览 + 预生成音频'),
          el('p', { class: 'muted tiny' }, '展示 10–15 词及中文释义，后台并发合成法语+中文音频。'),
        ),
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '1. 阶段一 · 听法语对 2 次'),
          el('p', { class: 'muted tiny' }, '仅播法语读音默写法语；每词对满 2 次自动升级。'),
        ),
        el('div', { class: 'drill-step-chip' },
          el('strong', {}, '2. 阶段二 · 双方向 + 连对 5 题'),
          el('p', { class: 'muted tiny' }, '中→法拼写 + 法→中（支持无声调全拼），双方向均对且连对 5 题通关。'),
        ),
      ),
    );

    const ruleDesc = isMainLesson
      ? '判分：名词必带冠词（元音开头标明 un/une 者须写不定冠词）；双式词写全阴阳性；法译中支持无声调全拼；重音严格判错。'
      : '判分：名词必带冠词；9 个变位颜色写全阴阳性；楼层、方位介词与花纹材质按短语原样拼写；重音严格判错。';

    const launchCustomBtn = el('button', {
      type: 'button',
      class: `btn btn-quiet btn-lg ${currentSelected.size > 0 ? 'btn-ok' : ''}`.trim(),
      disabled: currentSelected.size === 0,
      onclick: (e) => {
        const ids = [...this.getSelectedIds(lid)];
        if (ids.length) this.startNewSession({ wordIds: ids, triggerBtn: e.currentTarget });
      },
    }, currentSelected.size > 0 ? `速背已选 (${currentSelected.size} 词)` : '自选词速背');

    const launchCard = el('section', { class: 'card drill-launch-bar', 'aria-label': '快速开始速背' },
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        el('div', {},
          el('div', { class: 'eyebrow' }, isMainLesson ? `第 ${lid} 课 · 共 ${allCategories.length} 个词性分类` : `当前已选分类 · 共 ${allCategories.length} 个小分类`),
          el('h2', { class: 'section-title', style: 'margin-top:2px;font-size:21px' },
            `${catMeta.name} · 总 ${catMeta.total} 词（已过关 ${catMeta.cleared} · 剩余 ${catMeta.uncleared}）`),
          el('p', { class: 'muted tiny', style: 'margin-top:4px' }, ruleDesc),
        ),
        el('button', {
          class: 'btn btn-quiet btn-sm',
          type: 'button',
          onclick: () => this.handleResetProgress(),
        }, selectedCat === 'all' ? `重置第 ${lid} 课记录` : '重置本分类记录'),
      ),
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted tiny' }, '每组：'),
          el('div', { class: 'segmented-tabs', role: 'group', 'aria-label': '每组词数' },
            ...countChoices.map((n) => el('button', {
              type: 'button',
              class: `segmented-tab ${Number(this.cache.batchCount) === n ? 'active' : ''}`,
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
        el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
          catMeta.uncleared === 0 && catMeta.total > 0
            ? el('span', { class: 'badge badge-ok' }, '本组已清零 ✓')
            : null,
          launchCustomBtn,
          el('button', {
            class: 'btn btn-primary btn-lg',
            type: 'button',
            onclick: (e) => this.startNewSession({ triggerBtn: e.currentTarget }),
          }, el('span', { html: icon('play', 17), 'aria-hidden': 'true' }), `开始速背「${catMeta.name}」`),
        ),
      ),
    );

    const showSearch = allCategories.length >= 8;
    const searchQ = showSearch ? String(this.cache.catSearch || '').trim().toLowerCase() : '';
    const catFilter = showSearch ? (this.cache.catFilter || 'all') : 'all';
    const filteredCategories = allCategories.filter((c) => {
      if (catFilter === 'uncleared' && c.cleared >= c.total) return false;
      if (catFilter === 'cleared' && c.cleared < c.total) return false;
      if (searchQ && !c.name.toLowerCase().includes(searchQ)) return false;
      return true;
    });

    const allCardPct = catalog.total > 0 ? Math.min(100, Math.round((catalog.cleared_total / catalog.total) * 100)) : 0;
    const deckCards = [];
    if (!searchQ && catFilter === 'all') {
      deckCards.push(el('button', {
        type: 'button',
        class: `deck-card ${selectedCat === 'all' ? 'is-selected' : ''}`,
        onclick: () => { this.cache.selectedCategory = 'all'; this.renderDashboard(); },
      },
      el('div', { class: 'deck-card-head' },
        el('div', { class: 'deck-card-title' }, isMainLesson ? `第 ${lid} 课全课合集` : '全部小分类合集'),
        el('span', { class: `badge ${selectedCat === 'all' ? 'badge-l1' : ''}` }, selectedCat === 'all' ? '已选 ✓' : '全课'),
      ),
      el('div', {},
        el('div', { class: 'deck-card-meta', style: 'margin-bottom:6px' },
          el('span', {}, `${catalog.cleared_total}/${catalog.total} 词`),
          el('span', {}, `${allCardPct}%`),
        ),
        el('div', { class: 'deck-bar' }, el('span', { style: `width:${allCardPct}%` })),
      )));
    }
    for (const c of filteredCategories) {
      const done = c.total > 0 && c.cleared >= c.total;
      const pctVal = c.total > 0 ? Math.min(100, Math.round((c.cleared / c.total) * 100)) : 0;
      const isSel = selectedCat === c.name;
      deckCards.push(el('button', {
        type: 'button',
        class: `deck-card ${done ? 'is-sage' : ''} ${isSel ? 'is-selected' : ''}`.trim(),
        onclick: () => { this.cache.selectedCategory = c.name; this.renderDashboard(); },
      },
      el('div', { class: 'deck-card-head' },
        el('div', { class: 'deck-card-title', style: 'font-size:15.5px' }, c.name),
        isSel
          ? el('span', { class: 'badge badge-l1' }, '已选 ✓')
          : (done ? el('span', { class: 'badge badge-ok' }, '✓') : null),
      ),
      el('div', {},
        el('div', { class: 'deck-card-meta', style: 'margin-bottom:6px' },
          el('span', {}, `${c.cleared}/${c.total} 词`),
          el('span', {}, `${pctVal}%`),
        ),
        el('div', { class: 'deck-bar' }, el('span', { style: `width:${pctVal}%` })),
      )));
    }

    const searchInput = showSearch ? el('input', {
      type: 'search',
      class: 'text-input',
      placeholder: '搜索小分类（如：颜色、客厅、方位、衣物）…',
      value: this.cache.catSearch || '',
      oninput: (e) => {
        this.cache.catSearch = e.target.value;
        this.renderDashboard();
      },
    }) : null;

    const filterRow = showSearch ? el('div', { class: 'drill-filter-row' },
      el('div', { class: 'segmented-tabs', role: 'group', 'aria-label': '分类完成度筛选' },
        el('button', {
          type: 'button',
          class: `segmented-tab ${catFilter === 'all' ? 'active' : ''}`,
          onclick: () => { this.cache.catFilter = 'all'; this.renderDashboard(); },
        }, `全部 (${allCategories.length})`),
        el('button', {
          type: 'button',
          class: `segmented-tab ${catFilter === 'uncleared' ? 'active' : ''}`,
          onclick: () => { this.cache.catFilter = 'uncleared'; this.renderDashboard(); },
        }, '未清零'),
        el('button', {
          type: 'button',
          class: `segmented-tab ${catFilter === 'cleared' ? 'active' : ''}`,
          onclick: () => { this.cache.catFilter = 'cleared'; this.renderDashboard(); },
        }, '已通关'),
      ),
      searchInput,
    ) : null;

    const deckSection = el('section', { class: 'card stack', 'aria-label': `选择第 ${lid} 课分类牌组` },
      filterRow,
      deckCards.length
        ? el('div', { class: 'deck-grid' }, ...deckCards)
        : el('p', { class: 'muted tiny' }, '没有匹配该筛选条件的小分类。'),
    );

    const countLabel = el('span', { class: 'badge mono' });
    const trayNode = el('div', { class: 'drill-picker-tray' });
    const pickerGrid = el('div', { class: 'drill-picker-grid' });

    const wf = this.cache.wordFilter || 'all';
    const filterBtnAll = el('button', {
      type: 'button',
      class: `segmented-tab ${wf === 'all' ? 'active' : ''}`,
      onclick: () => { this.cache.wordFilter = 'all'; this.patchWordPickerGrid(); },
    }, '全部');
    const filterBtnUncleared = el('button', {
      type: 'button',
      class: `segmented-tab ${wf === 'uncleared' ? 'active' : ''}`,
      onclick: () => { this.cache.wordFilter = 'uncleared'; this.patchWordPickerGrid(); },
    }, '未过关');
    const filterBtnCleared = el('button', {
      type: 'button',
      class: `segmented-tab ${wf === 'cleared' ? 'active' : ''}`,
      onclick: () => { this.cache.wordFilter = 'cleared'; this.patchWordPickerGrid(); },
    }, '已过关');
    const filterBtnSelected = el('button', {
      type: 'button',
      class: `segmented-tab ${wf === 'selected' ? 'active' : ''}`,
      onclick: () => { this.cache.wordFilter = 'selected'; this.patchWordPickerGrid(); },
    }, `已选 (${currentSelected.size})`);

    const wordSearchInput = el('input', {
      type: 'search',
      class: 'text-input',
      placeholder: '搜索法语单词、中文意思或分类…',
      value: this.cache.wordSearch || '',
      oninput: (e) => {
        this.cache.wordSearch = e.target.value;
        this.patchWordPickerGrid();
      },
    });

    const pickerCard = el('section', {
      class: 'card stack',
      id: 'drill-word-picker',
      'aria-label': `第 ${lid} 课词表与自选单词速背`,
    },
    el('div', { class: 'drill-picker-head' },
      el('div', {},
        el('div', { class: 'eyebrow' }, `第 ${lid} 课 · 自选单词速背`),
        el('h2', { class: 'section-title', style: 'margin-top:2px;font-size:19px' },
          `点选「${catMeta.name}」单词自定义速背`),
      ),
      countLabel,
    ),
    el('div', { class: 'drill-picker-controls' },
      el('div', { class: 'segmented-tabs', role: 'group', 'aria-label': '词表状态筛选' },
        filterBtnAll,
        filterBtnUncleared,
        filterBtnCleared,
        filterBtnSelected,
      ),
      wordSearchInput,
      el('div', { class: 'drill-picker-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-quiet btn-sm',
          onclick: () => this.selectPickerBatch('uncleared'),
        }, '全选未过关'),
        el('button', {
          type: 'button',
          class: 'btn btn-quiet btn-sm',
          onclick: () => this.selectPickerBatch('visible'),
        }, '全选当前'),
        el('button', {
          type: 'button',
          class: 'btn btn-quiet btn-sm',
          onclick: () => this.selectPickerBatch('clear'),
        }, '清空'),
      ),
    ),
    trayNode,
    pickerGrid,
    );

    const page = el('div', { class: 'page stack' },
      this.backBar(),
      pageHead({
        eyebrow: `活动 · 第 ${lid} 课词汇速背`,
        title: isMainLesson ? `第 ${lid} 课词汇速背` : `第 ${lid} 课分类速背`,
        sub: '脱离常规记忆曲线，两阶段中法听写速通（法译中支持无声调全拼免切输入法）',
        actions: el('span', { class: 'badge badge-ok mono' }, `本课过关 ${catalog.cleared_total}/${catalog.total}`),
      }),
      lessonSwitchCard,
      launchCard,
      deckSection,
      pickerCard,
      rulesCard,
    );
    this.pickerRefs = {
      pickerCard,
      grid: pickerGrid,
      trayNode,
      launchCustomBtn,
      countLabel,
      selectedTabBtn: filterBtnSelected,
      filterBtns: {
        all: filterBtnAll,
        uncleared: filterBtnUncleared,
        cleared: filterBtnCleared,
        selected: filterBtnSelected,
      },
      wordBtnMap: new Map(),
    };
    this.container.replaceChildren(page);
    this.patchWordPickerGrid();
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

    const prepCard = el('div', { class: 'session-bar', style: 'flex-direction:column;align-items:stretch;gap:8px' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'eyebrow', style: 'margin-bottom:2px' }, `阶段 0 · 先认读本组 ${words.length} 个词`),
          this.prepStatusNode,
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('button', {
            class: 'btn btn-quiet btn-sm',
            type: 'button',
            onclick: () => {
              stopActiveAudio();
              this.cache.phase = 'dashboard';
              this.renderDashboard();
            },
          }, '← 返回选课/分类'),
          el('button', {
            class: 'btn btn-primary btn-sm',
            type: 'button',
            onclick: (e) => this.enterDictation(e.currentTarget),
          }, '记好了，进入第 1 阶段听写 →'),
        ),
      ),
      el('div', { class: 'progress-track' }, this.prepFillNode),
    );

    const cards = el('div', { class: 'drill-word-grid' },
      ...words.map((w, idx) => el('div', { class: 'card card-tight drill-word-card' },
        el('div', { class: 'row-between', style: 'gap:8px;align-items:flex-start;flex-wrap:nowrap' },
          el('div', { style: 'flex:1;min-width:0' },
            el('div', { class: 'tiny muted' }, `#${idx + 1} · ${w.category} · ${w.sub_group}`),
            el('div', { class: 'drill-word-fr', lang: 'fr' }, w.answer_display),
            el('div', { class: 'drill-word-zh' }, w.sense_zh),
          ),
          el('div', { class: 'row', style: 'gap:4px;flex:none;flex-wrap:nowrap' },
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
      el('span', { class: 'muted tiny' }, '提示：第一阶段听法语默法语对 2 次即升级；第二阶段须完成每词中译法与法译中（可输中文或全拼），且二阶段连对满 5 题方可通关。'),
      el('button', {
        class: 'btn btn-primary btn-lg',
        type: 'button',
        onclick: (e) => this.enterDictation(e.currentTarget),
      }, '开始听写默写 →'),
    );

    const lid = Number(this.cache.lessonId) || 98;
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
      stage2_cleared: 0, stage2_directions_done: 0, stage2_directions_total: 0,
      all_stage2_cleared: false, stage2_streak: 0, target_streak: 5,
    };
    const fb = this.cache.feedback;
    if (!q) return this.renderDashboard();

    const isZhPrompt = q.voice_lang === 'zh';
    const answerZh = q.answer_lang === 'zh';
    const dirMarks = `中→法${q.stage2_fr_ok ? '✓' : '○'} · 法→中${q.stage2_zh_ok ? '✓' : '○'}`;
    const stageBadge = q.stage === 1
      ? el('span', { class: 'badge' }, `第 1 阶段 · 听法语默法语（本词已对 ${q.stage1_correct}/2）`)
      : el('span', { class: `badge ${isZhPrompt ? 'badge-l3' : 'badge-ok'}` },
        answerZh ? `第 2 阶段 · 听法语默中文（${dirMarks}）` : `第 2 阶段 · 听中文默法语（${dirMarks}）`);

    const streakPct = Math.min(100, Math.round((progress.stage2_streak / Math.max(1, progress.target_streak)) * 100));
    const clearedPct = progress.total_words > 0
      ? Math.min(100, Math.round((progress.stage2_cleared / progress.total_words) * 100))
      : 0;
    const dirsDone = progress.stage2_directions_done ?? 0;
    const dirsTotal = progress.stage2_directions_total ?? (progress.total_words * 2);
    const streakNeeded = Math.max(0, (progress.target_streak || 5) - (progress.stage2_streak || 0));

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

    const statusCard = el('div', { class: 'session-bar', style: 'flex-direction:column;align-items:stretch;gap:10px' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('button', {
            class: 'btn btn-quiet btn-sm',
            type: 'button',
            onclick: () => {
              stopActiveAudio();
              this.cache.phase = 'preview';
              this.renderPreview();
            },
          }, '← 回看词表'),
          stageBadge,
          el('span', { class: 'tiny muted' }, `${q.category} · ${q.sub_group}`),
        ),
        el('div', { class: 'row', style: 'gap:8px;align-items:center' },
          speedBar,
        ),
      ),
      el('div', { class: 'drill-dual-bars' },
        el('div', {},
          el('div', { class: 'row-between tiny muted', style: 'margin-bottom:4px' },
            el('span', {}, '二阶段连续不错（通关必需）'),
            el('strong', { class: 'mono' }, `${progress.stage2_streak} / ${progress.target_streak}`),
          ),
          el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: `width:${streakPct}%` })),
        ),
        el('div', {},
          el('div', { class: 'row-between tiny muted', style: 'margin-bottom:4px' },
            el('span', {}, '全批二阶段双方向通关'),
            el('strong', { class: 'mono' }, `${progress.stage2_cleared}/${progress.total_words} 词 · 方向 ${dirsDone}/${dirsTotal} · L1剩 ${progress.stage1_remaining}`),
          ),
          el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill drill-fill-ok', style: `width:${clearedPct}%` })),
        ),
      ),
      progress.all_stage2_cleared && streakNeeded > 0
        ? el('div', { class: 'tiny' },
          el('span', { class: 'badge badge-l3' }, `全批双方向已过关，再连续答对 ${streakNeeded} 题即可通关！`),
        )
        : null,
    );

    const playBtnLabel = isZhPrompt
      ? '播放中文语音 · 请默写法语（按 R 重播）'
      : (answerZh ? '播放法语读音 · 默写中文或全拼（按 R 重播）' : '播放法语读音 · 请默写法语（按 R 重播）');

    const playBtn = el('button', {
      id: 'drill-play-btn',
      type: 'button',
      class: 'btn btn-primary drill-hero-audio-btn',
      onclick: () => this.playCurrentPrompt(),
    },
    el('span', { html: icon('volume', 22), 'aria-hidden': 'true' }),
    el('span', {}, playBtnLabel));

    const inputAttrs = answerZh
      ? { autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' }
      : FRENCH_ATTRS;

    const input = el('input', {
      id: 'drill-input',
      type: 'text',
      class: 'text-input drill-answer-input',
      placeholder: answerZh ? '输入中文意思或无声调全拼（如 yilou / shafa）…' : '请在此默写法语拼写…',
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

    const page = el('div', { class: 'page stack' },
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

    const reasonText = `本组全部 ${summary.total_words} 词双方向通关，且二阶段连续 ${summary.stage2_streak} 题不错！`;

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
        this.cache.isCustomBatch && Array.isArray(this.cache.lastCustomWordIds) && this.cache.lastCustomWordIds.length > 0
          ? el('button', {
            class: 'btn btn-quiet btn-lg',
            type: 'button',
            onclick: (e) => this.startNewSession({
              wordIds: [...this.cache.lastCustomWordIds],
              triggerBtn: e.currentTarget,
            }),
          }, `再刷这批自选词（${this.cache.lastCustomWordIds.length} 词）`)
          : null,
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
          onclick: () => this.loadCatalog({ lessonId: this.cache.lessonId || 98 }),
        }, '返回速背首页'),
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

    const lid = Number(summary.lesson_id || this.cache.lessonId || 98);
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
