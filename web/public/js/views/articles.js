/**
 * 文章分析（精读）视图：
 * - 列表与课次槽位导航（支持第 1–11 课空位提示，已预置第 11 课《Fille au pair / Journal de Xiaomei》）
 * - 双渠道导入（粘贴法语文本 / 上传或 Ctrl+V 粘贴课文截图走 Gemini 4 OCR 校对）
 * - 流式书卷排版 + 双栏独立滚动 + 零闪烁局部 DOM 更新精读工作台
 * - 支持字号缩放（A-/A+）、生词标亮开关、行间双语开关、译文遮罩（blur-to-reveal）、按需点播朗读、重新评估超纲词与一键收录对应课次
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

let importEntrySeq = 0;
function createImportEntry(overrides = {}) {
  importEntrySeq += 1;
  return {
    id: `imp_${importEntrySeq}`,
    title: '',
    rawText: '',
    sourceType: 'text',
    images: [],
    warnings: [],
    ocrOpen: false,
    ...overrides,
  };
}

function normalizeImportDraft(draft) {
  if (draft && Array.isArray(draft.entries) && draft.entries.length) return draft;
  return {
    lessonNo: draft?.lessonNo ?? 1,
    title: draft?.title || '',
    bundleMode: 'combined',
    entries: [createImportEntry({
      title: '',
      rawText: draft?.rawText || '',
      sourceType: draft?.sourceType || 'text',
      images: Array.isArray(draft?.images) ? draft.images : [],
      warnings: Array.isArray(draft?.warnings) ? draft.warnings : [],
      ocrOpen: draft?.mode === 'ocr',
    })],
  };
}

function loadFontScale() {
  try {
    const v = Number(localStorage.getItem(FONT_SCALE_KEY));
    if (Number.isFinite(v) && v >= 0.85 && v <= 1.25) return Math.round(v * 100) / 100;
  } catch { /* ignore */ }
  return 1;
}

function saveFontScale(val) {
  try {
    localStorage.setItem(FONT_SCALE_KEY, String(val));
  } catch { /* ignore */ }
}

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
 * 将同小节句子按对话轮次或自然段落分组，让课文以完整文章/对话形态呈现（非逐句加框）。
 */
function groupSectionSentences(sectionSentences) {
  const hasDialogueMarkers = sectionSentences.some((s) => /^[-–—]\s*/.test(String(s.fr || '').trim()));
  const paragraphs = [];

  if (hasDialogueMarkers) {
    let current = [];
    for (const s of sectionSentences) {
      const startsTurn = /^[-–—]\s*/.test(String(s.fr || '').trim());
      if (startsTurn && current.length) {
        paragraphs.push({ isDialogue: true, sentences: current });
        current = [];
      }
      current.push(s);
    }
    if (current.length) paragraphs.push({ isDialogue: true, sentences: current });
    return paragraphs;
  }

  // 叙事/日记体：每 3 句组成一个舒适阅读自然段
  for (let i = 0; i < sectionSentences.length; i += 3) {
    paragraphs.push({
      isDialogue: false,
      sentences: sectionSentences.slice(i, i + 3),
    });
  }
  return paragraphs;
}

function bindFrenchPunctuation(text) {
  return String(text || '').replace(/\s+([?!:;»])/g, '\u00A0$1');
}

function renderInlineSentenceTokens(sentenceFr, vocabList = [], { onVocabClick = null } = {}) {
  const text = String(sentenceFr || '');
  const vocabEntries = (Array.isArray(vocabList) ? vocabList : [])
    .filter((v) => v?.surface && v.is_unknown !== false)
    .map((v) => ({
      surface: String(v.surface).trim(),
      focusKey: String(v.vocab_id || v.lemma || v.surface).trim().toLowerCase(),
    }))
    .filter((v) => v.surface.length >= 2)
    .sort((a, b) => b.surface.length - a.surface.length);

  if (!vocabEntries.length) return [document.createTextNode(bindFrenchPunctuation(text))];

  const ranges = [];
  const lower = text.toLowerCase();
  for (const entry of vocabEntries) {
    const needle = entry.surface.toLowerCase();
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      const end = idx + needle.length;
      const overlaps = ranges.some((r) => !(end <= r.start || idx >= r.end));
      if (!overlaps) ranges.push({ start: idx, end, focusKey: entry.focusKey });
      idx = lower.indexOf(needle, end);
    }
  }
  if (!ranges.length) return [document.createTextNode(bindFrenchPunctuation(text))];

  ranges.sort((a, b) => a.start - b.start);
  const nodes = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) nodes.push(document.createTextNode(bindFrenchPunctuation(text.slice(cursor, r.start))));
    const mark = el('span', {
      class: 'article-unk-mark',
      dataset: { lemma: r.focusKey },
      onclick: onVocabClick
        ? (e) => {
          e.stopPropagation();
          onVocabClick(r.focusKey);
        }
        : null,
    }, text.slice(r.start, r.end));
    cursor = r.end;

    // 若标亮词紧接法语标点（如 Bienvenue ! 或 au pair.），包在同一 nowrap 容器防止孤立标点换行
    const rest = text.slice(cursor);
    const punctMatch = rest.match(/^(\s*[?!:;.,»]+)/);
    if (punctMatch) {
      const glued = bindFrenchPunctuation(punctMatch[1]);
      nodes.push(el('span', { class: 'article-nowrap' }, mark, document.createTextNode(glued)));
      cursor += punctMatch[1].length;
    } else {
      nodes.push(mark);
    }
  }
  if (cursor < text.length) nodes.push(document.createTextNode(bindFrenchPunctuation(text.slice(cursor))));
  return nodes;
}

function targetLessonText(art) {
  return art?.lesson_no ? `第 ${art.lesson_no} 课` : '第 98 课';
}

function targetLessonShort(art) {
  return art?.lesson_no ? `第${art.lesson_no}课` : '98课';
}

const FONT_SCALE_KEY = 'fr_article_font_scale';

