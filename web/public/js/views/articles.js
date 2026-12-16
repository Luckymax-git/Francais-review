/**
 * 文章分析（精读）视图：
 * - 列表与课次导航条（支持第 1–11 课空位提示，已预置第 11 课《Fille au pair / Journal de Xiaomei》）
 * - 双渠道导入（粘贴法语文本 / 上传或 Ctrl+V 粘贴课文截图走 Gemini 4 OCR 校对）
 * - 左文右讲精读工作台（高亮生词、按需单句点播朗读、生词/语法难点/生句解析、星标重点句、一键收录第 98 课）
 * - 三关递进闯关（① 生词/搭配全拼速测 → ② 原句语境挖空 → ③ 重点生句 AI 语义判分，错题回队循环）
 */
import { api, get, post } from '../api.js';
import {
  el, icon, pageHead, toast, setBusy, confirmDialog, skeletonPage,
} from '../ui.js';
import { attachSoftKeyboard } from '../keyboard.js';
import { renderDiffView } from '../diff.js';
import {
  playBilingualAudio, stopActiveAudio, getVoice, getSavedRate,
} from '../audio.js';

const FRENCH_ATTRS = {
  lang: 'fr',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  autocomplete: 'off',
};

const STAGE_META = {
  1: { title: '第 1 关 · 生词与搭配速测', short: '① 生词速测' },
  2: { title: '第 2 关 · 原句语境挖空', short: '② 原句挖空' },
  3: { title: '第 3 关 · 重点生句中译法', short: '③ 重点生句' },
};

function formatDuration(ms) {
  const secs = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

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

/**
 * 在句子 DOM 中柔和标注命中的超纲生词片段（纯文本拼接，无 HTML 注入风险）。
 */
function renderHighlightedSentence(sentenceFr, vocabList = []) {
  const text = String(sentenceFr || '');
  const surfaces = vocabList
    .filter((v) => v?.surface && v.is_unknown !== false)
    .map((v) => String(v.surface).trim())
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length);

  if (!surfaces.length) return [document.createTextNode(text)];

  const ranges = [];
  const lower = text.toLowerCase();
  for (const s of surfaces) {
    const needle = s.toLowerCase();
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      const end = idx + needle.length;
      const overlaps = ranges.some((r) => !(end <= r.start || idx >= r.end));
      if (!overlaps) ranges.push({ start: idx, end });
      idx = lower.indexOf(needle, end);
    }
  }
  if (!ranges.length) return [document.createTextNode(text)];

  ranges.sort((a, b) => a.start - b.start);
  const nodes = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) nodes.push(document.createTextNode(text.slice(cursor, r.start)));
    nodes.push(el('mark', { class: 'article-unk-mark' }, text.slice(r.start, r.end)));
    cursor = r.end;
  }
  if (cursor < text.length) nodes.push(document.createTextNode(text.slice(cursor)));
  return nodes;
}

export class ArticlesView {
  constructor(ctx, { onBack = null } = {}) {
    this.ctx = ctx;
    this.onBack = onBack;
    this.cache = ctx.cache.articles ||= {
      phase: 'list', // list | import | reader | quiz | summary
      listData: null,
      activeArticle: null,
      selectedIndex: 1,
      importDraft: {
        mode: 'text', // text | ocr
        lessonNo: 1,
        title: '',
        rawText: '',
        sourceType: 'text',
        images: [],
        warnings: [],
      },
      quiz: null, // { sessionId, articleId, stage, sequence, totalItems, remainingItems, question, feedback, summary }
      showHint: false,
    };
    this.container = null;
    this.busy = false;
    this.mounted = false;
    this.keyHandler = null;
    this.pasteHandler = null;
  }

  async mount(container) {
    this.container = container;
    this.mounted = true;
    this.keyHandler = (e) => this.onKeydown(e);
    this.pasteHandler = (e) => this.onPaste(e);
    document.addEventListener('keydown', this.keyHandler);
    document.addEventListener('paste', this.pasteHandler);

    if (this.cache.phase === 'quiz' && this.cache.quiz?.question) {
      this.renderQuiz();
      return;
    }
    if (this.cache.phase === 'summary' && this.cache.quiz?.summary) {
      this.renderQuizSummary();
      return;
    }
    if (this.cache.phase === 'reader' && this.cache.activeArticle) {
      this.renderReader();
      return;
    }
    if (this.cache.phase === 'import') {
      this.renderImport();
      return;
    }
    await this.loadList();
  }

  unmount() {
    this.mounted = false;
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    if (this.pasteHandler) document.removeEventListener('paste', this.pasteHandler);
    stopActiveAudio();
  }

  onKeydown(event) {
    if (!this.mounted) return;
    const tag = event.target?.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA';

    if (this.cache.phase === 'reader' && !inField && this.cache.activeArticle) {
      const sentences = this.cache.activeArticle.analysis?.sentences || [];
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        event.preventDefault();
        const nextIdx = Math.min(sentences.length, (this.cache.selectedIndex || 1) + 1);
        this.cache.selectedIndex = nextIdx;
        this.renderReader();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const prevIdx = Math.max(1, (this.cache.selectedIndex || 1) - 1);
        this.cache.selectedIndex = prevIdx;
        this.renderReader();
      }
      return;
    }

