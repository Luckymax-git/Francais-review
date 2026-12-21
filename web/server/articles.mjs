/**
 * 文章分析（精读）服务：
 * - 预置第 11 课《Fille au pair / Journal de Xiaomei》至 SQLite（不消耗 API）
 * - 支持文本粘贴与 Gemini 4 Vision 截图 OCR 提取导入，按课次归档（第 1–11 课 + 自由文章）
 * - 自动对照当前完整已学词库（L1–L11 + L98 + L99）实时评估超纲词，分片调用 LLM 生成逐句精讲
 * - 三关递进闯关状态机（① 生词/搭配全拼速测 → ② 原句语境挖空 → ③ 重点生句 AI 语义判分，错题回队循环）
 * - 支持将文章生词一键收录至对应课次（主课直接入 `word_senses` 对应第 N 课，自由文章入第 98 课 `drill_custom_words`）
 */
import crypto from 'node:crypto';
import { comparisonKey, nfc, stripAccents, tokenizeFrench, truncate } from './text.mjs';
import { gradeDrillAnswer, gradeDrillChineseAnswer } from './drill.mjs';
import { hydrateContentFromDb } from './content.mjs';
import { wordNaturalKey, withTransaction } from './db.mjs';
import { nounAcceptedAnswers, elidesNoun } from './nouns.mjs';
import { shuffle } from './utils.mjs';

const CHUNK_SIZE = 6;
const MAX_SENTENCES = 90;
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;

const COMMON_FRENCH_STOPWORDS = new Set([
  'a', 'à', 'au', 'aux', 'ai', 'as', 'avons', 'avez', 'ont',
  'ainsi', 'aller', 'allons', 'allez', 'va', 'vais', 'vont',
  'alors', 'ans', 'an', 'après', 'assez', 'aujourd', 'aussi', 'autre', 'autres', 'avant', 'avec', 'avoir',
  'beaucoup', 'bien', 'bon', 'bonjour', 'bonne', 'bonsoir',
  'ça', 'ce', 'ceci', 'cela', 'ces', 'cet', 'cette', 'chez', 'chose', 'comme', 'comment',
  'dans', 'de', 'des', 'du', 'deux', 'donc', 'dont',
  'elle', 'elles', 'en', 'encore', 'entre', 'environ', 'est', 'et', 'être', 'eux',
  'faire', 'fait', 'faites', 'fais', 'faisons', 'font',
  'grand', 'grande', 'grands', 'grandes', 'gros',
  'heure', 'heures', 'hui', 'ici', 'il', 'ils', 'je', 'jour', 'jours',
  'la', 'le', 'les', 'leur', 'leurs', 'là', 'lui',
  'ma', 'mais', 'me', 'merci', 'mes', 'moi', 'moins', 'mon', 'monsieur', 'madame',
  'ne', 'non', 'nos', 'notre', 'nous', 'nouveau', 'nouvelle',
  'on', 'ou', 'où', 'oui',
  'par', 'parce', 'pas', 'pendant', 'petit', 'petite', 'peu', 'peut', 'peux', 'plaît', 'plus', 'pour', 'pourquoi', 'pouvoir', 'puis',
  'qu', 'quand', 'que', 'quel', 'quelle', 'quels', 'quelles', 'quelque', 'qui', 'quoi',
  'rien', 'sa', 'sans', 'se', 'semaine', 'ses', 'si', 'sien', 'soir', 'son', 'sont', 'sous', 'suis', 'sur',
  'ta', 'te', 'temps', 'tes', 'toi', 'ton', 'toujours', 'tous', 'tout', 'toute', 'toutes', 'très', 'trois', 'tu',
  'un', 'une', 'vers', 'voici', 'voilà', 'voir', 'vois', 'voit', 'vos', 'votre', 'voulez', 'voudrais', 'vous', 'vont',
]);

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ''));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function addTokensToSet(set, text) {
  for (const tok of tokenizeFrench(String(text || ''))) {
    if (tok) set.add(tok);
  }
}

function stripTranslationEdges(text) {
  return comparisonKey(
    String(text || '')
      .replace(/^[\s\-–—•]+/, '')
      .replace(/[.。!！?？\s]+$/, ''),
  );
}

/**
 * 将粘贴或 OCR 提取的课文规范分句，识别小节标题（含多篇/多小标题、Markdown `## ` 标题、空行分段标题）并保持对话紧凑自然。
 */
