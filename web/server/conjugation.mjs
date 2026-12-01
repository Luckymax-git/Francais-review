/**
 * x-v3 栏目二：已学习/未学习动词选择、三种练习模式、持久化会话。
 * 只记录栏目二作答；不写单词 SRS、阶段或 introduced 状态。
 */
import crypto from 'node:crypto';
import { gradeVerb } from './grading.mjs';
import { normalizeKey } from './text.mjs';
import { safeJsonArray, shuffle } from './utils.mjs';
import {
  defaultVerbState, getAllVerbStates, getSettings, getVerbState, saveVerbState,
} from './db.mjs';
import {
  classifyLatency, DEFAULT_RETENTION, retrievability, updateFsrsState,
} from './fsrs.mjs';
import { buildVerbContextSentence, isRegularFirstGroupSimple } from './verb-sentences.mjs';

const MODES = new Set(['sequential', 'shuffled', 'sample', 'sample_18', 'smart_due']);
const GROUP_LABELS = { 1: '1er groupe', 2: '2e groupe', 3: '3e groupe' };
const SIMPLE_GROUP1_PERSONS = ['je', 'nous'];

function displaySubject(verb, person, expected) {
  if (person.id !== 'je') return person.subject;
  if (verb.reflexive || verb.h_aspire) return 'je';
  // R-19：h 开头但 h_muet/h_aspire 都未标记（CSV 导入）时，不擅自省音，按 je 展示。
  if (/^h/i.test(String(verb.lemma || '')) && !verb.h_muet) return 'je';
  return /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(expected) ? 'j’' : 'je';
}

const acceptedOf = safeJsonArray;

