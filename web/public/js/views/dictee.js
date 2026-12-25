/**
 * 文章听写（Dictée）视图：
 * - 主题 & 篇幅选择 → Gemini 4 出文 + 后台一次性合成三段式单文件 MP3
 * - 提交前严格隐藏原文；支持手写照（选图 / 拖拽 / Ctrl+V 粘贴）与键盘备选提交
 * - Gemini 4 OCR 转写 + 百分制五维批改 + 历史听写复盘
 */
import { get, post, getAuthHeaders, getConnectionConfig, resolveApiUrl } from '../api.js';
import { el, icon, pageHead, toast, setBusy, skeletonPage } from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { stopActiveAudio, clearPrimaryAudio, getVoice } from '../audio.js';

const FRENCH_ATTRS = {
  lang: 'fr',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  autocomplete: 'off',
};

const BREAKDOWN_LABELS = [
  ['spelling', '单词拼写'],
  ['accent', '重音 / 软音符'],
  ['agreement', '性数 / 变位配合'],
  ['punctuation', '标点（, ? ! ;）'],
  ['missing_extra', '漏词 / 多词'],
];

function formatAudioDuration(ms) {
  const secs = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function formatDateTime(iso) {
  if (!iso) return '';
  return String(iso).replace('T', ' ').slice(0, 16);
}

/**
 * 浏览器端 Canvas 等比压缩图片（长边 ≤ 1600px，输出 JPEG Data URL），减小上传体积并保留清晰手写笔迹。
 */
async function compressImageFile(file) {
  const rawUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const elImg = new Image();
    elImg.onload = () => resolve(elImg);
    elImg.onerror = () => reject(new Error('图片格式不支持或已损坏'));
    elImg.src = rawUrl;
  });

  const maxSide = 1600;
  const w = img.naturalWidth || img.width || 800;
  const h = img.naturalHeight || img.height || 600;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx2d = canvas.getContext('2d');
  if (!ctx2d) return rawUrl;
  ctx2d.fillStyle = '#ffffff';
  ctx2d.fillRect(0, 0, outW, outH);
  ctx2d.drawImage(img, 0, 0, outW, outH);
  return canvas.toDataURL('image/jpeg', 0.82);
}

export class DicteeView {
  constructor(ctx, { onBack = null } = {}) {
    this.ctx = ctx;
    this.onBack = onBack;
    this.cache = ctx.cache.dictee ||= {
      tab: 'in_course',
      topic: 'random',
      lengthPreset: 'medium',
      submissionType: 'photo',
      images: [],
      typedText: '',
      meta: null,
      activeSession: null,
      loading: false,
      generatingHint: '',
    };
    this.container = null;
    this.mounted = false;
    this.busy = false;
    this.pasteHandler = null;
    this.blobUrl = null;
    this.blobSessionId = null;
  }

  backBar() {
    if (typeof this.onBack !== 'function') return null;
    return el('div', { class: 'activity-back-row' },
      el('button', {
        class: 'btn btn-quiet btn-sm',
        type: 'button',
        onclick: () => {
          this.revokeAudioBlob();
          this.onBack();
        },
      }, '← 返回活动目录'),
    );
  }