export function splitArticleText(rawText) {
  const normalized = nfc(String(rawText || ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (!normalized) return { sections: [], sentences: [] };

  const rawLines = normalized.split('\n').map((l) => l.trim());
  const isIgnorableLine = (l) => !l || /^\d{1,2}:\d{2}\s*\/\s*\d{1,2}:\d{2}$/.test(l);
  const sentences = [];
  const sectionsMap = [];
  let currentSection = '';

  const pushSentence = (text, section) => {
    const clean = text.trim();
    if (!clean || sentences.length >= MAX_SENTENCES) return;
    const isDialogue = /^[-–—]\s*/.test(clean);
    const idx = sentences.length + 1;
    sentences.push({
      index: idx,
      section: section || '',
      speaker: '',
      fr: clean,
      is_dialogue: isDialogue,
    });
    if (section) {
      const lastSec = sectionsMap[sectionsMap.length - 1];
      if (!lastSec || lastSec.title !== section) {
        sectionsMap.push({ title: section, start_index: idx, end_index: idx });
      } else {
        lastSec.end_index = idx;
      }
    }
  };

  let prevWasBlank = true;
  let seenContent = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (isIgnorableLine(line)) {
      prevWasBlank = true;
      continue;
    }

    const hasMoreContentAhead = rawLines.slice(i + 1).some((x) => !isIgnorableLine(x));
    const nextIsBlank = i + 1 < rawLines.length && rawLines[i + 1] === '';

    const explicitMatch = line.match(/^#{1,3}\s+(.+)$/) || line.match(/^={2,}\s*(.+?)\s*={2,}$/);
    if (explicitMatch && hasMoreContentAhead) {
      currentSection = explicitMatch[1].trim();
      prevWasBlank = true;
      seenContent = true;
      continue;
    }

    const noMultiSentInside = !/[.!?]\s+[A-ZÀ-ÖØ-Þ]/.test(line);
    const startsWithPronounOrGreeting = /^(?:je|j'|tu|il|elle|on|nous|vous|ils|elles|c'est|c’est|ce sont|merci|bonjour|bonsoir|salut)\b/i.test(line);
    const looksLikeExplicitSectionLabel = /^(?:texte|document|article|dialogue|chapitre|partie|leçon|lecture)\s*[0-9ivx]*\b/i.test(line);

    const noTerminalStop = !/[.!?…:;]$/.test(line) && line.length <= 55;
    const standaloneTitleWithPunct = (prevWasBlank || !seenContent)
      && hasMoreContentAhead
      && line.length <= 65
      && noMultiSentInside
      && !/[,;]$/.test(line)
      && (looksLikeExplicitSectionLabel || (!line.endsWith('.') && (nextIsBlank || !startsWithPronounOrGreeting)));

    const looksLikeHeading = !/^[-–—]/.test(line)
      && hasMoreContentAhead
      && noMultiSentInside
      && (noTerminalStop || standaloneTitleWithPunct);

    if (looksLikeHeading) {
      currentSection = line;
      prevWasBlank = false;
      seenContent = true;
      continue;
    }

    seenContent = true;
    prevWasBlank = false;
    if (line.length <= 130) {
      pushSentence(line, currentSection);
    } else {
      const parts = line.split(/(?<=[.!?])\s+(?=[A-ZÀ-ÖØ-ÞÉÈÊËÎÏÔÙÛÜÇ-])/);
      for (const part of parts) {
        if (part.trim()) pushSentence(part, currentSection);
      }
    }
  }

  return { sections: sectionsMap, sentences };
}

export function createArticleService({ db, content, llm = null, logger = null, rng = Math.random } = {}) {
  const sessions = new Map();

  function pruneSessions() {
    const now = Date.now();
    for (const [id, sess] of sessions) {
      if (now - sess.updated_at_ms > SESSION_TTL_MS) sessions.delete(id);
    }
  }

  function ensureSeeded() {
    try {
      const dismissed = db.prepare("SELECT value FROM settings WHERE key = 'article_seed_dismissed'").get();
      if (dismissed && dismissed.value === JSON.stringify('1')) return;
      if (dismissed && dismissed.value === '1') return;
    } catch { /* ignore */ }

    const seeds = Array.isArray(content?.articleReadingSeed?.articles)
      ? content.articleReadingSeed.articles
      : [];
    if (!seeds.length) return;

    const stmt = db.prepare(`
      INSERT OR IGNORE INTO article_analyses (
        id, lesson_no, title, source_type, raw_text, analysis_json,
        pinned_sentences_json, stage_status_json, model, provider, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', '{}', 'seed', 'seed', ?, ?)
    `);
    const ts = nowIso();
    for (const seed of seeds) {
      if (!seed?.id || !seed?.analysis) continue;
      stmt.run(
        String(seed.id),
        Number.isFinite(Number(seed.lesson_no)) ? Number(seed.lesson_no) : null,
        String(seed.title || '示例精读课文'),
        String(seed.source_type || 'seed'),
        String(seed.raw_text || ''),
        JSON.stringify(seed.analysis),
        ts,
        ts,
      );
    }
  }

  ensureSeeded();

  function stripLeadingFrenchArticle(raw) {
    let s = nfc(String(raw || '')).trim();
    s = s.replace(/^(?:de\s+la\s+|de\s+l['’]\s*|d['’]\s*|un\s+|une\s+|des\s+|les?\s+|la\s+|du\s+|l['’]\s*)/i, '').trim();
    return s;
  }

  function lessonWordIdFor(lessonNo, lemma) {
    const key = comparisonKey(lemma || 'word') || 'word';
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
    return `art-l${Number(lessonNo)}-${hash}`;
  }

  function buildLiveVocabContext() {
    const base = content?.buildLexicon ? content.buildLexicon({ maxLesson: 999 }) : { forms: new Set() };
    const known = new Set(base.forms || []);
    const exactKeys = new Set();
    const byLesson = new Map();
    for (const w of COMMON_FRENCH_STOPWORDS) {
      known.add(w);
      exactKeys.add(comparisonKey(w));
    }

    const addExact = (text) => {
      const k = comparisonKey(String(text || '').trim());
      if (k) exactKeys.add(k);
    };

    try {
      const wordRows = db.prepare(`
        SELECT id, lesson_id, lemma, feminine_form, plural_form, answer_display, kind
        FROM word_senses
        WHERE deleted_at IS NULL AND COALESCE(draft, 0) = 0
      `).all();
      for (const w of wordRows) {
        if (w.kind === 'proper') continue;
        addTokensToSet(known, w.lemma);
        addTokensToSet(known, w.feminine_form);
        addTokensToSet(known, w.plural_form);
        addTokensToSet(known, w.answer_display);
        addExact(w.lemma);
        addExact(w.feminine_form);
        addExact(w.plural_form);
        const bareDisp = stripLeadingFrenchArticle(w.answer_display);
        if (bareDisp) addExact(bareDisp);

        const lid = Number(w.lesson_id);
        if (Number.isInteger(lid) && lid >= 1 && lid < 90) {
          if (!byLesson.has(lid)) byLesson.set(lid, new Map());
          const map = byLesson.get(lid);
          const k1 = comparisonKey(w.lemma);
          const k2 = comparisonKey(bareDisp);
          const k3 = comparisonKey(w.answer_display);
          if (k1 && !map.has(k1)) map.set(k1, w.id);
          if (k2 && !map.has(k2)) map.set(k2, w.id);
          if (k3 && !map.has(k3)) map.set(k3, w.id);
        }
      }
      for (const r of db.prepare('SELECT form FROM word_forms').all()) addTokensToSet(known, r.form);
      for (const v of db.prepare('SELECT lemma FROM verbs').all()) {
        addTokensToSet(known, v.lemma);
        addExact(v.lemma);
      }
      for (const r of db.prepare('SELECT form FROM verb_forms').all()) {
        addTokensToSet(known, r.form);
        addExact(r.form);
      }
      for (const r of db.prepare('SELECT lemma, answer_display FROM drill_custom_words').all()) {
        addTokensToSet(known, r.lemma);
        addTokensToSet(known, r.answer_display);
        addExact(r.lemma);
        const bare = stripLeadingFrenchArticle(r.answer_display);
        if (bare) addExact(bare);
      }
    } catch { /* ignore */ }

    for (const it of content?.lesson97Seed?.items || []) {
      addTokensToSet(known, it.lemma);
      addTokensToSet(known, it.feminine_form);
      addTokensToSet(known, it.plural_form);
      addExact(it.lemma);
      addExact(it.feminine_form);
      addExact(it.plural_form);
      for (const acc of it.accepted || []) addTokensToSet(known, acc);
    }
    for (const it of content?.lesson98HousingSeed?.items || []) {
      addTokensToSet(known, it.lemma);
      addTokensToSet(known, it.answer_display);
      addExact(it.lemma);
      const bare = stripLeadingFrenchArticle(it.answer_display);
      if (bare) addExact(bare);
      for (const acc of it.accepted || []) addTokensToSet(known, acc);
    }
    for (const it of content?.supplementaryNounsSeed?.items || []) {
      addTokensToSet(known, it.lemma);
      addTokensToSet(known, it.plural_form);
      addExact(it.lemma);
      addExact(it.plural_form);
    }

    for (const w of content?.words || []) {
      if (w.kind === 'proper') continue;
      addTokensToSet(known, w.lemma);
      addTokensToSet(known, w.feminine_form);
      addTokensToSet(known, w.plural_form);
      addExact(w.lemma);
      addExact(w.feminine_form);
      addExact(w.plural_form);
      const pos = String(w.pos_raw || '');
      if (/^n\.|^adj\./i.test(pos)) {
        for (const baseTok of tokenizeFrench(w.lemma)) {
          if (baseTok.length < 2) continue;
          if (!/[sxz]$/.test(baseTok)) {
            if (/(eau|au|eu)$/.test(baseTok)) known.add(`${baseTok}x`);
            else known.add(`${baseTok}s`);
          }
          if (/^adj\./i.test(pos) && !baseTok.endsWith('e')) {
            known.add(`${baseTok}e`);
            known.add(`${baseTok}es`);
          }
        }
      }
    }

    const customWordIds = collectedWordIdSet();
    return { knownTokens: known, knownExactKeys: exactKeys, byLesson, customWordIds };
  }

  function buildKnownFormSet() {
    return buildLiveVocabContext().knownTokens;
  }

  function isTokenCovered(tok, knownTokens) {
    if (!tok || knownTokens.has(tok)) return true;
    if (tok.endsWith('s') && tok.length > 2 && knownTokens.has(tok.slice(0, -1))) return true;
    if (tok.endsWith('e') && tok.length > 2 && knownTokens.has(tok.slice(0, -1))) return true;
    return false;
  }

  function evaluateVocabEntry(v, lessonNo, vocabCtx) {
    const rawLemma = String(v?.lemma || v?.surface || '').trim();
    const bare = stripLeadingFrenchArticle(rawLemma);
    const kLemma = comparisonKey(rawLemma);
    const kBare = comparisonKey(bare);

    let isKnown = vocabCtx.knownExactKeys.has(kLemma) || (kBare && vocabCtx.knownExactKeys.has(kBare));
    if (!isKnown) {
      const tokens = tokenizeFrench(bare || rawLemma || v?.surface || '');
      if (tokens.length > 0 && tokens.every((t) => isTokenCovered(t, vocabCtx.knownTokens))) {
        isKnown = true;
      }
    }

    const hasMainLesson = Number.isInteger(lessonNo) && lessonNo >= 1 && lessonNo < 90;
    const targetLessonNo = hasMainLesson ? lessonNo : 98;
    let collected = false;
    let targetWordId = customWordIdFor(rawLemma);

    if (hasMainLesson) {
      const lessonMap = vocabCtx.byLesson.get(lessonNo);
      const hitId = (lessonMap && (lessonMap.get(kLemma) || (kBare && lessonMap.get(kBare)))) || null;
      if (hitId) {
        collected = true;
        targetWordId = hitId;
      } else {
        targetWordId = lessonWordIdFor(lessonNo, bare || rawLemma);
      }
    } else {
      collected = vocabCtx.customWordIds.has(targetWordId);
    }

    return {
      ...v,
      is_unknown: !isKnown,
      collected,
      custom_word_id: targetWordId,
      target_lesson_no: targetLessonNo,
    };
  }

  function evaluateAnalysisVocab(analysis, lessonNo, vocabCtx) {
    const rawList = Array.isArray(analysis?.vocab_list) ? analysis.vocab_list : [];
    const evalVocabList = rawList.map((v) => evaluateVocabEntry(v, lessonNo, vocabCtx));
    const byKey = new Map();
    const usedIds = new Set();

    const registerItem = (v) => {
      if (v.id) usedIds.add(String(v.id));
      const keys = [
        comparisonKey(v.lemma || v.surface),
        comparisonKey(stripLeadingFrenchArticle(v.lemma || v.surface)),
        comparisonKey(v.surface),
      ].filter(Boolean);
      for (const k of keys) {
        if (!byKey.has(k)) byKey.set(k, v);
      }
    };

    for (const v of evalVocabList) {
      if (!Array.isArray(v.sentence_indices)) v.sentence_indices = [];
      registerItem(v);
    }

    const sentences = (Array.isArray(analysis?.sentences) ? analysis.sentences : []).map((s) => {
      const sentIdx = Number(s.index);
      const nextVocab = (Array.isArray(s.vocab) ? s.vocab : []).map((sv) => {
        const svLemma = String(sv?.lemma || sv?.surface || '').trim();
        const svSurface = String(sv?.surface || svLemma).trim();
        const lookupKeys = [
          comparisonKey(svLemma),
          comparisonKey(stripLeadingFrenchArticle(svLemma)),
          comparisonKey(svSurface),
        ].filter(Boolean);

        let master = null;
        for (const k of lookupKeys) {
          if (byKey.has(k)) {
            master = byKey.get(k);
            break;
          }
        }

        if (!master && svLemma) {
          const basisKey = comparisonKey(svLemma) || 'word';
          let synthId = `av_s_${crypto.createHash('sha256').update(basisKey).digest('hex').slice(0, 8)}`;
          while (usedIds.has(synthId)) synthId = `${synthId}_x`;
          const pos = String(sv?.pos || 'expr.').trim();
          const gender = ['m', 'f', 'none'].includes(String(sv?.gender || 'none')) ? String(sv.gender) : 'none';
          const answerDisplay = String(sv?.answer_display || svLemma || svSurface).trim();
          const isSingleNoun = /^n\./i.test(pos) && (gender === 'm' || gender === 'f')
            && !/\s/.test(stripLeadingFrenchArticle(svLemma));
          const meaningZh = String(sv?.meaning_zh || '').trim() || svLemma;
          const zhSynonyms = Array.isArray(sv?.zh_synonyms) && sv.zh_synonyms.length
            ? sv.zh_synonyms.map((x) => String(x || '').trim()).filter(Boolean)
            : meaningZh.split(/[，,、；;/]+/).map((x) => x.trim()).filter(Boolean);
          const acceptedFr = Array.isArray(sv?.accepted_fr) && sv.accepted_fr.length
            ? sv.accepted_fr.map((x) => String(x || '').trim()).filter(Boolean)
            : [...new Set([answerDisplay, svSurface, svLemma].filter(Boolean))];

          const synthesized = evaluateVocabEntry({
            id: synthId,
            surface: svSurface,
            lemma: svLemma,
            answer_display: answerDisplay,
            pos,
            gender,
            meaning_zh: meaningZh,
            zh_synonyms: zhSynonyms,
            accepted_fr: acceptedFr,
            is_unknown: sv?.is_unknown !== false,
            grading_rule: isSingleNoun ? 'noun_article' : 'relaxed_phrase',
            note_zh: String(sv?.note_zh || '').trim(),
            sentence_indices: Number.isInteger(sentIdx) && sentIdx > 0 ? [sentIdx] : [],
          }, lessonNo, vocabCtx);

          evalVocabList.push(synthesized);
          registerItem(synthesized);
          master = synthesized;
        } else if (master && Number.isInteger(sentIdx) && sentIdx > 0 && !master.sentence_indices.includes(sentIdx)) {
          master.sentence_indices.push(sentIdx);
        }

        const evaluated = evaluateVocabEntry(sv, lessonNo, vocabCtx);
        return {
          ...evaluated,
          vocab_id: master?.id || null,
          is_unknown: master ? master.is_unknown : evaluated.is_unknown,
          collected: master ? master.collected : evaluated.collected,
          custom_word_id: master ? master.custom_word_id : evaluated.custom_word_id,
          target_lesson_no: master ? master.target_lesson_no : evaluated.target_lesson_no,
        };
      });

      return {
        ...s,
        vocab: nextVocab,
      };
    });

    return {
      ...analysis,
      sentences,
      vocab_list: evalVocabList,
    };
  }

  function detectUnknownTokens(sentenceFr, knownForms) {
    const clean = String(sentenceFr || '');
    const tokens = tokenizeFrench(clean);
    const out = [];
    const seen = new Set();
    for (const tok of tokens) {
      if (!tok || tok.length <= 2) continue;
      if (/^\d+$/.test(tok)) continue;
      if (seen.has(tok) || knownForms.has(tok)) continue;
      // 简单复数/阴性词尾回退检查
      if (tok.endsWith('s') && knownForms.has(tok.slice(0, -1))) continue;
      if (tok.endsWith('e') && knownForms.has(tok.slice(0, -1))) continue;
      // 句中首字母大写的专有名词（且非句首或破折号后第一词）不做超纲候选
      const capMatch = clean.match(/\b([A-ZÀ-ÖØ-Þ][A-Za-zÀ-ÿ'-]*)\b/g) || [];
      const isNonInitialCapital = capMatch.some((m) => {
        if (m.toLowerCase() !== tok) return false;
        const pos = clean.indexOf(m);
        if (pos === 0) return false;
        const before = clean.slice(Math.max(0, pos - 3), pos);
        return !/(^|[.!?]\s*|\-\s*)$/.test(before);
      });
      if (isNonInitialCapital) continue;
      seen.add(tok);
      out.push(tok);
    }
    return out;
  }

  function customWordIdFor(lemma) {
    const key = comparisonKey(lemma || 'word') || 'word';
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
    return `l98-art-${hash}`;
  }

  function collectedWordIdSet(articleId = null) {
    const set = new Set();
    try {
      const rows = articleId
        ? db.prepare('SELECT word_id, lemma FROM drill_custom_words WHERE article_id = ?').all(articleId)
        : db.prepare('SELECT word_id, lemma FROM drill_custom_words').all();
      for (const r of rows) {
        set.add(r.word_id);
        set.add(customWordIdFor(r.lemma));
      }
    } catch { /* ignore */ }
    return set;
  }

  function summarizeRow(row, vocabCtx = null) {
    const rawAnalysis = safeJsonParse(row.analysis_json, {});
    const lessonNo = row.lesson_no === null || row.lesson_no === undefined ? null : Number(row.lesson_no);
    const analysis = vocabCtx ? evaluateAnalysisVocab(rawAnalysis, lessonNo, vocabCtx) : rawAnalysis;
    const sections = Array.isArray(analysis.sections) ? analysis.sections : [];
    const sectionTitles = sections.map((s) => String(s?.title || '').trim()).filter(Boolean);
    const sentences = Array.isArray(analysis.sentences) ? analysis.sentences : [];
    const vocabList = Array.isArray(analysis.vocab_list) ? analysis.vocab_list : [];
    const pinned = safeJsonParse(row.pinned_sentences_json, []);
    const pinnedSet = new Set(Array.isArray(pinned) ? pinned.map((n) => Number(n)) : []);
    const stageStatus = safeJsonParse(row.stage_status_json, {});
    const keyCount = sentences.filter((s) => s.is_key_sentence || pinnedSet.has(Number(s.index))).length;
    const clozeCount = sentences.filter((s) => s.cloze?.prompt_fr?.includes('___') && s.cloze?.answer).length;
    const unknownCount = vocabList.filter((v) => v.is_unknown !== false).length;

    return {
      id: row.id,
      lesson_no: lessonNo,
      title: row.title,
      source_type: row.source_type || 'text',
      summary_zh: analysis.summary_zh || '',
      section_titles: sectionTitles,
      section_count: sections.length,
      sentence_count: sentences.length,
      vocab_count: vocabList.length,
      unknown_vocab_count: unknownCount,
      cloze_count: clozeCount,
      key_sentence_count: keyCount,
      stage_status: {
        stage1_cleared: Boolean(stageStatus.stage1_cleared),
        stage2_cleared: Boolean(stageStatus.stage2_cleared),
        stage3_cleared: Boolean(stageStatus.stage3_cleared),
      },
      model: row.model || '',
      provider: row.provider || '',
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function listArticles() {
    ensureSeeded();
    const vocabCtx = buildLiveVocabContext();
    const rows = db.prepare(`
      SELECT * FROM article_analyses
      ORDER BY CASE WHEN lesson_no IS NULL THEN 9999 ELSE lesson_no END ASC, created_at ASC
    `).all();
    const articles = rows.map((r) => summarizeRow(r, vocabCtx));

    const byLesson = new Map();
    for (const a of articles) {
      if (a.lesson_no) {
        if (!byLesson.has(a.lesson_no)) byLesson.set(a.lesson_no, []);
        byLesson.get(a.lesson_no).push(a);
      }
    }
    const maxSlot = Math.max(11, ...[...byLesson.keys()]);
    const lessonSlots = [];
    for (let n = 1; n <= maxSlot; n += 1) {
      const list = byLesson.get(n) || [];
      const first = list[0] || null;
      const sectionCount = list.reduce((sum, a) => sum + Math.max(1, a.section_titles.length), 0);
      const allCleared = list.length > 0 && list.every((a) => (
        a.stage_status.stage1_cleared && a.stage_status.stage2_cleared && a.stage_status.stage3_cleared
      ));
      lessonSlots.push({
        lesson_no: n,
        occupied: list.length > 0,
        article_count: list.length,
        section_count: sectionCount,
        article_id: first?.id || null,
        title: first?.title || null,
        titles: list.map((a) => a.title),
        stage_status: first?.stage_status || null,
        all_cleared: allCleared,
        articles: list.map((a) => ({
          id: a.id,
          title: a.title,
          section_titles: a.section_titles,
          sentence_count: a.sentence_count,
          stage_status: a.stage_status,
        })),
      });
    }

    const providerStat = llm?.providerStatus?.() || { active_provider: 'gemini', vision_available: false };
    return {
      articles,
      lesson_slots: lessonSlots,
      llm_available: Boolean(llm?.available?.()),
      vision_available: Boolean(llm?.visionAvailable?.()),
      active_provider: providerStat.active_provider || 'gemini',
    };
  }

  function getArticle(id) {
    ensureSeeded();
    const row = db.prepare('SELECT * FROM article_analyses WHERE id = ?').get(String(id || ''));
    if (!row) throw Object.assign(new Error('article_not_found'), { status: 404 });
    const vocabCtx = buildLiveVocabContext();
    const rawAnalysis = safeJsonParse(row.analysis_json, { summary_zh: '', sections: [], sentences: [], vocab_list: [] });
    const lessonNo = row.lesson_no === null || row.lesson_no === undefined ? null : Number(row.lesson_no);
    const analysis = evaluateAnalysisVocab(rawAnalysis, lessonNo, vocabCtx);
    const pinned = safeJsonParse(row.pinned_sentences_json, []);
    const stageStatus = safeJsonParse(row.stage_status_json, {});
    const quizRuns = db.prepare(`
      SELECT id, stage, total_items, total_attempts, wrong_count, passed, duration_ms, created_at
      FROM article_quiz_runs WHERE article_id = ? ORDER BY created_at DESC LIMIT 10
    `).all(row.id);

    const siblingRows = row.lesson_no !== null && row.lesson_no !== undefined
      ? db.prepare('SELECT * FROM article_analyses WHERE lesson_no = ? ORDER BY created_at ASC').all(Number(row.lesson_no))
      : [];
    const lessonSiblings = siblingRows.map((r) => summarizeRow(r, vocabCtx)).map((s) => ({
      id: s.id,
      title: s.title,
      section_titles: s.section_titles,
      sentence_count: s.sentence_count,
      stage_status: s.stage_status,
    }));

    return {
      ...summarizeRow(row, vocabCtx),
      raw_text: row.raw_text,
      pinned_sentences: Array.isArray(pinned) ? pinned.map((n) => Number(n)) : [],
      lesson_siblings: lessonSiblings,
      stage_status: {
        stage1_cleared: Boolean(stageStatus.stage1_cleared),
        stage2_cleared: Boolean(stageStatus.stage2_cleared),
        stage3_cleared: Boolean(stageStatus.stage3_cleared),
      },
      analysis: {
        summary_zh: analysis.summary_zh || '',
        sections: Array.isArray(analysis.sections) ? analysis.sections : [],
        sentences: Array.isArray(analysis.sentences) ? analysis.sentences : [],
        vocab_list: Array.isArray(analysis.vocab_list) ? analysis.vocab_list : [],
      },
      quiz_runs: quizRuns,
    };
  }

  async function ocrImages({ images = [], requestId } = {}) {
    const clean = (Array.isArray(images) ? images : [])
      .map((u) => String(u || '').trim())
      .filter((u) => u.startsWith('data:image/'))
      .slice(0, 4);
    if (!clean.length) {
      throw Object.assign(new Error('article_ocr_images_required'), { status: 400 });
    }
    if (!llm?.visionAvailable?.()) {
      throw Object.assign(new Error(llm?.available?.() ? 'gemini_key_required_for_photo' : 'llm_unavailable'), { status: 503 });
    }
    const res = await llm.extractArticleFromImages({ images: clean, requestId });
    if (!res?.available) {
      throw Object.assign(new Error(res?.reason || 'article_ocr_failed'), { status: 503 });
    }
    return {
      title: res.data.title || '',
      raw_text: res.data.raw_text || '',
      warnings_zh: res.data.warnings_zh || [],
      mock: Boolean(res.mock),
      model: res.model || '',
    };
  }

  function buildVocabListFromSentences(sentences) {
    const map = new Map();
    for (const s of sentences) {
      for (const v of Array.isArray(s.vocab) ? s.vocab : []) {
        const lemma = String(v.lemma || v.surface || '').trim();
        const key = comparisonKey(lemma);
        if (!key) continue;
        if (!map.has(key)) {
          const id = `av_${map.size + 1}`;
          const pos = String(v.pos || 'expr.').trim();
          const gender = ['m', 'f', 'none'].includes(String(v.gender || 'none')) ? String(v.gender || 'none') : 'none';
          const answerDisplay = String(v.answer_display || lemma).trim();
          const isSingleNoun = /^n\./i.test(pos) && (gender === 'm' || gender === 'f') && !/\s/.test(lemma);
          const accepted = Array.isArray(v.accepted_fr) && v.accepted_fr.length
            ? v.accepted_fr.map((x) => String(x || '').trim()).filter(Boolean)
            : [...new Set([answerDisplay, String(v.surface || '').trim(), lemma].filter(Boolean))];
          const meaningZh = String(v.meaning_zh || '').trim();
          const zhSynonyms = Array.isArray(v.zh_synonyms) && v.zh_synonyms.length
            ? v.zh_synonyms.map((x) => String(x || '').trim()).filter(Boolean)
            : meaningZh.split(/[，,、；;/]+/).map((x) => x.trim()).filter(Boolean);

          map.set(key, {
            id,
            surface: String(v.surface || lemma).trim(),
            lemma,
            answer_display: answerDisplay,
            pos,
            gender,
            meaning_zh: meaningZh || lemma,
            zh_synonyms: zhSynonyms,
            accepted_fr: accepted,
            is_unknown: v.is_unknown !== false,
            grading_rule: isSingleNoun ? 'noun_article' : 'relaxed_phrase',
            note_zh: String(v.note_zh || '').trim(),
            sentence_indices: [s.index],
          });
        } else {
          const existing = map.get(key);
          if (!existing.sentence_indices.includes(s.index)) existing.sentence_indices.push(s.index);
          if (v.is_unknown !== false) existing.is_unknown = true;
        }
      }
    }
    return [...map.values()];
  }

  async function createArticle({
    title = '',
    lessonNo = null,
    rawText = '',
    sectionsInput = null,
    sourceType = 'text',
    requestId,
  } = {}) {
    const structuredEntries = Array.isArray(sectionsInput)
      ? sectionsInput
        .map((entry) => ({
          title: truncate(String(entry?.title || '').trim(), 80),
          raw_text: String(entry?.raw_text || '').trim(),
        }))
        .filter((entry) => entry.raw_text.length >= 4)
      : [];

    let cleanText = '';
    let sections = [];
    let sentences = [];

    if (structuredEntries.length) {
      const combinedParts = [];
      for (const entry of structuredEntries) {
        const sub = splitArticleText(entry.raw_text);
        if (!sub.sentences.length) continue;
        combinedParts.push(entry.title ? `${entry.title}\n${entry.raw_text}` : entry.raw_text);
        for (const s of sub.sentences) {
          if (sentences.length >= MAX_SENTENCES) break;
          const idx = sentences.length + 1;
          const secName = entry.title || s.section || '';
          sentences.push({
            ...s,
            index: idx,
            section: secName,
          });
          if (secName) {
            const lastSec = sections[sections.length - 1];
            if (!lastSec || lastSec.title !== secName) {
              sections.push({ title: secName, start_index: idx, end_index: idx });
            } else {
              lastSec.end_index = idx;
            }
          }
        }
      }
      cleanText = truncate(combinedParts.join('\n\n'), 15000);
    } else {
      cleanText = truncate(String(rawText || '').trim(), 15000);
      if (cleanText.length < 6) {
        throw Object.assign(new Error('article_text_too_short'), { status: 400 });
      }
      ({ sections, sentences } = splitArticleText(cleanText));
    }

    if (cleanText.length < 6) {
      throw Object.assign(new Error('article_text_too_short'), { status: 400 });
    }
    if (!sentences.length) {
      throw Object.assign(new Error('article_no_sentences'), { status: 400 });
    }
    if (!llm?.available?.()) {
      throw Object.assign(new Error('llm_unavailable'), { status: 503 });
    }

    const parsedLesson = Number.isFinite(Number(lessonNo)) && Number(lessonNo) > 0
      ? Math.round(Number(lessonNo))
      : null;

    const autoSectionLabel = sections.map((s) => s.title).filter(Boolean).slice(0, 3).join(' / ');
    const cleanTitle = truncate(
      String(title || '').trim()
      || (parsedLesson ? `第 ${parsedLesson} 课 · ${autoSectionLabel || '课文精读'}` : (autoSectionLabel || sentences[0].fr.slice(0, 32))),
      120,
    );

    const knownForms = buildKnownFormSet();
    const unknownCandidatesBySentence = {};
    for (const s of sentences) {
      unknownCandidatesBySentence[s.index] = detectUnknownTokens(s.fr, knownForms);
    }

    const analyzedByIndex = new Map();
    const summaryParts = [];
    let usedModel = '';
    let usedProvider = '';

    const BISECT_RETRY_CODES = new Set([
      'llm_json_parse',
      'llm_output_truncated',
      'llm_schema_invalid',
      'llm_timeout',
    ]);

    async function analyzeChunkWithBisect(chunk) {
      try {
        const res = await llm.analyzeArticleChunk({
          title: cleanTitle,
          chunkSentences: chunk,
          unknownCandidatesBySentence,
          requestId,
        });
        if (!res?.available) {
          throw Object.assign(new Error(res?.reason || 'article_analysis_failed'), { status: 502 });
        }
        return [{ chunk, res }];
      } catch (error) {
        if (chunk.length > 1 && BISECT_RETRY_CODES.has(error?.message)) {
          logger?.warn('articles.chunk.bisect', {
            module: 'articles',
            requestId,
            data: { chunk_len: chunk.length, reason: error.message },
          });
          const mid = Math.ceil(chunk.length / 2);
          const left = await analyzeChunkWithBisect(chunk.slice(0, mid));
          const right = await analyzeChunkWithBisect(chunk.slice(mid));
          return [...left, ...right];
        }
        throw error;
      }
    }

    for (let offset = 0; offset < sentences.length; offset += CHUNK_SIZE) {
      const topChunk = sentences.slice(offset, offset + CHUNK_SIZE);
      const subResults = await analyzeChunkWithBisect(topChunk);
      for (const { chunk, res } of subResults) {
        if (res.model) usedModel = res.model;
        if (res.provider) usedProvider = res.provider;
        if (res.data?.summary_zh) summaryParts.push(String(res.data.summary_zh).trim());

        const returned = Array.isArray(res.data?.sentences) ? res.data.sentences : [];
        for (let i = 0; i < chunk.length; i += 1) {
          const orig = chunk[i];
          const aiItem = returned.find((r) => Number(r?.index) === orig.index) || returned[i] || {};
          const aiVocab = Array.isArray(aiItem.vocab) ? aiItem.vocab : [];
          const cleanVocab = aiVocab.map((v, vIdx) => ({
            id: `s${orig.index}_v${vIdx + 1}`,
            surface: String(v?.surface || v?.lemma || '').trim(),
            lemma: String(v?.lemma || v?.surface || '').trim(),
            answer_display: String(v?.answer_display || v?.lemma || v?.surface || '').trim(),
            pos: String(v?.pos || 'expr.').trim(),
            gender: ['m', 'f', 'none'].includes(String(v?.gender || 'none')) ? String(v?.gender || 'none') : 'none',
            meaning_zh: String(v?.meaning_zh || '').trim(),
            zh_synonyms: Array.isArray(v?.zh_synonyms) ? v.zh_synonyms : [],
            accepted_fr: Array.isArray(v?.accepted_fr) ? v.accepted_fr : [],
            is_unknown: v?.is_unknown !== false,
            is_phrase: Boolean(v?.is_phrase),
            note_zh: String(v?.note_zh || '').trim(),
          })).filter((v) => v.surface && v.meaning_zh);

          const aiGrammar = Array.isArray(aiItem.grammar_points) ? aiItem.grammar_points : [];
          const cleanGrammar = aiGrammar.map((g) => ({
            title: String(g?.title || '').trim(),
            span: String(g?.span || '').trim(),
            explanation_zh: String(g?.explanation_zh || '').trim(),
          })).filter((g) => g.title && g.explanation_zh);

          const rawCloze = aiItem.cloze && typeof aiItem.cloze === 'object' ? aiItem.cloze : null;
          const cleanCloze = (rawCloze && String(rawCloze.prompt_fr || '').includes('___') && String(rawCloze.answer || '').trim())
            ? {
              prompt_fr: String(rawCloze.prompt_fr).trim(),
              answer: String(rawCloze.answer).trim(),
              accepted: Array.isArray(rawCloze.accepted) && rawCloze.accepted.length
                ? [...new Set([String(rawCloze.answer).trim(), ...rawCloze.accepted.map((x) => String(x || '').trim()).filter(Boolean)])]
                : [String(rawCloze.answer).trim()],
              hint_zh: String(rawCloze.hint_zh || '').trim(),
              focus: ['vocab', 'grammar', 'prep', 'phrase'].includes(rawCloze.focus) ? rawCloze.focus : 'grammar',
            }
            : null;

          analyzedByIndex.set(orig.index, {
            index: orig.index,
            section: orig.section || '',
            speaker: orig.speaker || '',
            fr: orig.fr,
            zh: String(aiItem.zh || '').trim() || orig.fr,
            is_key_sentence: Boolean(aiItem.is_key_sentence),
            key_reason_zh: String(aiItem.key_reason_zh || '').trim(),
            vocab: cleanVocab,
            grammar_points: cleanGrammar,
            cloze: cleanCloze,
          });
        }
      }
    }

    const mergedSentences = sentences.map((s) => analyzedByIndex.get(s.index));
    const vocabList = buildVocabListFromSentences(mergedSentences);
    const analysis = {
      summary_zh: [...new Set(summaryParts.filter(Boolean))].join(' '),
      sections,
      sentences: mergedSentences,
      vocab_list: vocabList,
    };

    const id = `art_${crypto.randomUUID().slice(0, 12)}`;
    const ts = nowIso();
    db.prepare(`
      INSERT INTO article_analyses (
        id, lesson_no, title, source_type, raw_text, analysis_json,
        pinned_sentences_json, stage_status_json, model, provider, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', '{}', ?, ?, ?, ?)
    `).run(
      id,
      parsedLesson,
      cleanTitle,
      sourceType === 'photo' ? 'photo' : 'text',
      cleanText,
      JSON.stringify(analysis),
      usedModel,
      usedProvider,
      ts,
      ts,
    );

    logger?.info('articles.create', {
      module: 'articles',
      data: { id, lesson_no: parsedLesson, sentences: mergedSentences.length, vocab: vocabList.length },
    });

    return getArticle(id);
  }

  function updateArticle(id, { title, lessonNo, pinnedSentences } = {}) {
    const existing = db.prepare('SELECT * FROM article_analyses WHERE id = ?').get(String(id || ''));
    if (!existing) throw Object.assign(new Error('article_not_found'), { status: 404 });

    const nextTitle = title !== undefined
      ? truncate(String(title || '').trim(), 120) || existing.title
      : existing.title;
    const nextLesson = lessonNo !== undefined
      ? (lessonNo === null || lessonNo === '' ? null : (Number.isFinite(Number(lessonNo)) && Number(lessonNo) > 0 ? Math.round(Number(lessonNo)) : existing.lesson_no))
      : existing.lesson_no;
    const nextPinned = pinnedSentences !== undefined
      ? JSON.stringify(
        [...new Set((Array.isArray(pinnedSentences) ? pinnedSentences : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
          .sort((a, b) => a - b),
      )
      : existing.pinned_sentences_json;

    db.prepare(`
      UPDATE article_analyses
      SET title = ?, lesson_no = ?, pinned_sentences_json = ?, updated_at = ?
      WHERE id = ?
    `).run(nextTitle, nextLesson, nextPinned, nowIso(), existing.id);

    return getArticle(existing.id);
  }

  function deleteArticle(id) {
    const existing = db.prepare('SELECT id FROM article_analyses WHERE id = ?').get(String(id || ''));
    if (!existing) throw Object.assign(new Error('article_not_found'), { status: 404 });
    db.prepare('DELETE FROM article_quiz_runs WHERE article_id = ?').run(existing.id);
    db.prepare('DELETE FROM article_analyses WHERE id = ?').run(existing.id);
    if (existing.id === 'seed-lesson-11') {
      db.prepare("INSERT INTO settings (key, value) VALUES ('article_seed_dismissed', '\"1\"') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    }
    return { deleted: true, id: existing.id };
  }

  function reEvaluateArticle(articleId) {
    ensureSeeded();
    const row = db.prepare('SELECT * FROM article_analyses WHERE id = ?').get(String(articleId || ''));
    if (!row) throw Object.assign(new Error('article_not_found'), { status: 404 });
    const rawAnalysis = safeJsonParse(row.analysis_json, { summary_zh: '', sections: [], sentences: [], vocab_list: [] });
    const unknownBefore = (Array.isArray(rawAnalysis.vocab_list) ? rawAnalysis.vocab_list : [])
      .filter((v) => v.is_unknown !== false).length;
    const lessonNo = row.lesson_no === null || row.lesson_no === undefined ? null : Number(row.lesson_no);
    const vocabCtx = buildLiveVocabContext();
    const evaluated = evaluateAnalysisVocab(rawAnalysis, lessonNo, vocabCtx);
    const storedVocabList = evaluated.vocab_list.map(({ collected, target_lesson_no, ...rest }) => rest);
    const storedSentences = evaluated.sentences.map((s) => ({
      ...s,
      vocab: (s.vocab || []).map(({ collected, custom_word_id, target_lesson_no, ...rest }) => rest),
    }));
    const persisted = {
      ...rawAnalysis,
      sentences: storedSentences,
      vocab_list: storedVocabList,
    };
    db.prepare('UPDATE article_analyses SET analysis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(persisted), nowIso(), row.id);
    const updated = getArticle(row.id);
    return {
      ...updated,
      unknown_before: unknownBefore,
      unknown_after: updated.unknown_vocab_count,
    };
  }

  function inferLessonPosLabel(pos, gender) {
    if (/^v\./i.test(pos)) return '动词';
    if (/^adj\./i.test(pos)) return '形容词';
    if (/^adv\./i.test(pos)) return '副词';
    if (/^pr[ée]p\./i.test(pos)) return '介词';
    if (/^n\./i.test(pos)) {
      if (gender === 'f') return '名词（阴性）';
      if (gender === 'm') return '名词（阳性）';
      return '名词';
    }
    return '短语/表达';
  }

  function collectVocabToDrill(articleId, { vocabIds = [] } = {}) {
    const article = getArticle(articleId);
    const list = article.analysis.vocab_list || [];
    const targetSet = Array.isArray(vocabIds) && vocabIds.length
      ? new Set(vocabIds.map((x) => String(x)))
      : null;

    const targets = targetSet
      ? list.filter((v) => targetSet.has(v.id))
      : list.filter((v) => v.is_unknown !== false && !v.collected);

    const hasMainLesson = Number.isInteger(article.lesson_no) && article.lesson_no >= 1 && article.lesson_no < 90;
    const targetLessonNo = hasMainLesson ? article.lesson_no : 98;
    const targetLabel = hasMainLesson ? `第 ${article.lesson_no} 课` : '第 98 课「课文生词」';

    if (!targets.length) {
      return {
        added_count: 0,
        total_collected: 0,
        collected_word_ids: [],
        target_lesson_no: targetLessonNo,
        target_label: targetLabel,
        article,
      };
    }

    const ts = nowIso();
    const collectedIds = [];
    let addedCount = 0;

    if (hasMainLesson) {
      const lessonNo = article.lesson_no;
      withTransaction(db, () => {
        db.prepare(`
          INSERT OR IGNORE INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
          VALUES (?, ?, ?, '[]', 1, ?, 'canonical')
        `).run(lessonNo, `第 ${lessonNo} 课`, `第 ${lessonNo} 课`, ts);

        const maxOrderRow = db.prepare(`
          SELECT COALESCE(MAX(in_lesson_order), 0) AS max_order
          FROM word_senses WHERE lesson_id = ?
        `).get(lessonNo);
        let nextOrder = Number(maxOrderRow?.max_order || 0);

        const findById = db.prepare('SELECT id FROM word_senses WHERE id = ? AND deleted_at IS NULL');
        const findByNKey = db.prepare('SELECT id FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL');
        const existingLessonRows = db.prepare(`
          SELECT id, lemma, answer_display FROM word_senses WHERE lesson_id = ? AND deleted_at IS NULL
        `).all(lessonNo);
        const existingLessonKeys = new Map();
        for (const r of existingLessonRows) {
          const k1 = comparisonKey(r.lemma);
          const k2 = comparisonKey(stripLeadingFrenchArticle(r.answer_display));
          if (k1) existingLessonKeys.set(k1, r.id);
          if (k2 && !existingLessonKeys.has(k2)) existingLessonKeys.set(k2, r.id);
        }

        const insertWord = db.prepare(`
          INSERT INTO word_senses (
            id, lesson_id, in_lesson_order, lemma, pos_raw, pos_label, kind, entry_type,
            gender, gender_applicable, article_mode, answer_display, accepted_json,
            accepted_article_variants, sense_zh, grammar_tags, source, content_origin,
            h_aspire, h_aspire_state, note, phrase, content_status, review_status,
            enrichment_status, draft, natural_key, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, '[]', 'canonical', 'article_collect',
            0, ?, ?, ?, 'ready', 'active',
            'not_needed', 0, ?, ?
          )
        `);
        const deleteForms = db.prepare('DELETE FROM word_forms WHERE word_id = ?');
        const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');

        for (const v of targets) {
          const rawLemma = String(v.lemma || v.surface || '').trim();
          const pos = String(v.pos || 'expr.').trim();
          const gender = ['m', 'f', 'none'].includes(String(v.gender || 'none')) ? String(v.gender || 'none') : 'none';
          const isSingleNoun = /^n\./i.test(pos) && (gender === 'm' || gender === 'f') && !/\s/.test(stripLeadingFrenchArticle(rawLemma));
          const bareLemma = isSingleNoun ? (stripLeadingFrenchArticle(rawLemma) || rawLemma) : rawLemma;
          const isPhrase = /\s/.test(bareLemma) || /^loc|^expr/i.test(pos);
          const wid = lessonWordIdFor(lessonNo, bareLemma);
          const nkey = wordNaturalKey(lessonNo, bareLemma, pos);

          const existingHit = findById.get(wid)
            || findByNKey.get(nkey)
            || existingLessonKeys.get(comparisonKey(bareLemma))
            || existingLessonKeys.get(comparisonKey(rawLemma));
          if (existingHit) {
            const hitId = typeof existingHit === 'string' ? existingHit : existingHit.id;
            collectedIds.push(hitId);
            continue;
          }

          let articleMode = 'none';
          let answerDisplay = String(v.answer_display || v.surface || bareLemma).trim();
          let articleVariants = [];
          if (isSingleNoun) {
            const isPlural = /\.pl\.$/i.test(pos);
            articleMode = isPlural ? 'les' : (/^(?:le|la|les)\s+/i.test(answerDisplay) && !elidesNoun(bareLemma, false) ? 'def' : 'indef');
            if (!/^(?:un|une|des|le|la|les|l['’])/i.test(answerDisplay)) {
              answerDisplay = isPlural ? `les ${bareLemma}` : `${gender === 'f' ? 'une' : 'un'} ${bareLemma}`;
            }
            articleVariants = nounAcceptedAnswers({
              kind: 'word',
              pos_raw: pos,
              lemma: bareLemma,
              gender,
              article_mode: articleMode,
              h_aspire: false,
              h_aspire_state: /^[hH]/.test(bareLemma) ? 'false' : 'not_applicable',
              answer_display: answerDisplay,
              accepted: Array.isArray(v.accepted_fr) ? v.accepted_fr : [],
            });
            if (elidesNoun(bareLemma, false) && !/^l['’]/i.test(answerDisplay)) {
              articleVariants = articleVariants.filter((x) => !/^l['’]/i.test(String(x).trim()));
            }
          }

          const accepted = [...new Set([
            answerDisplay,
            ...(Array.isArray(v.accepted_fr) ? v.accepted_fr : []),
            ...articleVariants,
            bareLemma,
            v.surface,
          ].map((x) => String(x || '').trim()).filter(Boolean))];

          nextOrder += 1;
          const hState = /^[hH]/.test(bareLemma) ? 'false' : 'not_applicable';
          insertWord.run(
            wid,
            lessonNo,
            nextOrder,
            bareLemma,
            pos,
            inferLessonPosLabel(pos, gender),
            isPhrase ? 'phrase' : 'word',
            isPhrase ? 'phrase' : 'word',
            isSingleNoun ? gender : null,
            isSingleNoun ? 1 : 0,
            articleMode,
            answerDisplay,
            JSON.stringify(accepted),
            articleVariants.length ? JSON.stringify(articleVariants) : null,
            String(v.meaning_zh || bareLemma).trim(),
            hState,
            String(v.note_zh || '').trim(),
            isPhrase ? 1 : 0,
            nkey,
            ts,
          );
          deleteForms.run(wid);
          insertForm.run(wid, bareLemma, 'lemma');
          if (v.surface && comparisonKey(v.surface) !== comparisonKey(bareLemma)) {
            insertForm.run(wid, v.surface, 'surface');
          }
          existingLessonKeys.set(comparisonKey(bareLemma), wid);
          collectedIds.push(wid);
          addedCount += 1;
        }
      });

      if (addedCount > 0 && content) hydrateContentFromDb(content, db);
      const totalRow = db.prepare(`
        SELECT COUNT(*) AS n FROM word_senses
        WHERE lesson_id = ? AND deleted_at IS NULL AND content_origin = 'article_collect'
      `).get(lessonNo);
      const refreshed = reEvaluateArticle(article.id);
      return {
        added_count: addedCount,
        total_collected: Number(totalRow?.n || 0),
        collected_word_ids: collectedIds,
        target_lesson_no: lessonNo,
        target_label: targetLabel,
        article: refreshed,
      };
    }

    const subGroup = truncate(article.title, 18);
    const existsCustom = db.prepare('SELECT word_id FROM drill_custom_words WHERE word_id = ?');
    const stmt = db.prepare(`
      INSERT INTO drill_custom_words (
        word_id, article_id, category, sub_group, lemma, pos_raw, gender,
        answer_display, fr_speech, zh_speech, sense_zh, zh_synonyms_json,
        accepted_json, grading_rule, note, created_at
      ) VALUES (?, ?, '课文生词', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(word_id) DO UPDATE SET
        zh_synonyms_json = excluded.zh_synonyms_json,
        accepted_json = excluded.accepted_json,
        note = excluded.note
    `);

    for (const v of targets) {
      const wid = customWordIdFor(v.lemma || v.surface);
      const alreadyExists = Boolean(existsCustom.get(wid));
      const pos = String(v.pos || 'expr.').trim();
      const gender = ['m', 'f', 'none'].includes(String(v.gender || 'none')) ? String(v.gender || 'none') : 'none';
      const isSingleNoun = /^n\./i.test(pos) && (gender === 'm' || gender === 'f') && !/\s/.test(v.lemma || '');
      const rule = isSingleNoun ? 'noun_article' : 'relaxed_phrase';
      const display = v.answer_display || v.surface || v.lemma;
      const accepted = Array.isArray(v.accepted_fr) && v.accepted_fr.length
        ? v.accepted_fr
        : [display, v.lemma, v.surface].filter(Boolean);
      const zhSyn = Array.isArray(v.zh_synonyms) && v.zh_synonyms.length
        ? v.zh_synonyms
        : String(v.meaning_zh || '').split(/[，,、；;/]+/).map((s) => s.trim()).filter(Boolean);
      const zhSpeech = zhSyn[0] || v.meaning_zh;

      stmt.run(
        wid,
        article.id,
        subGroup,
        v.lemma || v.surface,
        pos,
        gender,
        display,
        display,
        zhSpeech,
        v.meaning_zh,
        JSON.stringify(zhSyn),
        JSON.stringify(accepted),
        rule,
        v.note_zh || '',
        ts,
      );
      collectedIds.push(wid);
      if (!alreadyExists) addedCount += 1;
    }

    const totalRow = db.prepare('SELECT COUNT(*) AS n FROM drill_custom_words').get();
    const refreshed = reEvaluateArticle(article.id);
    return {
      added_count: addedCount,
      total_collected: Number(totalRow?.n || 0),
      collected_word_ids: collectedIds,
      target_lesson_no: 98,
      target_label: targetLabel,
      article: refreshed,
    };
  }

  function buildStage1Queue(article, { scope = 'auto' } = {}) {
    const allVocab = article.analysis.vocab_list || [];
    const unknown = allVocab.filter((v) => v.is_unknown !== false);
    const pool = (scope === 'all' || unknown.length < 5) ? allVocab : unknown;
    const picked = shuffle([...pool], rng).slice(0, 20);
    const queue = [];

    picked.forEach((v, idx) => {
      const makeFrTask = () => ({
        q_key: `${v.id}_fr`,
        stage: 1,
        prompt_lang: 'zh',
        answer_lang: 'fr',
        prompt_text: v.meaning_zh,
        audio_text: v.zh_synonyms?.[0] || v.meaning_zh,
        voice_lang: 'zh',
        rule_hint: v.grading_rule === 'noun_article' ? '名词 · 必带冠词' : '按要求拼写法语（注意重音）',
        vocab: v,
        attempts: 0,
        wrongs: 0,
      });
      const makeZhTask = () => ({
        q_key: `${v.id}_zh`,
        stage: 1,
        prompt_lang: 'fr',
        answer_lang: 'zh',
        prompt_text: v.answer_display || v.surface,
        audio_text: v.answer_display || v.surface,
        voice_lang: 'fr',
        rule_hint: '法译中 · 支持汉字或无声调全拼（免切输入法）',
        vocab: v,
        attempts: 0,
        wrongs: 0,
      });

      if (picked.length <= 8) {
        queue.push(makeZhTask());
        queue.push(makeFrTask());
      } else {
        queue.push(idx % 2 === 0 ? makeZhTask() : makeFrTask());
      }
    });
    return shuffle(queue, rng);
  }

  function buildStage2Queue(article) {
    const candidates = (article.analysis.sentences || []).filter(
      (s) => s.cloze?.prompt_fr?.includes('___') && String(s.cloze?.answer || '').trim(),
    );
    return shuffle([...candidates], rng).map((s) => ({
      q_key: `cloze_${s.index}`,
      stage: 2,
      sentence: s,
      prompt_fr: s.cloze.prompt_fr,
      hint_zh: s.cloze.hint_zh || '',
      sentence_zh: s.zh || '',
      focus: s.cloze.focus || 'grammar',
      answer: s.cloze.answer,
      accepted: Array.isArray(s.cloze.accepted) && s.cloze.accepted.length ? s.cloze.accepted : [s.cloze.answer],
      audio_text: s.fr,
      rule_hint: '课文原句语境挖空 · 填入空缺处的准确法语表达',
      attempts: 0,
      wrongs: 0,
    }));
  }

  function buildStage3Queue(article) {
    const pinnedSet = new Set(article.pinned_sentences || []);
    const allSentences = article.analysis.sentences || [];
    let targets = allSentences.filter((s) => s.is_key_sentence || pinnedSet.has(Number(s.index)));
    if (!targets.length) {
      targets = allSentences.filter((s) => Array.isArray(s.grammar_points) && s.grammar_points.length).slice(0, 6);
    }
    if (!targets.length) targets = allSentences.slice(0, 5);

    return shuffle([...targets], rng).map((s) => ({
      q_key: `trans_${s.index}`,
      stage: 3,
      sentence: s,
      sentence_zh: s.zh || '',
      expected_fr: s.fr,
      hints: (s.vocab || []).map((v) => `${v.lemma}（${v.meaning_zh}）`).slice(0, 4),
      key_points: (s.grammar_points || []).map((g) => g.title).slice(0, 3),
      audio_text: s.fr,
      rule_hint: '重点生句中译法还原（语义正确且语法无误即过关）',
      attempts: 0,
      wrongs: 0,
    }));
  }

  function formatClientQuestion(item, session) {
    const qId = item.question_id || `aq_${crypto.randomUUID().slice(0, 12)}`;
    item.question_id = qId;
    const base = {
      question_id: qId,
      stage: session.stage,
      rule_hint: item.rule_hint,
      remaining_items: session.remaining.length,
      total_items: session.total_items,
    };
    if (session.stage === 1) {
      return {
        ...base,
        prompt_lang: item.prompt_lang,
        answer_lang: item.answer_lang,
        prompt_text: item.prompt_text,
        audio_text: item.audio_text,
        voice_lang: item.voice_lang,
        pos: item.vocab.pos,
        note_zh: item.vocab.note_zh || '',
      };
    }
    if (session.stage === 2) {
      return {
        ...base,
        sentence_index: item.sentence.index,
        prompt_fr: item.prompt_fr,
        sentence_zh: item.sentence_zh,
        hint_zh: item.hint_zh,
        focus: item.focus,
      };
    }
    return {
      ...base,
      sentence_index: item.sentence.index,
      sentence_zh: item.sentence_zh,
      key_reason_zh: item.sentence.key_reason_zh || '',
      hints: item.hints,
      key_points: item.key_points,
    };
  }

  function startQuiz({ articleId, stage = 1, sequence = false, scope = 'auto' } = {}) {
    pruneSessions();
    const article = getArticle(articleId);
    const stageNum = [1, 2, 3].includes(Number(stage)) ? Number(stage) : 1;
    let queue;
    if (stageNum === 1) queue = buildStage1Queue(article, { scope });
    else if (stageNum === 2) queue = buildStage2Queue(article);
    else queue = buildStage3Queue(article);

    if (!queue.length) {
      throw Object.assign(new Error(`article_stage_${stageNum}_empty`), { status: 400 });
    }

    const sessionId = `aq_${crypto.randomUUID()}`;
    const session = {
      id: sessionId,
      article_id: article.id,
      article_title: article.title,
      stage: stageNum,
      sequence: Boolean(sequence),
      started_at_ms: Date.now(),
      updated_at_ms: Date.now(),
      total_items: queue.length,
      total_attempts: 0,
      remaining: queue,
      wrong_items: new Map(),
      last_submitted: null,
      done: false,
      summary: null,
    };
    const firstQuestion = formatClientQuestion(session.remaining[0], session);
    session.current_question = firstQuestion;
    sessions.set(sessionId, session);

    return {
      session_id: sessionId,
      article_id: article.id,
      article_title: article.title,
      stage: stageNum,
      sequence: session.sequence,
      total_items: session.total_items,
      remaining_items: session.remaining.length,
      question: firstQuestion,
    };
  }

  function persistQuizCompletion(session) {
    const durationMs = Math.max(0, Date.now() - session.started_at_ms);
    const wrongList = [...session.wrong_items.values()];
    const ts = nowIso();

    db.prepare(`
      INSERT INTO article_quiz_runs (
        id, article_id, stage, total_items, total_attempts, wrong_count, wrong_items_json, passed, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      session.id,
      session.article_id,
      session.stage,
      session.total_items,
      session.total_attempts,
      wrongList.reduce((acc, it) => acc + it.wrongs, 0),
      JSON.stringify(wrongList),
      durationMs,
      ts,
    );

    const row = db.prepare('SELECT stage_status_json FROM article_analyses WHERE id = ?').get(session.article_id);
    if (row) {
      const status = safeJsonParse(row.stage_status_json, {});
      status[`stage${session.stage}_cleared`] = true;
      status[`stage${session.stage}_cleared_at`] = ts;
      db.prepare('UPDATE article_analyses SET stage_status_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(status), ts, session.article_id);
    }

    session.summary = {
      session_id: session.id,
      article_id: session.article_id,
      article_title: session.article_title,
      stage: session.stage,
      sequence: session.sequence,
      next_stage: session.stage < 3 ? session.stage + 1 : null,
      total_items: session.total_items,
      total_attempts: session.total_attempts,
      wrong_items: wrongList,
      duration_ms: durationMs,
    };
  }

  async function submitQuizAnswer(sessionId, { questionId, answer, requestId } = {}) {
    const session = sessions.get(sessionId);
    if (!session) throw Object.assign(new Error('article_quiz_not_found'), { status: 404 });
    session.updated_at_ms = Date.now();

    if (session.last_submitted && session.last_submitted.question_id === questionId) {
      return session.last_submitted.response;
    }

    const current = session.remaining[0];
    if (!current || current.question_id !== questionId) {
      throw Object.assign(new Error('invalid_article_question'), { status: 400 });
    }

    const rawAnswer = String(answer ?? '').trim();
    session.total_attempts += 1;
    current.attempts += 1;

    let result;
    if (session.stage === 1) {
      const v = current.vocab;
      const drillLikeItem = {
        lemma: v.lemma,
        pos_raw: v.pos,
        gender: v.gender,
        h_aspire: false,
        answer_display: v.answer_display || v.surface,
        sense_zh: v.meaning_zh,
        fr_speech: v.answer_display || v.surface,
        zh_speech: v.zh_synonyms?.[0] || v.meaning_zh,
        zh_synonyms: v.zh_synonyms || [],
        accepted: v.accepted_fr || [v.answer_display || v.surface, v.lemma],
        grading_rule: v.grading_rule || 'relaxed_phrase',
        note: v.note_zh || '',
      };
      const grade = current.answer_lang === 'zh'
        ? gradeDrillChineseAnswer(drillLikeItem, rawAnswer)
        : gradeDrillAnswer(drillLikeItem, rawAnswer);
      result = {
        correct: Boolean(grade.correct),
        reason: grade.reason,
        message: grade.message,
        expected: grade.expected,
        expected_fr: v.answer_display || v.surface,
        sense_zh: v.meaning_zh,
        note_zh: v.note_zh || '',
        answer_lang: current.answer_lang,
        score: grade.correct ? 100 : 0,
        issues: [],
        feedback_zh: grade.message || (grade.correct ? '回答正确！' : ''),
      };
    } else if (session.stage === 2) {
      const key = comparisonKey(rawAnswer);
      const acceptedKeys = current.accepted.map((a) => comparisonKey(a)).filter(Boolean);
      const isExact = Boolean(key && acceptedKeys.includes(key));
      const isAccentOnly = !isExact && Boolean(key && acceptedKeys.some((ak) => stripAccents(ak) === stripAccents(key)));
      const msg = !key
        ? '请填写空缺处的法语单词或搭配。'
        : (isExact ? '回答正确！' : (isAccentOnly
          ? `拼写接近，但重音或省音符号有误，正确答案是：${current.answer}`
          : `正确答案是：${current.answer}`));
      result = {
        correct: isExact,
        reason: !key ? 'empty' : (isExact ? null : (isAccentOnly ? 'accent' : 'mismatch')),
        message: msg,
        expected: current.answer,
        sentence_fr: current.sentence.fr,
        sentence_zh: current.sentence_zh,
        grammar_points: current.sentence.grammar_points || [],
        score: isExact ? 100 : 0,
        issues: [],
        feedback_zh: msg,
      };
    } else {
      const localMatch = Boolean(rawAnswer)
        && stripTranslationEdges(rawAnswer) === stripTranslationEdges(current.expected_fr);
      if (localMatch) {
        result = {
          correct: true,
          reason: null,
          via: 'exact_local',
          score: 100,
          message: '与课文原句完全一致！',
          expected: current.expected_fr,
          reference_fr: current.expected_fr,
          sentence_zh: current.sentence_zh,
          grammar_points: current.sentence.grammar_points || [],
          issues: [],
          feedback_zh: '与课文原句完全一致，表达地道！',
        };
      } else if (!rawAnswer) {
        result = {
          correct: false,
          reason: 'empty',
          via: 'local_empty',
          score: 0,
          message: '请写出对应的法语整句翻译。',
          expected: current.expected_fr,
          reference_fr: current.expected_fr,
          sentence_zh: current.sentence_zh,
          grammar_points: current.sentence.grammar_points || [],
          issues: [],
          feedback_zh: '请先输入法语句子。',
        };
      } else if (llm?.available?.()) {
        const graded = await llm.gradeArticleTranslation({
          sentenceFr: current.expected_fr,
          sentenceZh: current.sentence_zh,
          keyPoints: current.key_points,
          userAnswerFr: rawAnswer,
          requestId,
        });
        if (graded?.available && graded.data) {
          const pass = Boolean(graded.data.pass);
          result = {
            correct: pass,
            reason: pass ? null : 'translation_needs_work',
            via: graded.mock ? 'llm_mock' : `llm_${graded.provider || 'ai'}`,
            score: graded.data.score,
            message: graded.data.feedback_zh || (pass ? '表达准确，已通过！' : '语义或语法有待完善，请参考建议再试一次。'),
            expected: current.expected_fr,
            reference_fr: graded.data.reference_fr || current.expected_fr,
            sentence_zh: current.sentence_zh,
            grammar_points: current.sentence.grammar_points || [],
            issues: graded.data.issues || [],
            feedback_zh: graded.data.feedback_zh || '',
          };
        }
      }
      if (!result) {
        const accentMatch = stripAccents(stripTranslationEdges(rawAnswer)) === stripAccents(stripTranslationEdges(current.expected_fr));
        result = {
          correct: false,
          reason: accentMatch ? 'accent' : 'offline_mismatch',
          via: 'offline_strict',
          llm_fallback: true,
          score: 0,
          message: accentMatch
            ? '离线校验：字母接近，但重音或标点符号有误（配置 AI Key 后支持语义判分）。'
            : `离线严格比对未通过（配置 Gemini/DeepSeek Key 后可语义智能判分）。参考原句：${current.expected_fr}`,
          expected: current.expected_fr,
          reference_fr: current.expected_fr,
          sentence_zh: current.sentence_zh,
          grammar_points: current.sentence.grammar_points || [],
          issues: [],
          feedback_zh: '离线模式下需与原句匹配；配置 AI 后可智能识别同义表达。',
        };
      }
    }

    session.remaining.shift();
    if (!result.correct) {
      current.wrongs += 1;
      session.wrong_items.set(current.q_key, {
        q_key: current.q_key,
        prompt: session.stage === 1
          ? (current.prompt_text || '')
          : (session.stage === 2 ? current.prompt_fr : current.sentence_zh),
        expected: result.expected,
        wrongs: current.wrongs,
      });
      current.question_id = null;
      const insertAt = Math.min(2, session.remaining.length);
      session.remaining.splice(insertAt, 0, current);
    }

    let nextQuestion = null;
    if (session.remaining.length === 0) {
      session.done = true;
      persistQuizCompletion(session);
    } else {
      nextQuestion = formatClientQuestion(session.remaining[0], session);
      session.current_question = nextQuestion;
    }

    const response = {
      ...result,
      user_answer: rawAnswer,
      stage: session.stage,
      total_items: session.total_items,
      remaining_items: session.remaining.length,
      done: session.done,
      next_question: nextQuestion,
      summary: session.summary,
    };
    session.last_submitted = { question_id: questionId, response };
    return response;
  }

  return {
    listArticles,
    getArticle,
    reEvaluateArticle,
    ocrImages,
    createArticle,
    updateArticle,
    deleteArticle,
    collectVocabToDrill,
    startQuiz,
    submitQuizAnswer,
  };
}
