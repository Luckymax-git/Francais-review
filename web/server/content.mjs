/**
 * 内容加载、词表校验与题目内容索引。
 * 词表校验是“不超纲”的硬约束：所有法语题干、选项、例句、活动句都要过这里。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeKey, tokenizeFrench } from './text.mjs';
import { safeJson, safeJsonArray, safeJsonObject } from './utils.mjs';
import { isAdjPos, isNounPos, posFamilyOf } from './pos-schema.mjs';
import { isNounAnswerEntry, nounAcceptedAnswers } from './nouns.mjs';

const PHRASE_EDGE_LEFT = '(?<![\\p{L}\\p{N}])';
const PHRASE_EDGE_RIGHT = '(?![\\p{L}\\p{N}])';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripParensForLemma(text) {
  return normalizeKey(text);
}

export const posFamily = posFamilyOf;

export function answerShape(entry) {
  if (entry.kind === 'phrase' || entry.kind === 'proper') return 'single';
  if (isNounPos(entry.pos_raw)) {
    if (['epicene', 'both'].includes(String(entry.gender || '')) || entry.article_mode === 'epicene') return 'epicene';
    if (entry.article_mode === 'les') return 'plural';
    if (entry.gender === 'm' && entry.feminine_form && entry.feminine_form !== entry.lemma) return 'pair';
    return 'single';
  }
  if (isAdjPos(entry.pos_raw)) {
    return entry.feminine_form && entry.feminine_form !== entry.lemma ? 'pair' : 'single';
  }
  return 'single';
}

export function pluralForms(entry) {
  const forms = [];
  if (!entry.plural_form) return forms;
  const p = entry.plural_form;
  if (entry.feminine_form && isAdjPos(entry.pos_raw)) {
    const fp = /[sxz]$/.test(entry.feminine_form) ? entry.feminine_form : `${entry.feminine_form}s`;
    forms.push(fp);
  }
  forms.push(p);
  return forms;
}

export function createContent(dataDir) {
  const words = readJson(path.join(dataDir, 'words.json')).map((w) => ({
    ...w,
    // P9：名词接受变体始终由源字段经 LRU 现算，忽略 JSON 中的历史缓存值。
    accepted_article_variants: isNounAnswerEntry(w) ? nounAcceptedAnswers(w) : [],
  }));
  const lessons = readJson(path.join(dataDir, 'lessons.json')).lessons;
  const scaffoldData = readJson(path.join(dataDir, 'scaffold.json'));
  const verbsData = readJson(path.join(dataDir, 'verbs.json'));
  const bankPath = path.join(dataDir, 'sentence_bank.json');
  const bank = fs.existsSync(bankPath) ? readJson(bankPath) : { cloze: [], word_order: [], context_fill: [], translate: [] };
  const seedPath = path.join(dataDir, 'prepositions_seed.json');
  const prepositionSeed = fs.existsSync(seedPath) ? readJson(seedPath) : { items: [] };
  const measureSeedPath = path.join(dataDir, 'measure_words_seed.json');
  const measureWordsSeed = fs.existsSync(measureSeedPath) ? readJson(measureSeedPath) : { items: [] };
  const suppNounsPath = path.join(dataDir, 'supplementary_nouns.json');
  const supplementaryNounsSeed = fs.existsSync(suppNounsPath) ? readJson(suppNounsPath) : { items: [] };
  const l97Path = path.join(dataDir, 'lesson97_clothing_seed.json');
  const lesson97Seed = fs.existsSync(l97Path) ? readJson(l97Path) : { items: [] };
  const l98HousingPath = path.join(dataDir, 'lesson98_housing_seed.json');
  const lesson98HousingSeed = fs.existsSync(l98HousingPath) ? readJson(l98HousingPath) : { items: [] };
  const articleSeedPath = path.join(dataDir, 'article_reading_seed.json');
  const articleReadingSeed = fs.existsSync(articleSeedPath) ? readJson(articleSeedPath) : { articles: [] };
  const dicteeCourseSeedPath = path.join(dataDir, 'dictee_course_seed.json');
  const dicteeCourseSeed = fs.existsSync(dicteeCourseSeedPath) ? readJson(dicteeCourseSeedPath) : { items: [] };

  const wordById = new Map(words.map((w) => [w.id, w]));
  const wordByLemma = new Map();
  for (const word of words) {
    const key = normalizeKey(word.lemma);
    if (!wordByLemma.has(key)) wordByLemma.set(key, word);
  }
  const lessonById = new Map(lessons.map((l) => [l.id, l]));
  const verbById = new Map(verbsData.verbs.map((v) => [v.id, v]));
  const verbsByLemma = new Map();
  for (const v of verbsData.verbs) {
    const key = normalizeKey(v.lemma);
    if (!verbsByLemma.has(key)) verbsByLemma.set(key, []);
    verbsByLemma.get(key).push(v);
  }

  const scaffoldWords = new Set();
  const scaffoldPhrases = [];
  for (const list of Object.values(scaffoldData.categories)) {
    for (const item of list) {
      const norm = normalizeKey(item);
      if (norm.includes(' ')) scaffoldPhrases.push(norm);
      else scaffoldWords.add(norm);
    }
  }

  // 题目索引：word_id → 可用内容
  const bankByWord = new Map();
  for (const type of ['cloze', 'word_order', 'context_fill', 'translate']) {
    for (const item of bank[type] || []) {
      if (!bankByWord.has(item.word_id)) {
        bankByWord.set(item.word_id, { cloze: [], word_order: [], context_fill: [], translate: [] });
      }
      bankByWord.get(item.word_id)[type].push(item);
    }
  }

  function wordsForLesson(maxLesson, { includeSupplementary = false } = {}) {
    return words.filter((w) => w.lesson_id <= maxLesson && (includeSupplementary || !w.supplementary));
  }

  /** 依据“已首次学习的词”构造可用词表。 */
  function buildLexicon({ knownWordIds = null, maxLesson = 6 } = {}) {
    const knownAgain = new Set();
    const forms = new Set();
    const phrases = [...scaffoldPhrases];
    const properTokens = new Set();

    const selected = knownWordIds
      ? words.filter((w) => knownWordIds.has(w.id))
      : words.filter((w) => w.lesson_id <= maxLesson);

    for (const entry of selected) {
      const normLemma = normalizeKey(entry.lemma);
      for (const exposed of entry.expose || []) forms.add(normalizeKey(exposed));
      if (entry.kind === 'phrase' || normLemma.includes(' ')) {
        // 多词单位整体匹配，避免把 "jeu vidéo" 拆成两个未知词。
        phrases.push(normLemma);
        if (entry.kind === 'phrase') continue;
      }
      if (entry.kind === 'proper') {
        properTokens.add(normLemma);
        forms.add(normLemma);
        continue;
      }
      forms.add(normLemma);
      if (entry.feminine_form) forms.add(normalizeKey(entry.feminine_form));
      for (const p of pluralForms(entry)) forms.add(normalizeKey(p));
      if (entry.kind === 'word' && entry.pos_raw.startsWith('v.')) {
        const candidates = verbsByLemma.get(normLemma) || [];
        for (const verb of candidates) {
          forms.add(normalizeKey(verb.lemma));
          if (verb.reflexive) forms.add(normalizeKey(verb.lemma.replace(/^s'/, '')));
          for (const form of verb.forms || []) {
            forms.add(normalizeKey(form));
            // 自反形式拆出谓语：m'appelle → appelle；se tutoie → tutoie
            const stripped = normalizeKey(form).replace(/^(m'|t'|s'|nous |vous |se )/, '');
            forms.add(stripped);
          }
        }
      }
      if (entry.article_mode === 'pair' && entry.gender === 'm' && entry.feminine_form) {
        forms.add(normalizeKey(entry.feminine_form));
      }
    }

    return { forms, phrases, properTokens, knownAgain };
  }

  /**
   * 校验一段法语文本是否只使用已知词。
   * @returns {{ok:boolean, unknown:string[], proper:string[], text:string}}
   */
  function checkFrench(text, lexicon, { allowProper = false } = {}) {
    let s = normalizeKey(text);
    const phrases = [...lexicon.phrases].sort((a, b) => b.length - a.length);
    for (const phrase of phrases) {
      if (!phrase) continue;
      const re = new RegExp(`${PHRASE_EDGE_LEFT}${escapeRegExp(phrase)}${PHRASE_EDGE_RIGHT}`, 'gu');
      s = s.replace(re, ' ');
    }
    const tokens = tokenizeFrench(s);
    const unknown = [];
    const proper = [];
    for (const token of tokens) {
      if (lexicon.forms.has(token) || scaffoldWords.has(token)) continue;
      // 连字符倒装 / 复合词：整体未知时再尝试拆分（est-ce → est + ce）。
      if (token.includes('-')) {
        const parts = token.split('-').filter(Boolean);
        if (parts.length > 1 && parts.every((p) => lexicon.forms.has(p) || scaffoldWords.has(p))) continue;
      }
      if (lexicon.properTokens.has(token)) {
        proper.push(token);
        if (allowProper) continue;
        unknown.push(token);
        continue;
      }
      unknown.push(token);
    }
    return { ok: unknown.length === 0, unknown: [...new Set(unknown)], proper: [...new Set(proper)], text };
  }

  /** 校验一条题库内容的完整约束。 */
  function validateBankItem(type, item, { maxLesson = 6 } = {}) {
    const errors = [];
    const lexicon = buildLexicon({ maxLesson });
    const word = wordById.get(item.word_id);
    if (!word) errors.push({ code: 'unknown_word', message: `word_id 不存在: ${item.word_id}` });

    const addCheck = (text, label) => {
      const res = checkFrench(text, lexicon);
      if (!res.ok) errors.push({ code: 'out_of_scope', message: `${label} 含未学词: ${res.unknown.join(', ')}` });
    };

    if (type === 'cloze') {
      if ((item.sentence.match(/___/g) || []).length !== 1) errors.push({ code: 'blank_count', message: '必须恰好一个 ___' });
      addCheck(item.sentence.replace('___', item.answer), '句子');
      if (!item.zh) errors.push({ code: 'missing_zh', message: '缺中文句意' });
      if (item.distractors?.length !== 3) errors.push({ code: 'distractors', message: '需要 3 个干扰项' });
      const optionKeys = new Set();
      for (const d of item.distractors || []) {
        const dKey = normalizeKey(d);
        const dw = words.find((w) => normalizeKey(w.lemma) === dKey);
        if (!dw) {
          if (!scaffoldWords.has(dKey) && !scaffoldPhrases.includes(dKey)) {
            errors.push({ code: 'distractor_unknown', message: `干扰项不在词表: ${d}` });
          }
        } else if (dw.lesson_id > maxLesson) {
          errors.push({ code: 'distractor_future', message: `干扰项超出本课: ${d}` });
        }
        const key = normalizeKey(d);
        if (optionKeys.has(key)) errors.push({ code: 'distractor_duplicate', message: `干扰项重复: ${d}` });
        optionKeys.add(key);
      }
      if (optionKeys.has(normalizeKey(item.answer))) errors.push({ code: 'distractor_answer', message: '干扰项与答案相同' });
    }

    if (type === 'word_order') {
      if (!Array.isArray(item.chunks) || item.chunks.length < 3) errors.push({ code: 'chunks', message: '词块至少 3 个' });
      if (!item.accepted?.length) errors.push({ code: 'accepted', message: '缺可接受语序' });
      for (const a of item.accepted) addCheck(a, '可接受语序');
      const joined = (item.chunks || []).join(' ');
      addCheck(joined, '词块');
      const acceptedKeys = new Set((item.accepted || []).map((a) => normalizeKey(a)));
      if (acceptedKeys.size !== (item.accepted || []).length) errors.push({ code: 'accepted_duplicate', message: '可接受语序重复' });
    }

    if (type === 'context_fill') {
      if ((item.sentence.match(/___/g) || []).length !== 1) errors.push({ code: 'blank_count', message: '必须恰好一个 ___' });
      addCheck(item.sentence.replace('___', item.answer), '句子');
      if (!item.lemma) errors.push({ code: 'missing_lemma', message: '缺原形' });
      if (!item.answer) errors.push({ code: 'missing_answer', message: '缺答案' });
      if (!item.zh) errors.push({ code: 'missing_zh', message: '缺中文句意' });
    }

    if (type === 'translate') {
      if (!item.zh) errors.push({ code: 'missing_zh', message: '缺中文' });
      if (!item.accepted?.length) errors.push({ code: 'accepted', message: '缺接受译法' });
      for (const a of item.accepted) addCheck(a, '接受译法');
    }

    if (item.tags?.length && maxLesson <= 6) {
      const lesson = lessonById.get(maxLesson);
      const allowed = new Set(lesson?.grammar_tags || []);
      const bad = item.tags.filter((t) => !allowed.has(t));
      if (bad.length) errors.push({ code: 'grammar_scope', message: `语法标签未解锁: ${bad.join(', ')}` });
    }

    return errors;
  }

  function lessonWords(lessonId) {
    return words.filter((w) => w.lesson_id === lessonId);
  }

  return {
    words,
    lessons,
    wordById,
    wordByLemma,
    lessonById,
    verbs: verbsData.verbs,
    persons: verbsData.persons,
    verbById,
    verbsByLemma,
    scaffoldWords,
    scaffoldPhrases,
    bank,
    bankByWord,
    prepositionSeed,
    measureWordsSeed,
    supplementaryNounsSeed,
    lesson97Seed,
    lesson98HousingSeed,
    articleReadingSeed,
    dicteeCourseSeed,
    wordsForLesson,
    lessonWords,
    buildLexicon,
    checkFrench,
    validateBankItem,
    posFamily,
    answerShape,
  };
}

/**
 * x-v2 管理员导入的词条保存在 SQL，不在静态 words.json。
 * 启动和导入提交后把它们合并进当前 content 实例，学习队列立即生效。
 */
export function hydrateContentFromDb(content, db) {
  const lessonRows = db.prepare('SELECT * FROM lessons ORDER BY id').all();
  const archivedLessons = new Set(lessonRows.filter((lesson) => lesson.archived_at).map((lesson) => lesson.id));
  // x-v6：归档课/软删除词条从学习内容中移除；历史状态仍在 user_word_state。
  const rows = db.prepare(`
    SELECT * FROM word_senses
    WHERE deleted_at IS NULL AND COALESCE(draft, 0) = 0
    ORDER BY lesson_id, in_lesson_order, id
  `).all();

  content.words.length = 0;
  content.lessons.length = 0;
  content.wordById.clear();
  content.wordByLemma.clear();
  content.lessonById.clear();

  for (const lesson of lessonRows) {
    const parsed = {
      id: lesson.id,
      title: lesson.title,
      theme: lesson.theme,
      grammar_tags: safeJsonArray(lesson.grammar_tags),
      archived_at: lesson.archived_at || null,
      unlocked: Boolean(lesson.unlocked),
      unlock_order: null,
    };
    content.lessonById.set(parsed.id, parsed);
    content.lessons.push(parsed);
  }

  for (const row of rows) {
    if (archivedLessons.has(row.lesson_id)) continue;
    const grammarTags = safeJsonArray(row.grammar_tags);
    const parsed = {
      id: row.id,
      lesson_id: row.lesson_id,
      lemma: row.lemma,
      kind: row.entry_type === 'sentence' ? 'sentence' : row.phrase ? 'phrase' : row.proper_noun ? 'proper' : 'word',
      pos_raw: row.pos_raw || '',
      pos_label: row.pos_label || '',
      sense_zh: row.sense_zh,
      gender: row.gender || null,
      gender_applicable: row.gender_applicable === null || row.gender_applicable === undefined
        ? null : Boolean(row.gender_applicable),
      invariable: Boolean(row.invariable),
      feminine_same_as_masculine_info: Boolean(row.feminine_same_as_masculine_info),
      feminine_form: row.feminine_form || null,
      plural_form: row.plural_form || null,
      article_mode: row.article_mode || null,
      answer_display: row.answer_display,
      accepted: safeJsonArray(row.accepted_json),
      h_aspire_state: row.h_aspire_state || (/^[hH]/.test(String(row.lemma || '')) ? (row.h_aspire ? 'true' : 'unknown') : 'not_applicable'),
      h_aspire: (row.h_aspire_state || '') === 'true' || (row.h_aspire_state === undefined && Boolean(row.h_aspire)),
      elision: Boolean(row.elision),
      reflexive: Boolean(row.reflexive),
      proper: Boolean(row.proper_noun || row.proper),
      phrase: Boolean(row.phrase),
      language: grammarTags.includes('languages'),
      audio_url: row.audio_url || null,
      grammar_tags: grammarTags,
      note: row.note || '',
      context_text: row.context_zh || row.context_text || '',
      context_zh: row.context_zh || row.context_text || '',
      example_sentence_fr: row.example_sentence_fr || '',
      example_sentence_zh: row.example_sentence_zh || '',
      quality_notes: safeJsonArray(row.quality_notes),
      optional_missing: safeJsonArray(row.optional_missing),
      ai_verification: safeJson(row.ai_verification, null),
      draft: Boolean(row.draft),
      expose: safeJsonArray(row.expose_json),
      content_status: row.content_status || 'ready',
      source: row.source || 'canonical',
      in_lesson_order: row.in_lesson_order,
      import_batch_id: row.import_batch_id || null,
      review_status: row.review_status || 'ready',
      accepted_article_variants: [],
      possessive_person: row.possessive_person ?? null,
      possessor_number: row.possessor_number ?? null,
      possessed_gender: row.possessed_gender ?? null,
      possessed_number: row.possessed_number ?? null,
      starts_with_vowel_or_mute_h: row.starts_with_vowel_or_mute_h === null || row.starts_with_vowel_or_mute_h === undefined
        ? null
        : Boolean(row.starts_with_vowel_or_mute_h),
      possessive_form: row.possessive_form ?? null,
      prompt_noun: row.prompt_noun ?? null,
      field_sources: safeJsonObject(row.field_sources),
      field_status: safeJsonObject(row.field_status),
      enrichment_status: row.enrichment_status || 'not_needed',
      questions_stale: Boolean(row.questions_stale),
      updated_at: row.updated_at || null,
    };
    // P9：动态派生名词接受变体（进程内 LRU 缓存），消除迁移/编辑后缓存列漂移。
    parsed.accepted_article_variants = isNounAnswerEntry(parsed) ? nounAcceptedAnswers(parsed) : [];
    content.wordById.set(parsed.id, parsed);
    content.words.push(parsed);
    const lemmaKey = normalizeKey(parsed.lemma);
    if (!content.wordByLemma.has(lemmaKey)) content.wordByLemma.set(lemmaKey, parsed);
  }

  // 同步刷新 SQL 中的动词与现在时变位表，使 L7+ 课次及补充动词可用于 form_transform 与词汇校验。
  try {
    const verbRows = db.prepare(`
      SELECT v.* FROM verbs v
      JOIN lessons l ON l.id = v.lesson AND l.archived_at IS NULL
      ORDER BY v.lesson, v.lemma
    `).all();
    const formRows = db.prepare(`
      SELECT verb_id, person, form FROM verb_forms
      WHERE mood = 'indicatif' AND tense = 'présent'
    `).all();
    const personOrder = (content.persons || []).map((p) => p.id);
    const formsByVerb = new Map();
    for (const f of formRows) {
      if (!formsByVerb.has(f.verb_id)) formsByVerb.set(f.verb_id, new Map());
      formsByVerb.get(f.verb_id).set(f.person, f.form);
    }
    content.verbsByLemma.clear();
    for (const v of verbRows) {
      const fMap = formsByVerb.get(v.id);
      const forms = personOrder.every((p) => fMap?.has(p))
        ? personOrder.map((p) => fMap.get(p))
        : [];
      const hydratedVerb = {
        id: v.id,
        lemma: v.lemma,
        lesson: v.lesson,
        verb_group: v.verb_group,
        reflexive: Boolean(v.reflexive),
        supplementary: Boolean(v.supplementary),
        h_aspire: Boolean(v.h_aspire),
        h_muet: Boolean(v.h_muet),
        note: v.note || '',
        source: v.source || 'canonical',
        forms,
      };
      content.verbById.set(hydratedVerb.id, hydratedVerb);
      const vKey = normalizeKey(hydratedVerb.lemma);
      if (!content.verbsByLemma.has(vKey)) content.verbsByLemma.set(vKey, []);
      content.verbsByLemma.get(vKey).push(hydratedVerb);
    }
  } catch { /* 测试/迁移前缺 verb_forms 时保留静态 verbs.json */ }

  return content.words.length;
}
