/**
 * 旧版内存态动词变位会话（/api/sessions/verbs/*，x-v1 兼容保留）。
 * 现行持久化变位会话在 conjugation.mjs；单独抽离使 services.mjs 聚焦核心装配。
 */
import crypto from 'node:crypto';
import { logAttempt } from './db.mjs';
import { gradeVerb } from './grading.mjs';
import { normalizeKey } from './text.mjs';
import { safeJsonArray, shuffle } from './utils.mjs';

function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function createLegacyVerbService({ db, content, logger, sessions, pending, verbPool, now, today }) {
  function startVerbs({ requestId }) {
    const pool = verbPool();
    logger?.info('verb.pool.filter', {
      module: 'verbs', requestId,
      data: {
        total: pool.total,
        eligible: pool.eligible,
        excluded_supplementary: pool.excluded_supplementary,
        excluded_not_ready: pool.excluded_not_ready,
        excluded_no_word: pool.excluded_no_word,
      },
    });
    if (!pool.eligible) {
      return {
        done: true,
        total: 0,
        pool,
        message: '可变位动词不足：需要 canonical 且 sentence_ready 的动词。',
      };
    }
    const eligibleVerbs = pool.verbs.map((item) => {
      const row = db.prepare('SELECT * FROM verbs WHERE id = ?').get(item.id);
      if (!row) return null;
      const forms = db.prepare(`
        SELECT person, form, accepted_json FROM verb_forms
        WHERE verb_id = ? AND mood = 'indicatif' AND tense = 'présent'
      `).all(item.id);
      const byPerson = new Map(forms.map((form) => [form.person, form]));
      const ordered = content.persons.map((person) => byPerson.get(person.id)).filter(Boolean);
      if (ordered.length < 6) return null;
      return {
        id: row.id, lemma: row.lemma, lesson: row.lesson,
        source: row.source,
        group: [1, 2, 3].includes(Number(row.verb_group)) ? (Number(row.verb_group) === 1 ? '1er groupe' : `${Number(row.verb_group)}e groupe`) : '未分组',
        reflexive: Boolean(row.reflexive),
        h_aspire: Boolean(row.h_aspire),
        note: row.note || '',
        forms: ordered.map((form) => form.form),
        variants: Object.fromEntries(ordered.map((form) => [form.person, safeJsonArray(form.accepted_json)])),
      };
    }).filter(Boolean);
    const chosen = shuffle(eligibleVerbs).slice(0, Math.min(3, eligibleVerbs.length));
    const persons = content.persons;
    const questions = [];
    for (const verb of chosen) {
      for (const person of persons) {
        const index = persons.findIndex((p) => p.id === person.id);
        const form = verb.forms[index];
        if (!form) continue;
        const startsWithVowel = /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(form);
        const elide = person.id === 'je' && !verb.reflexive && !verb.h_aspire && startsWithVowel;
        const displaySubject = person.id === 'je'
          ? (elide ? 'j’' : 'je')
          : person.subject;
        questions.push({
          verb_id: verb.id,
          lemma: verb.lemma,
          person: person.id,
          subject_label: person.subject,
          display_subject: displaySubject,
          group: verb.group,
          reflexive: verb.reflexive,
          supplementary: verb.source === 'supplementary',
          note: verb.note || '',
          expected: form,
          accepted: verb.variants?.[person.id] || [],
          prompt: `${displaySubject} ___ (${verb.lemma})`,
          layer: 2,
        });
      }
    }
    let ordered = shuffle(questions);
    for (let i = 0; i < ordered.length; i += 1) {
      if (i >= 2 && ordered[i].verb_id === ordered[i - 1].verb_id && ordered[i].verb_id === ordered[i - 2].verb_id) {
        const swapAt = ordered.findIndex((q, j) => j > i && q.verb_id !== ordered[i].verb_id);
        if (swapAt !== -1) [ordered[i], ordered[swapAt]] = [ordered[swapAt], ordered[i]];
      }
    }
    ordered = ordered.slice(0, 18);
    const session = {
      id: randomId('verb'),
      section: 'verbs',
      questions: ordered,
      pointer: 0,
      answered: 0,
      correct: 0,
      wrong: 0,
      byVerb: {},
      startedAt: now().toISOString(),
      finished: false,
    };
    sessions.set(session.id, session);
    logger?.info('verb.session.start', {
      module: 'verbs', requestId, sessionId: session.id,
      data: { verbs: chosen.map((v) => v.id), total: ordered.length },
    });
    return {
      session_id: session.id,
      total: ordered.length,
      verbs: chosen.map((v) => ({ id: v.id, lemma: v.lemma, lesson: v.lesson, source: v.source || 'canonical' })),
      persons: persons.map((p) => ({ id: p.id, label: p.label })),
      pool: {
        eligible: pool.eligible,
        excluded_supplementary: pool.excluded_supplementary,
        excluded_not_ready: pool.excluded_not_ready,
        reduced: ordered.length < 18,
      },
    };
  }

  function nextVerb(sessionId, { requestId }) {
    const session = sessions.get(sessionId);
    if (!session || session.section !== 'verbs') throw new Error('session_not_found');
    if (session.finished || session.pointer >= session.questions.length) {
      session.finished = true;
      return {
        done: true,
        summary: {
          answered: session.answered,
          correct: session.correct,
          wrong: session.wrong,
          by_verb: session.byVerb,
        },
      };
    }
    const question = session.questions[session.pointer];
    session.pointer += 1;
    const questionId = randomId('vq');
    pending.set(questionId, {
      sessionId, type: 'verb', question, hintUsed: false, createdAt: Date.now(),
    });
    logger?.info('question.render', {
      module: 'verbs', requestId, sessionId,
      data: {
        question_type: 'verb_present', verb_id: question.verb_id, person: question.person,
        layer: 2, elision_required: question.display_subject === 'j’',
      },
    });
    return {
      done: false,
      question: {
        question_id: questionId,
        prompt: question.prompt,
        subject: question.display_subject,
        lemma: question.lemma,
        person: question.person,
        subject_label: question.subject_label,
        group: question.group,
        reflexive: question.reflexive,
        supplementary: question.supplementary,
        layer: 2,
        index: session.pointer,
        total: session.questions.length,
      },
      progress: { answered: session.answered, total: session.questions.length, correct: session.correct },
    };
  }

  function answerVerb({ session_id: sessionId, question_id: questionId, answer = '' }, { requestId }) {
    const session = sessions.get(sessionId);
    if (!session || session.section !== 'verbs') throw new Error('session_not_found');
    const entry = pending.get(questionId);
    if (!entry || entry.sessionId !== sessionId) throw new Error('question_not_found');
    logger?.info('answer.submit', {
      module: 'verbs', requestId, sessionId,
      data: {
        question_type: 'verb_present',
        answer_length: String(answer).length,
        normalized_answer: normalizeKey(answer),
      },
    });
    const question = entry.question;
    const result = gradeVerb({
      expected: question.expected,
      accepted: question.accepted,
      person: question.person,
      reflexive: question.reflexive,
      display_subject: question.display_subject,
      note: question.note,
    }, answer);
    pending.delete(questionId);
    session.answered += 1;
    if (result.correct) session.correct += 1;
    else session.wrong += 1;
    session.byVerb[question.verb_id] = session.byVerb[question.verb_id] || { correct: 0, wrong: 0 };
    if (result.correct) session.byVerb[question.verb_id].correct += 1;
    else session.byVerb[question.verb_id].wrong += 1;
    const day = today();
    logAttempt(db, {
      request_id: requestId, session_id: sessionId, word_id: `verb:${question.verb_id}`,
      question_type: 'verb_present', layer: 2, prompt: question.prompt, answer,
      normalized_answer: normalizeKey(answer), correct: result.correct ? 1 : 0,
      expected: result.expected, hint_used: 0, is_new: 0, feedback_type: result.feedback_type, local_date: day,
    });
    logger?.info('db.write', {
      module: 'verbs', requestId, sessionId,
      data: { table: 'question_attempts', operation: 'insert', transaction_id: sessionId, duration_ms: 0 },
    });
    logger?.info('grading.local', {
      module: 'verbs', requestId, sessionId,
      data: {
        question_type: 'verb_present', verb_id: question.verb_id, person: question.person,
        correct: result.correct, expected: result.expected, actual: answer,
        normalized: normalizeKey(answer), error_type: result.feedback_type,
        elision_required: question.display_subject === 'j’',
      },
    });
    return {
      correct: result.correct,
      feedback_type: result.feedback_type,
      message: result.message,
      expected: result.expected,
      note: question.note,
      progress: { answered: session.answered, total: session.questions.length, correct: session.correct, wrong: session.wrong },
    };
  }

  return { startVerbs, nextVerb, answerVerb };
}