  revokeAudioBlob() {
    if (this.blobUrl) {
      try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ }
      this.blobUrl = null;
      this.blobSessionId = null;
    }
  }

  async mount(container) {
    this.container = container;
    this.mounted = true;
    stopActiveAudio();
    clearPrimaryAudio();

    this.pasteHandler = (event) => this.handlePaste(event);
    document.addEventListener('paste', this.pasteHandler);

    this.render();
    await this.loadMeta({ silent: Boolean(this.cache.meta) });
  }

  unmount() {
    this.mounted = false;
    if (this.pasteHandler) {
      document.removeEventListener('paste', this.pasteHandler);
      this.pasteHandler = null;
    }
    this.revokeAudioBlob();
  }

  async loadMeta({ silent = false } = {}) {
    if (!silent && !this.cache.meta && this.container) {
      this.container.replaceChildren(skeletonPage());
    }
    try {
      const { data } = await get('/api/dictee/sessions?limit=20');
      this.cache.meta = data;
      if (this.mounted) this.render();
    } catch (error) {
      if (!silent) toast(error?.message || '加载听写配置失败', { type: 'err' });
    }
  }

  async generateSession(triggerBtn = null) {
    if (this.busy) return;
    this.busy = true;
    this.cache.loading = true;
    this.cache.generatingHint = '正在由 Gemini 4 抽词编写短文并一次性合成三段听写 MP3，通常需 15–35 秒…';
    setBusy(triggerBtn, true, '生成短文与三段音频中…');
    this.render();

    try {
      const voice = getVoice(this.ctx);
      const { data } = await post('/api/dictee/sessions', {
        topic: this.cache.topic || 'random',
        length_preset: this.cache.lengthPreset || 'medium',
        voice,
      });
      this.revokeAudioBlob();
      this.cache.tab = 'extra';
      this.cache.activeSession = data;
      this.cache.images = [];
      this.cache.typedText = '';
      this.cache.submissionType = 'photo';
      toast('听写短文与三段音频已就绪，请先盲听作答', { type: 'ok' });
      await this.loadMeta({ silent: true });
    } catch (error) {
      toast(error?.message || '生成听写失败，请检查 Gemini Key 与 TTS 状态', { type: 'err' });
    } finally {
      this.busy = false;
      this.cache.loading = false;
      this.cache.generatingHint = '';
      if (this.mounted) this.render();
    }
  }

  async openHistorySession(id) {
    if (this.busy || !id) return;
    this.busy = true;
    try {
      const { data } = await get(`/api/dictee/sessions/${encodeURIComponent(id)}`);
      this.revokeAudioBlob();
      this.cache.tab = data?.category === 'in_course' ? 'in_course' : 'extra';
      this.cache.activeSession = data;
      this.cache.images = [];
      this.cache.typedText = data.typed_text || '';
      if (this.mounted) {
        this.render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (error) {
      toast(error?.message || '读取听写记录失败', { type: 'err' });
    } finally {
      this.busy = false;
    }
  }

  async resetActiveSession(triggerBtn = null) {
    const sess = this.cache.activeSession;
    if (this.busy || !sess?.id) return;
    this.busy = true;
    setBusy(triggerBtn, true, '重置中…');
    try {
      const { data } = await post(`/api/dictee/sessions/${encodeURIComponent(sess.id)}/reset`, {});
      this.revokeAudioBlob();
      this.cache.activeSession = data;
      this.cache.images = [];
      this.cache.typedText = '';
      this.cache.submissionType = 'photo';
      toast('已重置为待作答状态，可重新盲听提交', { type: 'ok' });
      await this.loadMeta({ silent: true });
    } catch (error) {
      toast(error?.message || '重置失败，请重试', { type: 'err' });
    } finally {
      this.busy = false;
      if (triggerBtn?.isConnected) setBusy(triggerBtn, false);
      if (this.mounted) this.render();
    }
  }

  async addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && /^image\//i.test(f.type || 'image/jpeg'));
    if (!files.length) return;
    const room = Math.max(0, 3 - (this.cache.images?.length || 0));
    if (room <= 0) {
      toast('最多上传 3 张手写照片', { type: 'err' });
      return;
    }
    const picked = files.slice(0, room);
    let added = 0;
    for (const f of picked) {
      try {
        const compressed = await compressImageFile(f);
        this.cache.images.push({
          id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: f.name || 'clipboard.jpg',
          dataUrl: compressed,
        });
        added += 1;
      } catch (err) {
        toast(err?.message || '图片处理失败', { type: 'err' });
      }
    }
    if (added > 0 && this.mounted) {
      toast(`已添加 ${added} 张照片`, { type: 'ok' });
      this.render();
    }
  }

  handlePaste(event) {
    if (!this.mounted || !this.cache.activeSession || this.cache.activeSession.status === 'graded') return;
    if (this.cache.submissionType !== 'photo') return;
    const items = Array.from(event.clipboardData?.items || []);
    const imgFiles = [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type)) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length) {
      event.preventDefault();
      this.addImageFiles(imgFiles);
    }
  }

  async submitAnswer(triggerBtn = null) {
    const sess = this.cache.activeSession;
    if (this.busy || !sess || sess.status === 'graded') return;

    const mode = this.cache.submissionType === 'text' ? 'text' : 'photo';
    if (mode === 'photo' && (!this.cache.images || !this.cache.images.length)) {
      toast('请先选择、拖入或 Ctrl+V 粘贴 1–3 张手写听写照片', { type: 'err' });
      return;
    }
    if (mode === 'text' && !String(this.cache.typedText || '').trim()) {
      toast('请先输入你的听写文本后再提交', { type: 'err' });
      return;
    }

    this.busy = true;
    setBusy(triggerBtn, true, 'Gemini 4 正在识别与批改…');
    try {
      const payload = mode === 'photo'
        ? { submission_type: 'photo', images: this.cache.images.map((im) => im.dataUrl) }
        : { submission_type: 'text', typed_text: String(this.cache.typedText || '').trim() };

      const { data } = await post(`/api/dictee/sessions/${encodeURIComponent(sess.id)}/submit`, payload);
      this.cache.activeSession = data;
      toast(`批改完成！得分 ${data.score} / 100`, { type: 'ok' });
      await this.loadMeta({ silent: true });
    } catch (error) {
      toast(error?.message || '批改失败，请稍后重试', { type: 'err' });
    } finally {
      this.busy = false;
      if (triggerBtn?.isConnected) setBusy(triggerBtn, false);
      if (this.mounted) this.render();
    }
  }

  attachAudioSource(audioEl, session) {
    if (!audioEl || !session?.audio_url) return;
    const conn = getConnectionConfig();
    if (!conn.token) {
      audioEl.src = resolveApiUrl(session.audio_url);
      return;
    }
    if (this.blobUrl && this.blobSessionId === session.id) {
      audioEl.src = this.blobUrl;
      return;
    }
    this.revokeAudioBlob();
    fetch(resolveApiUrl(session.audio_url), { headers: getAuthHeaders() })
      .then((res) => {
        if (!res.ok) throw new Error(`音频加载失败 (${res.status})`);
        return res.blob();
      })
      .then((blob) => {
        if (!this.mounted || !audioEl.isConnected) return;
        this.blobUrl = URL.createObjectURL(blob);
        this.blobSessionId = session.id;
        audioEl.src = this.blobUrl;
      })
      .catch((err) => {
        toast(err?.message || '加载听写音频失败', { type: 'err' });
      });
  }

  switchOverviewTab(nextTab) {
    const tab = nextTab === 'extra' ? 'extra' : 'in_course';
    if (this.cache.tab === tab) return;
    this.cache.tab = tab;
    const strip = this.container?.querySelector('#dictee-overview-tabs');
    const body = this.container?.querySelector('#dictee-overview-body');
    if (strip && body) {
      for (const btn of strip.querySelectorAll('[data-dictee-tab]')) {
        const isActive = btn.dataset.dicteeTab === tab;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      }
      body.replaceChildren(...this.renderOverviewTabNodes(this.cache.meta));
      return;
    }
    this.render();
  }

  renderOverviewTabNodes(meta) {
    if (this.cache.tab === 'extra') {
      return [
        this.renderGeneratorCard(meta),
        this.renderHistoryCard(meta),
      ];
    }
    return [this.renderInCourseCard(meta)];
  }

  renderTabBar(meta) {
    const inCourseCount = (meta?.in_course_sessions || []).length;
    const extraCount = (meta?.extra_sessions || meta?.sessions || []).length;
    const activeTab = this.cache.tab === 'extra' ? 'extra' : 'in_course';

    return el('div', { class: 'dictee-tab-bar', id: 'dictee-overview-tabs' },
      el('div', { class: 'pill-strip', role: 'group', 'aria-label': '切换课内或课外听写' },
        el('button', {
          type: 'button',
          class: `pill-btn ${activeTab === 'in_course' ? 'active' : ''}`,
          'data-dictee-tab': 'in_course',
          'aria-pressed': activeTab === 'in_course' ? 'true' : 'false',
          onclick: () => this.switchOverviewTab('in_course'),
        }, `课内听写（${inCourseCount} 篇）`),
        el('button', {
          type: 'button',
          class: `pill-btn ${activeTab === 'extra' ? 'active' : ''}`,
          'data-dictee-tab': 'extra',
          'aria-pressed': activeTab === 'extra' ? 'true' : 'false',
          onclick: () => this.switchOverviewTab('extra'),
        }, `课外听写 · AI 生成（${extraCount} 篇）`),
      ),
    );
  }

  renderInCourseCard(meta) {
    const list = meta?.in_course_sessions || [];
    const gradedCount = list.filter((it) => it.status === 'graded').length;
    const missingAudioCount = list.filter((it) => !it.audio_available).length;

    return el('section', { class: 'card' },
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        el('div', {},
          el('div', { class: 'eyebrow' }, '课内配套听写 · 课堂原声录音（S7–S12）'),
          el('h2', { style: 'font-size:20px;margin-top:4px' }, '课内听写练习目录'),
          el('p', { class: 'muted tiny', style: 'margin-top:4px' },
            '已导入 S7–S12 课内真人录音与标准课文；提交后与课外听写采用完全相同的 AI 拍照 OCR / 打字百分制五维批改。'),
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('span', { class: 'badge badge-l1 mono' }, `共 ${list.length} 篇`),
          el('span', { class: 'badge badge-ok mono' }, `已批改 ${gradedCount} 篇`),
        ),
      ),
      missingAudioCount > 0 ? el('div', { class: 'toast-unlock', role: 'status', style: 'margin-top:12px' },
        el('span', { html: icon('alert', 18) }),
        el('span', {}, `当前有 ${missingAudioCount} 篇课内听写未在本机 Dictées 目录检测到对应 MP3 文件，请检查本地音频文件。`),
      ) : null,
      !list.length
        ? el('p', { class: 'muted small', style: 'margin-top:14px' }, '暂无已导入的课内听写文章。')
        : el('div', { class: 'dictee-course-list', style: 'margin-top:14px' },
          ...list.map((item) => {
            const isGraded = item.status === 'graded';
            const lessonText = item.lesson_no ? `第 ${item.lesson_no} 课` : '课内';
            const durationText = item.audio_duration_ms ? `约 ${formatAudioDuration(item.audio_duration_ms)}` : '原声录音';
            return el('button', {
              type: 'button',
              class: `dictee-course-row ${isGraded ? 'is-graded' : ''}`,
              onclick: () => this.openHistorySession(item.id),
            },
            el('div', { class: 'dictee-course-row-main' },
              el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
                el('span', { class: 'badge badge-l1' }, lessonText),
                el('strong', { class: 'dictee-course-title', style: 'font-family:var(--fr)' }, item.title || '课内听写'),
              ),
              el('div', { class: 'tiny muted dictee-course-meta' },
                `${item.sentence_count} 句 · ${durationText} · ${item.audio_available ? '真人原声就绪' : '缺少音频文件'}`),
            ),
            el('div', { class: 'dictee-course-row-side' },
              isGraded
                ? el('span', { class: 'badge badge-ok mono' }, `✓ ${item.score} 分`)
                : el('span', { class: 'badge badge-l2' }, '待作答'),
              el('span', { class: 'tiny muted' }, isGraded ? '查看 / 重练 →' : '开始听写 →'),
            ));
          }),
        ),
    );
  }

  renderGeneratorCard(meta) {
    const topics = meta?.topics || [
      { id: 'random', label: '全库综合随机', desc: '混合第 1–11 课全部主课核心词汇随机出文' },
      { id: 'shopping', label: '购物与穿搭', desc: '侧重第 9、10 课购物穿搭与外貌主课词' },
      { id: 'food', label: '饮食与生活', desc: '侧重第 8 课与第 4–6 课餐饮生活主课词' },
      { id: 'daily', label: '日常社交与居住', desc: '侧重第 1–7 课与第 11 课日常交流及居住主课词' },
    ];
    const lengths = meta?.lengths || [
      { id: 'short', label: '短篇（4 句）' },
      { id: 'medium', label: '中篇（6 句 · 推荐）' },
      { id: 'long', label: '长篇（8 句）' },
    ];
    const activeTopic = topics.find((t) => t.id === this.cache.topic) || topics[0];
    const llmAvailable = meta ? Boolean(meta.llm_available) : true;

    return el('section', { class: 'card' },
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        el('div', {},
          el('div', { class: 'eyebrow' }, 'AI 听写工坊 · 仅主课词表出文（超纲 ≤ 3 词）'),
          el('h2', { style: 'font-size:20px;margin-top:4px' }, '生成三段式标准法语听写'),
          el('p', { class: 'muted tiny', style: 'margin-top:4px' },
            '仅从主课（第 1–11 课）词库抽 25–40 词由 Gemini 4 / DeepSeek 编写短文；音频已合并为「①常速全文 → ②按法语意群清晰分段读两遍含标点 → ③常速全文」单文件。'),
        ),
        meta?.llm_mode === 'mock' ? el('span', { class: 'badge badge-l2' }, '模拟模式 (LLM_MOCK)') : null,
      ),
      !llmAvailable ? el('div', { class: 'toast-unlock', role: 'status', style: 'margin-top:12px' },
        el('span', { html: icon('alert', 18) }),
        el('span', {}, '尚未配置 AI API Key（Gemini 或 DeepSeek），无法生成听写文章或 AI 批改。'),
        el('a', { class: 'btn btn-sm', href: '#/settings' }, '去设置页配置'),
      ) : null,
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center;margin-top:14px' },
        el('span', { class: 'tiny muted' }, '文章主题：'),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择听写主题' },
          ...topics.map((t) => el('button', {
            type: 'button',
            class: `pill-btn ${this.cache.topic === t.id ? 'active' : ''}`,
            disabled: this.cache.loading,
            onclick: () => { this.cache.topic = t.id; this.render(); },
          }, t.label)),
        ),
      ),
      activeTopic?.desc ? el('div', { class: 'tiny muted', style: 'margin-top:6px' }, activeTopic.desc) : null,
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center;margin-top:12px' },
        el('span', { class: 'tiny muted' }, '文章篇幅：'),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择听写篇幅' },
          ...lengths.map((l) => el('button', {
            type: 'button',
            class: `pill-btn ${this.cache.lengthPreset === l.id ? 'active' : ''}`,
            disabled: this.cache.loading,
            onclick: () => { this.cache.lengthPreset = l.id; this.render(); },
          }, l.label)),
        ),
      ),
      el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap;align-items:center;margin-top:16px' },
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          disabled: !llmAvailable || this.cache.loading,
          onclick: (e) => this.generateSession(e.currentTarget),
        },
        el('span', { html: icon('sparkle', 18), 'aria-hidden': 'true' }),
        this.cache.loading ? '正在生成听写与音频…' : '生成新听写'),
        this.cache.generatingHint ? el('span', { class: 'small muted' }, this.cache.generatingHint) : null,
      ),
    );
  }

  renderActiveSessionCard(session) {
    const isGraded = session.status === 'graded';
    const isInCourse = session.category === 'in_course';
    const glossary = Array.isArray(session.out_of_scope) ? session.out_of_scope : [];
    const audioEl = el('audio', {
      controls: true,
      preload: 'metadata',
      style: 'width:100%;margin-top:10px',
    });
    this.attachAudioSource(audioEl, session);

    const playerCard = el('section', { class: 'card dictee-audio-box' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            el('span', { class: 'badge badge-l1' }, isInCourse ? '课内听写' : '课外 AI 听写'),
            el('span', { class: 'badge' }, session.topic_label || session.topic),
            el('span', { class: 'badge' }, `${session.sentence_count} 句`),
            el('span', { class: 'badge' }, `约 ${formatAudioDuration(session.audio_duration_ms)}`),
            !isInCourse
              ? (glossary.length
                ? el('span', { class: 'badge badge-l2' }, `含 ${glossary.length} 个超纲词`)
                : el('span', { class: 'badge badge-ok' }, '0 超纲词 · 全在词表内'))
              : el('span', { class: 'badge' }, '真人课堂录音'),
            isGraded ? el('span', { class: 'badge badge-ok' }, `已批改 · ${session.score} 分`) : el('span', { class: 'badge badge-l3' }, '盲听作答中（原文已隐藏）'),
          ),
          el('h2', { style: 'font-size:20px;margin-top:8px' }, session.title || '法语听写练习'),
        ),
      ),
      el('div', { class: 'dictee-structure-hint small muted', style: 'margin-top:8px' },
        isInCourse
          ? '课内真人课堂录音：请全程盲听并在纸上或文本框作答；提交后采用与课外听写完全相同的 Gemini 4 / DeepSeek 百分制五维批改标准。'
          : '音频结构：① 正常语速朗读全文 → ② 按法语意群/节奏组清晰分段朗读（每段两遍，含标点播报与书写停顿）→ ③ 正常语速重读全文。'),
      glossary.length ? el('div', {
        class: 'card-tight',
        style: 'margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--surface-2)',
      },
      el('div', { class: 'tiny muted', style: 'margin-bottom:6px' },
        `本篇超纲词提示（共 ${glossary.length} 个 · 听写前可先看拼写与词义）`),
      el('div', { class: 'dictee-glossary-list' },
        ...glossary.map((g) => el('span', { class: 'badge', lang: 'fr' },
          g.zh ? `${g.word}（${g.zh}）` : g.word)),
      )) : null,
      session.audio_url
        ? audioEl
        : el('p', { class: 'muted small', style: 'margin-top:10px' },
          isInCourse ? '未在本机 Dictées 目录找到对应录音文件，请检查本地音频目录。' : '本篇暂无可用音频'),
    );

    if (isGraded) {
      return [playerCard, this.renderGradeResult(session)];
    }

    const mode = this.cache.submissionType === 'text' ? 'text' : 'photo';
    const modeSwitch = el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择答案提交方式' },
      el('button', {
        type: 'button',
        class: `pill-btn ${mode === 'photo' ? 'active' : ''}`,
        onclick: () => { this.cache.submissionType = 'photo'; this.render(); },
      }, '上传手写照片（1–3 张 · 推荐）'),
      el('button', {
        type: 'button',
        class: `pill-btn ${mode === 'text' ? 'active' : ''}`,
        onclick: () => { this.cache.submissionType = 'text'; this.render(); },
      }, '直接键盘输入'),
    );

    const visionAvailable = this.cache.meta ? (this.cache.meta.vision_available !== false) : true;
    const llmAvailable = this.cache.meta ? Boolean(this.cache.meta.llm_available) : true;

    let inputSection;
    if (mode === 'photo') {
      const visionNotice = !visionAvailable && llmAvailable
        ? el('div', { class: 'toast-unlock', role: 'status', style: 'margin-bottom:12px' },
          el('span', { html: icon('alert', 18) }),
          el('span', {}, '手写照片识别需要配置 Gemini API Key；当前仅配置了 DeepSeek，可去设置页补充 Gemini Key 或切换到「直接键盘输入」。'),
          el('a', { class: 'btn btn-sm', href: '#/settings' }, '去配置 Gemini'),
        )
        : null;
      const fileInput = el('input', {
        type: 'file',
        accept: 'image/*',
        multiple: true,
        style: 'display:none',
        onchange: (e) => {
          this.addImageFiles(e.target.files);
          e.target.value = '';
        },
      });
      const dropzone = el('div', {
        class: 'dictee-dropzone',
        tabindex: '0',
        role: 'button',
        'aria-label': '点击选图、拖拽照片或按 Ctrl+V 粘贴手写听写照片',
        onclick: () => fileInput.click(),
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
          }
        },
      },
      el('div', { class: 'row', style: 'gap:8px;justify-content:center;align-items:center' },
        el('span', { html: icon('upload', 20) }),
        el('strong', {}, '点击选图 / 拖拽图片到此处 / 直接按 Ctrl+V 粘贴剪贴板图片'),
      ),
      el('p', { class: 'tiny muted', style: 'margin-top:6px' },
        `最多 3 张手写照片（已选 ${(this.cache.images || []).length}/3）；电脑支持微信/QQ 复制图片后 Ctrl+V 直接粘贴，同 Wi-Fi 手机浏览器也可直接拍照上传。`),
      fileInput);

      dropzone.addEventListener('dragenter', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
      dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        if (e.dataTransfer?.files?.length) this.addImageFiles(e.dataTransfer.files);
      });

      const thumbs = (this.cache.images || []).length
        ? el('div', { class: 'dictee-thumb-grid', style: 'margin-top:12px' },
          ...(this.cache.images || []).map((img, idx) => el('div', { class: 'dictee-thumb' },
            el('img', { src: img.dataUrl, alt: `手写答案第 ${idx + 1} 张` }),
            el('div', { class: 'dictee-thumb-foot' },
              el('span', { class: 'tiny muted' }, `#${idx + 1}`),
              el('button', {
                type: 'button',
                class: 'btn btn-quiet btn-sm',
                onclick: (ev) => {
                  ev.stopPropagation();
                  this.cache.images = this.cache.images.filter((it) => it.id !== img.id);
                  this.render();
                },
              }, '移除'),
            ),
          )))
        : null;

      inputSection = el('div', { style: 'margin-top:14px' }, visionNotice, dropzone, thumbs);
    } else {
      const textarea = el('textarea', {
        class: 'answer-input',
        rows: '5',
        placeholder: '请完整输入听到的法语短文（含重音符号与标点）…',
        value: this.cache.typedText || '',
        ...FRENCH_ATTRS,
        oninput: (e) => { this.cache.typedText = e.target.value; },
      });
      const kbd = attachSoftKeyboard(textarea, { label: '法语重音键盘' });
      inputSection = el('div', { style: 'margin-top:14px' },
        textarea,
        el('div', { class: 'input-tools', style: 'margin-top:8px' }, kbd.toggle, kbd.shortcutToggle),
        kbd.shortcutHint,
        kbd.panel,
      );
    }

    const submitCard = el('section', { class: 'card' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'eyebrow' }, '上传你的听写答案'),
          el('h3', { style: 'font-size:18px;margin-top:2px' }, '提交后将由 AI 忠实转写并百分制批改（照片需 Gemini，打字兼容 Gemini / DeepSeek）'),
        ),
        modeSwitch,
      ),
      inputSection,
      el('div', { class: 'row', style: 'margin-top:16px;justify-content:flex-end' },
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          disabled: this.busy,
          onclick: (e) => this.submitAnswer(e.currentTarget),
        }, '提交并由 AI 批改 →'),
      ),
    );

    return [playerCard, submitCard];
  }

  renderGradeResult(session) {
    const grade = session.grade || {};
    const score = Number(session.score ?? grade.score ?? 0);
    const scoreCls = score >= 90 ? 'ok' : (score >= 70 ? 'partial' : 'bad');
    const breakdown = grade.breakdown || {};
    const sentences = Array.isArray(grade.sentences) ? grade.sentences : [];
    const glossary = Array.isArray(session.out_of_scope) ? session.out_of_scope : [];

    return el('div', { class: 'stack' },
      el('section', { class: 'card dictee-score-hero' },
        el('div', { class: 'row-between', style: 'gap:14px;flex-wrap:wrap;align-items:center' },
          el('div', {},
            el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
              el('span', { class: 'eyebrow' }, '听写批改成绩单'),
              grade.mock ? el('span', { class: 'badge badge-l2' }, '模拟批改') : null,
              session.submission_type === 'photo' ? el('span', { class: 'badge' }, '手写照片 OCR') : el('span', { class: 'badge' }, '键盘输入'),
            ),
            el('p', { style: 'margin-top:8px;line-height:1.6' }, grade.overall_feedback_zh || '已完成批改。'),
          ),
          el('div', { class: `dictee-score-circle ${scoreCls}` },
            el('strong', {}, String(score)),
            el('span', {}, '/ 100'),
          ),
        ),
        el('div', { class: 'dictee-breakdown-grid', style: 'margin-top:14px' },
          ...BREAKDOWN_LABELS.map(([key, label]) => {
            const item = breakdown[key] || { count: 0, deduction: 0 };
            return el('div', { class: `dictee-breakdown-item ${item.count > 0 ? 'has-err' : ''}` },
              el('div', { class: 'tiny muted' }, label),
              el('strong', {}, item.count > 0 ? `${item.count} 处（-${item.deduction} 分）` : '0 处 ✓'),
            );
          }),
        ),
      ),

      el('section', { class: 'card' },
        el('div', { class: 'eyebrow' }, '原文对照与中文翻译'),
        el('div', { class: 'words-hero-grid', style: 'margin-top:10px' },
          el('div', { class: 'paper-inset-box' },
            el('div', { class: 'tiny muted', style: 'margin-bottom:6px;font-weight:700' }, '标准法语原文'),
            el('div', { lang: 'fr', style: 'font-family:var(--fr);font-size:16.5px;line-height:1.75' }, session.passage_fr || ''),
          ),
          el('div', { class: 'paper-inset-box' },
            el('div', { class: 'tiny muted', style: 'margin-bottom:6px;font-weight:700' }, 'Gemini 4 忠实识别结果（你的作答）'),
            el('div', { lang: 'fr', style: 'font-family:var(--fr);font-size:16.5px;line-height:1.75' }, session.recognized_text || grade.recognized_text || '（无内容）'),
          ),
        ),
        session.passage_zh ? el('div', { class: 'small muted', style: 'margin-top:12px;line-height:1.65' }, `参考译文：${session.passage_zh}`) : null,
      ),

      sentences.length ? el('section', { class: 'card' },
        el('div', { class: 'eyebrow' }, `逐句对照批改（${sentences.length} 句）`),
        el('div', { class: 'dictee-sentence-list', style: 'margin-top:10px' },
          ...sentences.map((s) => el('div', { class: `dictee-sentence-row ${s.perfect ? 'ok' : 'err'}` },
            el('div', { class: 'row-between', style: 'gap:8px;align-items:center' },
              el('strong', { class: 'small' }, `第 ${s.index} 句`),
              el('span', { class: `badge ${s.perfect ? 'badge-ok' : 'badge-l3'}` }, s.perfect ? '完全正确 ✓' : `${(s.issues || []).length || 1} 处待修正`),
            ),
            el('div', { class: 'small', lang: 'fr', style: 'margin-top:6px' }, `标准：${s.expected}`),
            el('div', { class: 'small muted', lang: 'fr', style: 'margin-top:4px' }, `你的：${s.actual || '（空）'}`),
            ...(s.issues || []).map((iss) => el('div', { class: 'tiny', style: 'margin-top:4px;color:var(--bad)' },
              `• [${iss.category}] ${iss.expected ? `应为「${iss.expected}」` : ''}${iss.actual ? `（写成了「${iss.actual}」）` : ''}：${iss.note_zh}`)),
          )),
        ),
      ) : null,

      glossary.length ? el('section', { class: 'card card-tight' },
        el('div', { class: 'eyebrow' }, `本篇超纲词速记（共 ${glossary.length} 个，已控制在 ≤ 4 词上限）`),
        el('div', { class: 'dictee-glossary-list', style: 'margin-top:8px' },
          ...glossary.map((g) => el('span', { class: 'badge' },
            g.zh ? `${g.word}：${g.zh}` : g.word)),
        ),
      ) : null,
    );
  }

  renderHistoryCard(meta) {
    const list = meta?.extra_sessions || meta?.sessions || [];
    return el('section', { class: 'card fluide-table-card' },
      el('div', { class: 'fluide-table-head' },
        el('div', {},
          el('div', { class: 'eyebrow', style: 'margin-bottom:2px' }, `课外历史听写记录（最近 ${list.length} 篇）`),
          el('span', { class: 'tiny muted' }, '保留所有已生成的 AI 课外听写；点击任意行回看成绩对照或继续作答'),
        ),
      ),
      !list.length
        ? el('div', { style: 'padding:18px 20px' },
          el('p', { class: 'muted small' }, '还没有课外听写记录，点击上方「生成新听写」开始第一篇吧！'))
        : el('div', { class: 'table-wrap' },
          el('table', { class: 'fluide-table' },
            el('thead', {}, el('tr', {},
              el('th', {}, '听写标题'),
              el('th', {}, '主题'),
              el('th', {}, '句数'),
              el('th', {}, '得分 / 状态'),
              el('th', {}, '创建时间'),
            )),
            el('tbody', {},
              ...list.map((item) => {
                const active = this.cache.activeSession?.id === item.id;
                return el('tr', {
                  class: 'is-clickable',
                  style: active ? 'background:var(--accent-soft)' : '',
                  onclick: () => this.openHistorySession(item.id),
                },
                el('td', {}, el('strong', { style: 'font-family:var(--fr)' }, item.title || '法语听写')),
                el('td', {}, el('span', { class: 'badge' }, item.topic_label || item.topic)),
                el('td', { class: 'mono' }, `${item.sentence_count} 句`),
                el('td', {}, item.status === 'graded'
                  ? el('span', { class: 'badge badge-ok mono' }, `${item.score} 分`)
                  : el('span', { class: 'badge badge-l2' }, '待作答')),
                el('td', { class: 'tiny muted mono' }, formatDateTime(item.created_at)));
              }),
            ),
          ),
        ),
    );
  }

  render() {
    if (!this.container) return;
    const meta = this.cache.meta;
    const active = this.cache.activeSession;

    if (active) {
      const isInCourse = active.category === 'in_course';
      const sessionBar = el('div', { class: 'session-bar' },
        el('div', { class: 'session-bar-left' },
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            onclick: () => {
              this.revokeAudioBlob();
              this.cache.tab = isInCourse ? 'in_course' : 'extra';
              this.cache.activeSession = null;
              this.render();
            },
          }, isInCourse ? '← 返回课内听写' : '← 返回课外听写'),
          el('span', { class: 'session-bar-title' }, active.title || '法语听写练习'),
        ),
        el('div', { class: 'session-bar-right' },
          el('span', { class: 'badge badge-l1' }, active.topic_label || active.topic),
          active.status === 'graded'
            ? el('span', { class: 'badge badge-ok mono' }, `✓ ${active.score} 分`)
            : el('span', { class: 'badge badge-l3' }, '盲听作答中'),
          active.status === 'graded'
            ? el('button', {
              type: 'button',
              class: 'btn btn-quiet btn-sm',
              disabled: this.busy,
              onclick: (e) => this.resetActiveSession(e.currentTarget),
            }, '重新盲听作答')
            : null,
        ),
      );
      const nodes = [
        sessionBar,
        ...this.renderActiveSessionCard(active),
      ].filter(Boolean);
      this.container.replaceChildren(el('div', { class: 'page stack' }, ...nodes));
      return;
    }

    const nodes = [
      this.backBar(),
      pageHead({
        eyebrow: '活动 · 文章听写',
        title: '文章听写（Dictée）',
        sub: '课内真人听写 + 课外 AI 听写 → 统一手写拍照 / 打字 AI 百分制批改',
      }),
      this.renderTabBar(meta),
      el('div', { class: 'stack', id: 'dictee-overview-body' }, ...this.renderOverviewTabNodes(meta)),
    ].filter(Boolean);

    this.container.replaceChildren(el('div', { class: 'page stack' }, ...nodes));
  }
}
