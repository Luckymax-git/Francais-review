/** 动词变位栏目（x-v4）：标签式多选、已选托盘、自定义下拉、无整页刷新。 */
import { get, post } from '../api.js';
import {
  el, icon, pageHead, toast, setBusy, errorBox, pct, createDropdown, confirmDialog, skeletonPage,
} from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { renderAudioBar, stopActiveAudio, clearPrimaryAudio } from '../audio.js';
import { renderDiffView, createTypeToConfirm } from '../diff.js';

const FRENCH_ATTRS = {
  lang: 'fr', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', autocomplete: 'off',
};

const MODE_OPTIONS = [
  { value: 'sample', label: '抽查练习', note: '最多 18 题，优先覆盖不同动词' },
  { value: 'smart_due', label: '智能到期推荐', note: 'FSRS 到期优先 + 离线语境句（不选词也能开练）' },
  { value: 'sequential', label: '全部顺序练习', note: '按课次、课内顺序、六个人称' },
  { value: 'shuffled', label: '全部打乱练习', note: '所有组合随机，不重复不遗漏' },
];
const MODE_LABELS = Object.fromEntries(MODE_OPTIONS.map((item) => [item.value, item.label]));

function renderVerbContextSentence(sentence) {
  const wrap = el('div', { class: 'verb-context-sentence', lang: 'fr' });
  const text = String(sentence || '');
  const parts = text.split('___');
  if (parts.length <= 1) {
    wrap.textContent = text;
    return wrap;
  }
  parts.forEach((seg, idx) => {
    if (seg) wrap.append(document.createTextNode(seg));
    if (idx < parts.length - 1) wrap.append(el('span', { class: 'verb-blank' }, '___'));
  });
  return wrap;
}
const GROUP_ORDER = [
  { key: '1', label: '1er groupe' },
  { key: '2', label: '2e groupe' },
  { key: '3', label: '3e groupe' },
  { key: 'ungrouped', label: '未分组' },
];

