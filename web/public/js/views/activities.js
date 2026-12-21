/** 活动栏目：目录页（介词填空 / 量词填空 / 词汇速背 / 文章听写 Dictée）与各自子活动视图。 */
import { get, post } from '../api.js';
import { el, icon, pageHead, emptyState, errorBox, toast, setBusy } from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { renderAudioBar, stopActiveAudio, clearPrimaryAudio } from '../audio.js';
import { renderDiffView, createTypeToConfirm } from '../diff.js';
import { DrillView } from './drill.js';
import { DicteeView } from './dictee.js';
import { ArticlesView } from './articles.js';

const FRENCH_ATTRS = {
  lang: 'fr', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', autocomplete: 'off',
};

const ACTIVITY_META = {
  prepositions: {
    id: 'prepositions',
    title: '介词填空',
    badge: '介词',
    shortDesc: '填入与语境匹配的法语介词。',
    placeholder: '填介词，如 de / au / avec…',
    inputLabel: '介词答案输入框',
    cardLabel: '介词填空题',
    questionTitle: '填入正确的介词',
    correctHead: '介词选对了',
    kbdLabel: 'à ç é 字符',
  },
  'measure-words': {
    id: 'measure-words',
    title: '量词填空',
    badge: '量词',
    shortDesc: '填入与语境匹配的法语量词。',
    placeholder: '填量词，如 bol / tasse / tranche…',
    inputLabel: '量词答案输入框',
    cardLabel: '量词填空题',
    questionTitle: '填入正确的量词',
    correctHead: '量词填对了',
    kbdLabel: 'î é ê 字符',
  },
  drill: {
    id: 'drill',
    title: '词汇速背（主课 + 98 课）',
    badge: '速背',
    shortDesc: '支持第 1–11 主课与第 98 课 31 分类，预览生成中法音频，两阶段听写速通。',
  },
  dictee: {
    id: 'dictee',
    title: '文章听写（Dictée）',
    badge: '听写',
    shortDesc: '全词表生文（≤5% 超纲）→ 三段式单文件朗读 → 手写拍照 Gemini 4 批改打分。',
  },
  articles: {
    id: 'articles',
    title: '文章分析（精读）',
    badge: '精读',
    shortDesc: '粘贴文本或截图 OCR 导入课文 → 逐句剖析生词/难点/生句 → 三关递进闯关通关。',
  },
};

function metaOf(id) {
  return ACTIVITY_META[id] || ACTIVITY_META.prepositions;
}

function bufferStatusBadge(buffer) {
  const ready = buffer?.ready_count ?? 0;
  const status = buffer?.generation_status;
  if (status === 'preparing') return { label: '补题中…', cls: 'badge-l2' };
  if (status === 'retrying') return { label: '自动重试中', cls: 'badge-l2' };
  if (status === 'auth_error') return { label: ready > 0 ? '仅种子题（Key 无效）' : 'Key 无效', cls: 'badge-l3' };
  if (status === 'no_api_key') return { label: ready > 0 ? '种子题就绪（未配 Key）' : '未配置 Key', cls: '' };
  if (ready > 0) return { label: '题库就绪', cls: 'badge-l1' };
  return { label: '待准备', cls: '' };
}