export class ArticlesView {
  constructor(ctx, { onBack = null } = {}) {
    this.ctx = ctx;
    this.onBack = onBack;
    this.cache = ctx.cache.articles ||= {
      phase: 'list', // list | import | reader | quiz | summary
      listData: null,
      selectedLessonFilter: null,
      activeArticle: null,
      selectedIndex: 1,
      readerPrefs: {
        fontScale: loadFontScale(),
        showHighlights: true,
        showInlineZh: false,
        blurZh: false,
      },
      importDraft: normalizeImportDraft(null),
      quiz: null,
      showHint: false,
    };
    this.cache.importDraft = normalizeImportDraft(this.cache.importDraft);
    if (!this.cache.readerPrefs) {
      this.cache.readerPrefs = {
        fontScale: loadFontScale(),
        showHighlights: true,
        showInlineZh: false,
        blurZh: false,
      };
    }
    this.container = null;
    this.busy = false;
    this.mounted = false;
    this.keyHandler = null;
    this.pasteHandler = null;
    this.readerRefs = null;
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
    this.readerRefs = null;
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
      if (!sentences.length) return;
      const cur = Number(this.cache.selectedIndex) || 1;
      if (event.key === 'ArrowDown' || event.key === 'j' || event.key === 'J') {
        event.preventDefault();
        const nextIdx = Math.min(sentences.length, cur + 1);
        this.selectSentence(nextIdx, { scroll: true });
      } else if (event.key === 'ArrowUp' || event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        const prevIdx = Math.max(1, cur - 1);
        this.selectSentence(prevIdx, { scroll: true });
      } else if (event.key === 'r' || event.key === 'R') {
        const s = sentences.find((it) => Number(it.index) === cur);
        if (s) {
          event.preventDefault();
          playBilingualAudio({
            text: s.fr,
            lang: 'fr',
            voice: getVoice(this.ctx),
            rate: getSavedRate(this.ctx),
            scope: 'sentence',
          });
        }
      } else if (event.key === 's' || event.key === 'S') {
        event.preventDefault();
        this.togglePinSentence(cur);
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
    if (!this.mounted || this.cache.phase !== 'import') return;
    const draft = normalizeImportDraft(this.cache.importDraft);
    this.cache.importDraft = draft;
    const targetEntry = draft.entries.find((en) => en.ocrOpen) || null;
    if (!targetEntry) return;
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
    await this.addOcrFiles(targetEntry.id, files);
  }

  backBar(label = '← 返回活动目录', onClick = null) {
    return el('div', { class: 'activity-back-row' },
      el('button', {
        class: 'btn btn-quiet btn-sm',
        type: 'button',
        onclick: onClick || (() => {
          stopActiveAudio();
          this.readerRefs = null;
          if (this.onBack) this.onBack();
        }),
      }, label),
    );
  }

  /* ------------------------------ 数据加载与动作 ------------------------------ */

  async loadList() {
    this.readerRefs = null;
    if (this.container && !this.container.firstElementChild) {
      this.container.replaceChildren(skeletonPage());
    }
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
    this.readerRefs = null;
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

  async addOcrFiles(entryId, fileList) {
    const draft = normalizeImportDraft(this.cache.importDraft);
    const entry = draft.entries.find((e) => e.id === entryId) || draft.entries[0];
    if (!entry) return;
    const existing = entry.images || [];
    const room = Math.max(0, 4 - existing.length);
    if (!room) {
      toast('单篇最多上传 4 张截图', { type: 'warn' });
      return;
    }
    const picked = [...fileList].slice(0, room);
    for (const f of picked) {
      try {
        const dataUrl = await compressImageFile(f);
        entry.images.push(dataUrl);
      } catch (err) {
        toast(err?.message || '图片处理失败', { type: 'err' });
      }
    }
    if (this.mounted && this.cache.phase === 'import') this.renderImport();
  }

  async runOcrExtract(entryId, triggerBtn = null) {
    const draft = normalizeImportDraft(this.cache.importDraft);
    const entry = draft.entries.find((e) => e.id === entryId);
    if (this.busy || !entry || !entry.images.length) return;
    this.busy = true;
    setBusy(triggerBtn, true);
    try {
      const { data } = await post('/api/articles/ocr', { images: entry.images });
      entry.rawText = data.raw_text || '';
      if (!entry.title && data.title) entry.title = data.title;
      entry.sourceType = 'photo';
      entry.warnings = Array.isArray(data.warnings_zh) ? data.warnings_zh : [];
      toast('截图识别完成，请核对下方法语正文后提交分析', { type: 'ok' });
      if (this.mounted) this.renderImport();
    } catch (error) {
      toast(error?.message || 'OCR 识别失败，请检查 Gemini Key 配置或网络', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
    }
  }

  openImportForLesson(lessonNo = null) {
    this.cache.importDraft = {
      lessonNo,
      title: '',
      bundleMode: 'combined',
      entries: [createImportEntry()],
    };
    this.cache.phase = 'import';
    this.renderImport();
  }

  async submitCreateArticle(triggerBtn = null) {
    const draft = normalizeImportDraft(this.cache.importDraft);
    if (this.busy) return;
    const validEntries = draft.entries
      .map((e) => ({
        title: String(e.title || '').trim(),
        rawText: String(e.rawText || '').trim(),
        sourceType: e.sourceType === 'photo' ? 'photo' : 'text',
      }))
      .filter((e) => e.rawText.length >= 6);

    if (!validEntries.length) {
      toast('请至少填写一篇不少于 6 个字符的法语正文', { type: 'warn' });
      return;
    }

    this.busy = true;
    setBusy(triggerBtn, true, '逐句精讲分析中…');
    this.readerRefs = null;
    try {
      let lastArticle = null;
      if (validEntries.length > 1 && draft.bundleMode === 'separate') {
        for (const entry of validEntries) {
          const { data } = await post('/api/articles', {
            title: entry.title || '',
            lesson_no: draft.lessonNo,
            raw_text: entry.rawText,
            sections: entry.title ? [{ title: entry.title, raw_text: entry.rawText }] : undefined,
            source_type: entry.sourceType,
          });
          lastArticle = data;
        }
        toast(`已为${draft.lessonNo ? `第 ${draft.lessonNo} 课` : '自由文章'}入库 ${validEntries.length} 篇独立精读文章 ✓`, { type: 'ok' });
      } else {
        const hasAnyPhoto = validEntries.some((e) => e.sourceType === 'photo');
        const hasNamedSections = validEntries.length > 1 || Boolean(validEntries[0].title);
        const { data } = await post('/api/articles', {
          title: draft.title,
          lesson_no: draft.lessonNo,
          raw_text: validEntries.map((e) => (e.title ? `${e.title}\n${e.rawText}` : e.rawText)).join('\n\n'),
          sections: hasNamedSections
            ? validEntries.map((e) => ({ title: e.title, raw_text: e.rawText }))
            : undefined,
          source_type: hasAnyPhoto ? 'photo' : 'text',
        });
        lastArticle = data;
        toast(`《${data.title}》逐句精读已生成 ✓`, { type: 'ok' });
      }
      this.cache.activeArticle = lastArticle;
      this.cache.selectedIndex = 1;
      this.cache.phase = 'reader';
      this.cache.importDraft = {
        lessonNo: draft.lessonNo,
        title: '',
        bundleMode: 'combined',
        entries: [createImportEntry()],
      };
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
      if (!this.mounted) return;
      if (this.readerRefs) {
        this.updateSentenceKeyIndicator(sentenceIndex);
        this.renderInspector(this.cache.selectedIndex);
      } else {
        this.renderReader();
      }
    } catch (error) {
      toast(error?.message || '保存重点句标记失败', { type: 'err' });
    }
  }

  refreshReaderVocabDom() {
    const art = this.cache.activeArticle;
    if (!art || !this.readerRefs) return;
    const pinnedSet = new Set(art.pinned_sentences || []);
    const sentences = art.analysis?.sentences || [];
    for (const s of sentences) {
      const sentEl = this.readerRefs.sentEls?.get(Number(s.index));
      if (!sentEl) continue;
      const isKey = Boolean(s.is_key_sentence || pinnedSet.has(Number(s.index)));
      const children = [
        ...renderInlineSentenceTokens(s.fr, s.vocab || [], {
          onVocabClick: (lemma) => this.selectSentence(Number(s.index), { scroll: false, focusLemma: lemma }),
        }),
      ];
      if (isKey) children.push(el('span', { class: 'article-key-dot', title: '重点生句' }, '★'));
      sentEl.replaceChildren(...children);
    }
    this.updateToolbarCollectState();
    this.renderInspector(this.cache.selectedIndex);
    this.updateVocabDrawer();
  }

  async reEvaluateVocab(triggerBtn = null) {
    const art = this.cache.activeArticle;
    if (!art || this.busy) return;
    this.busy = true;
    setBusy(triggerBtn, true, '评估中…');
    try {
      const { data } = await post(`/api/articles/${encodeURIComponent(art.id)}/re-evaluate`, {});
      this.cache.activeArticle = data;
      toast(`已重新评估超纲词：当前剩余 ${data.unknown_vocab_count} 个超纲词`, { type: 'ok' });
      if (!this.mounted) return;
      if (this.readerRefs) {
        this.refreshReaderVocabDom();
      } else {
        this.renderReader();
      }
    } catch (error) {
      toast(error?.message || '重新评估超纲词失败', { type: 'err' });
    } finally {
      this.busy = false;
      setBusy(triggerBtn, false);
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
      if (data.article) {
        this.cache.activeArticle = data.article;
      } else {
        const collectedSet = new Set(data.collected_word_ids || []);
        for (const v of art.analysis?.vocab_list || []) {
          if (collectedSet.has(v.custom_word_id)) {
            v.collected = true;
            v.is_unknown = false;
          }
        }
      }
      const label = data.target_label || targetLessonText(art);
      toast(
        data.added_count > 0
          ? `已收录 ${data.added_count} 个生词到${label}速背词库`
          : `所选词汇已在${label}词库中`,
        { type: 'ok' },
      );
      if (!this.mounted) return;
      if (this.readerRefs) {
        this.refreshReaderVocabDom();
      } else {
        this.renderReader();
      }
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
      body: '将移除本篇文章的逐句分析与闯关记录；已收录进对应课次词库的生词不会受影响。',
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
    this.readerRefs = null;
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
    this.readerRefs = null;
    const data = this.cache.listData;
    if (!data) return;
    const articles = data.articles || [];
    const slots = data.lesson_slots || [];
    const freeCount = articles.filter((a) => !a.lesson_no).length;

    let filter = this.cache.selectedLessonFilter;
    if (typeof filter === 'number' && !slots.some((s) => s.lesson_no === filter && s.occupied)) {
      filter = null;
      this.cache.selectedLessonFilter = null;
    }
    if (filter === 'free' && freeCount === 0) {
      filter = null;
      this.cache.selectedLessonFilter = null;
    }

    const filteredArticles = filter === null || filter === undefined
      ? articles
      : (filter === 'free'
        ? articles.filter((a) => !a.lesson_no)
        : articles.filter((a) => a.lesson_no === filter));

    const firstEmpty = slots.find((s) => !s.occupied)?.lesson_no ?? null;

    const filterPills = el('div', { class: 'pill-strip', style: 'margin-top:10px' },
      el('button', {
        type: 'button',
        class: `pill-btn ${filter == null ? 'active' : ''}`,
        onclick: () => { this.cache.selectedLessonFilter = null; this.renderList(); },
      }, `全部课文 (${articles.length})`),
      freeCount > 0 ? el('button', {
        type: 'button',
        class: `pill-btn ${filter === 'free' ? 'active' : ''}`,
        onclick: () => { this.cache.selectedLessonFilter = 'free'; this.renderList(); },
      }, `自由文章 (${freeCount})`) : null,
      typeof filter === 'number' ? el('button', {
        type: 'button',
        class: 'pill-btn',
        onclick: () => this.openImportForLesson(filter),
      }, `+ 为第 ${filter} 课添一篇 / 多小节`) : null,
    );

    const slotStrip = el('div', { class: 'card card-tight' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('div', {},
          el('div', { class: 'eyebrow' }, '课次总览 · 每课支持多篇文章与多个小标题'),
          el('div', { class: 'muted tiny', style: 'margin-top:4px' },
            `点空课次直接上传；点已有课次可筛选本课多篇文章或继续追加${data.llm_available ? '' : '（未配 AI Key 时仍可精读/刷第 11 课）'}`),
        ),
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          onclick: () => this.openImportForLesson(typeof filter === 'number' ? filter : firstEmpty),
        }, el('span', { html: icon('sparkle', 15) }), typeof filter === 'number' ? `为第 ${filter} 课导入` : '导入新课文 / 多篇合集'),
      ),
      el('div', { class: 'article-slot-strip', style: 'margin-top:12px' },
        ...slots.map((slot) => {
          const isSelected = filter === slot.lesson_no;
          const statusText = slot.occupied
            ? (slot.article_count > 1
              ? `${slot.article_count} 篇 · ${slot.section_count} 节`
              : (slot.section_count > 1 ? `1 篇 · ${slot.section_count} 节 ✓` : '已就绪 ✓'))
            : '待上传 +';
          return el('button', {
            type: 'button',
            class: `article-slot-btn ${slot.occupied ? 'occupied' : ''} ${isSelected ? 'selected' : ''}`.trim(),
            title: slot.occupied ? (slot.titles || []).join(' / ') : `上传第 ${slot.lesson_no} 课`,
            onclick: () => {
              if (slot.occupied) {
                if (this.cache.selectedLessonFilter === slot.lesson_no && slot.article_id && slot.article_count === 1) {
                  this.openArticle(slot.article_id);
                } else {
                  this.cache.selectedLessonFilter = this.cache.selectedLessonFilter === slot.lesson_no ? null : slot.lesson_no;
                  this.renderList();
                }
              } else {
                this.openImportForLesson(slot.lesson_no);
              }
            },
          },
          el('span', { class: 'article-slot-no' }, `第 ${slot.lesson_no} 课`),
          el('span', { class: 'article-slot-state' }, statusText));
        }),
      ),
      filterPills,
    );

    const cards = filteredArticles.length
      ? el('div', { class: 'article-list-grid' },
        ...filteredArticles.map((a) => {
          const st = a.stage_status || {};
          const sectionTitles = Array.isArray(a.section_titles) ? a.section_titles : [];
          return el('article', { class: 'card card-tight article-item-card' },
            el('div', { class: 'row-between', style: 'gap:10px;align-items:flex-start' },
              el('div', {},
                el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
                  el('span', { class: `badge ${a.lesson_no ? 'badge-l1' : 'badge-l2'}` },
                    a.lesson_no ? `第 ${a.lesson_no} 课` : '自由文章'),
                  sectionTitles.length > 1 ? el('span', { class: 'badge' }, `${sectionTitles.length} 个小标题`) : null,
                  a.source_type === 'seed' ? el('span', { class: 'badge badge-ok' }, '预置精读') : null,
                  a.source_type === 'photo' ? el('span', { class: 'badge' }, '截图 OCR') : null,
                ),
                el('h2', { style: 'font-size:18px;margin:8px 0 4px;font-family:var(--fr)' }, a.title),
              ),
              el('button', {
                class: 'btn btn-quiet btn-sm',
                type: 'button',
                title: '删除这篇文章',
                onclick: () => this.handleDeleteArticle(a),
              }, el('span', { html: icon('trash', 15) })),
            ),
            sectionTitles.length
              ? el('div', { class: 'article-section-chips' },
                ...sectionTitles.map((sec, sIdx) => el('span', { class: 'article-sec-pill', lang: 'fr' },
                  sectionTitles.length > 1 ? `${sIdx + 1}. ${sec}` : sec)))
              : null,
            a.summary_zh ? el('p', { class: 'muted tiny', style: 'line-height:1.6;margin:6px 0 10px' }, a.summary_zh) : null,
            el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
              el('span', { class: 'badge' }, `${a.sentence_count} 句`),
              el('span', { class: 'badge' }, `${a.vocab_count} 词/搭配`),
              el('span', { class: 'badge' }, `${a.cloze_count} 挖空`),
              el('span', { class: 'badge' }, `${a.key_sentence_count} 生句`),
            ),
            el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center;margin-top:12px' },
              el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
                el('span', { class: `badge ${st.stage1_cleared ? 'badge-ok' : ''}` }, `① ${st.stage1_cleared ? '已过关 ✓' : '待闯关'}`),
                el('span', { class: `badge ${st.stage2_cleared ? 'badge-ok' : ''}` }, `② ${st.stage2_cleared ? '已过关 ✓' : '待闯关'}`),
                el('span', { class: `badge ${st.stage3_cleared ? 'badge-ok' : ''}` }, `③ ${st.stage3_cleared ? '已过关 ✓' : '待闯关'}`),
              ),
              el('button', {
                class: 'btn btn-primary btn-sm',
                type: 'button',
                onclick: () => this.openArticle(a.id),
              }, '进入精读与闯关 →'),
            ),
          );
        }))
      : el('div', { class: 'card' }, el('p', { class: 'muted' }, '当前筛选下暂无文章，点击上方「导入新课文 / 多篇合集」添加。'));

    this.container.replaceChildren(el('div', { class: 'page stack' },
      this.backBar(),
      pageHead({
        eyebrow: '活动 · 文章分析',
        title: '文章精读与三关闯关',
        sub: '支持每课多篇课文与多小标题导入 → 流式双栏精读 · 语法与生词拆解 · 三关循环闯关',
      }),
      slotStrip,
      cards,
    ));
  }

  /* ------------------------------ 2. 文本 / 截图多篇导入页 ------------------------------ */

  renderImport() {
    this.readerRefs = null;
    const draft = normalizeImportDraft(this.cache.importDraft);
    this.cache.importDraft = draft;
    const lessonChoices = [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

    const topMetaCard = el('div', { class: 'card card-tight stack' },
      el('div', {},
        el('div', { class: 'tiny muted', style: 'margin-bottom:6px' }, '归属课次（同一课可多次导入或一次添加多篇）：'),
        el('div', { class: 'pill-strip', role: 'group', 'aria-label': '选择归属课次' },
          ...lessonChoices.map((n) => el('button', {
            type: 'button',
            class: `pill-btn ${draft.lessonNo === n ? 'active' : ''}`,
            onclick: () => { draft.lessonNo = n; this.renderImport(); },
          }, n === null ? '自由文章' : `第 ${n} 课`)),
        ),
      ),
      el('div', {},
        el('label', { class: 'tiny muted', style: 'display:block;margin-bottom:6px' },
          draft.entries.length > 1 && draft.bundleMode === 'combined'
            ? '合集总标题（可留空，自动按各篇小标题拼接）'
            : '总标题（可留空，自动按课次与小标题生成）'),
        el('input', {
          type: 'text',
          class: 'text-input',
          placeholder: '如：Fille au pair / Journal de Xiaomei（可留空自动生成）',
          value: draft.title || '',
          oninput: (e) => { draft.title = e.target.value; },
        }),
      ),
      draft.entries.length > 1
        ? el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'tiny muted' }, '多篇入库方式：'),
          el('div', { class: 'pill-strip', role: 'group', 'aria-label': '多篇入库方式' },
            el('button', {
              type: 'button',
              class: `pill-btn ${draft.bundleMode === 'combined' ? 'active' : ''}`,
              onclick: () => { draft.bundleMode = 'combined'; this.renderImport(); },
            }, '合并为一课多小节精读（同第 11 课）'),
            el('button', {
              type: 'button',
              class: `pill-btn ${draft.bundleMode === 'separate' ? 'active' : ''}`,
              onclick: () => { draft.bundleMode = 'separate'; this.renderImport(); },
            }, '拆分为本课多篇独立文章'),
          ),
        )
        : null,
    );

    const entryCards = draft.entries.map((entry, idx) => {
      const fileInput = el('input', {
        type: 'file',
        accept: 'image/*',
        multiple: true,
        style: 'display:none',
        onchange: (e) => {
          if (e.target.files?.length) this.addOcrFiles(entry.id, e.target.files);
          e.target.value = '';
        },
      });

      const ocrBox = entry.ocrOpen
        ? el('div', { class: 'card-tight article-ocr-box', style: 'margin:10px 0;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)' },
          el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            el('div', {},
              el('div', { class: 'eyebrow' }, 'Gemini 4 Vision 截图识别'),
              el('p', { class: 'muted tiny', style: 'margin-top:2px' }, '支持选图、拖拽或 Ctrl+V 粘贴最多 4 张截图到本篇。'),
            ),
            el('div', { class: 'row', style: 'gap:8px' },
              fileInput,
              el('button', {
                class: 'btn btn-quiet btn-sm',
                type: 'button',
                onclick: () => fileInput.click(),
              }, el('span', { html: icon('upload', 15) }), '选择截图'),
              el('button', {
                class: 'btn btn-primary btn-sm',
                type: 'button',
                disabled: !entry.images.length,
                onclick: (e) => this.runOcrExtract(entry.id, e.currentTarget),
              }, '识别本篇截图'),
            ),
          ),
          entry.images.length
            ? el('div', { class: 'article-thumb-grid', style: 'margin-top:10px' },
              ...entry.images.map((src, imIdx) => el('div', { class: 'article-thumb-item' },
                el('img', { src, alt: `第 ${idx + 1} 篇截图 ${imIdx + 1}` }),
                el('button', {
                  type: 'button',
                  class: 'btn btn-quiet btn-sm',
                  onclick: () => {
                    entry.images.splice(imIdx, 1);
                    this.renderImport();
                  },
                }, '移除'),
              )))
            : el('div', {
              class: 'article-dropzone',
              ondragover: (e) => e.preventDefault(),
              ondrop: (e) => {
                e.preventDefault();
                if (e.dataTransfer?.files?.length) this.addOcrFiles(entry.id, e.dataTransfer.files);
              },
            }, '将截图拖到此处，或直接按 Ctrl+V 粘贴截图'),
          entry.warnings?.length
            ? el('div', { class: 'alert-box err', style: 'margin-top:10px' },
              el('strong', {}, 'OCR 核对提醒：'),
              el('span', {}, entry.warnings.join('；')),
            )
            : null,
        )
        : null;

      return el('div', { class: 'card card-tight' },
        el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:10px' },
          el('div', { class: 'row', style: 'gap:8px;align-items:center' },
            el('span', { class: 'badge badge-l1' }, `第 ${idx + 1} 篇 / 小节`),
            entry.title ? el('span', { class: 'tiny muted', lang: 'fr' }, entry.title) : null,
          ),
          el('div', { class: 'row', style: 'gap:6px' },
            el('button', {
              type: 'button',
              class: `btn btn-sm ${entry.ocrOpen ? 'btn-primary' : 'btn-quiet'}`,
              onclick: () => {
                entry.ocrOpen = !entry.ocrOpen;
                this.renderImport();
              },
            }, entry.ocrOpen ? '收起截图 OCR' : '截图 OCR 导入'),
            draft.entries.length > 1
              ? el('button', {
                type: 'button',
                class: 'btn btn-quiet btn-sm',
                onclick: () => {
                  draft.entries.splice(idx, 1);
                  this.renderImport();
                },
              }, el('span', { html: icon('trash', 14) }), '移除本篇')
              : null,
          ),
        ),
        ocrBox,
        el('div', {},
          el('label', { class: 'tiny muted', style: 'display:block;margin-bottom:4px' }, '本篇 / 小节标题（可选，推荐填写，如 Journal de Xiaomei）'),
          el('input', {
            type: 'text',
            class: 'text-input',
            placeholder: `第 ${idx + 1} 篇小标题…`,
            value: entry.title || '',
            ...FRENCH_ATTRS,
            oninput: (e) => { entry.title = e.target.value; },
          }),
        ),
        el('div', { style: 'margin-top:10px' },
          el('label', { class: 'tiny muted', style: 'display:block;margin-bottom:4px' }, '法语正文（也可直接在框内用空行+标题粘贴多篇，自动识别分节）'),
          el('textarea', {
            class: 'text-input article-raw-textarea',
            rows: draft.entries.length > 1 ? 7 : 11,
            placeholder: '在此粘贴本篇法语正文（或用上方截图 OCR 提取后校对）…',
            value: entry.rawText || '',
            ...FRENCH_ATTRS,
            oninput: (e) => { entry.rawText = e.target.value; },
          }),
        ),
      );
    });

    const footerBar = el('div', { class: 'card card-tight row-between', style: 'gap:12px;flex-wrap:wrap;align-items:center' },
      el('button', {
        type: 'button',
        class: 'btn btn-sm',
        onclick: () => {
          draft.entries.push(createImportEntry());
          this.renderImport();
        },
      }, '+ 添加本课另一篇课文 / 小标题'),
      el('div', { class: 'row', style: 'gap:10px;align-items:center;flex-wrap:wrap' },
        el('span', { class: 'muted tiny' }, '长文自动分片精讲，约需 15–35 秒'),
        el('button', {
          class: 'btn btn-primary btn-lg',
          type: 'button',
          onclick: (e) => this.submitCreateArticle(e.currentTarget),
        }, el('span', { html: icon('sparkle', 17) }), '开始逐句分析并入库'),
      ),
    );

    this.container.replaceChildren(el('div', { class: 'page stack' },
      this.backBar('← 返回文章列表', () => this.loadList()),
      pageHead({
        eyebrow: '文章分析 · 多篇 / 多标题导入',
        title: draft.lessonNo ? `导入第 ${draft.lessonNo} 课课文` : '导入自由法语文章',
      }),
      topMetaCard,
      ...entryCards,
      footerBar,
    ));
  }

  /* ------------------------------ 3. 流式文章精读 + 零闪烁局部更新 ------------------------------ */

  applyReaderPrefsToDom() {
    if (!this.readerRefs) return;
    const { workspace, fontReadout, highlightBtn, inlineZhBtn, blurBtn } = this.readerRefs;
    const prefs = this.cache.readerPrefs;
    workspace.style.setProperty('--article-font-scale', String(prefs.fontScale));
    workspace.classList.toggle('hide-unk-marks', !prefs.showHighlights);
    workspace.classList.toggle('show-inline-zh', Boolean(prefs.showInlineZh));
    workspace.classList.toggle('blur-zh', Boolean(prefs.blurZh));
    fontReadout.textContent = `${Math.round(prefs.fontScale * 100)}%`;
    highlightBtn.classList.toggle('active', Boolean(prefs.showHighlights));
    inlineZhBtn.classList.toggle('active', Boolean(prefs.showInlineZh));
    blurBtn.classList.toggle('active', Boolean(prefs.blurZh));
  }

  updateSentenceKeyIndicator(sentenceIndex) {
    const art = this.cache.activeArticle;
    const sentEl = this.readerRefs?.sentEls?.get(Number(sentenceIndex));
    if (!art || !sentEl) return;
    const s = (art.analysis?.sentences || []).find((it) => Number(it.index) === Number(sentenceIndex));
    if (!s) return;
    const pinnedSet = new Set(art.pinned_sentences || []);
    const isKey = Boolean(s.is_key_sentence || pinnedSet.has(Number(sentenceIndex)));
    const existingDot = sentEl.querySelector('.article-key-dot');
    if (isKey && !existingDot) {
      sentEl.append(el('span', { class: 'article-key-dot', title: '重点生句' }, '★'));
    } else if (!isKey && existingDot) {
      existingDot.remove();
    }
  }

  updateToolbarCollectState() {
    const art = this.cache.activeArticle;
    const btn = this.readerRefs?.collectBtn;
    if (!art || !btn) return;
    const vocabList = art.analysis?.vocab_list || [];
    const unknownList = vocabList.filter((v) => v.is_unknown !== false);
    const uncollected = unknownList.filter((v) => !v.collected).length;
    const shortTarget = targetLessonShort(art);
    btn.disabled = uncollected === 0;
    btn.textContent = uncollected > 0
      ? `+ 收录 ${uncollected} 超纲词至${shortTarget}`
      : `超纲词已全部入${shortTarget} ✓`;
  }

  updateVocabDrawer() {
    const art = this.cache.activeArticle;
    const grid = this.readerRefs?.drawerGrid;
    if (!art || !grid) return;
    const vocabList = art.analysis?.vocab_list || [];
    const shortTarget = targetLessonShort(art);
    grid.replaceChildren(
      ...vocabList.map((v) => el('div', { class: `drill-catalog-row ${v.collected || v.is_unknown === false ? 'cleared' : ''}` },
        el('div', {},
          el('span', { class: 'drill-fr-word', lang: 'fr' }, v.answer_display || v.surface),
          el('span', { class: 'muted tiny', style: 'margin-left:8px' }, v.meaning_zh),
          v.collected
            ? el('span', { class: 'badge badge-ok', style: 'margin-left:8px' }, `已在${shortTarget}`)
            : el('span', { class: `badge ${v.is_unknown !== false ? 'badge-l3' : 'badge-ok'}`, style: 'margin-left:8px' }, v.is_unknown !== false ? '超纲' : '课内已覆盖'),
        ),
        el('div', { class: 'muted tiny' }, `第 ${(v.sentence_indices || []).join(', ')} 句 · ${v.pos || ''}`),
      )),
    );
  }

  selectSentence(index, { scroll = false, focusLemma = null } = {}) {
    const art = this.cache.activeArticle;
    if (!art || !this.readerRefs) return;
    const sentences = art.analysis?.sentences || [];
    if (!sentences.length) return;

    const target = sentences.find((s) => Number(s.index) === Number(index)) || sentences[0];
    const nextIdx = Number(target.index);
    const prevIdx = Number(this.cache.selectedIndex);
    this.cache.selectedIndex = nextIdx;

    const prevEl = this.readerRefs.sentEls.get(prevIdx);
    if (prevEl && prevIdx !== nextIdx) {
      prevEl.classList.remove('is-active');
      prevEl.removeAttribute('aria-current');
    }
    const nextEl = this.readerRefs.sentEls.get(nextIdx);
    if (nextEl) {
      nextEl.classList.add('is-active');
      nextEl.setAttribute('aria-current', 'true');
      if (scroll) nextEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    if (this.readerRefs.sectionPills?.size) {
      const activeSec = String(target.section || '');
      for (const [secKey, pillEl] of this.readerRefs.sectionPills) {
        pillEl.classList.toggle('active', secKey === activeSec);
      }
    }

    this.renderInspector(nextIdx, { focusLemma });
  }

  renderInspector(sentenceIndex, { focusLemma = null } = {}) {
    const art = this.cache.activeArticle;
    const host = this.readerRefs?.inspectorBody;
    if (!art || !host) return;

    const analysis = art.analysis || {};
    const sentences = analysis.sentences || [];
    const vocabList = analysis.vocab_list || [];
    const pinnedSet = new Set(art.pinned_sentences || []);
    const s = sentences.find((it) => Number(it.index) === Number(sentenceIndex)) || sentences[0];
    if (!s) return;

    const isPinned = pinnedSet.has(Number(s.index));
    const isKey = Boolean(s.is_key_sentence || isPinned);
    const shortTarget = targetLessonShort(art);
    const vocabById = new Map();
    const vocabByLemma = new Map();
    const vocabBySurface = new Map();
    for (const v of vocabList) {
      if (v.id) vocabById.set(String(v.id).toLowerCase(), v);
      const lk = String(v.lemma || v.surface || '').trim().toLowerCase();
      if (lk && !vocabByLemma.has(lk)) vocabByLemma.set(lk, v);
      const sk = String(v.surface || '').trim().toLowerCase();
      if (sk && !vocabBySurface.has(sk)) vocabBySurface.set(sk, v);
    }

    let focusedRow = null;
    const vocabNodes = (s.vocab && s.vocab.length)
      ? el('div', { class: 'article-vocab-list' },
        ...s.vocab.map((v) => {
          const idKey = String(v.vocab_id || '').trim().toLowerCase();
          const lemmaKey = String(v.lemma || v.surface || '').trim().toLowerCase();
          const surfaceKey = String(v.surface || '').trim().toLowerCase();
          const master = (idKey && vocabById.get(idKey))
            || vocabByLemma.get(lemmaKey)
            || vocabBySurface.get(surfaceKey)
            || null;
          const isCollected = Boolean(master?.collected ?? v.collected);
          const isUnknown = (master ? master.is_unknown : v.is_unknown) !== false;
          const focusNeedle = String(focusLemma || '').trim().toLowerCase();
          const isFocused = Boolean(
            focusNeedle
            && ((idKey && focusNeedle === idKey)
              || focusNeedle === lemmaKey
              || focusNeedle === surfaceKey),
          );
          const row = el('div', { class: `article-vocab-row ${isFocused ? 'is-focused-vocab' : ''}` },
            el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:nowrap;align-items:flex-start' },
              el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center;flex:1;min-width:0' },
                el('span', { class: `badge ${isUnknown ? 'badge-l3' : 'badge-ok'}` }, isUnknown ? '超纲' : (isCollected ? shortTarget : '课内/搭配')),
                el('strong', { lang: 'fr' }, master?.answer_display || v.surface),
                v.pos ? el('span', { class: 'tiny muted' }, v.pos) : null,
                el('span', { class: 'article-zh-reveal', onclick: (e) => e.currentTarget.classList.toggle('is-unblurred') }, `— ${v.meaning_zh}`),
              ),
              el('div', { class: 'row', style: 'gap:4px;flex:none;flex-wrap:nowrap' },
                el('button', {
                  type: 'button',
                  class: 'btn btn-quiet btn-sm',
                  title: '单词发音',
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
                  }, isCollected ? `已在${shortTarget} ✓` : `+ ${shortTarget}`)
                  : null,
              ),
            ),
            v.note_zh ? el('div', { class: 'tiny muted', style: 'margin-top:4px' }, v.note_zh) : null,
          );
          if (isFocused) focusedRow = row;
          return row;
        }))
      : el('p', { class: 'muted tiny', style: 'margin-top:6px' }, '本句词汇均已在此前已学课次词表中覆盖。');

    const grammarNodes = (s.grammar_points && s.grammar_points.length)
      ? el('div', { class: 'article-grammar-items' },
        ...s.grammar_points.map((g) => el('div', { class: 'article-grammar-card' },
          el('strong', { style: 'font-size:14px' }, g.title),
          g.span ? el('div', { class: 'tiny', lang: 'fr', style: 'color:var(--accent);margin:3px 0;font-family:var(--fr)' }, g.span) : null,
          el('p', { class: 'tiny', style: 'line-height:1.65;margin:0;color:var(--ink-2)' }, g.explanation_zh),
        )))
      : el('p', { class: 'muted tiny', style: 'margin-top:6px' }, '本句为常规基础陈述或交际用语，无额外复杂难点。');

    const nodes = [
      el('div', { class: 'article-inspector-head' },
        el('div', { class: 'row', style: 'gap:8px;align-items:center' },
          el('span', { class: 'badge badge-l1 mono' }, `${s.index} / ${sentences.length}`),
          s.section ? el('span', { class: 'tiny muted' }, s.section) : null,
        ),
        el('div', { class: 'row', style: 'gap:6px' },
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            disabled: s.index <= 1,
            onclick: () => this.selectSentence(Math.max(1, s.index - 1), { scroll: true }),
          }, '上一句 ↑'),
          el('button', {
            type: 'button',
            class: 'btn btn-quiet btn-sm',
            disabled: s.index >= sentences.length,
            onclick: () => this.selectSentence(Math.min(sentences.length, s.index + 1), { scroll: true }),
          }, '下一句 ↓'),
        ),
      ),
      el('div', { class: 'article-focus-fr', lang: 'fr' },
        ...renderInlineSentenceTokens(s.fr, s.vocab || []),
      ),
      el('div', {
        class: 'article-focus-zh article-zh-reveal',
        title: '遮罩模式下点击或悬停显示译文',
        onclick: (e) => e.currentTarget.classList.toggle('is-unblurred'),
      }, s.zh),
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:12px' },
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          onclick: () => playBilingualAudio({
            text: s.fr,
            lang: 'fr',
            voice: getVoice(this.ctx),
            rate: getSavedRate(this.ctx),
            scope: 'sentence',
          }),
        }, el('span', { html: icon('volume', 15) }), '朗读本句 (R)'),
        el('button', {
          type: 'button',
          class: `btn btn-sm ${isPinned ? 'btn-ok' : 'btn-quiet'}`,
          onclick: () => this.togglePinSentence(Number(s.index)),
        }, isPinned ? '★ 已标重点句 (S)' : '☆ 标为第 3 关重点句 (S)'),
      ),
      isKey && s.key_reason_zh
        ? el('div', { class: 'article-key-callout' },
          el('strong', {}, '重点生句亮点：'),
          el('span', {}, s.key_reason_zh),
        )
        : null,
      el('div', { class: 'article-inspector-sec' },
        el('div', { class: 'eyebrow' }, '生词与搭配'),
        vocabNodes,
      ),
      el('div', { class: 'article-inspector-sec' },
        el('div', { class: 'eyebrow' }, '语法与表达难点'),
        grammarNodes,
      ),
    ].filter(Boolean);
    host.replaceChildren(...nodes);

    if (focusedRow) {
      setTimeout(() => focusedRow.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 10);
    }
  }

  renderReader() {
    const art = this.cache.activeArticle;
    if (!art) return this.loadList();

    // 若已挂载同一篇文章的工作台 DOM，仅做局部状态同步，绝不重建整页！
    if (this.readerRefs && this.readerRefs.articleId === art.id && this.readerRefs.root?.isConnected) {
      this.applyReaderPrefsToDom();
      this.updateToolbarCollectState();
      this.selectSentence(this.cache.selectedIndex, { scroll: false });
      return;
    }

    const analysis = art.analysis || {};
    const sentences = analysis.sentences || [];
    const vocabList = analysis.vocab_list || [];
    const pinnedSet = new Set(art.pinned_sentences || []);
    const st = art.stage_status || {};
    const prefs = this.cache.readerPrefs;

    let selectedIdx = Number(this.cache.selectedIndex) || 1;
    if (!sentences.some((s) => Number(s.index) === selectedIdx)) {
      selectedIdx = sentences[0]?.index || 1;
      this.cache.selectedIndex = selectedIdx;
    }

    const fontReadout = el('span', { class: 'article-font-readout' }, `${Math.round(prefs.fontScale * 100)}%`);
    const highlightBtn = el('button', {
      type: 'button',
      class: `article-ctrl-btn ${prefs.showHighlights ? 'active' : ''}`,
      title: '切换超纲生词下划线标亮',
      onclick: () => {
        prefs.showHighlights = !prefs.showHighlights;
        this.applyReaderPrefsToDom();
      },
    }, '生词标亮');
    const inlineZhBtn = el('button', {
      type: 'button',
      class: `article-ctrl-btn ${prefs.showInlineZh ? 'active' : ''}`,
      title: '在文章段落下方显示中文翻译',
      onclick: () => {
        prefs.showInlineZh = !prefs.showInlineZh;
        this.applyReaderPrefsToDom();
      },
    }, '双语');
    const blurBtn = el('button', {
      type: 'button',
      class: `article-ctrl-btn ${prefs.blurZh ? 'active' : ''}`,
      title: '遮罩中文译文以便看原文回忆（悬停或点击揭示）',
      onclick: () => {
        prefs.blurZh = !prefs.blurZh;
        this.applyReaderPrefsToDom();
      },
    }, '遮罩');

    const fontGroup = el('div', { class: 'article-ctrl-group', role: 'group', 'aria-label': '阅读排版控制' },
      el('button', {
        type: 'button',
        class: 'article-ctrl-btn',
        title: '缩小字号',
        onclick: () => {
          prefs.fontScale = Math.max(0.85, Math.round((prefs.fontScale - 0.05) * 100) / 100);
          saveFontScale(prefs.fontScale);
          this.applyReaderPrefsToDom();
        },
      }, 'A-'),
      fontReadout,
      el('button', {
        type: 'button',
        class: 'article-ctrl-btn',
        title: '放大字号',
        onclick: () => {
          prefs.fontScale = Math.min(1.25, Math.round((prefs.fontScale + 0.05) * 100) / 100);
          saveFontScale(prefs.fontScale);
          this.applyReaderPrefsToDom();
        },
      }, 'A+'),
      highlightBtn,
      inlineZhBtn,
      blurBtn,
    );

    const reEvalBtn = el('button', {
      class: 'btn btn-quiet btn-sm',
      type: 'button',
      title: '对照当前完整词库（含已导课次与第98课）重新判定超纲词',
      onclick: (e) => this.reEvaluateVocab(e.currentTarget),
    }, '重评超纲');

    const collectBtn = el('button', {
      class: 'btn btn-quiet btn-sm',
      type: 'button',
      disabled: !vocabList.length,
      onclick: (e) => this.collectVocab([], e.currentTarget),
    });

    const displayTitle = art.lesson_no
      ? String(art.title || '').replace(new RegExp(`^第\\s*${art.lesson_no}\\s*课\\s*[·:：\\-]?\\s*`), '').trim() || art.title
      : art.title;

    const toolbar = el('div', { class: 'article-toolbar' },
      el('div', { class: 'article-toolbar-left' },
        el('button', {
          class: 'btn btn-quiet btn-sm',
          type: 'button',
          onclick: () => this.loadList(),
        }, '← 课文列表'),
        el('span', { class: 'badge badge-l1' }, art.lesson_no ? `第 ${art.lesson_no} 课` : '自由文章'),
        el('span', { class: 'article-title-inline' }, displayTitle),
      ),
      el('div', { class: 'article-toolbar-right' },
        fontGroup,
        reEvalBtn,
        collectBtn,
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          onclick: (e) => this.startQuiz(1, { sequence: true, triggerBtn: e.currentTarget }),
        }, el('span', { html: icon('play', 14) }), '三关闯关'),
        ...[1, 2, 3].map((stageNum) => el('button', {
          type: 'button',
          class: `btn btn-sm ${st[`stage${stageNum}_cleared`] ? 'btn-ok' : 'btn-quiet'}`,
          onclick: (e) => this.startQuiz(stageNum, { sequence: false, triggerBtn: e.currentTarget }),
        }, `${STAGE_META[stageNum].short}${st[`stage${stageNum}_cleared`] ? ' ✓' : ''}`)),
      ),
    );

    // 按小节分组生成自然文章排版 DOM
    const sentEls = new Map();
    const sectionTargets = new Map();
    const sectionPills = new Map();
    const sectionsOrder = [];
    const bySection = new Map();
    for (const s of sentences) {
      const secTitle = String(s.section || '');
      if (!bySection.has(secTitle)) {
        bySection.set(secTitle, []);
        sectionsOrder.push(secTitle);
      }
      bySection.get(secTitle).push(s);
    }

    const activeSentenceObj = sentences.find((s) => Number(s.index) === selectedIdx) || sentences[0];
    const activeSectionTitle = String(activeSentenceObj?.section || '');
    const siblings = Array.isArray(art.lesson_siblings) ? art.lesson_siblings : [];
    const namedSections = sectionsOrder.filter(Boolean);

    const subTabChildren = [];
    if (siblings.length > 1 || art.lesson_no) {
      const sibGroup = el('div', { class: 'article-subtab-group' },
        siblings.length > 1 ? el('span', { class: 'tiny muted' }, `第 ${art.lesson_no} 课篇目：`) : null,
        ...siblings.map((sib) => el('button', {
          type: 'button',
          class: `article-subtab-btn ${sib.id === art.id ? 'active' : ''}`,
          onclick: () => { if (sib.id !== art.id) this.openArticle(sib.id); },
        }, sib.title.replace(new RegExp(`^第\\s*${art.lesson_no}\\s*课\\s*[·:：\\-]?\\s*`), '').trim() || sib.title)),
        art.lesson_no ? el('button', {
          type: 'button',
          class: 'article-subtab-btn',
          onclick: () => this.openImportForLesson(art.lesson_no),
        }, `+ 为第 ${art.lesson_no} 课添一篇`) : null,
      );
      if (sibGroup.children.length) subTabChildren.push(sibGroup);
    }
    if (namedSections.length > 1) {
      const secGroup = el('div', { class: 'article-subtab-group' },
        el('span', { class: 'tiny muted' }, '本篇小节：'),
        ...namedSections.map((secTitle) => {
          const secList = bySection.get(secTitle) || [];
          const firstIdx = Number(secList[0]?.index || 1);
          const pill = el('button', {
            type: 'button',
            class: `article-subtab-btn ${secTitle === activeSectionTitle ? 'active' : ''}`,
            lang: 'fr',
            onclick: () => {
              this.selectSentence(firstIdx, { scroll: false });
              const secNode = sectionTargets.get(secTitle);
              if (secNode) secNode.scrollIntoView({ block: 'start', behavior: 'smooth' });
            },
          }, `${secTitle} (${secList.length})`);
          sectionPills.set(secTitle, pill);
          return pill;
        }),
      );
      subTabChildren.push(secGroup);
    }
    const subTabsBar = subTabChildren.length
      ? el('div', { class: 'article-subtabs' }, ...subTabChildren)
      : null;

    const sectionNodes = sectionsOrder.map((secTitle) => {
      const secSentences = bySection.get(secTitle);
      const paras = groupSectionSentences(secSentences);
      const paraNodes = paras.map((para) => {
        const inlineChildren = [];
        para.sentences.forEach((s, idx) => {
          if (idx > 0) inlineChildren.push(document.createTextNode(' '));
          const isKey = Boolean(s.is_key_sentence || pinnedSet.has(Number(s.index)));
          const sentSpan = el('span', {
            class: `article-sent ${Number(s.index) === selectedIdx ? 'is-active' : ''}`,
            tabindex: '0',
            role: 'button',
            dataset: { sentIdx: String(s.index) },
            onclick: () => this.selectSentence(Number(s.index), { scroll: false }),
            onkeydown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.selectSentence(Number(s.index), { scroll: false });
              }
            },
          },
          ...renderInlineSentenceTokens(s.fr, s.vocab || [], {
            onVocabClick: (lemma) => this.selectSentence(Number(s.index), { scroll: false, focusLemma: lemma }),
          }),
          isKey ? el('span', { class: 'article-key-dot', title: '重点生句' }, '★') : null,
          );
          sentEls.set(Number(s.index), sentSpan);
          inlineChildren.push(sentSpan);
        });

        const zhSummary = para.sentences.map((s) => s.zh).filter(Boolean).join(' ');
        return el('div', { class: para.isDialogue ? 'article-dialogue-turn' : 'article-prose-p' },
          el('p', { style: 'margin:0', lang: 'fr' }, ...inlineChildren),
          zhSummary
            ? el('p', {
              class: 'article-inline-zh article-zh-reveal',
              onclick: (e) => e.currentTarget.classList.toggle('is-unblurred'),
            }, zhSummary)
            : null,
        );
      });

      const secNode = el('section', { class: 'article-prose-section' },
        secTitle ? el('h2', { class: 'article-section-title' }, secTitle) : null,
        ...paraNodes,
      );
      if (secTitle) sectionTargets.set(secTitle, secNode);
      return secNode;
    });

    const sheetMeta = el('div', { class: 'article-sheet-meta' },
      analysis.summary_zh ? `${analysis.summary_zh} · ` : '',
      `共 ${sentences.length} 句（悬停预览，点击任意句或按 ↑/↓ 查看逐句精讲 · R 朗读 · S 星标重点句）`,
    );
    const leftSheet = el('article', { class: 'article-sheet' }, sheetMeta, ...sectionNodes);
    const inspectorBody = el('div', { class: 'article-inspector-body' });
    const rightInspector = el('aside', { class: 'article-inspector', 'aria-label': '逐句精讲面板' }, inspectorBody);
    const workspace = el('div', { class: 'article-workspace' }, leftSheet, rightInspector);

    const drawerGrid = el('div', { class: 'drill-catalog-grid', style: 'margin-top:12px' });
    const vocabDrawer = el('details', { class: 'card card-tight article-vocab-drawer' },
      el('summary', { class: 'drill-summary-toggle' }, `查看本篇完整生词与搭配汇总（共 ${vocabList.length} 条）`),
      drawerGrid,
    );

    const root = el('div', { class: 'page page-wide' },
      toolbar,
      subTabsBar,
      workspace,
      vocabDrawer,
    );

    this.readerRefs = {
      articleId: art.id,
      root,
      workspace,
      leftSheet,
      sentEls,
      sectionTargets,
      sectionPills,
      inspectorBody,
      collectBtn,
      fontReadout,
      highlightBtn,
      inlineZhBtn,
      blurBtn,
      drawerGrid,
    };

    this.applyReaderPrefsToDom();
    this.updateToolbarCollectState();
    this.updateVocabDrawer();
    this.container.replaceChildren(root);
    this.renderInspector(selectedIdx);
  }

  /* ------------------------------ 4. 三关闯关界面 ------------------------------ */

  renderQuiz() {
    this.readerRefs = null;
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
          el('strong', { class: 'tiny mono' }, `待过关 ${quiz.remainingItems} / ${quiz.totalItems}`),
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
          el('span', { class: 'badge badge-l1 mono' }, `第 ${q.sentence_index} 句`),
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
          el('span', { class: 'badge badge-l1 mono' }, `第 ${q.sentence_index} 句`),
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

    this.container.replaceChildren(el('div', { class: 'page stack' },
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
    this.readerRefs = null;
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
        el('div', { class: 'eyebrow' }, '本关曾出错清单（已全部刷对清零）'),
        el('div', { class: 'drill-catalog-grid', style: 'margin-top:10px' },
          ...wrongItems.map((w) => el('div', { class: 'drill-catalog-row' },
            el('div', {},
              el('strong', { lang: 'fr' }, w.expected),
              el('span', { class: 'badge badge-l3', style: 'margin-left:8px' }, `错 ${w.wrongs} 次`),
            ),
            el('div', { class: 'muted tiny' }, w.prompt),
          ))))
      : null;

    this.container.replaceChildren(el('div', { class: 'page stack' },
      this.backBar('← 返回课文精读', () => {
        this.cache.phase = 'reader';
        this.renderReader();
      }),
      card,
      wrongCard,
    ));
  }
}