export function createConjugationService({ db, content, logger, now: nowFn = () => new Date() }) {
  const persons = content.persons;

  function verbsFromDb() {
    // x-v8：学习锁课次的动词不进入新的变位选择/会话；已创建会话仍可继续。
    return db.prepare(`
      SELECT v.id, v.lemma, v.lesson, v.verb_group, v.is_common, v.reflexive, v.h_aspire, v.h_muet, v.note,
        v.source, v.conjugation_status, COUNT(f.id) AS forms_count
      FROM verbs v
      JOIN lessons l ON l.id = v.lesson AND l.archived_at IS NULL AND l.learning_locked_at IS NULL
      LEFT JOIN verb_forms f ON f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent'
      WHERE v.source IN ('canonical', 'supplementary')
      GROUP BY v.id
      ORDER BY v.lesson, v.lemma
    `).all();
  }

  function wordRowForLemma(lemma) {
    const word = content.wordByLemma.get(normalizeKey(lemma));
    if (word) return word;
    return db.prepare(`
      SELECT w.* FROM word_senses w
      JOIN lessons l ON l.id = w.lesson_id
      WHERE w.lemma = ? AND w.deleted_at IS NULL AND l.archived_at IS NULL
      LIMIT 1
    `).get(lemma) || null;
  }

  function stateForLemma(lemma) {
    const word = wordRowForLemma(lemma);
    if (!word) return null;
    return db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(word.id) || null;
  }

  /** x-v9：动词搜索支持法语原形、中文释义、课次与组别；默认搜索两个状态。 */
  function searchFilter(rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return null;
    const lessonMatch = q.match(/^(?:第\s*)?(\d+)\s*课?$/)
      || q.match(/^l(?:e[cç]on)?\s*(\d+)$/);
    if (lessonMatch) {
      const lesson = Number(lessonMatch[1]);
      return { kind: 'lesson', lesson, label: `第 ${lesson} 课` };
    }
    const groupMatch = q.match(/(?:groupe\s*([123]))|([123])\s*(?:er|e|ème|e)?\s*groupe|第?\s*([123])\s*组/);
    if (groupMatch) {
      const group = Number(groupMatch[1] || groupMatch[2] || groupMatch[3]);
      return { kind: 'group', group, label: `${group}${group === 1 ? 'er' : 'e'} groupe` };
    }
    return { kind: 'text', query: q, label: q };
  }

  function matchesSearch(verb, senseZh, filter) {
    if (!filter) return true;
    if (filter.kind === 'lesson') return Number(verb.lesson) === filter.lesson;
    if (filter.kind === 'group') return Number(verb.verb_group) === filter.group;
    const q = filter.query;
    return String(verb.lemma || '').toLowerCase().includes(q)
      || String(senseZh || '').toLowerCase().includes(q)
      || String(verb.note || '').toLowerCase().includes(q)
      || String(verb.lesson || '') === q;
  }

  function listVerbs({ status = 'learned', q = '' } = {}) {
    const rows = verbsFromDb();
    const filter = searchFilter(q);
    const result = [];
    for (const verb of rows) {
      const state = stateForLemma(verb.lemma);
      const learned = Boolean(state?.introduced_at);
      if (status === 'learned' && !learned) continue;
      if (status === 'unlearned' && learned) continue;
      const groupValue = [1, 2, 3].includes(Number(verb.verb_group)) ? Number(verb.verb_group) : null;
      const word = wordRowForLemma(verb.lemma);
      const senseZh = word?.sense_zh || '';
      if (!matchesSearch(verb, senseZh, filter)) continue;
      result.push({
        id: verb.id,
        lemma: verb.lemma,
        lesson: verb.lesson,
        sense_zh: senseZh,
        reflexive: Boolean(verb.reflexive),
        transitive: verb.reflexive ? '自反' : '非自反',
        verb_group: groupValue,
        group: groupValue ? GROUP_LABELS[groupValue] : '',
        group_label: groupValue ? GROUP_LABELS[groupValue] : '未分组',
        is_common: Boolean(verb.is_common),
        status: learned ? 'learned' : 'unlearned',
        note: verb.note || '',
        learned,
        complete: Number(verb.forms_count) >= 6,
        forms_count: Number(verb.forms_count),
        conjugation_status: verb.conjugation_status || 'complete',
        source: verb.source,
        supplementary: verb.source === 'supplementary',
        introduced_at: state?.introduced_at || null,
        word_id: state?.word_id || null,
      });
    }
    if (filter) {
      logger?.info('conjugation.search', {
        module: 'verbs',
        data: {
          query: String(q).trim(), kind: filter.kind,
          status, result_count: result.length,
          learned_count: result.filter((verb) => verb.learned).length,
          unlearned_count: result.filter((verb) => !verb.learned).length,
        },
      });
    }
    return result;
  }

  function loadVerb(id) {
    return db.prepare(`
      SELECT v.*, COUNT(f.id) AS forms_count,
        (SELECT in_lesson_order FROM word_senses WHERE lemma = v.lemma AND deleted_at IS NULL LIMIT 1) AS lesson_order
      FROM verbs v
      JOIN lessons l ON l.id = v.lesson AND l.archived_at IS NULL AND l.learning_locked_at IS NULL
      LEFT JOIN verb_forms f ON f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent'
      WHERE v.id = ? AND v.source IN ('canonical', 'supplementary')
      GROUP BY v.id
    `).get(id);
  }

  function formsFor(verbId) {
    return db.prepare(`
      SELECT * FROM verb_forms WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'
    `).all(verbId);
  }

  function buildQuestions(verbIds) {
    const questions = [];
    const sortedIds = [...new Set(verbIds)];
    for (const id of sortedIds) {
      const verb = loadVerb(id);
      if (!verb || Number(verb.forms_count) < 6) throw Object.assign(new Error('verb_forms_missing'), { status: 400 });
      const byPerson = new Map(formsFor(id).map((row) => [row.person, row]));
      for (const person of persons) {
        const row = byPerson.get(person.id);
        if (!row) throw Object.assign(new Error('verb_forms_missing'), { status: 400 });
        const expected = row.form;
        const display = displaySubject(verb, person, expected);
        questions.push({
          verb_id: verb.id,
          lemma: verb.lemma,
          lesson: verb.lesson,
          lesson_order: Number(verb.lesson_order) || 0,
          person: person.id,
          subject_label: person.label,
          display_subject: display,
          group: [1, 2, 3].includes(Number(verb.verb_group)) ? GROUP_LABELS[Number(verb.verb_group)] : '',
          verb_group: [1, 2, 3].includes(Number(verb.verb_group)) ? Number(verb.verb_group) : null,
          reflexive: Boolean(verb.reflexive),
          h_aspire: Boolean(verb.h_aspire),
          note: verb.note || '',
          expected,
          accepted: acceptedOf(row.accepted_json),
          prompt: `${display} ___ (${verb.lemma})`,
        });
      }
    }
    return questions;
  }

  function questionPayload(question, index) {
    return {
      question_id: `q_${index + 1}`,
      index,
      prompt: question.prompt,
      subject: question.display_subject,
      lemma: question.lemma,
      person: question.person,
      subject_label: question.subject_label,
      group: question.group,
      reflexive: question.reflexive,
      question_type: question.question_type || 'conjugation_type',
      sentence: question.sentence || null,
      zh: question.zh || null,
      tts_text: question.tts_text || null,
      options: Array.isArray(question.options) ? question.options : null,
      layer: 2,
      total: undefined,
    };
  }

  function eligibleVerbsUnlocked() {
    return db.prepare(`
      SELECT v.id, v.lemma, v.lesson, v.verb_group, v.is_common, v.reflexive, v.h_aspire, v.h_muet, v.note,
        v.source, v.conjugation_status, COUNT(f.id) AS forms_count,
        (SELECT in_lesson_order FROM word_senses WHERE lemma = v.lemma AND deleted_at IS NULL LIMIT 1) AS lesson_order
      FROM verbs v
      JOIN lessons l ON l.id = v.lesson AND l.unlocked = 1 AND l.archived_at IS NULL AND l.learning_locked_at IS NULL
      LEFT JOIN verb_forms f ON f.verb_id = v.id AND f.mood = 'indicatif' AND f.tense = 'présent'
      WHERE v.source IN ('canonical', 'supplementary')
      GROUP BY v.id
      HAVING forms_count >= 6
      ORDER BY v.lesson, v.lemma
    `).all();
  }

  function buildVerbMcqOptions(verb, expected, allFormsByVerb) {
    const expectedNorm = normalizeKey(expected);
    const seen = new Set([expectedNorm]);
    const distractors = [];
    const ownForms = allFormsByVerb.get(verb.id) || [];
    for (const row of ownForms) {
      const k = normalizeKey(row.form);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      distractors.push(row.form);
      if (distractors.length >= 3) break;
    }
    if (distractors.length < 3) {
      const fallbackForms = [];
      for (const [vid, rows] of allFormsByVerb.entries()) {
        if (vid === verb.id) continue;
        for (const r of rows) fallbackForms.push(r.form);
      }
      for (const form of shuffle(fallbackForms)) {
        const k = normalizeKey(form);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        distractors.push(form);
        if (distractors.length >= 3) break;
      }
    }
    return shuffle([expected, ...distractors.slice(0, 3)]);
  }

  function attachVerbContext(question, verb, { includeContext = true, silent = false, allFormsByVerb = null } = {}) {
    const out = { ...question };
    if (includeContext) {
      const maxLesson = Number(verb.lesson) >= 99 ? 9 : Math.max(2, Number(verb.lesson) || 2);
      const ctx = buildVerbContextSentence({
        verb,
        person: question.person,
        form: question.expected,
        content,
        maxLesson,
      });
      if (ctx) {
        out.sentence = ctx.sentence;
        out.zh = ctx.zh;
        out.tts_text = ctx.tts_text;
      }
    }
    if (silent) {
      const formsMap = allFormsByVerb || new Map([[verb.id, formsFor(verb.id)]]);
      out.question_type = 'verb_mcq';
      out.options = buildVerbMcqOptions(verb, question.expected, formsMap);
    } else {
      out.question_type = out.sentence ? 'sentence_conjugation' : 'conjugation_type';
      out.options = null;
    }
    return out;
  }

  function verbDueSummary({ now = nowFn() } = {}) {
    const verbs = eligibleVerbsUnlocked();
    const states = getAllVerbStates(db);
    const nowMs = now.getTime();
    let dueCount = 0;
    let activeCards = 0;
    let masteredCards = 0;
    let newCandidates = 0;
    const seenLemmaPerson = new Set();

    for (const verb of verbs) {
      const simple = isRegularFirstGroupSimple(verb);
      const personPool = simple ? SIMPLE_GROUP1_PERSONS : persons.map((p) => p.id);
      for (const personId of personPool) {
        const dedupKey = `${normalizeKey(verb.lemma)}::${personId}`;
        if (seenLemmaPerson.has(dedupKey)) continue;
        seenLemmaPerson.add(dedupKey);
        const state = states.get(`${verb.id}::${personId}`);
        if (state) {
          activeCards += 1;
          if (Number(state.stability_days) >= 14) masteredCards += 1;
          if (state.due_at && Date.parse(state.due_at) <= nowMs) dueCount += 1;
        } else {
          newCandidates += 1;
        }
      }
    }
    return {
      due_count: dueCount,
      active_cards: activeCards,
      mastered_cards: masteredCards,
      total_eligible_verbs: verbs.length,
      new_verb_candidates: newCandidates,
    };
  }

  function pickSmartDueQuestions({
    limit = 12,
    verbIds = null,
    excludeLemmas = new Set(),
    silent = false,
    reviewOnly = false,
    includeContext = true,
    newVerbCap = 3,
    allowPracticeFallback = false,
    now = nowFn(),
  } = {}) {
    const excludedSet = excludeLemmas instanceof Set
      ? excludeLemmas
      : new Set([...(excludeLemmas || [])].map((l) => normalizeKey(l)));
    let candidateVerbs = eligibleVerbsUnlocked();
    if (Array.isArray(verbIds) && verbIds.length > 0) {
      const idSet = new Set(verbIds);
      candidateVerbs = candidateVerbs.filter((v) => idSet.has(v.id));
    }
    if (excludedSet.size > 0) {
      candidateVerbs = candidateVerbs.filter((v) => !excludedSet.has(normalizeKey(v.lemma)));
    }
    if (!candidateVerbs.length) {
      return { questions: [], stats: { due_picked: 0, new_picked: 0, practice_picked: 0 } };
    }

    const states = getAllVerbStates(db);
    const allFormsByVerb = new Map();
    for (const verb of candidateVerbs) {
      allFormsByVerb.set(verb.id, formsFor(verb.id));
    }

    const nowMs = now.getTime();
    const dueCandidates = [];
    const newCandidates = [];
    const practiceCandidates = [];
    const seenPairs = new Set();

    for (const verb of candidateVerbs) {
      const byPerson = new Map((allFormsByVerb.get(verb.id) || []).map((r) => [r.person, r]));
      const simple = isRegularFirstGroupSimple(verb);
      const groupNum = [1, 2, 3].includes(Number(verb.verb_group)) ? Number(verb.verb_group) : 1;
      const priorityTier = groupNum === 3 ? 0 : (!simple || groupNum === 2 || Number(verb.reflexive) === 1 ? 1 : 2);

      for (const person of persons) {
        const row = byPerson.get(person.id);
        if (!row) continue;
        const pairKey = `${normalizeKey(verb.lemma)}::${person.id}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const state = states.get(`${verb.id}::${person.id}`) || null;
        if (state) {
          const lastMs = state.last_review_at ? Date.parse(state.last_review_at) : nowMs;
          const elapsedDays = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 86400000) : 0;
          const rNow = retrievability(Number(state.stability_days) || 0.007, elapsedDays);
          const dueMs = state.due_at ? Date.parse(state.due_at) : 0;
          const entry = { verb, person, row, state, rNow, priorityTier };
          if (state.due_at && dueMs <= nowMs) dueCandidates.push(entry);
          else practiceCandidates.push(entry);
        } else if (!reviewOnly && newVerbCap > 0) {
          if (simple && !SIMPLE_GROUP1_PERSONS.includes(person.id)) continue;
          newCandidates.push({ verb, person, row, state: null, priorityTier });
        }
      }
    }

    dueCandidates.sort((a, b) => (a.rNow - b.rNow) || (a.priorityTier - b.priorityTier) || (a.verb.lesson - b.verb.lesson));
    newCandidates.sort((a, b) => (a.priorityTier - b.priorityTier) || (a.verb.lesson - b.verb.lesson));
    practiceCandidates.sort((a, b) => (a.rNow - b.rNow) || (a.priorityTier - b.priorityTier));

    const pickedEntries = [];
    const pickedKeys = new Set();
    const pushEntry = (entry) => {
      const k = `${entry.verb.id}::${entry.person.id}`;
      if (pickedKeys.has(k)) return false;
      pickedKeys.add(k);
      pickedEntries.push(entry);
      return true;
    };

    let duePicked = 0;
    for (const item of dueCandidates) {
      if (pickedEntries.length >= limit) break;
      if (pushEntry(item)) duePicked += 1;
    }

    let newPicked = 0;
    if (!reviewOnly && pickedEntries.length < limit && newVerbCap > 0) {
      for (const item of newCandidates) {
        if (pickedEntries.length >= limit || newPicked >= newVerbCap) break;
        if (pushEntry(item)) newPicked += 1;
      }
    }

    let practicePicked = 0;
    if (allowPracticeFallback && pickedEntries.length < limit) {
      for (const item of practiceCandidates) {
        if (pickedEntries.length >= limit) break;
        if (pushEntry(item)) practicePicked += 1;
      }
    }

    const questions = pickedEntries.map(({ verb, person, row }) => {
      const expected = row.form;
      const display = displaySubject(verb, person, expected);
      const baseQ = {
        verb_id: verb.id,
        lemma: verb.lemma,
        lesson: verb.lesson,
        lesson_order: Number(verb.lesson_order) || 0,
        person: person.id,
        subject_label: person.label,
        display_subject: display,
        group: [1, 2, 3].includes(Number(verb.verb_group)) ? GROUP_LABELS[Number(verb.verb_group)] : '',
        verb_group: [1, 2, 3].includes(Number(verb.verb_group)) ? Number(verb.verb_group) : null,
        reflexive: Boolean(verb.reflexive),
        h_aspire: Boolean(verb.h_aspire),
        note: verb.note || '',
        expected,
        accepted: acceptedOf(row.accepted_json),
        prompt: `${display} ___ (${verb.lemma})`,
      };
      return attachVerbContext(baseQ, verb, { includeContext, silent, allFormsByVerb });
    });

    return {
      questions,
      stats: { due_picked: duePicked, new_picked: newPicked, practice_picked: practicePicked },
    };
  }

  function recordVerbFsrsAnswer({
    question,
    rawAnswer,
    activeMs = null,
    wasInterrupted = false,
    isTouch = false,
    now = nowFn(),
  }) {
    const result = gradeVerb({
      expected: question.expected,
      accepted: question.accepted,
      person: question.person,
      reflexive: question.reflexive,
      display_subject: question.display_subject,
    }, rawAnswer);
    const settings = getSettings(db);
    const desiredRetention = Number(settings.fsrs_retention) || DEFAULT_RETENTION;
    const qType = question.question_type || 'conjugation_type';
    const { effort } = classifyLatency({
      activeMs,
      latencyValid: !wasInterrupted,
      questionType: qType,
      targetLength: String(question.expected || '').length,
      isTouch: Boolean(isTouch),
    });

    let rating = 3;
    if (!result.correct) rating = 1;
    else if (result.feedback_type === 'accent' || effort === 'hard') rating = 2;
    else if (effort === 'easy') rating = 4;

    const existing = getVerbState(db, question.verb_id, question.person)
      || defaultVerbState(question.verb_id, question.person);
    const next = updateFsrsState({
      state: existing,
      rating,
      hintUsed: false,
      feedbackType: result.feedback_type,
      now,
      desiredRetention,
    });
    const nextStreak = result.correct ? (Number(existing.correct_streak) || 0) + 1 : 0;
    const savedState = {
      verb_id: question.verb_id,
      person: question.person,
      stability_days: next.stability_days,
      difficulty: next.difficulty,
      reps: next.reps,
      lapses: next.lapses,
      correct_streak: nextStreak,
      due_at: next.due_at,
      last_review_at: next.last_review_at,
      last_question_type: qType,
      last_latency_ms: Number.isFinite(Number(activeMs)) ? Math.round(Number(activeMs)) : null,
      introduced_at: existing.introduced_at || now.toISOString(),
    };
    saveVerbState(db, savedState);
    return {
      result,
      verb_srs: {
        stability_days: next.stability_days,
        difficulty: next.difficulty,
        due_at: next.due_at,
        reps: next.reps,
        lapses: next.lapses,
        rating,
        reason: next.reason,
      },
    };
  }

  function publicQuestion(question, index, total) {
    return { ...questionPayload(question, index), total };
  }

  function summaryOf(row, answers) {
    const correct = answers.filter((a) => a.correct).length;
    return {
      answered: answers.length,
      correct,
      wrong: answers.length - correct,
      accuracy: answers.length ? Math.round((correct / answers.length) * 100) : 0,
      wrong_verbs: [...new Set(answers.filter((a) => !a.correct).map((a) => a.lemma))],
    };
  }

  function sessionResponse(row) {
    const questions = JSON.parse(row.questions_json || '[]');
    const answers = JSON.parse(row.answers_json || '[]');
    const completed = answers.length >= questions.length;
    return {
      session_id: row.id,
      mode: row.mode,
      verb_ids: JSON.parse(row.verb_ids_json || '[]'),
      question_count: questions.length,
      answered: answers.length,
      correct: answers.filter((a) => a.correct).length,
      wrong: answers.filter((a) => !a.correct).length,
      completed,
      completed_at: row.completed_at,
      current_question: completed ? null : publicQuestion(questions[answers.length], answers.length, questions.length),
      answers: answers.map((a) => ({
        question_id: a.question_id, verb_id: a.verb_id, lemma: a.lemma, person: a.person,
        answer: a.answer, correct: a.correct, expected: a.expected,
      })),
      summary: completed ? summaryOf(row, answers) : null,
    };
  }

  function createSession(payload = {}, { requestId } = {}) {
    const { verb_ids: verbIds, mode = 'sample' } = payload || {};
    try {
      const normalizedMode = mode === 'sample_18' ? 'sample' : mode;
      if (!MODES.has(mode)) throw Object.assign(new Error('invalid_mode'), { status: 400 });
      const ids = [...new Set(Array.isArray(verbIds) ? verbIds.filter(Boolean) : [])];
      if (normalizedMode !== 'smart_due' && !ids.length) {
        throw Object.assign(new Error('no_verbs_selected'), { status: 400 });
      }
      // x-v8：学习锁课次的动词不进入新会话；已选中的其他动词仍可正常开始。
      const lockedLessons = new Set(
        db.prepare('SELECT id FROM lessons WHERE learning_locked_at IS NOT NULL').all().map((row) => Number(row.id)),
      );
      let allowedIds = ids;
      let skippedLocked = [];
      if (ids.length && lockedLessons.size) {
        const placeholders = ids.map(() => '?').join(', ');
        const rows = db.prepare(`SELECT id, lesson FROM verbs WHERE id IN (${placeholders})`).all(...ids);
        const lessonById = new Map(rows.map((row) => [row.id, Number(row.lesson)]));
        skippedLocked = ids.filter((id) => lockedLessons.has(lessonById.get(id)));
        allowedIds = ids.filter((id) => !skippedLocked.includes(id));
        if (!allowedIds.length) {
          throw Object.assign(new Error('lessons_learning_locked'), { status: 409 });
        }
        if (skippedLocked.length) {
          logger?.info('verb.session.learning_locked_skipped', {
            module: 'verbs', requestId,
            message: '已上锁课次的动词不进入新会话',
            data: { skipped_verb_ids: skippedLocked, session_verb_ids: allowedIds },
          });
        }
      }

      let questions = [];
      let smartStats = null;
      if (normalizedMode === 'smart_due') {
        const picked = pickSmartDueQuestions({
          limit: Math.max(1, Math.min(36, Number(payload.limit) || 12)),
          verbIds: allowedIds.length ? allowedIds : null,
          silent: Boolean(payload.silent),
          reviewOnly: Boolean(payload.review_only),
          includeContext: payload.include_context !== false,
          newVerbCap: Number.isFinite(Number(payload.new_verb_cap)) ? Number(payload.new_verb_cap) : 3,
          allowPracticeFallback: payload.allow_practice_fallback !== false,
        });
        questions = picked.questions;
        smartStats = picked.stats;
        if (!questions.length) {
          throw Object.assign(new Error('no_due_verbs'), { status: 400 });
        }
        allowedIds = [...new Set(questions.map((q) => q.verb_id))];
      } else {
        const all = buildQuestions(allowedIds);
        if (normalizedMode === 'sample') {
          const pool = shuffle(all);
          const picked = [];
          const used = new Set();
          // 先轮转覆盖不同动词，再补齐人称。
          const byVerb = new Map();
          for (const q of pool) {
            if (!byVerb.has(q.verb_id)) byVerb.set(q.verb_id, []);
            byVerb.get(q.verb_id).push(q);
          }
          const buckets = shuffle([...byVerb.values()]);
          while (picked.length < 18 && buckets.some((b) => b.length)) {
            for (const bucket of buckets) {
              if (picked.length >= 18) break;
              if (!bucket.length) continue;
              const q = bucket.pop();
              if (used.has(`${q.verb_id}:${q.person}`)) continue;
              used.add(`${q.verb_id}:${q.person}`);
              picked.push(q);
            }
          }
          questions = picked;
        } else if (normalizedMode === 'shuffled') {
          questions = shuffle(all);
        } else {
          questions = [...all].sort((a, b) => (a.lesson - b.lesson) || (a.lesson_order - b.lesson_order) || a.lemma.localeCompare(b.lemma));
        }
        if (payload.include_context) {
          const verbCache = new Map();
          questions = questions.map((q) => {
            if (!verbCache.has(q.verb_id)) verbCache.set(q.verb_id, loadVerb(q.verb_id));
            return attachVerbContext(q, verbCache.get(q.verb_id), { includeContext: true, silent: false });
          });
        }
      }

      const id = `cs_${crypto.randomUUID()}`;
      db.prepare(`
        INSERT INTO conjugation_sessions (id, verb_ids_json, mode, questions_json, answers_json, created_at)
        VALUES (?, ?, ?, ?, '[]', ?)
      `).run(id, JSON.stringify(allowedIds), normalizedMode, JSON.stringify(questions), new Date().toISOString());
      logger?.info('conjugation.session.create', {
        module: 'verbs', requestId,
        data: {
          session_id: id, verb_ids: allowedIds, skipped_locked_verb_ids: skippedLocked,
          mode: normalizedMode, question_count: questions.length, smart_stats: smartStats,
        },
      });
      return {
        session_id: id,
        question_count: questions.length,
        mode: normalizedMode,
        smart_stats: smartStats,
        skipped_locked_verb_ids: skippedLocked,
        first_question: publicQuestion(questions[0], 0, questions.length),
        questions: questions.map((q, i) => publicQuestion(q, i, questions.length)),
      };
    } catch (error) {
      logger?.warn('conjugation.session.fail', {
        module: 'verbs', requestId,
        data: { error: error.message, verb_ids: verbIds, mode },
      });
      throw error;
    }
  }

  function getSession(sessionId, { requestId } = {}) {
    const row = db.prepare('SELECT * FROM conjugation_sessions WHERE id = ?').get(sessionId);
    if (!row) throw Object.assign(new Error('session_not_found'), { status: 404 });
    logger?.info('conjugation.session.resume', {
      module: 'verbs', requestId, data: { session_id: sessionId },
    });
    return sessionResponse(row);
  }

  function answerSession(sessionId, {
    question_id: questionId,
    answer = '',
    active_ms: activeMs = null,
    was_interrupted: wasInterrupted = false,
    is_touch: isTouch = false,
  }, { requestId } = {}) {
    const row = db.prepare('SELECT * FROM conjugation_sessions WHERE id = ?').get(sessionId);
    if (!row) throw Object.assign(new Error('session_not_found'), { status: 404 });
    const questions = JSON.parse(row.questions_json || '[]');
    const answers = JSON.parse(row.answers_json || '[]');
    if (answers.length >= questions.length) throw Object.assign(new Error('session_completed'), { status: 400 });
    const question = questions[answers.length];
    if (questionId && questionId !== `q_${answers.length + 1}`) {
      throw Object.assign(new Error('question_out_of_order'), { status: 400 });
    }

    const shouldUpdateVerbFsrs = row.mode === 'smart_due'
      || Boolean(getVerbState(db, question.verb_id, question.person))
      || Boolean(stateForLemma(question.lemma)?.introduced_at);

    let result;
    let verbSrs = null;
    if (shouldUpdateVerbFsrs) {
      const recorded = recordVerbFsrsAnswer({
        question,
        rawAnswer: answer,
        activeMs,
        wasInterrupted,
        isTouch,
      });
      result = recorded.result;
      verbSrs = recorded.verb_srs;
    } else {
      result = gradeVerb({
        expected: question.expected,
        accepted: question.accepted,
        person: question.person,
        reflexive: question.reflexive,
        display_subject: question.display_subject,
      }, answer);
    }

    const stored = {
      question_id: `q_${answers.length + 1}`,
      verb_id: question.verb_id,
      lemma: question.lemma,
      person: question.person,
      answer: String(answer || '').slice(0, 200),
      correct: result.correct,
      expected: question.expected,
    };
    answers.push(stored);
    const completed = answers.length >= questions.length;
    db.prepare(`
      UPDATE conjugation_sessions SET answers_json = ?, completed_at = ? WHERE id = ?
    `).run(JSON.stringify(answers), completed ? new Date().toISOString() : null, sessionId);
    db.prepare(`
      INSERT INTO conjugation_answers (session_id, verb_id, person, answer, expected, correct, feedback_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId, question.verb_id, question.person, stored.answer, question.expected,
      result.correct ? 1 : 0, result.feedback_type || (result.correct ? 'correct' : 'wrong'),
      new Date().toISOString(),
    );
    logger?.info('conjugation.answer', {
      module: 'verbs', requestId,
      data: {
        session_id: sessionId,
        verb_id: question.verb_id,
        person: question.person,
        correct: result.correct,
        verb_fsrs_updated: Boolean(verbSrs),
      },
    });
    const updated = db.prepare('SELECT * FROM conjugation_sessions WHERE id = ?').get(sessionId);
    return {
      correct: result.correct,
      feedback_type: result.feedback_type,
      message: result.message || '',
      user_answer: stored.answer,
      expected: result.expected,
      accepted: question.accepted,
      note: question.note,
      verb_srs: verbSrs,
      progress: {
        answered: answers.length,
        total: questions.length,
        correct: answers.filter((a) => a.correct).length,
        wrong: answers.filter((a) => !a.correct).length,
      },
      next_question: completed ? null : publicQuestion(questions[answers.length], answers.length, questions.length),
      completed,
      summary: completed ? summaryOf(row, answers) : null,
      session: sessionResponse(updated),
    };
  }

  return {
    listVerbs,
    createSession,
    getSession,
    answerSession,
    verbDueSummary,
    pickSmartDueQuestions,
    recordVerbFsrsAnswer,
  };
}