export class ActivitiesView {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = ctx.cache.activities ||= { activeId: null, directory: null, byId: {}, extras: {} };
    if (!this.cache.byId) this.cache.byId = {};
    if (!this.cache.extras) this.cache.extras = {};
    this.container = null;
    this.busy = false;
    this.keyHandler = null;
    this.activeSubView = null;
  }

  activeId() {
    return this.cache.activeId || null;
  }

  sub(id = this.activeId()) {
    const key = id || 'prepositions';
    this.cache.byId[key] ||= {};
    return this.cache.byId[key];
  }

  async mount(container) {
    this.container = container;
    this.keyHandler = (event) => this.onKeydown(event);
    document.addEventListener('keydown', this.keyHandler);
    const active = this.activeId();
    if (active === 'drill' || active === 'dictee' || active === 'articles') {
      await this.openActivity(active);
      return;
    }
    if (active) {
      const state = this.sub(active);
      if (state.item) {
        await this.loadPool(active, { render: false });
        this.renderQuestion();
        return;
      }
      await this.openActivity(active);
      return;
    }
    this.renderDirectory();
    await this.loadDirectory();
  }

  teardownSubView() {
    if (this.activeSubView?.unmount) {
      this.activeSubView.unmount();
    }
    this.activeSubView = null;
  }

  unmount() {
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    this.stopPolling();
    this.teardownSubView();
    stopActiveAudio();
    clearPrimaryAudio();
  }

  async loadDirectory() {
    try {
      const [actRes, drillRes, dicteeRes, articlesRes] = await Promise.all([
        get('/api/activities').catch(() => null),
        get('/api/drill/catalog?lesson_id=98').catch(() => null),
        get('/api/dictee/sessions?limit=5').catch(() => null),
        get('/api/articles').catch(() => null),
      ]);
      if (Array.isArray(actRes?.data?.activities)) {
        this.cache.directory = actRes.data.activities;
      }
      if (drillRes?.data) {
        this.cache.extras.drill = drillRes.data;
      }
      if (dicteeRes?.data) {
        this.cache.extras.dictee = dicteeRes.data;
      }
      if (articlesRes?.data) {
        this.cache.extras.articles = articlesRes.data;
      }
      if (!this.activeId() && this.container?.isConnected) this.renderDirectory();
    } catch {
      // 目录刷新失败时保留快照，不阻塞页面。
    }
  }

  renderDirectory() {
    this.stopPolling();
    this.teardownSubView();
    const list = (this.cache.directory && this.cache.directory.length)
      ? this.cache.directory
      : (this.ctx.state.bootstrap?.activities || [
        { id: 'prepositions', title: '介词填空', description: ACTIVITY_META.prepositions.shortDesc },
        { id: 'measure-words', title: '量词填空', description: ACTIVITY_META['measure-words'].shortDesc },
      ]);

    const cards = list.map((act) => {
      const meta = metaOf(act.id);
      const buffer = act.buffer || {};
      const ready = buffer.ready_count ?? 0;
      const target = buffer.target_buffer ?? 10;
      void target;
      const badge = bufferStatusBadge(buffer);
      return el('article', { class: 'deck-card activity-dir-card', 'data-activity-id': act.id },
        el('div', {},
          el('div', { class: 'deck-card-head' },
            el('div', {},
              el('span', { class: 'badge badge-l1' }, meta.badge),
              el('h2', { class: 'deck-card-title', style: 'margin-top:8px' }, act.title || meta.title),
            ),
            el('span', { class: `badge ${badge.cls}`.trim() }, badge.label),
          ),
          el('p', { class: 'muted tiny', style: 'margin-top:8px;line-height:1.6' }, meta.shortDesc),
        ),
        el('div', { style: 'margin-top:6px' },
          el('div', { class: 'deck-card-meta', style: 'margin-bottom:10px' },
            el('span', {}, `可练 ${ready} 题`),
            el('span', {}, '题库'),
          ),
          el('button', {
            class: 'btn btn-primary btn-sm btn-block',
            type: 'button',
            onclick: () => this.openActivity(act.id),
          }, el('span', { html: icon('play', 15), 'aria-hidden': 'true' }), '进入练习'),
        ),
      );
    });

    const drillExtra = this.cache.extras?.drill;
    const catCount = Array.isArray(drillExtra?.categories) ? drillExtra.categories.length : 31;
    const availableLessons = Array.isArray(drillExtra?.available_lessons) ? drillExtra.available_lessons : [];
    const mainLessonCount = availableLessons.filter((l) => Number(l.id) < 90).length;
    const drillCleared = availableLessons.length
      ? availableLessons.reduce((acc, l) => acc + (Number(l.cleared_total) || 0), 0)
      : (drillExtra?.cleared_total || 0);
    const drillTotal = availableLessons.length
      ? availableLessons.reduce((acc, l) => acc + (Number(l.total) || 0), 0)
      : (drillExtra?.total || 426);
    const drillPct = drillTotal > 0 ? Math.min(100, Math.round((drillCleared / drillTotal) * 100)) : 0;
    cards.push(el('article', { class: 'deck-card is-sage activity-dir-card', 'data-activity-id': 'drill' },
      el('div', {},
        el('div', { class: 'deck-card-head' },
          el('div', {},
            el('span', { class: 'badge badge-l2' }, ACTIVITY_META.drill.badge),
            el('h2', { class: 'deck-card-title', style: 'margin-top:8px' }, ACTIVITY_META.drill.title),
          ),
          el('span', { class: 'badge badge-ok' }, '全课速背'),
        ),
        el('p', { class: 'muted tiny', style: 'margin-top:8px;line-height:1.6' }, ACTIVITY_META.drill.shortDesc),
      ),
      el('div', { style: 'margin-top:6px' },
        el('div', { class: 'deck-card-meta', style: 'margin-bottom:6px' },
          el('span', {}, mainLessonCount ? `${mainLessonCount} 主课 + ${catCount} 分类` : `${catCount} 个小分类`),
          el('span', {}, `${drillCleared}/${drillTotal} 词 (${drillPct}%)`),
        ),
        el('div', { class: 'deck-bar', style: 'margin-bottom:10px' }, el('span', { style: `width:${drillPct}%` })),
        el('button', {
          class: 'btn btn-primary btn-sm btn-block',
          type: 'button',
          onclick: () => this.openActivity('drill'),
        }, el('span', { html: icon('play', 15), 'aria-hidden': 'true' }), '进入速背'),
      ),
    ));

    const dicteeExtra = this.cache.extras?.dictee;
    const dicteeSessions = dicteeExtra?.sessions || [];
    const dicteeMetaText = dicteeExtra
      ? `历史听写 ${dicteeSessions.length} 篇${dicteeExtra.llm_available ? '' : '（需 Gemini Key）'}`
      : '手写拍照 / Ctrl+V 打分';
    cards.push(el('article', { class: 'deck-card activity-dir-card', 'data-activity-id': 'dictee' },
      el('div', {},
        el('div', { class: 'deck-card-head' },
          el('div', {},
            el('span', { class: 'badge badge-l3' }, ACTIVITY_META.dictee.badge),
            el('h2', { class: 'deck-card-title', style: 'margin-top:8px' }, ACTIVITY_META.dictee.title),
          ),
          el('span', { class: 'badge badge-l1' }, 'Gemini 4'),
        ),
        el('p', { class: 'muted tiny', style: 'margin-top:8px;line-height:1.6' }, ACTIVITY_META.dictee.shortDesc),
      ),
      el('div', { style: 'margin-top:6px' },
        el('div', { class: 'deck-card-meta', style: 'margin-bottom:10px' },
          el('span', {}, dicteeMetaText),
        ),
        el('button', {
          class: 'btn btn-primary btn-sm btn-block',
          type: 'button',
          onclick: () => this.openActivity('dictee'),
        }, el('span', { html: icon('play', 15), 'aria-hidden': 'true' }), '进入听写'),
      ),
    ));

    const articlesExtra = this.cache.extras?.articles;
    const articleCount = Array.isArray(articlesExtra?.articles) ? articlesExtra.articles.length : 1;
    cards.push(el('article', { class: 'deck-card activity-dir-card', 'data-activity-id': 'articles' },
      el('div', {},
        el('div', { class: 'deck-card-head' },
          el('div', {},
            el('span', { class: 'badge badge-l1' }, ACTIVITY_META.articles.badge),
            el('h2', { class: 'deck-card-title', style: 'margin-top:8px' }, ACTIVITY_META.articles.title),
          ),
          el('span', { class: 'badge badge-ok' }, '三关精读'),
        ),
        el('p', { class: 'muted tiny', style: 'margin-top:8px;line-height:1.6' }, ACTIVITY_META.articles.shortDesc),
      ),
      el('div', { style: 'margin-top:6px' },
        el('div', { class: 'deck-card-meta', style: 'margin-bottom:10px' },
          el('span', {}, `已收录 ${articleCount} 篇`),
          el('span', {}, '第 1–11 课'),
        ),
        el('button', {
          class: 'btn btn-primary btn-sm btn-block',
          type: 'button',
          onclick: () => this.openActivity('articles'),
        }, el('span', { html: icon('play', 15), 'aria-hidden': 'true' }), '进入精读'),
      ),
    ));

    this.container.replaceChildren(el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '活动中心',
        title: '专项练习与精读工坊',
        sub: '覆盖介词量词辨析、全课词汇速背、三段式听写与课文逐句精读。',
      }),
      el('div', { class: 'deck-grid' }, ...cards),
    ));
  }

  async openActivity(id) {
    this.stopPolling();
    this.teardownSubView();
    this.cache.activeId = id;
    if (id === 'drill') {
      this.activeSubView = new DrillView(this.ctx, { onBack: () => this.backToDirectory() });
      await this.activeSubView.mount(this.container);
      return;
    }
    if (id === 'dictee') {
      this.activeSubView = new DicteeView(this.ctx, { onBack: () => this.backToDirectory() });
      await this.activeSubView.mount(this.container);
      return;
    }
    if (id === 'articles') {
      this.activeSubView = new ArticlesView(this.ctx, { onBack: () => this.backToDirectory() });
      await this.activeSubView.mount(this.container);
      return;
    }
    const state = this.sub(id);
    if (state.item) {
      await this.loadPool(id, { render: false });
      this.renderQuestion();
      return;
    }
    this.renderIntro();
    await this.loadPool(id);
    await this.next({ initial: true });
  }

  backToDirectory() {
    this.stopPolling();
    this.teardownSubView();
    this.cache.activeId = null;
    this.renderDirectory();
    this.loadDirectory();
  }

  backBar() {
    return el('div', { class: 'activity-back-row' },
      el('button', {
        class: 'btn btn-quiet btn-sm',
        type: 'button',
        onclick: () => this.backToDirectory(),
      }, '← 返回活动目录'),
    );
  }

  isGenerationBlocked() {
    const status = this.sub().pool?.generation_status;
    return status === 'no_api_key' || status === 'auth_error';
  }

  async loadPool(id = this.activeId(), { render = true } = {}) {
    if (!id) return;
    try {
      const { data } = await get(`/api/activities/${encodeURIComponent(id)}/pool`);
      const state = this.sub(id);
      state.pool = data.pool;
      state.generationStatus = data.pool?.generation_status;
      if (render && this.activeId() === id) this.renderIntro();
    } catch {
      // 预加载失败不阻塞页面；开始时会再次请求。
    }
  }

  stopPolling() {
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
  }

  startPolling() {
    this.stopPolling();
    const id = this.activeId();
    if (!id || !this.container?.isConnected) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      if (this.activeId() !== id || !this.container?.isConnected) return;
      try {
        const { data } = await get(`/api/activities/${encodeURIComponent(id)}/pool`);
        const state = this.sub(id);
        state.pool = data.pool;
        state.generationStatus = data.pool?.generation_status;
        if ((data.pool?.ready_count || 0) > 0) {
          await this.next({ initial: true });
          return;
        }
        this.updateStatusLine();
        this.startPolling();
      } catch {
        this.startPolling();
      }
    }, 1600);
  }

  statusText() {
    const pool = this.sub().pool || {};
    const status = pool.generation_status;
    if (status === 'no_api_key') return '未配置 API Key，暂停自动生成；种子题库仍可出题';
    if (status === 'auth_error') return 'API Key 无效或无权限，暂停自动生成；种子题库仍可出题';
    if (status === 'retrying' || pool.last_error) return '补题失败，正在自动重试…';
    if (status === 'preparing') return '补题中…';
    return '';
  }

  statusLine() {
    const text = this.statusText();
    if (!text) return null;
    return el('div', {
      class: 'activity-prefetch-status', role: 'status', 'aria-live': 'polite',
    }, text);
  }

  updateStatusLine() {
    const existing = this.container?.querySelector?.('.activity-prefetch-status');
    const text = this.statusText();
    if (!existing && text) {
      const node = el('div', { class: 'activity-prefetch-status', role: 'status', 'aria-live': 'polite' }, text);
      const page = this.container?.querySelector?.('.page');
      page?.prepend?.(node);
    } else if (existing) {
      if (text) existing.textContent = text;
      else existing.remove();
    }
  }

  configHint() {
    const pool = this.sub().pool || {};
    const status = pool.generation_status;
    if (status !== 'no_api_key' && status !== 'auth_error') return null;
    return el('div', { class: 'toast-unlock', role: 'status', style: 'margin-top:14px' },
      el('span', { html: icon('alert', 18), 'aria-hidden': 'true' }),
      el('span', {}, status === 'no_api_key'
        ? '未配置 API Key：首题优先使用种子题库；配置后可自动补题。'
        : 'API Key 无效或无权限：已停止自动重试；请检查 Key 或账户权限。'),
      el('a', { class: 'btn btn-sm', href: '#/settings' }, '去设置页配置'),
    );
  }

  renderIntro() {
    const id = this.activeId();
    if (!id) { this.renderDirectory(); return; }
    const meta = metaOf(id);
    const state = this.sub(id);
    const pool = state.pool;
    const ready = pool?.ready_count ?? pool?.unseen ?? 0;
    const answerList = pool?.answer_set || (id === 'measure-words'
      ? ['bouteille', 'canette', 'boîte', 'paquet', 'assiette', 'bol', 'tasse', 'verre', 'sachet', 'barquette', 'morceau', 'tranche', 'part']
      : ['de', 'à', 'en', 'avec', 'dans']);
    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar(),
      pageHead({
        eyebrow: '活动',
        title: meta.title,
      }),
      this.statusLine(),
      el('div', { class: 'card' },
        el('div', { class: 'row-between' },
          el('div', {},
            el('h2', { style: 'font-size:20px' }, ready > 0 ? '准备就绪' : '进入活动'),
            el('p', { class: 'muted small', style: 'margin-top:4px' },
              `可选答案：${answerList.join(' / ')}`),
          ),
          el('button', {
            class: 'btn btn-primary btn-lg', type: 'button',
            onclick: () => this.next({ initial: true }),
          },
          el('span', { html: icon('play', 18), 'aria-hidden': 'true' }),
          ready > 0 ? '开始答题' : '准备题目'),
        ),
        this.configHint(),
        state.lastMessage ? el('div', { class: 'toast-unlock', style: 'margin-top:14px' },
          el('span', { html: icon('info', 18) }),
          el('span', {}, state.lastMessage),
        ) : null,
      ),
    ));
  }

  renderPreparing() {
    const meta = metaOf(this.activeId());
    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar(),
      pageHead({ eyebrow: `活动 · ${meta.title}`, title: '正在准备题目…' }),
      this.statusLine(),
      el('div', { class: 'stack' },
        el('div', { class: 'skeleton skeleton-title' }),
        el('div', { class: 'skeleton skeleton-card' }),
      ),
    ));
  }

  emptyReasonText(data) {
    switch (data.reason) {
      case 'no_api_key':
        return '种子题库已全部出过；当前未配置 API Key，无法生成新题。配置 Key 后会自动继续准备。';
      case 'auth_error':
        return 'API Key 无效或无权限，已停止自动重试。请到设置页检查 Key 或账户权限；种子题库已全部出过。';
      case 'generation_failed':
        return '新题生成失败或未通过本地校验。系统正在按退避规则自动重试，不需要手动操作。';
      case 'pool_full':
        return '题库池已满，暂时没有可出的新题。';
      default:
        return '种子题和已生成题都已经出过，暂时没有新题。系统正在自动重试。';
    }
  }

  showEmpty(data) {
    const id = this.activeId();
    const meta = metaOf(id);
    const state = this.sub(id);
    const blocked = data.reason === 'no_api_key' || data.reason === 'auth_error';
    state.lastMessage = data.message || '题目还没出好';
    state.pool = data.pool || state.pool;
    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar(),
      pageHead({ eyebrow: `活动 · ${meta.title}`, title: blocked ? '需要配置 API Key' : '题目还没出好' }),
      this.statusLine(),
      emptyState({
        icon: blocked ? 'alert' : 'activity',
        title: blocked ? (data.reason === 'auth_error' ? 'API Key 无效或无权限' : '未配置 API Key') : '题目还没出好',
        body: this.emptyReasonText(data),
        action: el('div', { class: 'row', style: 'justify-content:center' },
          el('a', { class: 'btn btn-primary', href: '#/settings' }, blocked ? '去设置页配置' : '检查 API Key'),
          blocked ? el('button', {
            class: 'btn', type: 'button',
            onclick: () => this.loadPool(id).then(() => this.next({ initial: true })),
          }, '重新检查') : null,
        ),
      }),
    ));
    // 未配置/无权限不进入自动重试轮询；只有可重试失败才轮询。
    if (!blocked) this.startPolling();
    else this.stopPolling();
  }

  async next({ initial = false } = {}) {
    const id = this.activeId();
    if (!id || this.busy) return;
    this.busy = true;
    const state = this.sub(id);
    const meta = metaOf(id);
    try {
      const { data } = await post(`/api/activities/${encodeURIComponent(id)}/next`, {});
      if (this.activeId() !== id) return;
      state.pool = data.pool || state.pool;
      if (data.status === 'ready' && data.item) {
        this.stopPolling();
        state.item = data.item;
        state.feedback = null;
        state.answer = '';
        state.practiceDepth = 0;
        state.lastMessage = null;
        this.renderQuestion();
        return;
      }
      if (data.status === 'preparing') {
        state.generationStatus = 'preparing';
        if (initial && !state.hasShownPreparing) {
          state.hasShownPreparing = true;
          this.renderPreparing();
        } else {
          this.updateStatusLine();
        }
        this.startPolling();
        return;
      }
      this.showEmpty(data);
    } catch (error) {
      this.container.replaceChildren(
        this.backBar(),
        pageHead({ eyebrow: `活动 · ${meta.title}`, title: '加载失败' }),
        errorBox(error, () => this.next({ initial: true })),
      );
    } finally {
      this.busy = false;
    }
  }

  renderQuestion() {
    const id = this.activeId();
    if (!id) { this.renderDirectory(); return; }
    const state = this.sub(id);
    const meta = metaOf(id);
    const item = state.item;
    if (!item) { this.renderIntro(); return; }
    const isPractice = (state.practiceDepth || 0) > 0;

    const sentence = el('div', { class: 'activity-sentence', lang: 'fr' });
    const parts = String(item.sentence || '').split('___');
    parts.forEach((part, index) => {
      sentence.append(document.createTextNode(part));
      if (index < parts.length - 1) sentence.append(el('span', { class: 'blank', 'aria-label': '空格' }, '\u00a0'));
    });

    const hasFeedback = Boolean(state.feedback);
    const input = el('input', {
      class: 'answer-input',
      type: 'text',
      placeholder: meta.placeholder,
      value: state.answer || '',
      disabled: hasFeedback,
      ...FRENCH_ATTRS,
      'aria-label': meta.inputLabel,
    });
    input.addEventListener('input', () => {
      state.answer = input.value;
      const submit = document.getElementById('activity-submit');
      if (submit) submit.disabled = !input.value.trim();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        this.submit();
      }
    });
    if (window.matchMedia?.('(pointer: fine)').matches) {
      setTimeout(() => input.focus({ preventScroll: true }), 30);
    }
    const shortcutsSetting = this.ctx.state.bootstrap?.settings?.accent_shortcuts;
    const kbd = attachSoftKeyboard(input, {
      label: meta.kbdLabel,
      shortcutsEnabled: typeof shortcutsSetting === 'boolean' ? shortcutsSetting : null,
      onShortcutsToggle: (on) => {
        if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
        post('/api/settings', { accent_shortcuts: on }).catch(() => {});
      },
    });

    this.input = input;
    const card = el('section', { class: 'card question-card', 'aria-label': meta.cardLabel },
      el('div', { class: 'question-meta' },
        el('span', { class: 'badge badge-l1' }, meta.badge),
        isPractice ? el('span', { class: 'badge badge-l2' }, '相似题练习') : el('span', { class: 'badge' }, '恰好一个空'),
        item.difficulty ? el('span', { class: 'badge' }, `难度 ${item.difficulty}`) : null,
      ),
      sentence,
      el('div', { class: 'activity-zh' }, item.zh || ''),
      el('div', { class: 'answer-area' }, input,
        hasFeedback ? null : (this.inputTools = el('div', { class: 'input-tools' }, kbd.toggle, kbd.shortcutToggle)),
        hasFeedback ? null : kbd.shortcutHint,
        kbd.panel),
      el('div', { class: 'actions' },
        el('span', { class: 'spacer' }),
        (this.submitButton = el('button', {
          class: 'btn btn-primary btn-lg', type: 'button', id: 'activity-submit',
          disabled: hasFeedback || !(state.answer || '').trim(),
          onclick: () => this.submit(),
        }, '提交')),
      ),
    );

    this.feedbackHost = el('div', {});
    this.page = el('div', { class: 'page stack' },
      el('div', { class: 'session-bar' },
        el('div', { class: 'session-bar-left' },
          el('button', {
            class: 'btn btn-quiet btn-sm',
            type: 'button',
            onclick: () => this.backToDirectory(),
          }, '← 活动目录'),
          el('span', { class: 'session-bar-title' }, isPractice ? '相似题巩固' : meta.title),
        ),
        el('div', { class: 'session-bar-right' },
          el('span', { class: 'badge badge-l1' }, meta.badge),
          item.difficulty ? el('span', { class: 'badge' }, `难度 ${item.difficulty}`) : null,
        ),
      ),
      this.statusLine(),
      this.configHint(),
      card,
      this.feedbackHost,
    );
    this.container.replaceChildren(this.page);
    if (state.feedback) this.feedbackHost.replaceChildren(this.renderFeedback(state.feedback));
  }

  async submit() {
    const id = this.activeId();
    if (!id) return;
    const state = this.sub(id);
    if (this.busy || state.feedback) return;
    const answer = (state.answer || '').trim();
    if (!answer) return;
    this.busy = true;
    const button = document.getElementById('activity-submit');
    setBusy(button, true, '判分中…');
    try {
      const item = state.item;
      const { data, requestId } = await post(`/api/activities/${encodeURIComponent(id)}/answer`, {
        item_id: item.id, answer,
      });
      this.ctx.debug?.log('INFO', 'frontend.activity.answer', {
        request_id: requestId, activity_id: id, item_id: item.id, correct: data.correct, error_type: data.error_type,
      }, 'activity');
      state.feedback = data;
      state.answer = answer;
      if (this.input) this.input.disabled = true;
      if (this.submitButton) { this.submitButton.textContent = '已提交'; this.submitButton.disabled = true; }
      this.inputTools?.remove();
      this.feedbackHost?.replaceChildren(this.renderFeedback(data));
      if (state.confirmDone !== false) {
        this.feedbackHost?.querySelector('.feedback')?.focus({ preventScroll: true });
      }
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
      if (button?.isConnected && !state.feedback) setBusy(button, false);
    }
  }

  renderFeedback(data) {
    const id = this.activeId();
    const meta = metaOf(id);
    const state = this.sub(id);
    const practiceDepth = state.practiceDepth || 0;
    const similar = (data.similar || []).slice(0, Math.max(0, 3 - practiceDepth));
    const fullSentence = state.item?.sentence && data.expected
      ? state.item.sentence.replace('___', data.expected)
      : '';
    const audioBar = fullSentence
      ? renderAudioBar({
        text: fullSentence,
        autoPlay: true,
        compact: true,
        primary: true,
        label: '听整句',
        ctx: this.ctx,
        onRateChange: (r) => post('/api/settings', { tts_rate: r }).catch(() => {}),
      })
      : null;

    const requireConfirm = !data.correct
      && Boolean(data.expected)
      && this.ctx.state.bootstrap?.settings?.type_to_confirm !== false;
    state.confirmDone = !requireConfirm;

    const diffNode = !data.correct && data.expected
      ? renderDiffView({
        actual: state.answer || '',
        expected: data.expected,
      })
      : null;

    const nextBtn = el('button', {
      class: 'btn btn-primary', type: 'button', id: 'activity-next',
      disabled: requireConfirm,
      onclick: () => { state.practiceDepth = 0; state.confirmDone = true; this.next(); },
    }, '下一题', el('span', { html: icon('arrow', 18), 'aria-hidden': 'true' }));

    const unlockNext = () => {
      state.confirmDone = true;
      nextBtn.disabled = false;
      nextBtn.focus({ preventScroll: true });
    };

    const confirmObj = requireConfirm
      ? createTypeToConfirm({
        expected: data.expected,
        ctx: this.ctx,
        onConfirm: unlockNext,
        onSkip: unlockNext,
        onShortcutsToggle: (on) => {
          if (this.ctx.state.bootstrap?.settings) this.ctx.state.bootstrap.settings.accent_shortcuts = on;
          post('/api/settings', { accent_shortcuts: on }).catch(() => {});
        },
      })
      : null;

    return el('section', { class: `feedback ${data.correct ? 'ok' : 'bad'}`, 'aria-live': 'polite', tabindex: '-1' },
      el('div', { class: 'feedback-head' },
        el('span', { class: 'feedback-icon', html: data.correct ? icon('check', 22) : icon('x', 22) }),
        el('span', {}, data.correct ? meta.correctHead : '这个空不对'),
        !data.correct && data.error_type ? el('span', { class: 'error-type' }, data.error_type) : null,
      ),
      data.correct ? el('div', { class: 'feedback-body' }, '搭配和句意都对上了。') : null,
      diffNode,
      !data.correct ? el('div', { class: 'feedback-answer' },
        el('span', { class: 'muted' }, '正确答案'),
        el('strong', { lang: 'fr' }, data.expected),
      ) : null,
      audioBar,
      confirmObj ? confirmObj.node : null,
      data.explanation ? el('div', { class: 'feedback-body' }, data.explanation) : null,
      data.why_unique ? el('div', { class: 'why-unique' },
        el('b', {}, '为什么唯一：'), data.why_unique) : null,
      data.sense ? el('div', { class: 'small muted', style: 'margin-top:8px' }, `语义：${data.sense}`) : null,
      similar.length
        ? el('div', {},
          el('div', { class: 'chunk-label', style: 'margin-top:14px' }, '再练 1–3 道相似题'),
          el('div', { class: 'similar-list' },
            ...similar.map((item) => el('button', {
              class: 'similar-item', type: 'button',
              onclick: () => this.startPractice(item),
            },
            item.sentence.replace('___', '____'),
            el('small', {}, item.zh || ''),
            )),
          ),
        )
        : null,
      el('div', { class: 'feedback-actions' },
        nextBtn,
      ),
    );
  }

  startPractice(item) {
    const state = this.sub();
    state.item = item;
    state.feedback = null;
    state.answer = '';
    state.practiceDepth = (state.practiceDepth || 0) + 1;
    this.renderQuestion();
  }

  onKeydown(event) {
    if (!this.container?.isConnected) return;
    const active = this.activeId();
    if (!active || active === 'drill' || active === 'dictee') return;
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const onButton = target instanceof HTMLElement && Boolean(target.closest('button'));
    const state = this.sub();
    if (event.key === 'Enter' && state.feedback && state.confirmDone !== false && !typing && !onButton) {
      event.preventDefault();
      state.practiceDepth = 0;
      this.next();
    }
  }
}