export class VerbsView {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = ctx.cache.verbs ||= {};
    this.container = null;
    this.busy = false;
    this.keyHandler = null;
    this.data = null;
    this.session = null;
    this.feedback = null;
    this.feedbackSession = null;
    this.confirmDone = true;
    this.answer = '';
    this.dom = {};
    this.modeDropdown = null;
    this.searchTimer = null;
    this.searchSeq = 0;
    this.activeTimer = { elapsedMs: 0, lastTick: 0, interrupted: false };
    this.visHandler = null;
  }

  async mount(container) {
    this.container = container;
    this.keyHandler = (event) => this.onKeydown(event);
    document.addEventListener('keydown', this.keyHandler);
    this.visHandler = () => {
      if (document.visibilityState === 'hidden') this.pauseVerbTimer(true);
      else this.resumeVerbTimer();
    };
    document.addEventListener('visibilitychange', this.visHandler);
    const routeSession = this.ctx.routeParam;
    if (routeSession) {
      await this.loadSession(routeSession);
      return;
    }
    if (this.cache.sessionData && !this.cache.sessionData.completed) {
      this.session = this.cache.sessionData;
      if (!this.ctx.routeParam) {
        history.replaceState(null, '', `#/verbs/session/${this.session.session_id}`);
      }
      this.renderSession();
      return;
    }
    this.renderSkeleton();
    await this.loadVerbs();
  }

  unmount() {
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    if (this.visHandler) document.removeEventListener('visibilitychange', this.visHandler);
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    this.modeDropdown?.destroy();
    this.modeDropdown = null;
    stopActiveAudio();
    clearPrimaryAudio();
    if (!this.ctx.routeParam && this.container?.isConnected) {
      this.cache.setup = this.setupSnapshot();
      this.cache.scrollY = window.scrollY;
    }
  }

  renderSkeleton() {
    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: '动词变位', title: '选择动词', sub: '正在加载动词分组…' }),
      skeletonPage(),
    ));
  }

  async loadVerbs() {
    try {
      const [learned, unlearned] = await Promise.all([
        get('/api/conjugation/verbs?status=learned'),
        get('/api/conjugation/verbs?status=unlearned'),
      ]);
      const learnedVerbs = learned.data.verbs || [];
      const unlearnedVerbs = unlearned.data.verbs || [];
      const completeMap = new Map([...learnedVerbs, ...unlearnedVerbs].map((verb) => [verb.id, Boolean(verb.complete)]));
      const previous = this.cache.setup;
      let selected;
      if (previous && Array.isArray(previous.selected)) {
        selected = new Set(previous.selected.filter((id) => completeMap.get(id)));
      } else {
        selected = new Set(learnedVerbs.filter((verb) => verb.complete).map((verb) => verb.id));
      }
      const persistedSearch = typeof previous?.search === 'string' ? previous.search : '';
      this.data = {
        learned: learnedVerbs,
        unlearned: unlearnedVerbs,
        selected,
        tab: previous?.tab === 'unlearned' ? 'unlearned' : 'learned',
        group: GROUP_ORDER.some((group) => group.key === previous?.group) ? previous.group : 'all',
        search: persistedSearch,
        searchResults: null,
        searchMeta: null,
        searching: Boolean(persistedSearch.trim()),
        mode: MODE_OPTIONS.some((item) => item.value === previous?.mode) ? previous.mode : 'sample',
      };
      this.renderSetup();
      if (this.data.search.trim()) await this.performSearch(this.data.search.trim(), { immediate: true });
      if (Number.isFinite(this.cache.scrollY) && this.cache.scrollY > 0) {
        requestAnimationFrame(() => window.scrollTo({ top: this.cache.scrollY, behavior: 'auto' }));
      }
    } catch (error) {
      this.container.replaceChildren(
        pageHead({ eyebrow: '动词变位', title: '无法加载动词表' }),
        errorBox(error, () => { this.renderSkeleton(); this.loadVerbs(); }),
      );
    }
  }

  allVerbs() {
    return this.data ? [...this.data.learned, ...this.data.unlearned] : [];
  }

  completeOf(id) {
    return this.allVerbs().find((verb) => verb.id === id)?.complete;
  }

  selectedCompleteIds() {
    return [...this.data.selected].filter((id) => this.completeOf(id));
  }

  allForTab() {
    return this.data.tab === 'learned' ? this.data.learned : this.data.unlearned;
  }

  filteredForTab() {
    const query = this.data.search.trim();
    if (query) {
      return (this.data.searchResults || []).filter((verb) => (
        this.data.group === 'all' || this.groupKey(verb) === this.data.group
      ));
    }
    return this.allForTab();
  }

  resetVerbTimer() {
    this.activeTimer = {
      elapsedMs: 0,
      lastTick: document.visibilityState === 'hidden' ? 0 : performance.now(),
      interrupted: document.visibilityState === 'hidden',
    };
  }

  pauseVerbTimer(interrupted = false) {
    if (this.activeTimer.lastTick > 0) {
      this.activeTimer.elapsedMs += Math.max(0, performance.now() - this.activeTimer.lastTick);
      this.activeTimer.lastTick = 0;
    }
    if (interrupted) this.activeTimer.interrupted = true;
  }

  resumeVerbTimer() {
    if (this.activeTimer.lastTick === 0 && !this.feedback) {
      this.activeTimer.lastTick = performance.now();
    }
  }

  previewCount() {
    if (this.data.mode === 'smart_due') {
      const due = Number(this.ctx.state.bootstrap?.verb_srs?.due_count) || 0;
      return due > 0 ? Math.min(12, due) : 12;
    }
    const count = this.selectedCompleteIds().length * 6;
    return this.data.mode === 'sample' ? Math.min(18, count) : count;
  }

  selectedUnlearned() {
    const unlearnedIds = new Set(this.data.unlearned.map((verb) => verb.id));
    return [...this.data.selected].some((id) => unlearnedIds.has(id));
  }

  groupKey(verb) {
    return verb.verb_group ? String(verb.verb_group) : 'ungrouped';
  }

  setupSnapshot() {
    if (!this.data) return null;
    return {
      selected: [...this.data.selected],
      tab: this.data.tab,
      group: this.data.group,
      search: this.data.search,
      mode: this.data.mode,
    };
  }

  persistSetup() {
    const snapshot = this.setupSnapshot();
    if (snapshot) this.cache.setup = snapshot;
  }

  modeOptions() {
    const count = this.previewCount();
    return MODE_OPTIONS.map((item) => ({
      ...item,
      triggerNote: item.value === this.data.mode ? `${count} 题` : '',
    }));
  }

  renderSetup() {
    this.dom = {};
    const statusTabs = el('div', { class: 'status-tabs', role: 'tablist', 'aria-label': '学习状态' });
    const learnedTab = el('button', {
      class: 'status-tab', type: 'button', role: 'tab',
      'aria-selected': String(this.data.tab === 'learned'),
      onclick: () => this.setTab('learned'),
    }, el('span', {}, '已学习动词'), el('span', { class: 'count' }, '0/0'));
    const unlearnedTab = el('button', {
      class: 'status-tab', type: 'button', role: 'tab',
      'aria-selected': String(this.data.tab === 'unlearned'),
      onclick: () => this.setTab('unlearned'),
    }, el('span', {}, '未学习动词'), el('span', { class: 'count' }, '0/0'));
    statusTabs.append(learnedTab, unlearnedTab);
    this.dom.learnedTab = learnedTab;
    this.dom.unlearnedTab = unlearnedTab;

    const groupTabs = el('div', { class: 'group-tabs', role: 'group', 'aria-label': '动词组别筛选' });
    this.dom.groupTabs = {};
    const allGroup = el('button', {
      class: 'group-tab', type: 'button', 'aria-pressed': String(this.data.group === 'all'),
      onclick: () => this.setGroup('all'),
    }, '全部组别');
    groupTabs.append(allGroup);
    this.dom.groupTabs.all = allGroup;
    for (const group of GROUP_ORDER) {
      const button = el('button', {
        class: 'group-tab', type: 'button', 'aria-pressed': String(this.data.group === group.key),
        onclick: () => this.setGroup(group.key),
      }, el('span', {}, group.label), el('span', { class: 'count' }, '0/0'));
      groupTabs.append(button);
      this.dom.groupTabs[group.key] = button;
    }

    const search = el('input', {
      class: 'text-input', type: 'search',
      placeholder: '搜索动词 / 中文 / 课次　如：aller、去、第 5 课',
      value: this.data.search,
      'aria-label': '搜索动词、中文或课次',
      oninput: (event) => {
        this.data.search = event.target.value;
        this.persistSetup();
        this.scheduleSearch();
      },
      onkeydown: (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          this.clearSearch();
        } else if (event.key === 'Enter') {
          event.preventDefault();
        }
      },
    });
    const searchClear = el('button', {
      class: 'verb-search-clear', type: 'button', 'aria-label': '清空搜索', title: '清空搜索',
      onclick: () => this.clearSearch(),
    }, el('span', { html: icon('x', 15), 'aria-hidden': 'true' }));
    const searchCount = el('span', { class: 'verb-search-count', 'aria-live': 'polite' }, '');
    const searchRow = el('div', { class: 'verb-search-row' },
      el('div', { class: 'verb-search-field' },
        el('span', { class: 'verb-search-icon', html: icon('search', 16), 'aria-hidden': 'true' }),
        search,
        searchClear,
      ),
      searchCount,
    );
    this.dom.search = search;
    this.dom.searchClear = searchClear;
    this.dom.searchCount = searchCount;

    const selectVisible = el('button', { class: 'btn btn-sm', type: 'button', onclick: () => this.selectVisible(true) }, '全选当前筛选');
    const clearVisible = el('button', { class: 'btn btn-sm', type: 'button', onclick: () => this.selectVisible(false) }, '取消当前筛选');
    const verbList = el('div', { class: 'verb-list', 'aria-live': 'polite' });
    this.dom.verbList = verbList;

    const statusCard = el('section', { class: 'card verb-picker', 'aria-label': '选择动词' },
      searchRow,
      el('div', { class: 'verb-toolbar' }, statusTabs),
      el('div', { class: 'verb-toolbar' }, groupTabs),
      el('div', { class: 'verb-toolbar' }, selectVisible, clearVisible),
      verbList,
    );

    const trayTitle = el('div', { class: 'selected-tray-title' }, '已选择动词（0）');
    const trayMeta = el('div', { class: 'selected-tray-meta' }, '尚未选择动词');
    const trayClear = el('button', { class: 'btn btn-sm btn-quiet', type: 'button', onclick: () => this.clearAll() }, '清空全部');
    const trayToggle = el('button', {
      class: 'btn btn-sm tray-fold', type: 'button', 'aria-expanded': 'true',
      onclick: () => {
        const tray = this.dom.tray;
        const collapsed = tray.classList.toggle('collapsed');
        trayToggle.setAttribute('aria-expanded', String(!collapsed));
        trayToggle.textContent = collapsed ? '展开已选' : '收起已选';
      },
    }, '收起已选');
    const trayList = el('div', { class: 'selected-tray-list', 'aria-label': '已选择动词' });
    const tray = el('section', { class: 'selected-tray', 'aria-label': '已选择动词托盘' },
      el('div', { class: 'selected-tray-head' },
        trayTitle,
        el('div', { class: 'selected-tray-meta' }, trayMeta),
        el('div', { class: 'row', style: 'gap:6px' }, trayToggle, trayClear),
      ),
      trayList,
    );
    this.dom.tray = tray;
    this.dom.trayTitle = trayTitle;
    this.dom.trayMeta = trayMeta;
    this.dom.trayList = trayList;
    this.dom.trayClear = trayClear;

    this.modeDropdown = createDropdown({
      value: this.data.mode,
      options: this.modeOptions(),
      ariaLabel: '练习模式',
      onChange: (value) => {
        this.data.mode = value;
        this.persistSetup();
        this.updateModeOptions();
        this.updateSummary();
        this.ctx.debug?.log('INFO', 'conjugation.mode.change', { mode: value }, 'verbs');
      },
    });

    const startLabel = el('span', {}, '开始18题');
    const startButton = el('button', {
      class: 'btn btn-primary btn-lg', type: 'button', id: 'verb-start',
      onclick: () => this.startSession(startButton),
    }, el('span', { html: icon('play', 18), 'aria-hidden': 'true' }), startLabel);
    this.dom.startButton = startButton;
    this.dom.startLabel = startLabel;
    const startHint = el('p', { class: 'tiny muted', style: 'margin-top:8px' });
    this.dom.startHint = startHint;

    const modeCard = el('section', { class: 'card mode-card' },
      el('div', { class: 'row-between', style: 'gap:14px;align-items:flex-end;flex-wrap:wrap' },
        el('div', { class: 'mode-field' },
          el('span', { class: 'field-label' }, '练习模式'),
          this.modeDropdown.node,
        ),
        startButton,
      ),
      startHint,
    );

    const previewBanner = el('div', { class: 'preview-banner', role: 'status', hidden: true },
      '包含未学习动词，本次为预习练习，不影响学习进度。');
    this.dom.previewBanner = previewBanner;

    const verbSrs = this.ctx.state.bootstrap?.verb_srs || { due_count: 0, active_cards: 0 };
    const quickSmartBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      onclick: () => {
        this.data.mode = 'smart_due';
        this.persistSetup();
        this.startSession(quickSmartBtn, { forceSmartDue: true });
      },
    }, verbSrs.due_count > 0 ? `一键智能到期 (${verbSrs.due_count})` : '一键智能复习');

    const body = el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '动词变位 · 独立 FSRS 排期',
        title: '选择动词与练习模式',
        sub: `当前到期 ${verbSrs.due_count} 张 · 已激活 ${verbSrs.active_cards} 张（每日按需新增，不爆炸）`,
        actions: quickSmartBtn,
      }),
      this.cache.lastSession && !this.cache.lastSession.completed
        ? el('div', { class: 'toast-unlock' },
          el('span', {}, `上次未完成：${this.cache.lastSession.answered}/${this.cache.lastSession.question_count} 题`),
          el('button', { class: 'btn btn-sm', type: 'button', onclick: () => this.resumeLast() }, '继续上次'))
        : null,
      previewBanner,
      statusCard,
      tray,
      modeCard,
    );
    this.container.replaceChildren(body);
    this.renderVerbList();
    this.renderTray();
    this.updateSummary();
    this.updateSearchMeta();
  }

  scheduleSearch() {
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    const query = this.data.search.trim();
    this.updateSearchMeta();
    if (!query) {
      this.searchSeq += 1;
      this.data.searchResults = null;
      this.data.searchMeta = null;
      this.data.searching = false;
      this.renderVerbList();
      return;
    }
    this.data.searching = true;
    this.updateSearchMeta();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      this.performSearch(query);
    }, 200);
  }

  localSearch(rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return [];
    const lessonMatch = q.match(/^(?:第\s*)?(\d+)\s*课?$/) || q.match(/^l(?:e[cç]on)?\s*(\d+)$/);
    const groupMatch = q.match(/(?:groupe\s*([123]))|([123])\s*(?:er|e|ème|e)?\s*groupe|第?\s*([123])\s*组/);
    const group = groupMatch ? Number(groupMatch[1] || groupMatch[2] || groupMatch[3]) : null;
    const lesson = lessonMatch ? Number(lessonMatch[1]) : null;
    return this.allVerbs().filter((verb) => {
      if (lesson !== null) return Number(verb.lesson) === lesson;
      if (group !== null) return Number(verb.verb_group) === group;
      return String(verb.lemma || '').toLowerCase().includes(q)
        || String(verb.sense_zh || '').toLowerCase().includes(q)
        || String(verb.note || '').toLowerCase().includes(q);
    });
  }

  async performSearch(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (!query) { this.clearSearch({ focus: false }); return; }
    const seq = this.searchSeq + 1;
    this.searchSeq = seq;
    this.data.searching = true;
    this.updateSearchMeta();
    try {
      const { data } = await get(`/api/conjugation/verbs?q=${encodeURIComponent(query)}`);
      if (seq !== this.searchSeq) return;
      this.data.searchResults = data.verbs || [];
      this.data.searchMeta = { query: data.query || query, count: data.count ?? (data.verbs || []).length };
      this.data.searching = false;
      this.renderVerbList();
      this.updateSearchMeta();
      this.ctx.debug?.log('INFO', 'conjugation.search', {
        query, count: this.data.searchResults.length,
      }, 'verbs');
    } catch (error) {
      if (seq !== this.searchSeq) return;
      this.data.searchResults = this.localSearch(query);
      this.data.searchMeta = { query, count: this.data.searchResults.length, local: true };
      this.data.searching = false;
      this.renderVerbList();
      this.updateSearchMeta();
      toast(`搜索接口不可用，已按本地数据筛选：${error.message}`, { type: 'err', timeout: 5000 });
    }
  }

  clearSearch({ focus = true } = {}) {
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    this.searchSeq += 1;
    this.data.search = '';
    this.data.searchResults = null;
    this.data.searchMeta = null;
    this.data.searching = false;
    if (this.dom.search) this.dom.search.value = '';
    this.persistSetup();
    this.renderVerbList();
    this.updateSearchMeta();
    if (focus) this.dom.search?.focus({ preventScroll: true });
  }

  updateSearchMeta() {
    if (!this.dom.searchCount) return;
    const query = this.data.search.trim();
    if (this.dom.searchClear) this.dom.searchClear.hidden = !query;
    if (!query) { this.dom.searchCount.textContent = ''; return; }
    if (this.data.searching && !this.data.searchResults) {
      this.dom.searchCount.textContent = '搜索中…';
      return;
    }
    const count = this.data.searchMeta?.count ?? this.data.searchResults?.length ?? 0;
    this.dom.searchCount.textContent = `匹配 ${count} 个（已学习 + 未学习）`;
  }

  renderSearchResults() {
    this.dom.chipMap = new Map();
    this.sectionMeta = [];
    const query = this.data.search.trim();
    if (this.data.searching && !this.data.searchResults) {
      this.dom.verbList.replaceChildren(el('div', { class: 'verb-empty' }, '搜索中…'));
      return;
    }
    const results = (this.data.searchResults || []).filter((verb) => (
      this.data.group === 'all' || this.groupKey(verb) === this.data.group
    ));
    if (!results.length) {
      this.dom.verbList.replaceChildren(el('div', { class: 'verb-empty' }, `没有找到匹配动词：${query}`));
      return;
    }
    const sections = [];
    for (const status of ['learned', 'unlearned']) {
      const statusVerbs = results.filter((verb) => (verb.status || (verb.learned ? 'learned' : 'unlearned')) === status);
      if (!statusVerbs.length) continue;
      const section = el('section', { class: 'search-section' });
      section.append(el('div', { class: 'search-status-head' },
        el('h3', {}, status === 'learned' ? '已学习动词' : '未学习动词'),
        el('span', { class: 'count' }, `${statusVerbs.length} 个`),
      ));
      for (const group of GROUP_ORDER) {
        const verbs = statusVerbs.filter((verb) => this.groupKey(verb) === group.key);
        if (!verbs.length) continue;
        const grid = el('div', { class: 'verb-grid' });
        for (const verb of verbs) grid.append(this.renderChip(verb, { showStatus: true }));
        const countNode = el('span', { class: 'count' }, `${verbs.filter((verb) => this.data.selected.has(verb.id)).length}/${verbs.length}`);
        this.sectionMeta.push({ verbs, countNode });
        section.append(
          el('div', { class: 'verb-group-head' }, el('h4', {}, group.label), countNode),
          grid,
        );
      }
      sections.push(section);
    }
    this.dom.verbList.replaceChildren(...sections);
  }

  setTab(tab) {
    if (this.data.tab === tab) return;
    this.data.tab = tab;
    this.persistSetup();
    this.dom.learnedTab.setAttribute('aria-selected', String(tab === 'learned'));
    this.dom.unlearnedTab.setAttribute('aria-selected', String(tab === 'unlearned'));
    this.renderVerbList();
    this.updateSummary();
    this.ctx.debug?.log('INFO', 'conjugation.filter.change', { tab, group: this.data.group }, 'verbs');
  }

  setGroup(group) {
    if (this.data.group === group) return;
    this.data.group = group;
    this.persistSetup();
    for (const [key, node] of Object.entries(this.dom.groupTabs)) {
      node.setAttribute('aria-pressed', String(key === group));
    }
    this.renderVerbList();
    this.updateSummary();
    this.ctx.debug?.log('INFO', 'conjugation.filter.change', { tab: this.data.tab, group }, 'verbs');
  }

  renderVerbList() {
    if (!this.dom.verbList) return;
    if (this.data.search.trim()) {
      this.renderSearchResults();
      return;
    }
    this.dom.chipMap = new Map();
    this.sectionMeta = [];
    const visible = this.allForTab();
    const groups = this.data.group === 'all'
      ? GROUP_ORDER
      : GROUP_ORDER.filter((group) => group.key === this.data.group);
    const sections = [];
    for (const group of groups) {
      const verbs = visible.filter((verb) => this.groupKey(verb) === group.key);
      const selectedCount = verbs.filter((verb) => this.data.selected.has(verb.id)).length;
      const grid = el('div', { class: 'verb-grid' });
      for (const verb of verbs) grid.append(this.renderChip(verb));
      if (!verbs.length) grid.append(el('div', { class: 'verb-empty' }, '这个组暂时没有动词。'));
      const countNode = el('span', { class: 'count' }, `${selectedCount}/${verbs.length}`);
      this.sectionMeta.push({ verbs, countNode });
      sections.push(el('section', { class: 'verb-section' },
        el('div', { class: 'verb-group-head' },
          el('h3', {}, group.label),
          countNode,
        ),
        grid,
      ));
    }
    if (!sections.length) {
      this.dom.verbList.replaceChildren(el('div', { class: 'verb-empty' }, '没有匹配的动词。'));
    } else {
      this.dom.verbList.replaceChildren(...sections);
    }
  }

  renderChip(verb, { showStatus = false } = {}) {
    const selected = this.data.selected.has(verb.id);
    const missing = !verb.complete;
    const title = missing ? '缺变位数据，管理员补全后可选' : undefined;
    const chip = el('button', {
      class: 'chip', type: 'button', role: 'checkbox', 'aria-checked': String(selected),
      'data-verb-id': verb.id,
      disabled: missing, title,
    }, el('span', {}, verb.lemma), el('small', {}, `L${verb.lesson}`),
    showStatus ? el('small', { class: 'verb-status' }, (verb.status || (verb.learned ? 'learned' : 'unlearned')) === 'learned' ? '已学' : '未学') : null,
    missing ? el('small', {}, '缺变位') : null);
    if (selected) chip.classList.add('selected');
    chip.addEventListener('click', () => this.toggleVerb(verb.id));
    this.dom.chipMap.set(verb.id, chip);
    return chip;
  }

  toggleVerb(id) {
    if (!this.completeOf(id)) return;
    if (this.data.selected.has(id)) this.data.selected.delete(id);
    else this.data.selected.add(id);
    this.persistSetup();
    const chip = this.dom.chipMap.get(id);
    if (chip) {
      const selected = this.data.selected.has(id);
      chip.setAttribute('aria-checked', String(selected));
      chip.classList.toggle('selected', selected);
    }
    this.renderTray();
    this.updateSectionCounts();
    this.updateSummary();
    this.ctx.debug?.log('INFO', 'conjugation.verb.toggle', { verb_id: id, selected: this.data.selected.has(id) }, 'verbs');
  }

  removeVerb(id, { fromTray = false } = {}) {
    if (!this.data.selected.has(id)) return;
    this.data.selected.delete(id);
    this.persistSetup();
    const chip = this.dom.chipMap.get(id);
    if (chip) {
      chip.setAttribute('aria-checked', 'false');
      chip.classList.remove('selected');
    }
    this.renderTray();
    this.updateSectionCounts();
    this.updateSummary();
    if (fromTray) {
      const nextTray = this.dom.trayList?.querySelector('.tray-chip .tray-label');
      (nextTray || this.dom.trayClear)?.focus({ preventScroll: true });
    }
    this.ctx.debug?.log('INFO', 'conjugation.selected.remove', { verb_id: id }, 'verbs');
  }

  updateSectionCounts() {
    for (const meta of this.sectionMeta || []) {
      const selected = meta.verbs.filter((verb) => this.data.selected.has(verb.id)).length;
      meta.countNode.textContent = `${selected}/${meta.verbs.length}`;
    }
  }

  selectVisible(checked) {
    const visible = this.filteredForTab().filter((verb) => this.data.group === 'all' || this.groupKey(verb) === this.data.group);
    for (const verb of visible) {
      if (!verb.complete) continue;
      if (checked) this.data.selected.add(verb.id);
      else this.data.selected.delete(verb.id);
    }
    this.persistSetup();
    this.renderVerbList();
    this.renderTray();
    this.updateSummary();
  }

  async clearAll() {
    if (!this.data.selected.size) return;
    const ok = await confirmDialog({
      title: '清空已选择动词？',
      body: '只会清空当前选择，不会删除动词或练习记录。',
      confirmLabel: '清空', cancelLabel: '取消', danger: true,
    });
    if (!ok) return;
    this.data.selected.clear();
    this.persistSetup();
    this.renderVerbList();
    this.renderTray();
    this.updateSummary();
    this.dom.trayClear?.focus({ preventScroll: true });
  }

  renderTray() {
    if (!this.dom.trayList) return;
    const verbs = this.allVerbs().filter((verb) => this.data.selected.has(verb.id));
    if (!verbs.length) {
      this.dom.trayList.replaceChildren(el('div', { class: 'selected-tray-empty' }, '尚未选择动词'));
    } else {
      this.dom.trayList.replaceChildren(...verbs.map((verb) => {
        const label = el('button', {
          class: 'tray-label', type: 'button', 'aria-label': `取消选择 ${verb.lemma}`,
          onclick: () => this.removeVerb(verb.id, { fromTray: true }),
        }, verb.lemma);
        const remove = el('button', {
          class: 'chip-remove', type: 'button', 'aria-label': `移除 ${verb.lemma}`,
          onclick: () => this.removeVerb(verb.id, { fromTray: true }),
        }, '×');
        return el('div', { class: 'chip selected tray-chip', 'data-tray-id': verb.id }, label, remove);
      }));
    }
    this.dom.trayTitle.textContent = `已选择动词（${verbs.length}）`;
    this.dom.trayMeta.textContent = verbs.length
      ? `预计 ${this.previewCount()} 题 · 已学习 ${verbs.filter((verb) => this.data.learned.includes(verb)).length} · 预习 ${verbs.filter((verb) => !this.data.learned.includes(verb)).length}`
      : '尚未选择动词';
    this.dom.trayClear.disabled = !verbs.length;
  }

  updateModeOptions() {
    if (!this.modeDropdown) return;
    this.modeDropdown.setOptions(this.modeOptions(), this.data.mode);
  }

  updateSummary() {
    if (!this.dom.startButton) return;
    const selected = this.selectedCompleteIds();
    const count = this.previewCount();
    const learnedSelected = this.data.learned.filter((verb) => this.data.selected.has(verb.id)).length;
    const unlearnedSelected = this.data.unlearned.filter((verb) => this.data.selected.has(verb.id)).length;
    this.dom.learnedTab.querySelector('.count').textContent = `${learnedSelected}/${this.data.learned.length}`;
    this.dom.unlearnedTab.querySelector('.count').textContent = `${unlearnedSelected}/${this.data.unlearned.length}`;
    for (const group of GROUP_ORDER) {
      const button = this.dom.groupTabs[group.key];
      if (!button) continue;
      const verbs = this.allForTab().filter((verb) => this.groupKey(verb) === group.key);
      button.querySelector('.count').textContent = `${verbs.filter((verb) => this.data.selected.has(verb.id)).length}/${verbs.length}`;
    }
    const isSmartDue = this.data.mode === 'smart_due';
    const disabled = !isSmartDue && selected.length === 0;
    this.dom.startButton.disabled = disabled || this.busy;
    this.dom.startLabel.textContent = isSmartDue
      ? `开始智能推荐（约 ${count} 题）`
      : (this.data.mode === 'sample' ? `开始${count}题` : `开始全部练习（${count}题）`);
    this.dom.startHint.textContent = isSmartDue
      ? '不选动词时自动从已解锁课程按 FSRS 到期优先级与语境句排题；若已选动词，则限定在所选范围内。'
      : (disabled
        ? '请至少选择一个有完整变位数据的动词。'
        : `已选 ${selected.length} 个动词 · ${this.data.mode === 'sample' ? `抽查最多 18 题，本轮 ${count} 题` : `全部 ${count} 题`}。`);
    this.dom.previewBanner.hidden = !this.selectedUnlearned();
    this.dom.trayClear.disabled = !this.data.selected.size;
    this.updateModeOptions();
  }

  async resumeLast() {
    if (!this.cache.lastSessionId) return;
    await this.loadSession(this.cache.lastSessionId);
    location.hash = `#/verbs/session/${this.cache.lastSessionId}`;
  }

  async startSession(button, { forceSmartDue = false } = {}) {
    if (this.busy) return;
    const mode = forceSmartDue ? 'smart_due' : this.data.mode;
    const ids = mode === 'smart_due' ? (forceSmartDue ? [] : this.selectedCompleteIds()) : this.selectedCompleteIds();
    if (mode !== 'smart_due' && !ids.length) { toast('请至少选择一个动词。', { type: 'err' }); return; }
    if (this.cache.lastSession && !this.cache.lastSession.completed) {
      const go = await confirmDialog({
        title: '开始新的练习会话？',
        body: '旧会话仍保留在记录里，但当前页面会切换到新会话。',
        confirmLabel: '开始新的', cancelLabel: '保留旧会话',
      });
      if (!go) return;
    }
    this.busy = true;
    if (this.dom.startButton) this.dom.startButton.disabled = true;
    setBusy(button, true, '准备中…');
    try {
      const { data } = await post('/api/conjugation/sessions', { verb_ids: ids, mode, include_context: true });
      this.cache.sessionData = data;
      this.cache.lastSessionId = data.session_id;
      this.ctx.debug?.log('INFO', 'conjugation.session.create', {
        session_id: data.session_id, mode: this.data.mode, question_count: data.question_count,
      }, 'verbs');
      if (!data.first_question) throw new Error('会话创建失败：没有题目。');
      this.session = {
        ...data,
        current_question: data.first_question,
        answered: 0,
        correct: 0,
        wrong: 0,
        completed: false,
      };
      this.cache.sessionData = this.session;
      this.cache.lastSession = this.session;
      location.hash = `#/verbs/session/${data.session_id}`;
      this.renderSession();
    } catch (error) {
      toast(`无法开始：${error.message}`, { type: 'err', timeout: 5000 });
      this.ctx.debug?.log('ERROR', 'conjugation.session.fail', { message: error.message }, 'verbs');
    } finally {
      this.busy = false;
      if (button?.isConnected) setBusy(button, false);
      if (this.dom.startButton?.isConnected) {
        this.dom.startButton.disabled = this.data.mode !== 'smart_due' && this.selectedCompleteIds().length === 0;
      }
    }
  }

  async loadSession(id) {
    try {
      const { data } = await get(`/api/conjugation/sessions/${encodeURIComponent(id)}`);
      this.session = data;
      this.cache.sessionData = data;
      this.cache.lastSessionId = data.session_id;
      this.cache.lastSession = data;
      if (data.completed) this.renderSummary(data.summary);
      else this.renderSession();
    } catch (error) {
      this.container.replaceChildren(pageHead({ eyebrow: '动词变位', title: '无法恢复会话' }), errorBox(error, () => this.ctx.navigate('verbs')));
    }
  }

  currentQuestion() {
    return this.session?.current_question || null;
  }

  renderSession() {
    if (!this.currentQuestion()) { this.renderSummary(this.session?.summary); return; }
    this.dom.sessionSub = el('span', { class: 'badge badge-l1' }, '');
    this.dom.progressFill = el('div', { class: 'progress-fill', style: 'width:0%' });
    this.dom.progressCount = el('div', { class: 'session-count mono' }, '');
    this.dom.questionHost = el('div', {});
    this.dom.feedbackHost = el('div', {});
    const body = el('div', { class: 'page stack' },
      el('div', { class: 'session-bar' },
        el('div', { class: 'session-bar-left' },
          el('button', { class: 'btn btn-quiet btn-sm', type: 'button', onclick: () => {
            this.cache.sessionData = null;
            this.cache.lastSession = null;
            this.feedback = null;
            this.session = null;
            this.ctx.navigate('verbs');
          } }, '← 结束返回'),
          this.dom.sessionSub,
        ),
        el('div', { class: 'session-bar-progress' },
          el('div', { class: 'progress-track' }, this.dom.progressFill),
          this.dom.progressCount,
        ),
      ),
      this.dom.questionHost,
      this.dom.feedbackHost,
    );
    this.container.replaceChildren(body);
    this.renderSessionQuestion();
  }

  updateSessionChrome() {
    const total = this.session.question_count || 1;
    const answered = this.session.answered || 0;
    if (this.dom.sessionSub) {
      this.dom.sessionSub.textContent = MODE_LABELS[this.session.mode] || '练习';
    }
    if (this.dom.progressFill) this.dom.progressFill.style.width = `${pct(answered, total)}%`;
    if (this.dom.progressCount) this.dom.progressCount.textContent = `${answered} / ${total}`;
  }

  renderSessionQuestion() {
    const question = this.currentQuestion();
    if (!question || !this.dom.questionHost) return;
    this.answer = '';
    this.feedback = null;
    this.feedbackSession = null;
    this.confirmDone = true;
    this.resetVerbTimer();
    const input = el('input', {
      class: 'answer-input-underline', type: 'text', value: '', placeholder: '…',
      ...FRENCH_ATTRS, 'aria-label': '动词变位答案',
    });
    const submit = el('button', {
      class: 'btn btn-primary btn-lg', type: 'button', id: 'verb-submit', disabled: true,
      onclick: () => this.submitAnswer(),
    }, 'Vérifier · 提交');
    input.addEventListener('input', () => {
      this.answer = input.value;
      submit.disabled = !input.value.trim() || Boolean(this.feedback);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (!this.feedback) this.submitAnswer();
        else this.nextQuestion();
      }
    });
    const shortcutsSetting = this.ctx.state.bootstrap?.settings?.accent_shortcuts;
    const kbd = attachSoftKeyboard(input, {
      label: 'à ç é 字符',
      shortcutsEnabled: typeof shortcutsSetting === 'boolean' ? shortcutsSetting : null,
      onShortcutsToggle: (on) => {
        if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
        post('/api/settings', { accent_shortcuts: on }).catch(() => {});
      },
    });
    this.dom.input = input;
    this.dom.submit = submit;
    this.dom.inputTools = el('div', { class: 'input-tools', style: 'justify-content:center' }, kbd.toggle, kbd.shortcutToggle);
    const card = el('section', { class: 'card question-card', 'aria-label': '动词变位题' },
      el('div', { class: 'row-between', style: 'gap:8px;margin-bottom:14px' },
        el('div', { class: 'question-meta', style: 'margin-bottom:0' },
          el('span', { class: 'badge badge-l1' }, 'Présent · 现在时'),
          el('span', { class: 'badge mono' }, `#${question.index + 1}`),
          question.reflexive ? el('span', { class: 'badge badge-l2' }, '自反动词') : null,
        ),
        el('span', { class: 'tiny muted' }, `主语：${question.subject_label}`),
      ),
      el('div', { class: 'center', style: 'margin:8px 0 4px' },
        el('div', { class: 'prompt-fr', lang: 'fr', style: 'font-weight:700' }, question.lemma),
        question.zh ? el('div', { class: 'prompt-pos', style: 'margin-top:4px' }, question.zh) : null,
      ),
      question.sentence
        ? el('div', { class: 'paper-inset-box center', style: 'margin:14px auto 4px;max-width:600px' },
          renderVerbContextSentence(question.sentence))
        : null,
      el('div', { class: 'conj-hero-row' },
        question.subject ? el('span', { class: 'conj-pronoun-chip', lang: 'fr' }, question.subject) : null,
        input,
      ),
      el('div', { class: 'answer-area center', style: 'margin-top:10px' }, this.dom.inputTools, kbd.shortcutHint, kbd.panel),
      el('div', { class: 'actions', style: 'justify-content:center;margin-top:18px' }, submit),
    );
    this.dom.questionHost.replaceChildren(card);
    this.dom.feedbackHost.replaceChildren();
    this.updateSessionChrome();
    if (window.matchMedia?.('(pointer: fine)').matches) {
      setTimeout(() => input.focus({ preventScroll: true }), 30);
    }
  }

  renderFeedback() {
    const feedback = this.feedback;
    if (!feedback) return null;
    const question = this.currentQuestion();
    const subject = question?.subject || '';
    const sep = subject.endsWith('’') || subject.endsWith("'") ? '' : ' ';
    const spokenPhrase = question?.tts_text || (feedback.expected ? `${subject}${sep}${feedback.expected}`.trim() : '');
    const audioBar = spokenPhrase
      ? renderAudioBar({
        text: spokenPhrase,
        scope: 'sentence',
        autoPlay: false,
        compact: true,
        primary: true,
        label: question?.tts_text ? '听整句例句' : '听整句',
        ctx: this.ctx,
        onRateChange: (r) => post('/api/settings', { tts_rate: r }).catch(() => {}),
      })
      : null;

    const requireConfirm = !feedback.correct
      && Boolean(feedback.expected)
      && this.ctx.state.bootstrap?.settings?.type_to_confirm !== false;
    this.confirmDone = !requireConfirm;

    const diffNode = !feedback.correct && feedback.expected
      ? renderDiffView({
        actual: feedback.user_answer ?? this.answer,
        expected: feedback.expected,
        acceptedVariants: feedback.accepted || [],
      })
      : null;

    const nextBtn = feedback.completed
      ? el('button', { class: 'btn btn-primary', type: 'button', id: 'verb-next', disabled: requireConfirm, onclick: () => this.renderSummary(feedback.summary) }, '查看结果')
      : el('button', { class: 'btn btn-primary', type: 'button', id: 'verb-next', disabled: requireConfirm, onclick: () => this.nextQuestion() }, '下一题',
        el('span', { html: icon('arrow', 18), 'aria-hidden': 'true' }));

    const unlockNext = () => {
      this.confirmDone = true;
      nextBtn.disabled = false;
      nextBtn.focus({ preventScroll: true });
    };

    const confirmObj = requireConfirm
      ? createTypeToConfirm({
        expected: feedback.expected,
        acceptedVariants: feedback.accepted || [],
        ctx: this.ctx,
        onConfirm: unlockNext,
        onSkip: unlockNext,
        onShortcutsToggle: (on) => {
          if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
          post('/api/settings', { accent_shortcuts: on }).catch(() => {});
        },
      })
      : null;

    return el('section', { class: `feedback ${feedback.correct ? 'ok' : 'bad'}`, 'aria-live': 'polite', tabindex: '-1' },
      el('div', { class: 'feedback-head' },
        el('span', { class: 'feedback-icon', html: feedback.correct ? icon('check', 22) : icon('x', 22) }),
        el('span', {}, feedback.correct ? '答对了' : '再想想'),
        !feedback.correct && feedback.feedback_type ? el('span', { class: 'error-type' }, feedback.feedback_type) : null,
      ),
      feedback.message ? el('div', { class: 'feedback-body' }, feedback.message) : null,
      diffNode,
      el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '正确答案'),
        el('strong', { lang: 'fr' }, feedback.expected),
      ),
      audioBar,
      feedback.verb_srs?.reason ? el('div', { class: 'tiny muted', style: 'margin-top:6px' }, feedback.verb_srs.reason) : null,
      confirmObj ? confirmObj.node : null,
      feedback.accepted?.length ? el('div', { class: 'small muted' }, `也接受：${feedback.accepted.join('、')}`) : null,
      el('div', { class: 'feedback-actions' },
        nextBtn,
        el('span', { class: 'next-hint' }, requireConfirm ? '重输通过或跳过后按 Enter 继续' : '按 Enter 继续'),
      ),
    );
  }

  async submitAnswer() {
    if (this.busy || this.feedback) return;
    const answer = (this.answer || '').trim();
    if (!answer) return;
    this.busy = true;
    const button = this.dom.submit;
    setBusy(button, true, '判分中…');
    try {
      const question = this.currentQuestion();
      this.pauseVerbTimer(false);
      const { data } = await post(`/api/conjugation/sessions/${this.session.session_id}/answers`, {
        question_id: question.question_id,
        answer,
        active_ms: Math.round(this.activeTimer.elapsedMs),
        was_interrupted: Boolean(this.activeTimer.interrupted),
        is_touch: Boolean(window.matchMedia?.('(pointer: coarse)').matches),
      });
      this.feedback = data;
      this.feedbackSession = data.session || this.session;
      if (data.progress && this.dom.progressFill) {
        this.dom.progressFill.style.width = `${pct(data.progress.answered, data.progress.total)}%`;
        this.dom.progressCount.textContent = `${data.progress.answered} / ${data.progress.total}`;
      }
      this.dom.input.disabled = true;
      this.dom.submit.textContent = '已提交';
      this.dom.submit.disabled = true;
      this.dom.inputTools?.remove();
      this.dom.feedbackHost.replaceChildren(this.renderFeedback());
      if (this.confirmDone !== false) {
        const feedbackNode = this.dom.feedbackHost.querySelector('.feedback');
        feedbackNode?.focus({ preventScroll: true });
      }
      this.ctx.debug?.log('INFO', 'conjugation.answer', { session_id: this.session.session_id, correct: data.correct }, 'verbs');
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
      if (button?.isConnected && !this.feedback) setBusy(button, false);
    }
  }

  nextQuestion() {
    if (!this.feedback || this.confirmDone === false) return;
    if (this.feedback.completed) { this.renderSummary(this.feedback.summary); return; }
    this.session = this.feedbackSession || this.session;
    this.feedback = null;
    this.answer = '';
    this.renderSessionQuestion();
  }

  renderSummary(summary) {
    const data = summary || this.session?.summary || { answered: 0, correct: 0, wrong: 0, accuracy: 0, wrong_verbs: [] };
    this.container.replaceChildren(el('div', { class: 'page' },
      pageHead({ eyebrow: '本次练习', title: '练习结果', sub: `${MODE_LABELS[this.session?.mode] || ''} · 不影响单词 SRS/阶段` }),
      el('div', { class: 'stat-grid' },
        el('div', { class: 'stat' }, el('div', { class: 'stat-value' }, data.answered), el('div', { class: 'stat-label' }, '作答')),
        el('div', { class: 'stat ok' }, el('div', { class: 'stat-value' }, data.correct), el('div', { class: 'stat-label' }, '正确')),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value' }, `${data.accuracy}%`), el('div', { class: 'stat-label' }, '正确率')),
      ),
      data.wrong_verbs?.length ? el('div', { class: 'card', style: 'margin-top:12px' },
        el('h2', { class: 'section-title' }, '错题动词'),
        el('p', { class: 'muted' }, data.wrong_verbs.join('、')),
      ) : null,
      el('div', { class: 'row', style: 'margin-top:18px' },
        el('button', { class: 'btn btn-primary', type: 'button', onclick: () => {
          this.cache.sessionData = null; this.cache.lastSession = null; this.feedback = null; this.session = null;
          this.ctx.navigate('verbs');
        } }, '返回选择页'),
      ),
    ));
  }

  onKeydown(event) {
    if (!this.container?.isConnected) return;
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const onButton = target instanceof HTMLElement && Boolean(target.closest('button'));
    if (event.key === 'Enter' && this.feedback && this.confirmDone !== false && !typing && !onButton) {
      event.preventDefault();
      this.nextQuestion();
    }
  }
}