    if (this.cache.phase === 'quiz' && event.key === 'Enter' && this.cache.quiz?.feedback) {
      if (inField && tag === 'TEXTAREA') return;
      event.preventDefault();
      this.advanceQuizNext();
    }
  }

  async onPaste(event) {
    if (!this.mounted || this.cache.phase !== 'import' || this.cache.importDraft.mode !== 'ocr') return;
    const items = event.clipboardData?.items || [];
    const files = [];
    for (const it of items) {
      if (it.kind === 'file' && String(it.type || '').startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    await this.addOcrFiles(files);
  }

  backBar(label = '← 返回活动目录', onClick = null) {
    return el('div', { class: 'activity-back-row' },
      el('button', {
        class: 'btn btn-quiet btn-sm',
        type: 'button',
        onclick: onClick || (() => {
          stopActiveAudio();
          if (this.onBack) this.onBack();
        }),
      }, label),
    );
  }

  /* ------------------------------ 数据加载与动作 ------------------------------ */

  async loadList() {
    if (this.container) this.container.replaceChildren(skeletonPage());
    try {
      const { data } = await get('/api/articles');
      this.cache.listData = data;
      this.cache.phase = 'list';
      if (this.mounted) this.renderList();
    } catch (error) {
      toast(error?.message || '加载文章列表失败', { type: 'err' });
    }
  }

  async openArticle(articleId) {
    if (this.busy) return;
    this.busy = true;
    stopActiveAudio();
    try {
      const { data } = await get(`/api/articles/${encodeURIComponent(articleId)}`);
      this.cache.activeArticle = data;
      this.cache.selectedIndex = 1;
      this.cache.phase = 'reader';
      if (this.mounted) this.renderReader();
    } catch (error) {
      toast(error?.message || '加载文章详情失败', { type: 'err' });
    } finally {
      this.busy = false;
    }
  }

  async addOcrFiles(fileList) {
    const existing = this.cache.importDraft.images || [];
    const room = Math.max(0, 4 - existing.length);
    if (!room) {
      toast('最多上传 4 张截图', { type: 'warn' });
      return;
    }
    const picked = [...fileList].slice(0, room);
    for (const f of picked) {
      try {
        const dataUrl = await compressImageFile(f);
        this.cache.importDraft.images.push(dataUrl);
      } catch (err) {
        toast(err?.message || '图片处理失败', { type: 'err' });
      }
    }
    if (this.mounted && this.cache.phase === 'import') this.renderImport();
  }

  async runOcrExtract(triggerBtn = null) {
    const draft = this.cache.importDraft;
    if (this.busy || !draft.images.length) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post('/api/articles/ocr', { images: draft.images });
      draft.rawText = data.raw_text || '';
      if (!draft.title && data.title) draft.title = data.title;
      draft.sourceType = 'photo';
      draft.warnings = Array.isArray(data.warnings_zh) ? data.warnings_zh : [];
      toast('截图识别完成，请核对下方法语正文后点击“开始逐句分析”', { type: 'ok' });
      if (this.mounted) this.renderImport();
    } catch (error) {
      toast(error?.message || 'OCR 识别失败，请检查 Gemini Key 配置或网络', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async submitCreateArticle(triggerBtn = null) {
    const draft = this.cache.importDraft;
    if (this.busy) return;
    const text = String(draft.rawText || '').trim();
    if (text.length < 6) {
      toast('请先粘贴或 OCR 提取法语正文', { type: 'warn' });
      return;
    }
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post('/api/articles', {
        title: draft.title,
        lesson_no: draft.lessonNo,
        raw_text: text,
        source_type: draft.sourceType || (draft.mode === 'ocr' ? 'photo' : 'text'),
      });
      this.cache.activeArticle = data;
      this.cache.selectedIndex = 1;
      this.cache.phase = 'reader';
      draft.title = '';
      draft.rawText = '';
      draft.images = [];
      draft.warnings = [];
      toast(`《${data.title}》逐句精读已生成 ✓`, { type: 'ok' });
      if (this.mounted) this.renderReader();
    } catch (error) {
      toast(error?.message || 'AI 逐句分析失败，请检查模型配置或缩短单次文本', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async togglePinSentence(sentenceIndex) {
    const art = this.cache.activeArticle;
    if (!art || this.busy) return;
    const pinned = new Set(art.pinned_sentences || []);
    if (pinned.has(sentenceIndex)) pinned.delete(sentenceIndex);
    else pinned.add(sentenceIndex);
    try {
      const { data } = await api(`/api/articles/${encodeURIComponent(art.id)}`, {
        method: 'PATCH',
        body: { pinned_sentences: [...pinned] },
      });
      this.cache.activeArticle = data;
      if (this.mounted) this.renderReader();
    } catch (error) {
      toast(error?.message || '保存重点句标记失败', { type: 'err' });
    }
  }

  async collectVocab(vocabIds = [], triggerBtn = null) {
    const art = this.cache.activeArticle;
    if (!art || this.busy) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post(`/api/articles/${encodeURIComponent(art.id)}/collect-vocab`, {
        vocab_ids: vocabIds,
      });
      const collectedSet = new Set(data.collected_word_ids || []);
      for (const v of art.analysis?.vocab_list || []) {
        if (collectedSet.has(v.custom_word_id)) v.collected = true;
      }
      toast(`已收录 ${data.added_count} 个生词到第 98 课「课文生词」速背库`, { type: 'ok' });
      if (this.mounted) this.renderReader();
    } catch (error) {
      toast(error?.message || '收录生词失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async handleDeleteArticle(article) {
    const ok = await confirmDialog({
      title: `删除文章「${article.title}」？`,
      body: '将移除本篇文章的逐句分析与闯关记录；已收录进第 98 课的生词不会受影响。',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/articles/${encodeURIComponent(article.id)}`, { method: 'DELETE' });
      toast('已删除文章', { type: 'ok' });
      await this.loadList();
    } catch (error) {
      toast(error?.message || '删除失败', { type: 'err' });
    }
  }

  async startQuiz(stage = 1, { sequence = false, triggerBtn = null } = {}) {
    const art = this.cache.activeArticle;
    if (!art || this.busy) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    stopActiveAudio();
    try {
      const { data } = await post(`/api/articles/${encodeURIComponent(art.id)}/quiz/start`, {
        stage,
        sequence,
      });
      this.cache.quiz = {
        sessionId: data.session_id,
        articleId: data.article_id,
        articleTitle: data.article_title,
        stage: data.stage,
        sequence: data.sequence,
        totalItems: data.total_items,
        remainingItems: data.remaining_items,
        question: data.question,
        feedback: null,
        summary: null,
      };
      this.cache.showHint = false;
      this.cache.phase = 'quiz';
      if (this.mounted) this.renderQuiz();
    } catch (error) {
      toast(error?.message || '启动闯关失败（本关可能暂无对应题库）', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  async submitQuizAnswer(answerRaw, triggerBtn = null) {
    const quiz = this.cache.quiz;
    if (this.busy || !quiz?.sessionId || !quiz?.question || quiz.feedback) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post(`/api/articles/quiz/${encodeURIComponent(quiz.sessionId)}/answer`, {
        question_id: quiz.question.question_id,
        answer: answerRaw,
      });
      quiz.feedback = data;
      quiz.remainingItems = data.remaining_items;
      if (data.done && data.summary) {
        quiz.summary = data.summary;
        const fresh = await get(`/api/articles/${encodeURIComponent(quiz.articleId)}`).catch(() => null);
        if (fresh?.data) this.cache.activeArticle = fresh.data;
      }
      if (this.mounted) this.renderQuiz();
    } catch (error) {
      toast(error?.message || '提交判分失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  advanceQuizNext() {
    const quiz = this.cache.quiz;
    if (!quiz) return;
    stopActiveAudio();
    if (quiz.feedback?.done && quiz.summary) {
      quiz.phase = 'summary';
      this.cache.phase = 'summary';
      this.renderQuizSummary();
      return;
    }
    if (quiz.feedback?.next_question) {
      quiz.question = quiz.feedback.next_question;
      quiz.feedback = null;
      this.cache.showHint = false;
      this.renderQuiz();
    }
  }

  /* ------------------------------ 1. 文章列表与课次槽位 ------------------------------ */

  renderList() {
    const data = this.cache.listData;
    if (!data) return;
    const articles = data.articles || [];
    const slots = data.lesson_slots || [];

    const slotStrip = el('div', { class: 'card card-tight' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'eyebrow' }, '课次总览（点击空课次直接导入，已有课次直达精读）'),
          el('div', { class: 'muted tiny', style: 'margin-top:4px' },
            `第 1–10 课留待上传 · 已预置第 11 课示范精读${data.llm_available ? '' : '（当前未配置 AI Key，仍可精读/刷第 11 课）'}`),
        ),
        el('button', {
          class: 'btn btn-primary',
          type: 'button',
          onclick: () => {
            const firstEmpty = slots.find((s) => !s.occupied)?.lesson_no ?? null;
            this.cache.importDraft.lessonNo = firstEmpty;
            this.cache.importDraft.mode = 'text';
            this.cache.phase = 'import';
            this.renderImport();
          },
        }, el('span', { html: icon('sparkle', 16) }), '导入新课文 / 文章'),
      ),
      el('div', { class: 'article-slot-strip', style: 'margin-top:12px' },
        ...slots.map((slot) => el('button', {
          type: 'button',
          class: `article-slot-btn ${slot.occupied ? 'occupied' : ''}`,
          title: slot.occupied ? slot.title : `上传第 ${slot.lesson_no} 课`,
          onclick: () => {
            if (slot.occupied && slot.article_id) {
              this.openArticle(slot.article_id);
            } else {
              this.cache.importDraft.lessonNo = slot.lesson_no;
              this.cache.importDraft.title = '';
              this.cache.phase = 'import';
              this.renderImport();
            }
          },
        },
        el('span', { class: 'article-slot-no' }, `第 ${slot.lesson_no} 课`),
        el('span', { class: 'article-slot-state' }, slot.occupied ? '已就绪 ✓' : '待上传 +'),
        )),
      ),
    );

    const cards = articles.length
      ? el('div', { class: 'article-list-grid' },
        ...articles.map((a) => {
          const st = a.stage_status || {};
          return el('article', { class: 'card article-item-card' },
            el('div', { class: 'row-between', style: 'gap:10px;align-items:flex-start' },
              el('div', {},
                el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
                  el('span', { class: `badge ${a.lesson_no ? 'badge-l1' : 'badge-l2'}` },
                    a.lesson_no ? `第 ${a.lesson_no} 课` : '自由文章'),
                  a.source_type === 'seed' ? el('span', { class: 'badge badge-ok' }, '预置精读') : null,
                  a.source_type === 'photo' ? el('span', { class: 'badge' }, '截图 OCR') : null,
                ),
                el('h2', { style: 'font-size:19px;margin:8px 0 4px' }, a.title),
              ),
              el('button', {
                class: 'btn btn-quiet btn-sm',
                type: 'button',
                title: '删除这篇文章',
                onclick: () => this.handleDeleteArticle(a),
              }, el('span', { html: icon('trash', 15) })),
            ),
            a.summary_zh ? el('p', { class: 'muted tiny', style: 'line-height:1.6;margin:4px 0 10px' }, a.summary_zh) : null,
            el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
              el('span', { class: 'badge' }, `${a.sentence_count} 句`),
              el('span', { class: 'badge' }, `${a.vocab_count} 词/搭配`),
              el('span', { class: 'badge' }, `${a.cloze_count} 挖空`),
              el('span', { class: 'badge' }, `${a.key_sentence_count} 生句`),
            ),
            el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center;margin-top:14px' },
              el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
                el('span', { class: `badge ${st.stage1_cleared ? 'badge-ok' : ''}` }, `① ${st.stage1_cleared ? '已过关 ✓' : '待闯关'}`),
                el('span', { class: `badge ${st.stage2_cleared ? 'badge-ok' : ''}` }, `② ${st.stage2_cleared ? '已过关 ✓' : '待闯关'}`),
                el('span', { class: `badge ${st.stage3_cleared ? 'badge-ok' : ''}` }, `③ ${st.stage3_cleared ? '已过关 ✓' : '待闯关'}`),
              ),
              el('button', {
                class: 'btn btn-primary',
                type: 'button',
                onclick: () => this.openArticle(a.id),
              }, '进入精读与闯关 →'),
            ),
          );
        }))
      : el('div', { class: 'card' }, el('p', { class: 'muted' }, '暂无文章，点击上方「导入新课文 / 文章」添加。'));

    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar(),
      pageHead({
        eyebrow: '活动 · 文章分析',
        title: '文章精读与三关闯关',
        sub: '逐句剖析生词/语法难点/重点生句 → 生词全拼速测 · 原句挖空 · 重点句中译法',
      }),
      slotStrip,
      cards,
    ));
  }

  /* ------------------------------ 2. 文本 / 截图导入页 ------------------------------ */

  renderImport() {
    const draft = this.cache.importDraft;
    const lessonChoices = [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const fileInput = el('input', {
      type: 'file',
      accept: 'image/*',
      multiple: true,
      style: 'display:none',
      onchange: (e) => {
        if (e.target.files?.length) this.addOcrFiles(e.target.files);
        e.target.value = '';
      },
    });

    const ocrPanel = draft.mode === 'ocr'
      ? el('div', { class: 'card card-tight article-ocr-box' },
        el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
          el('div', {},
            el('div', { class: 'eyebrow' }, 'Gemini 4 Vision 截图识别'),
            el('p', { class: 'muted tiny', style: 'margin-top:4px' }, '支持选图、拖拽或直接 Ctrl+V 粘贴最多 4 张课文截图；识别后可在下方文本框人工校对。'),
          ),
          el('div', { class: 'row', style: 'gap:8px' },
            fileInput,
            el('button', {
              class: 'btn btn-quiet',
              type: 'button',
              onclick: () => fileInput.click(),
            }, el('span', { html: icon('upload', 15) }), '选择截图'),
            el('button', {
              class: 'btn btn-primary',
              type: 'button',
              disabled: !draft.images.length,
              onclick: (e) => this.runOcrExtract(e.currentTarget),
            }, '识别图片中的法语文本'),
          ),
        ),
        draft.images.length
          ? el('div', { class: 'article-thumb-grid', style: 'margin-top:12px' },
            ...draft.images.map((src, idx) => el('div', { class: 'article-thumb-item' },
              el('img', { src, alt: `截图 ${idx + 1}` }),
              el('button', {
                type: 'button',
                class: 'btn btn-quiet btn-sm',
                onclick: () => {
                  draft.images.splice(idx, 1);
                  this.renderImport();
                },
              }, '移除'),
            )))
          : el('div', {
            class: 'article-dropzone',
            ondragover: (e) => e.preventDefault(),
            ondrop: (e) => {
              e.preventDefault();
              if (e.dataTransfer?.files?.length) this.addOcrFiles(e.dataTransfer.files);
            },
          }, '将课文截图拖到此处，或直接按 Ctrl+V 粘贴截图'),
        draft.warnings?.length
          ? el('div', { class: 'alert-box err', style: 'margin-top:10px' },
            el('strong', {}, 'OCR 核对提醒：'),
            el('span', {}, draft.warnings.join('；')),
          )
          : null,
      )
      : null;

    const titleInput = el('input', {
      type: 'text',
      class: 'text-input',
      placeholder: '文章标题（可留空自动生成）',
      value: draft.title,
      oninput: (e) => { draft.title = e.target.value; },
    });

    const textArea = el('textarea', {
      class: 'text-input article-raw-textarea',
      rows: 11,
      placeholder: '在此粘贴法语课文正文（或先用上方 OCR 提取后校对）。建议每句或每段换行，小节标题可单独占一行…',
      value: draft.rawText,
      ...FRENCH_ATTRS,
      oninput: (e) => { draft.rawText = e.target.value; },
    });

    const formCard = el('div', { class: 'card' },
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-bottom:14px' },
        el('button', {
          type: 'button',
          class: `pill-btn ${draft.mode === 'text' ? 'active' : ''}`,
          onclick: () => { draft.mode = 'text'; this.renderImport(); },
        }, '粘贴法语文本'),
        el('button', {
          type: 'button',
          class: `pill-btn ${draft.mode === 'ocr' ? 'active' : ''}`,
          onclick: () => { draft.mode = 'ocr'; this.renderImport(); },
        }, '截图 OCR 导入 (Gemini 4)'),
      ),
      ocrPanel,
      el('div', { class: 'tiny muted', style: 'margin:12px 0 6px' }, '归属课次（点击切换）：'),
      el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择归属课次' },
        ...lessonChoices.map((n) => el('button', {
          type: 'button',
          class: `pill-btn ${draft.lessonNo === n ? 'active' : ''}`,
          onclick: () => { draft.lessonNo = n; this.renderImport(); },
        }, n === null ? '自由文章' : `第 ${n} 课`)),
      ),
      el('div', { style: 'margin-top:14px' },
        el('label', { class: 'tiny muted', style: 'display:block;margin-bottom:6px' }, '标题'),
        titleInput,
      ),
      el('div', { style: 'margin-top:14px' },
        el('label', { class: 'tiny muted', style: 'display:block;margin-bottom:6px' }, '法语原文（分片调用 AI 逐句解析并自动对照你当前的词库标注超纲生词）'),
        textArea,
      ),
      el('div', { class: 'row-between', style: 'margin-top:16px;gap:12px;flex-wrap:wrap;align-items:center' },
        el('span', { class: 'muted tiny' }, '提示：长文章（30–50 句）将自动分片分析，约需 15–35 秒，请耐心等待。'),
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          onclick: (e) => this.submitCreateArticle(e.currentTarget),
        }, el('span', { html: icon('sparkle', 17) }), '开始逐句分析并入库'),
      ),
    );

    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar('← 返回文章列表', () => this.loadList()),
      pageHead({
        eyebrow: '文章分析 · 导入课文',
        title: draft.lessonNo ? `导入第 ${draft.lessonNo} 课课文` : '导入自由法语文章',
      }),
      formCard,
    ));
  }

  /* ------------------------------ 3. 左文右讲精读工作台 ------------------------------ */

  renderReader() {
    const art = this.cache.activeArticle;
    if (!art) return this.loadList();

    const analysis = art.analysis || {};
    const sentences = analysis.sentences || [];
    const vocabList = analysis.vocab_list || [];
    const pinnedSet = new Set(art.pinned_sentences || []);
    const st = art.stage_status || {};

    let selectedIdx = Number(this.cache.selectedIndex) || 1;
    if (!sentences.some((s) => Number(s.index) === selectedIdx)) {
      selectedIdx = sentences[0]?.index || 1;
      this.cache.selectedIndex = selectedIdx;
    }
    const currentSentence = sentences.find((s) => Number(s.index) === selectedIdx) || sentences[0];

    const unknownCount = vocabList.filter((v) => v.is_unknown !== false).length;
    const uncollectedUnknown = vocabList.filter((v) => v.is_unknown !== false && !v.collected);

    const topBar = el('div', { class: 'card card-tight' },
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            el('span', { class: 'badge badge-l1' }, art.lesson_no ? `第 ${art.lesson_no} 课` : '自由文章'),
            el('strong', { style: 'font-size:18px' }, art.title),
          ),
          analysis.summary_zh
            ? el('p', { class: 'muted tiny', style: 'margin-top:6px;line-height:1.55' }, analysis.summary_zh)
            : null,
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('button', {
            class: 'btn btn-quiet btn-sm',
            type: 'button',
            disabled: !vocabList.length,
            onclick: (e) => this.collectVocab([], e.currentTarget),
          }, uncollectedUnknown.length
            ? `+ 一键收录本篇 ${uncollectedUnknown.length} 个超纲词至第 98 课`
            : `超纲生词已全部收录 (${unknownCount}) ✓`),
        ),
      ),
      el('div', { class: 'article-gauntlet-bar', style: 'margin-top:12px' },
        el('button', {
          class: 'btn btn-primary',
          type: 'button',
          onclick: (e) => this.startQuiz(1, { sequence: true, triggerBtn: e.currentTarget }),
        }, el('span', { html: icon('play', 15) }), '顺序三关闯关'),
        ...[1, 2, 3].map((stageNum) => el('button', {
          type: 'button',
          class: `btn ${st[`stage${stageNum}_cleared`] ? 'btn-ok' : 'btn-quiet'}`,
          onclick: (e) => this.startQuiz(stageNum, { sequence: false, triggerBtn: e.currentTarget }),
        }, `${STAGE_META[stageNum].short}${st[`stage${stageNum}_cleared`] ? ' ✓' : ''}`)),
      ),
    );

    // 左栏：原文分段高亮
    const textChildren = [];
    let lastSection = null;
    for (const s of sentences) {
      if (s.section && s.section !== lastSection) {
        lastSection = s.section;
        textChildren.push(el('div', { class: 'article-section-title' }, s.section));
      }
      const isKey = Boolean(s.is_key_sentence || pinnedSet.has(Number(s.index)));
      const isSelected = Number(s.index) === Number(selectedIdx);
      textChildren.push(el('button', {
        type: 'button',
        class: `article-sent-btn ${isSelected ? 'active' : ''} ${isKey ? 'key' : ''}`,
        onclick: () => {
          this.cache.selectedIndex = Number(s.index);
          this.renderReader();
        },
      },
      el('span', { class: 'article-sent-no' }, String(s.index)),
      el('span', { class: 'article-sent-fr', lang: 'fr' }, ...renderHighlightedSentence(s.fr, s.vocab || [])),
      isKey ? el('span', { class: 'article-key-star', title: '重点生句' }, '★') : null,
      ));
    }
    const leftPane = el('div', { class: 'card article-text-pane' },
      el('div', { class: 'row-between', style: 'margin-bottom:10px' },
        el('div', { class: 'eyebrow' }, `法语原文（共 ${sentences.length} 句 · ↑/↓ 键盘切换）`),
        el('span', { class: 'tiny muted' }, '底纹标出超纲生词 · ★ 重点生句'),
      ),
      el('div', { class: 'article-sent-list' }, ...textChildren),
    );

    // 右栏：当前句逐句精讲
    const isCurrentPinned = pinnedSet.has(Number(currentSentence.index));
    const isCurrentKey = Boolean(currentSentence.is_key_sentence || isCurrentPinned);
    const vocabByLemma = new Map(vocabList.map((v) => [String(v.lemma || v.surface).toLowerCase(), v]));

    const rightPane = el('div', { class: 'card article-inspector-pane' },
      el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:8px;align-items:center' },
          el('span', { class: 'badge badge-l1' }, `第 ${currentSentence.index} / ${sentences.length} 句`),
          currentSentence.section ? el('span', { class: 'tiny muted' }, currentSentence.section) : null,
        ),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            disabled: currentSentence.index <= 1,
            onclick: () => { this.cache.selectedIndex = Math.max(1, currentSentence.index - 1); this.renderReader(); },
          }, '上一句'),
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            disabled: currentSentence.index >= sentences.length,
            onclick: () => { this.cache.selectedIndex = Math.min(sentences.length, currentSentence.index + 1); this.renderReader(); },
          }, '下一句'),
        ),
      ),
      el('div', { class: 'article-focus-fr', lang: 'fr', style: 'margin-top:12px' },
        ...renderHighlightedSentence(currentSentence.fr, currentSentence.vocab || []),
      ),
      el('div', { class: 'article-focus-zh', style: 'margin-top:8px' }, currentSentence.zh),
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:12px' },
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          onclick: () => playBilingualAudio({
            text: currentSentence.fr,
            lang: 'fr',
            voice: getVoice(this.ctx),
            rate: getSavedRate(this.ctx),
            scope: 'sentence',
          }),
        }, el('span', { html: icon('volume', 15) }), '按需朗读本句'),
        el('button', {
          type: 'button',
          class: `btn btn-sm ${isCurrentPinned ? 'btn-ok' : 'btn-quiet'}`,
          onclick: () => this.togglePinSentence(Number(currentSentence.index)),
        }, isCurrentPinned ? '★ 已手动标为重点句（点击取消）' : '☆ 标为第 3 关重点句'),
      ),
      isCurrentKey && currentSentence.key_reason_zh
        ? el('div', { class: 'alert-box ok', style: 'margin-top:12px;padding:10px 12px' },
          el('strong', {}, '重点生句亮点：'),
          el('span', {}, currentSentence.key_reason_zh),
        )
        : null,
      el('div', { class: 'article-block', style: 'margin-top:14px' },
        el('div', { class: 'eyebrow' }, '生词与搭配'),
        (currentSentence.vocab && currentSentence.vocab.length)
          ? el('div', { class: 'article-vocab-items', style: 'margin-top:8px' },
            ...currentSentence.vocab.map((v) => {
              const master = vocabByLemma.get(String(v.lemma || v.surface).toLowerCase());
              const isCollected = Boolean(master?.collected);
              return el('div', { class: 'article-vocab-row' },
                el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
                  el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
                    el('span', { class: `badge ${v.is_unknown !== false ? 'badge-l3' : ''}` }, v.is_unknown !== false ? '超纲' : '搭配'),
                    el('strong', { lang: 'fr' }, master?.answer_display || v.surface),
                    v.pos ? el('span', { class: 'tiny muted' }, v.pos) : null,
                    el('span', {}, `— ${v.meaning_zh}`),
                  ),
                  el('div', { class: 'row', style: 'gap:6px' },
                    el('button', {
                      type: 'button',
                      class: 'btn btn-quiet btn-sm',
                      title: '发音',
                      onclick: () => playBilingualAudio({
                        text: master?.answer_display || v.surface,
                        lang: 'fr',
                        voice: getVoice(this.ctx),
                        rate: getSavedRate(this.ctx),
                        scope: 'word',
                      }),
                    }, el('span', { html: icon('volume', 14) })),
                    master
                      ? el('button', {
                        type: 'button',
                        class: `btn btn-sm ${isCollected ? 'btn-ok' : 'btn-quiet'}`,
                        disabled: isCollected,
                        onclick: (e) => this.collectVocab([master.id], e.currentTarget),
                      }, isCollected ? '已入第98课 ✓' : '+ 收录98课')
                      : null,
                  ),
                ),
                v.note_zh ? el('div', { class: 'tiny muted', style: 'margin-top:4px' }, v.note_zh) : null,
              );
            }))
          : el('p', { class: 'muted tiny', style: 'margin-top:6px' }, '本句词汇均已在你此前已学课次词表中覆盖。'),
      ),
      el('div', { class: 'article-block', style: 'margin-top:14px' },
        el('div', { class: 'eyebrow' }, '语法与表达难点'),
        (currentSentence.grammar_points && currentSentence.grammar_points.length)
          ? el('div', { class: 'article-grammar-items', style: 'margin-top:8px' },
            ...currentSentence.grammar_points.map((g) => el('div', { class: 'article-grammar-card' },
              el('strong', {}, g.title),
              g.span ? el('div', { class: 'tiny', lang: 'fr', style: 'color:var(--accent);margin:3px 0' }, g.span) : null,
              el('p', { class: 'tiny', style: 'line-height:1.6;margin:0' }, g.explanation_zh),
            )))
          : el('p', { class: 'muted tiny', style: 'margin-top:6px' }, '本句为常规基础陈述或交际用语，无额外复杂难点。'),
      ),
    );

    const vocabSummary = el('details', { class: 'card card-tight' },
      el('summary', { class: 'drill-summary-toggle' }, `查看本篇完整生词与搭配汇总（共 ${vocabList.length} 条）`),
      el('div', { class: 'drill-catalog-grid', style: 'margin-top:12px' },
        ...vocabList.map((v) => el('div', { class: `drill-catalog-row ${v.collected ? 'cleared' : ''}` },
          el('div', {},
            el('span', { class: 'drill-fr-word', lang: 'fr' }, v.answer_display || v.surface),
            el('span', { class: 'muted tiny', style: 'margin-left:8px' }, v.meaning_zh),
            v.collected ? el('span', { class: 'badge badge-ok', style: 'margin-left:8px' }, '已入第98课') : null,
          ),
          el('div', { class: 'muted tiny' }, `第 ${(v.sentence_indices || []).join(', ')} 句 · ${v.pos || ''}`),
        ))),
    );

    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar('← 返回文章列表', () => this.loadList()),
      topBar,
      el('div', { class: 'article-reader-grid' }, leftPane, rightPane),
      vocabSummary,
    ));
  }

  /* ------------------------------ 4. 三关闯关界面 ------------------------------ */

  renderQuiz() {
    const quiz = this.cache.quiz;
    const q = quiz?.question;
    if (!quiz || !q) return this.renderReader();

    const fb = quiz.feedback;
    const stageMeta = STAGE_META[quiz.stage] || STAGE_META[1];
    const doneItems = Math.max(0, quiz.totalItems - quiz.remainingItems);
    const pct = quiz.totalItems > 0 ? Math.min(100, Math.round((doneItems / quiz.totalItems) * 100)) : 0;

    const statusBar = el('div', { class: 'card card-tight' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'badge badge-l2' }, stageMeta.title),
          el('span', { class: 'tiny muted' }, quiz.articleTitle),
        ),
        el('div', { class: 'row', style: 'gap:10px;align-items:center' },
          el('strong', { class: 'tiny' }, `待过关 ${quiz.remainingItems} / ${quiz.totalItems}（错题自动循环重刷）`),
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            onclick: () => {
              stopActiveAudio();
              this.cache.phase = 'reader';
              this.renderReader();
            },
          }, '退回精读'),
        ),
      ),
      el('div', { class: 'progress-track', style: 'margin-top:10px' },
        el('div', { class: 'progress-fill drill-fill-ok', style: `width:${pct}%` }),
      ),
    );

    let promptNode;
    let isFrenchAnswer = true;
    let inputEl;

    if (quiz.stage === 1) {
      isFrenchAnswer = q.answer_lang === 'fr';
      promptNode = el('div', {},
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'badge' }, q.rule_hint),
          q.pos ? el('span', { class: 'badge' }, q.pos) : null,
        ),
        el('div', { class: 'article-quiz-prompt', style: 'margin-top:14px' },
          el('span', { class: isFrenchAnswer ? '' : 'drill-word-fr', lang: isFrenchAnswer ? 'zh-CN' : 'fr' }, q.prompt_text),
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            onclick: () => playBilingualAudio({
              text: q.audio_text,
              lang: q.voice_lang,
              voice: q.voice_lang === 'zh' ? 'zh_xiaoxiao' : getVoice(this.ctx),
              rate: getSavedRate(this.ctx),
              scope: 'word',
            }),
          }, el('span', { html: icon('volume', 15) }), ' 朗读'),
        ),
      );
      inputEl = el('input', {
        type: 'text',
        class: 'text-input drill-answer-input',
        disabled: Boolean(fb),
        value: fb ? (fb.user_answer || '') : '',
        placeholder: isFrenchAnswer ? '请默写对应法语词汇或搭配…' : '输入中文意思或无声调全拼（免切输入法）…',
        ...(isFrenchAnswer ? FRENCH_ATTRS : { autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' }),
      });
    } else if (quiz.stage === 2) {
      isFrenchAnswer = true;
      promptNode = el('div', {},
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'badge' }, q.rule_hint),
          el('span', { class: 'badge badge-l1' }, `第 ${q.sentence_index} 句`),
        ),
        el('div', { class: 'article-cloze-sentence', lang: 'fr', style: 'margin-top:14px' }, q.prompt_fr),
        el('div', { class: 'muted', style: 'margin-top:8px' }, `中文语境：${q.sentence_zh}`),
        q.hint_zh ? el('div', { class: 'tiny muted', style: 'margin-top:4px' }, `考点提示：${q.hint_zh}`) : null,
      );
      inputEl = el('input', {
        type: 'text',
        class: 'text-input drill-answer-input',
        disabled: Boolean(fb),
        value: fb ? (fb.user_answer || '') : '',
        placeholder: '填入空缺处（___）的准确法语表达…',
        ...FRENCH_ATTRS,
      });
    } else {
      isFrenchAnswer = true;
      promptNode = el('div', {},
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'badge' }, q.rule_hint),
          el('span', { class: 'badge badge-l1' }, `第 ${q.sentence_index} 句`),
        ),
        el('div', { class: 'article-quiz-prompt', style: 'margin-top:14px' }, q.sentence_zh),
        q.key_reason_zh ? el('div', { class: 'tiny muted', style: 'margin-top:4px' }, `考查要点：${q.key_reason_zh}`) : null,
        q.hints?.length
          ? el('div', { style: 'margin-top:10px' },
            el('button', {
              type: 'button',
              class: 'btn btn-quiet btn-sm',
              onclick: () => { this.cache.showHint = !this.cache.showHint; this.renderQuiz(); },
            }, this.cache.showHint ? '收起生词提示' : '查看生词提示'),
            this.cache.showHint
              ? el('div', { class: 'tiny muted', style: 'margin-top:6px' }, q.hints.join(' · '))
              : null,
          )
          : null,
      );
      inputEl = el('textarea', {
        rows: 3,
        class: 'text-input drill-answer-input',
        disabled: Boolean(fb),
        value: fb ? (fb.user_answer || '') : '',
        placeholder: '写出对应的完整法语句子（支持同义自然表达，AI 语义+语法判分）…',
        ...FRENCH_ATTRS,
      });
    }

    const submitBtn = el('button', {
      type: 'submit',
      class: 'btn btn-primary btn-lg',
      disabled: Boolean(fb),
    }, '提交答案');

    const form = el('form', {
      class: 'drill-answer-form',
      style: 'margin-top:14px',
      onsubmit: (e) => {
        e.preventDefault();
        if (!quiz.feedback) this.submitQuizAnswer(inputEl.value, submitBtn);
      },
    }, inputEl, submitBtn);

    const kbd = (!fb && isFrenchAnswer) ? attachSoftKeyboard(inputEl, { label: '法语重音键盘' }) : null;

    let feedbackNode = null;
    if (fb) {
      const nextBtn = el('button', {
        type: 'button',
        class: 'btn btn-primary btn-lg',
        style: 'margin-top:12px',
        onclick: () => this.advanceQuizNext(),
      }, fb.done ? '🎉 本关全部过关！查看结算 (Enter)' : '下一题 (Enter) →');

      feedbackNode = el('div', { class: `alert-box ${fb.correct ? 'ok' : 'err'}`, style: 'margin-top:16px' },
        el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
          el('strong', { style: 'font-size:17px' }, fb.correct ? '✓ 回答正确，本题已过关' : '✗ 未通过，本题已放回队列稍后重刷'),
          quiz.stage === 3 && Number.isFinite(fb.score)
            ? el('span', { class: `badge ${fb.correct ? 'badge-ok' : 'badge-l3'}` }, `得分 ${fb.score}`)
            : null,
        ),
        fb.message ? el('p', { style: 'margin-top:6px' }, fb.message) : null,
        quiz.stage === 1 && !fb.correct && fb.answer_lang === 'fr'
          ? renderDiffView({ actual: fb.user_answer, expected: fb.expected })
          : null,
        quiz.stage >= 2
          ? el('div', { class: 'article-feedback-ref', style: 'margin-top:10px' },
            el('div', { class: 'row-between', style: 'gap:8px;align-items:center' },
              el('span', { class: 'drill-word-fr', lang: 'fr' }, fb.sentence_fr || fb.reference_fr || fb.expected),
              el('button', {
                type: 'button',
                class: 'btn btn-quiet btn-sm',
                onclick: () => playBilingualAudio({
                  text: fb.sentence_fr || fb.reference_fr || fb.expected,
                  lang: 'fr',
                  voice: getVoice(this.ctx),
                  rate: getSavedRate(this.ctx),
                  scope: 'sentence',
                }),
              }, el('span', { html: icon('volume', 14) }), ' 朗读原句'),
            ),
            fb.issues?.length
              ? el('ul', { class: 'tiny', style: 'margin:8px 0 0 18px' },
                ...fb.issues.map((it) => el('li', {}, `${it.expected || ''} → ${it.actual || ''}：${it.note_zh || ''}`)))
              : null,
            fb.grammar_points?.length
              ? el('div', { class: 'tiny muted', style: 'margin-top:8px' },
                `相关难点：${fb.grammar_points.map((g) => `${g.title}（${g.explanation_zh}）`).join('；')}`)
              : null,
          )
          : null,
        nextBtn,
      );
    }

    const qCard = el('div', { class: 'card drill-question-card' },
      promptNode,
      form,
      !fb && kbd ? el('div', { class: 'drill-kbd-wrap' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, kbd.toggle, kbd.shortcutToggle),
        kbd.shortcutHint,
        kbd.panel,
      ) : null,
      feedbackNode,
    );

    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar('← 返回精读工作台', () => {
        stopActiveAudio();
        this.cache.phase = 'reader';
        this.renderReader();
      }),
      statusBar,
      qCard,
    ));

    if (!fb) {
      setTimeout(() => {
        if (inputEl.isConnected && !inputEl.disabled) inputEl.focus({ preventScroll: true });
      }, 20);
    }
  }

  renderQuizSummary() {
    const summary = this.cache.quiz?.summary;
    if (!summary) return this.renderReader();
    const wrongItems = summary.wrong_items || [];
    const stageMeta = STAGE_META[summary.stage] || STAGE_META[1];

    const card = el('div', { class: 'card' },
      el('div', { class: 'eyebrow' }, `${stageMeta.title} · 已过关`),
      el('h2', { style: 'font-size:24px;margin-top:4px' }, `《${summary.article_title}》${stageMeta.short}全题清零通关！`),
      el('div', { class: 'stat-grid', style: 'margin-top:16px' },
        el('div', { class: 'stat ok' },
          el('div', { class: 'stat-value' }, summary.total_items),
          el('div', { class: 'stat-label' }, '通关题数'),
        ),
        el('div', { class: 'stat accent' },
          el('div', { class: 'stat-value' }, summary.total_attempts),
          el('div', { class: 'stat-label' }, '总作答次数'),
        ),
        el('div', { class: 'stat gold' },
          el('div', { class: 'stat-value' }, wrongItems.length),
          el('div', { class: 'stat-label' }, '曾出错重刷题'),
        ),
        el('div', { class: 'stat' },
          el('div', { class: 'stat-value' }, formatDuration(summary.duration_ms)),
          el('div', { class: 'stat-label' }, '本关用时'),
        ),
      ),
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-top:18px' },
        summary.next_stage
          ? el('button', {
            class: 'btn btn-primary btn-lg',
            type: 'button',
            onclick: (e) => this.startQuiz(summary.next_stage, { sequence: summary.sequence, triggerBtn: e.currentTarget }),
          }, `进入${STAGE_META[summary.next_stage].short} →`)
          : null,
        el('button', {
          class: 'btn btn-quiet btn-lg',
          type: 'button',
          onclick: () => {
            this.cache.phase = 'reader';
            this.renderReader();
          },
        }, '返回课文精读'),
      ),
    );

    const wrongCard = wrongItems.length
      ? el('div', { class: 'card card-tight' },
        el('div', { class: 'eyebrow' }, `本关曾出错清单（已全部刷对清零）`),
        el('div', { class: 'drill-catalog-grid', style: 'margin-top:10px' },
          ...wrongItems.map((w) => el('div', { class: 'drill-catalog-row' },
            el('div', {},
              el('strong', { lang: 'fr' }, w.expected),
              el('span', { class: 'badge badge-l3', style: 'margin-left:8px' }, `错 ${w.wrongs} 次`),
            ),
            el('div', { class: 'muted tiny' }, w.prompt),
          ))))
      : null;

    this.container.replaceChildren(el('div', { class: 'page' },
      this.backBar('← 返回课文精读', () => {
        this.cache.phase = 'reader';
        this.renderReader();
      }),
      card,
      wrongCard,
    ));
  }
}
