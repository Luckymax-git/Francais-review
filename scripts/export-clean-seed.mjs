#!/usr/bin/env node
/**
 * 从本地 app.db 只读导出纯净扩展词库与动词种子（web/data/curated_seed.json）。
 * - 严格只读打开原库，绝不写原库；
 * - 只导出 lessons(id > 6)、word_senses(lesson_id > 6 AND deleted_at IS NULL)、verbs、verb_forms；
 * - 严格剔除个人学习状态、答题历史、微冲刺会话、密钥与管理员数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DB = path.join(ROOT, 'web', 'data', 'app.db');
const DEFAULT_OUT = path.join(ROOT, 'web', 'data', 'curated_seed.json');

const FORBIDDEN_FIELDS = new Set([
  'stage', 'due_at', 'interval_index', 'lapses', 'stability_days', 'difficulty',
  'reps', 'api_key', 'password_hash', 'salt', 'master_key', 'ciphertext',
  'queue_json', 'answers_json', 'unlocked_at', 'unlock_source',
]);

function validateCleanPayload(obj) {
  const stack = [obj];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    for (const [k, v] of Object.entries(cur)) {
      if (FORBIDDEN_FIELDS.has(k)) {
        throw new Error(`发现不允许进入纯净种子的字段: ${k}`);
      }
      if (v && typeof v === 'object') stack.push(v);
    }
  }
}

export function exportCleanSeed({ dbPath = DEFAULT_DB, outPath = DEFAULT_OUT } = {}) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`找不到数据库文件: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const lessons = db.prepare(`
      SELECT id, title, theme, grammar_tags, archived_at, learning_locked_at, learning_lock_reason
      FROM lessons
      WHERE id > 6
      ORDER BY id
    `).all();

    const words = db.prepare(`
      SELECT
        id, lesson_id, lemma, kind, pos_raw, pos_label, sense_zh, gender,
        feminine_form, plural_form, article_mode, answer_display, accepted_json,
        h_aspire, elision, reflexive, proper, phrase, audio_url, grammar_tags,
        note, expose_json, content_status, source, in_lesson_order, raw_french,
        entry_type, proper_noun, review_status, content_origin, accepted_article_variants,
        possessive_person, possessor_number, possessed_gender, possessed_number,
        starts_with_vowel_or_mute_h, possessive_form, prompt_noun,
        enrichment_status, context_text, invariable, feminine_same_as_masculine_info,
        gender_applicable, field_status, context_zh, example_sentence_fr,
        example_sentence_zh, quality_notes, optional_missing, draft,
        h_aspire_state, feminine_kind, plural_kind, agreement, natural_key, former_natural_keys
      FROM word_senses
      WHERE lesson_id > 6 AND deleted_at IS NULL
      ORDER BY lesson_id, COALESCE(in_lesson_order, 9999), id
    `).all();

    const verbs = db.prepare(`
      SELECT
        id, lemma, lesson, verb_group, reflexive, supplementary,
        h_aspire, h_muet, note, source, conjugation_status, is_common, generated_by
      FROM verbs
      ORDER BY lesson, lemma, id
    `).all();

    const verbForms = db.prepare(`
      SELECT verb_id, mood, tense, person, form, accepted_json, elision_required, generated_by
      FROM verb_forms
      ORDER BY verb_id, mood, tense, person
    `).all();

    const payload = {
      schema_version: Number(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v || 0),
      exported_at: new Date().toISOString(),
      lessons,
      word_senses: words,
      verbs,
      verb_forms: verbForms,
    };

    validateCleanPayload(payload);

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpPath = `${outPath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, outPath);

    return {
      outPath,
      lessons: lessons.length,
      word_senses: words.length,
      verbs: verbs.length,
      verb_forms: verbForms.length,
    };
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = exportCleanSeed();
  console.log('[export-clean-seed] ✓ 已生成脱敏纯净课程种子:', summary);
}
