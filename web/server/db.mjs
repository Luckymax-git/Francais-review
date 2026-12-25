/**
 * SQLite 存档层（需求第 6 节）。
 * 使用 Node 内置 node:sqlite，无需安装依赖；启用 WAL、外键和迁移。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeKey } from './text.mjs';
import { elidesNoun, isNounAnswerEntry, nounAcceptedAnswers } from './nouns.mjs';
import {
  isPossessiveEntry, possessiveContextStatus, possessiveFieldsOf, possessiveSeedFields,
} from './possessive.mjs';
import { enrichmentStatusFor, fieldSourcesFor, fieldStatusFor, hardErrors, optionalMissingFields, genderCapability, isInvariable } from './wordmeta.mjs';

/**
 * P2：词条稳定身份键 = sha1(课次 | 规范化词形 | 词性)。
 * 与 in_lesson_order（展示序，可调可重复）解耦：管理员改序号/词形后重导入同一 CSV 仍命中同一条。
 */
export function wordNaturalKey(lessonId, lemma, posRaw) {
  const basis = `${Number(lessonId)}|${normalizeKey(String(lemma || ''))}|${String(posRaw || '').trim().toLowerCase()}`;
  return crypto.createHash('sha1').update(basis).digest('hex');
}

/** 回填 natural_key；活行重复时保留最早一条、其余软删（note 标注），幂等。 */
export function backfillNaturalKeys(db) {
  const rows = db.prepare('SELECT id, lesson_id, lemma, pos_raw, deleted_at FROM word_senses ORDER BY rowid').all();
  const update = db.prepare('UPDATE word_senses SET natural_key = ? WHERE id = ?');
  const softDelete = db.prepare(`
    UPDATE word_senses SET deleted_at = ?, note = TRIM(COALESCE(note, '') || ' [natural_key_dedup]') WHERE id = ?
  `);
  const seenLive = new Set();
  let deduped = 0;
  for (const row of rows) {
    const key = wordNaturalKey(row.lesson_id, row.lemma, row.pos_raw);
    // 先软删再写键：重复活行脱离唯一部分索引后才能写入同键。
    if (!row.deleted_at && seenLive.has(key)) {
      softDelete.run(nowIso(), row.id);
      deduped += 1;
    } else if (!row.deleted_at) {
      seenLive.add(key);
    }
    update.run(key, row.id);
  }
  return { rows: rows.length, deduped };
}
import {
  complexityScore, frameSignatureOf, fullSentence, inferFrameParts, lexicalSignatureOf,
} from './activity-quality.mjs';

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS lessons (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        theme TEXT NOT NULL,
        grammar_tags TEXT NOT NULL,
        unlocked INTEGER NOT NULL DEFAULT 0,
        unlocked_at TEXT,
        unlock_source TEXT
      );

      CREATE TABLE IF NOT EXISTS word_senses (
        id TEXT PRIMARY KEY,
        lesson_id INTEGER NOT NULL,
        lemma TEXT NOT NULL,
        kind TEXT NOT NULL,
        pos_raw TEXT,
        pos_label TEXT,
        sense_zh TEXT NOT NULL,
        gender TEXT,
        feminine_form TEXT,
        plural_form TEXT,
        article_mode TEXT,
        answer_display TEXT NOT NULL,
        accepted_json TEXT NOT NULL,
        h_aspire INTEGER NOT NULL DEFAULT 0,
        elision INTEGER NOT NULL DEFAULT 0,
        reflexive INTEGER NOT NULL DEFAULT 0,
        proper INTEGER NOT NULL DEFAULT 0,
        phrase INTEGER NOT NULL DEFAULT 0,
        audio_url TEXT,
        grammar_tags TEXT NOT NULL,
        note TEXT,
        expose_json TEXT,
        content_status TEXT NOT NULL DEFAULT 'ready'
      );

      CREATE TABLE IF NOT EXISTS word_forms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        word_id TEXT NOT NULL REFERENCES word_senses(id) ON DELETE CASCADE,
        form TEXT NOT NULL,
        form_type TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_word_forms_word ON word_forms(word_id);

      CREATE TABLE IF NOT EXISTS verbs (
        id TEXT PRIMARY KEY,
        lemma TEXT NOT NULL,
        lesson INTEGER NOT NULL,
        verb_group TEXT,
        reflexive INTEGER NOT NULL DEFAULT 0,
        supplementary INTEGER NOT NULL DEFAULT 0,
        h_aspire INTEGER NOT NULL DEFAULT 0,
        h_muet INTEGER NOT NULL DEFAULT 0,
        note TEXT
      );

      CREATE TABLE IF NOT EXISTS verb_forms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        verb_id TEXT NOT NULL REFERENCES verbs(id) ON DELETE CASCADE,
        mood TEXT NOT NULL DEFAULT 'indicatif',
        tense TEXT NOT NULL DEFAULT 'présent',
        person TEXT NOT NULL,
        form TEXT NOT NULL,
        accepted_json TEXT NOT NULL DEFAULT '[]',
        elision_required INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_verb_forms_verb ON verb_forms(verb_id);

      CREATE TABLE IF NOT EXISTS user_word_state (
        word_id TEXT PRIMARY KEY REFERENCES word_senses(id) ON DELETE CASCADE,
        stage INTEGER NOT NULL DEFAULT 0,
        sentence_ready INTEGER NOT NULL DEFAULT 0,
        productive INTEGER NOT NULL DEFAULT 0,
        due_at TEXT,
        interval_index INTEGER NOT NULL DEFAULT -1,
        lapses INTEGER NOT NULL DEFAULT 0,
        introduced_at TEXT,
        introduced_on TEXT,
        correct_total INTEGER NOT NULL DEFAULT 0,
        stage_correct INTEGER NOT NULL DEFAULT 0,
        stage_types TEXT NOT NULL DEFAULT '[]',
        stage_days TEXT NOT NULL DEFAULT '[]',
        free_pass_days TEXT NOT NULL DEFAULT '[]',
        last_answer_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_state_due ON user_word_state(due_at);
      CREATE INDEX IF NOT EXISTS idx_state_introduced ON user_word_state(introduced_on);

      CREATE TABLE IF NOT EXISTS review_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        word_id TEXT NOT NULL,
        request_id TEXT,
        session_id TEXT,
        question_type TEXT,
        correct INTEGER NOT NULL,
        stage_before INTEGER,
        stage_after INTEGER,
        interval_before INTEGER,
        interval_after INTEGER,
        due_before TEXT,
        due_after TEXT,
        lapses INTEGER,
        reason TEXT,
        local_date TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_review_word ON review_events(word_id);

      CREATE TABLE IF NOT EXISTS question_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT,
        session_id TEXT,
        word_id TEXT,
        question_type TEXT,
        layer TEXT,
        prompt TEXT,
        answer TEXT,
        normalized_answer TEXT,
        correct INTEGER NOT NULL,
        expected TEXT,
        hint_used INTEGER NOT NULL DEFAULT 0,
        is_new INTEGER NOT NULL DEFAULT 0,
        feedback_type TEXT,
        local_date TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_items (
        id TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        sentence TEXT NOT NULL,
        answer TEXT NOT NULL,
        zh TEXT,
        target TEXT,
        sense TEXT,
        difficulty INTEGER,
        why_unique TEXT,
        source TEXT,
        validation_status TEXT,
        validation_json TEXT,
        hash TEXT NOT NULL,
        contrast TEXT,
        in_pool INTEGER NOT NULL DEFAULT 1,
        times_seen INTEGER NOT NULL DEFAULT 0,
        last_served_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_hash ON activity_items(hash);

      CREATE TABLE IF NOT EXISTS activity_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT,
        item_id TEXT NOT NULL,
        answer TEXT,
        normalized_answer TEXT,
        correct INTEGER NOT NULL,
        error_type TEXT,
        local_date TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_activity_attempt_item ON activity_attempts(item_id);

      CREATE TABLE IF NOT EXISTS llm_cache (
        cache_key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        model TEXT,
        prompt_version TEXT,
        tokens INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE user_word_state ADD COLUMN known INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE user_word_state ADD COLUMN srs_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE word_senses ADD COLUMN source TEXT NOT NULL DEFAULT 'canonical';
      ALTER TABLE verbs ADD COLUMN source TEXT NOT NULL DEFAULT 'canonical';

      CREATE TABLE IF NOT EXISTS activity_seen (
        user_id TEXT NOT NULL,
        item_hash TEXT NOT NULL,
        first_served_at TEXT NOT NULL,
        PRIMARY KEY (user_id, item_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_activity_seen_hash ON activity_seen(item_hash);

      INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at)
      SELECT 'local', hash, COALESCE(last_served_at, created_at, datetime('now'))
      FROM activity_items WHERE times_seen > 0;

      INSERT OR IGNORE INTO activity_seen (user_id, item_hash, first_served_at)
      SELECT 'local', i.hash, COALESCE(a.created_at, datetime('now'))
      FROM activity_attempts a JOIN activity_items i ON i.id = a.item_id;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE user_word_state ADD COLUMN free_passes INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE word_senses ADD COLUMN in_lesson_order INTEGER;
      ALTER TABLE word_senses ADD COLUMN raw_french TEXT;
      ALTER TABLE word_senses ADD COLUMN entry_type TEXT;
      ALTER TABLE word_senses ADD COLUMN proper_noun INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE word_senses ADD COLUMN import_batch_id TEXT;
      ALTER TABLE word_senses ADD COLUMN review_status TEXT NOT NULL DEFAULT 'ready';

      ALTER TABLE verbs ADD COLUMN conjugation_status TEXT NOT NULL DEFAULT 'complete';

      CREATE TABLE IF NOT EXISTS user_progress (
        user_id TEXT NOT NULL DEFAULT 'local',
        date TEXT NOT NULL,
        new_words_today INTEGER NOT NULL DEFAULT 0,
        new_words_completed_today INTEGER NOT NULL DEFAULT 0,
        total_learned INTEGER NOT NULL DEFAULT 0,
        mastered_total INTEGER NOT NULL DEFAULT 0,
        daily_new_goal INTEGER NOT NULL DEFAULT 20,
        last_study_date TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, date)
      );

      CREATE TABLE IF NOT EXISTS admin_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id INTEGER,
        action TEXT NOT NULL,
        target TEXT,
        details_json TEXT,
        ip TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at);

      CREATE TABLE IF NOT EXISTS activity_configs (
        activity_id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS activity_batches (
        id TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        target_json TEXT,
        actual_json TEXT,
        rejected INTEGER NOT NULL DEFAULT 0,
        source TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS import_batches (
        id TEXT PRIMARY KEY,
        file_name TEXT,
        file_hash TEXT,
        lesson_numbers TEXT,
        rows INTEGER NOT NULL DEFAULT 0,
        inserted INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        warnings INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        status TEXT NOT NULL DEFAULT 'preview',
        created_at TEXT NOT NULL,
        created_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_import_batches_hash ON import_batches(file_hash);
    `,
    run(db) {
      // 老库补齐课内序号；新课次导入依赖 (lesson_id, in_lesson_order) 合并。
      const rows = db.prepare('SELECT id, lesson_id, in_lesson_order FROM word_senses ORDER BY lesson_id, id').all();
      const next = new Map();
      for (const row of rows) {
        if (row.in_lesson_order && row.in_lesson_order > (next.get(row.lesson_id) || 0)) {
          next.set(row.lesson_id, row.in_lesson_order);
        }
      }
      const update = db.prepare('UPDATE word_senses SET in_lesson_order = ? WHERE id = ?');
      for (const row of rows) {
        if (row.in_lesson_order) continue;
        const order = (next.get(row.lesson_id) || 0) + 1;
        next.set(row.lesson_id, order);
        update.run(order, row.id);
      }
      db.exec(`
        UPDATE word_senses SET entry_type = CASE
          WHEN phrase = 1 THEN 'phrase'
          WHEN proper = 1 THEN 'proper_noun'
          WHEN kind = 'sentence' THEN 'sentence'
          ELSE 'word' END
        WHERE entry_type IS NULL;
        UPDATE word_senses SET proper_noun = proper WHERE proper_noun = 0 AND proper = 1;
        UPDATE word_senses SET raw_french = lemma WHERE raw_french IS NULL;
        UPDATE word_senses SET review_status = 'ready' WHERE review_status IS NULL OR review_status = '';
        CREATE INDEX IF NOT EXISTS idx_word_lesson_order
          ON word_senses(lesson_id, in_lesson_order);
        UPDATE settings SET value = '20' WHERE key = 'daily_new_limit' AND value = '10';
      `);
    },
  },
  {
    version: 4,
    sql: `
      ALTER TABLE word_senses ADD COLUMN content_origin TEXT NOT NULL DEFAULT 'seed_json';

      CREATE TABLE IF NOT EXISTS seed_state (
        id TEXT PRIMARY KEY,
        seed_version TEXT NOT NULL,
        seed_hash TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conjugation_sessions (
        id TEXT PRIMARY KEY,
        verb_ids_json TEXT NOT NULL,
        mode TEXT NOT NULL,
        questions_json TEXT NOT NULL,
        answers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS conjugation_answers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES conjugation_sessions(id) ON DELETE CASCADE,
        verb_id TEXT NOT NULL,
        person TEXT NOT NULL,
        answer TEXT,
        expected TEXT,
        correct INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conjugation_answers_session ON conjugation_answers(session_id);
    `,
    run(db) {
      // 旧库已有内容但没有 seed_state：标记为 legacy_preseeded，不再自动回灌 JSON。
      const count = db.prepare('SELECT COUNT(*) AS n FROM word_senses').get().n;
      const hasSeed = db.prepare("SELECT id FROM seed_state WHERE id = 'words_json'").get();
      if (count > 0 && !hasSeed) {
        db.prepare(`
          INSERT OR IGNORE INTO seed_state (id, seed_version, seed_hash, applied_at)
          VALUES ('words_json', 'legacy_preseeded', 'legacy', ?)
        `).run(nowIso());
        db.prepare("UPDATE word_senses SET content_origin = 'legacy_preseeded' WHERE content_origin = 'seed_json'").run();
      }
    },
  },
  {
    version: 5,
    sql: `
      ALTER TABLE verbs ADD COLUMN is_common INTEGER NOT NULL DEFAULT 0;
    `,
    run(db) {
      // x-v4：verb_group 统一为 1/2/3；无法识别的数据保持 NULL（未分组），不默认归入第三组。
      const rows = db.prepare('SELECT id, verb_group FROM verbs').all();
      const update = db.prepare('UPDATE verbs SET verb_group = ? WHERE id = ?');
      for (const row of rows) {
        const raw = String(row.verb_group ?? '').trim();
        let group = null;
        if (['1', '2', '3'].includes(raw)) group = raw;
        else {
          const match = raw.match(/^([123])(?:er|e|ème|eme)?\s*groupe/i);
          if (match) group = match[1];
        }
        if (group !== raw) update.run(group, row.id);
      }
    },
  },
  {
    version: 6,
    sql: `
      ALTER TABLE word_senses ADD COLUMN accepted_article_variants TEXT;
      ALTER TABLE word_senses ADD COLUMN possessive_person TEXT;
      ALTER TABLE word_senses ADD COLUMN possessor_number TEXT;
      ALTER TABLE word_senses ADD COLUMN possessed_gender TEXT;
      ALTER TABLE word_senses ADD COLUMN possessed_number TEXT;
      ALTER TABLE word_senses ADD COLUMN starts_with_vowel_or_mute_h INTEGER;
      ALTER TABLE word_senses ADD COLUMN possessive_form TEXT;
      ALTER TABLE word_senses ADD COLUMN prompt_noun TEXT;
    `,
    run(db) {
      // x-v5：缓存名词接受集合；为已知主有形容词补全语境，缺语境的词条进入待审核。
      const rows = db.prepare('SELECT * FROM word_senses').all();
      const updateVariants = db.prepare('UPDATE word_senses SET accepted_article_variants = ? WHERE id = ?');
      const updatePossessive = db.prepare(`
        UPDATE word_senses SET
          possessive_person = ?, possessor_number = ?, possessed_gender = ?, possessed_number = ?,
          starts_with_vowel_or_mute_h = ?, possessive_form = ?, prompt_noun = ?, review_status = ?
        WHERE id = ?
      `);
      for (const row of rows) {
        const accepted = (() => {
          try { return JSON.parse(row.accepted_json || '[]'); } catch { return []; }
        })();
        const variants = isNounAnswerEntry(row) ? nounAcceptedAnswers({ ...row, accepted }) : [];
        updateVariants.run(variants.length ? JSON.stringify(variants) : null, row.id);
        if (!isPossessiveEntry(row)) continue;
        const merged = { ...row };
        const seed = possessiveSeedFields(row.lemma);
        if (seed) {
          for (const [key, value] of Object.entries(seed)) {
            if (merged[key] === undefined || merged[key] === null || merged[key] === '') merged[key] = value;
          }
        }
        const status = possessiveContextStatus(merged);
        const fields = possessiveFieldsOf(merged);
        const form = status.complete ? status.expected_form : fields.possessive_form;
        const canonical = !row.content_origin || ['seed_json', 'legacy_preseeded'].includes(row.content_origin);
        const review = !status.complete ? 'needs_review' : (canonical ? 'ready' : (row.review_status || 'ready'));
        updatePossessive.run(
          fields.possessive_person,
          fields.possessor_number,
          fields.possessed_gender,
          fields.possessed_number,
          fields.starts_with_vowel_or_mute_h === null ? null : (fields.starts_with_vowel_or_mute_h ? 1 : 0),
          form,
          fields.prompt_noun,
          review,
          row.id,
        );
      }
    },
  },
  {
    version: 7,
    sql: `
      ALTER TABLE lessons ADD COLUMN archived_at TEXT;
      ALTER TABLE word_senses ADD COLUMN deleted_at TEXT;
      ALTER TABLE word_senses ADD COLUMN field_sources TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE word_senses ADD COLUMN enrichment_status TEXT NOT NULL DEFAULT 'not_needed';
      ALTER TABLE word_senses ADD COLUMN context_text TEXT;
      ALTER TABLE word_senses ADD COLUMN updated_at TEXT;
      ALTER TABLE word_senses ADD COLUMN questions_stale INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS word_enrichment_suggestions (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        word_id TEXT NOT NULL,
        field TEXT NOT NULL,
        suggested_value TEXT,
        confidence REAL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'suggested',
        model TEXT,
        prompt_version TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_enrichment_unique
        ON word_enrichment_suggestions(batch_id, word_id, field);
      CREATE INDEX IF NOT EXISTS idx_enrichment_batch ON word_enrichment_suggestions(batch_id);
      CREATE INDEX IF NOT EXISTS idx_enrichment_word ON word_enrichment_suggestions(word_id);

      ALTER TABLE import_batches ADD COLUMN enrichment_json TEXT;
      ALTER TABLE import_batches ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE import_batches ADD COLUMN last_error TEXT;

      CREATE INDEX IF NOT EXISTS idx_word_deleted ON word_senses(deleted_at);
      CREATE INDEX IF NOT EXISTS idx_lesson_archived ON lessons(archived_at);
    `,
    run(db) {
      // x-v6：为旧词条补齐字段来源和补全状态；不改变学习状态。
      const now = nowIso();
      const rows = db.prepare('SELECT * FROM word_senses').all();
      const update = db.prepare(`
        UPDATE word_senses SET field_sources = ?, enrichment_status = ?, updated_at = COALESCE(updated_at, ?)
        WHERE id = ?
      `);
      for (const row of rows) {
        const source = row.content_origin === 'manual' ? 'admin' : 'csv';
        const sources = fieldSourcesFor(row, source);
        const status = enrichmentStatusFor({ ...row, field_sources: JSON.stringify(sources) });
        update.run(JSON.stringify(sources), status, now, row.id);
      }
    },
  },
  {
    version: 8,
    sql: `
      ALTER TABLE word_senses ADD COLUMN invariable INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE word_senses ADD COLUMN feminine_same_as_masculine_info INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE word_senses ADD COLUMN gender_applicable INTEGER;
      ALTER TABLE word_senses ADD COLUMN field_status TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE word_senses ADD COLUMN context_zh TEXT;
      ALTER TABLE word_senses ADD COLUMN example_sentence_fr TEXT;
      ALTER TABLE word_senses ADD COLUMN example_sentence_zh TEXT;
      ALTER TABLE word_senses ADD COLUMN quality_notes TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE word_senses ADD COLUMN optional_missing TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE word_senses ADD COLUMN ai_verification TEXT;
      ALTER TABLE word_senses ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE import_batches ADD COLUMN enrichment_state TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE import_batches ADD COLUMN auto_enrich_started_at TEXT;
      ALTER TABLE import_batches ADD COLUMN ready_for_activation_at TEXT;
      ALTER TABLE import_batches ADD COLUMN enrich_attempt_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE import_batches ADD COLUMN last_enrich_error TEXT;
      ALTER TABLE import_batches ADD COLUMN enrich_progress_json TEXT;

      ALTER TABLE verbs ADD COLUMN generated_by TEXT;
      ALTER TABLE verbs ADD COLUMN conjugation_error TEXT;
      ALTER TABLE verb_forms ADD COLUMN generated_by TEXT;

      CREATE INDEX IF NOT EXISTS idx_word_draft ON word_senses(draft);
      CREATE INDEX IF NOT EXISTS idx_import_enrich_state ON import_batches(enrichment_state);
    `,
    run(db) {
      // x-v7：补全字段状态；同形阴性不再作为硬错误；可选缺失不进入待审核。
      const now = nowIso();
      const rows = db.prepare('SELECT * FROM word_senses').all();
      const update = db.prepare(`
        UPDATE word_senses SET
          invariable = ?, feminine_same_as_masculine_info = ?, gender_applicable = ?,
          gender = ?, field_status = ?, context_zh = ?,
          optional_missing = ?, quality_notes = ?, review_status = ?, field_sources = ?
        WHERE id = ?
      `);
      for (const row of rows) {
        const cap = genderCapability(row);
        const invariable = isInvariable(row) ? 1 : 0;
        const sameForm = String(row.pos_raw || '').startsWith('adj.')
          && row.feminine_form && row.feminine_form === row.lemma;
        const gender = (() => {
          const value = String(row.gender || '').toLowerCase();
          if (cap.applicable === false) return 'none';
          if (value === 'm' || value === 'f' || value === 'epicene' || value === 'both') return value;
          if (row.article_mode === 'epicene') return 'epicene';
          if (cap.applicable === true) return 'unknown';
          return 'unknown';
        })();
        const sources = fieldSourcesFor({ ...row, invariable, gender }, row.content_origin === 'manual' ? 'admin' : 'csv');
        const merged = {
          ...row, invariable, gender, field_sources: JSON.stringify(sources),
          context_zh: row.context_zh || row.context_text || null,
        };
        const status = fieldStatusFor(merged);
        for (const field of ['gender', 'feminine_form', 'h_aspire', 'context_zh', 'invariable']) {
          if (sources[field] === 'ai_accepted' && status[field] === 'filled') status[field] = 'ai_filled';
        }
        const optional = optionalMissingFields({ ...merged, field_status: JSON.stringify(status) });
        const hard = hardErrors(merged);
        const review = hard.length
          ? 'needs_review'
          : (row.review_status === 'ready' ? 'ready' : 'active');
        const notes = optional.length
          ? [JSON.stringify({ code: 'optional_missing', fields: optional, note: '可选字段缺失，不阻塞启用/学习' })]
          : [];
        update.run(
          invariable, sameForm ? 1 : 0,
          cap.applicable === null ? null : (cap.applicable ? 1 : 0),
          gender, JSON.stringify(status), merged.context_zh,
          JSON.stringify(optional), JSON.stringify(notes), review, JSON.stringify(sources),
          row.id,
        );
      }
      db.prepare("UPDATE import_batches SET enrichment_state = 'active' WHERE enrichment_state IS NULL OR enrichment_state = ''").run();
    },
  },
  {
    version: 9,
    sql: `
      ALTER TABLE word_senses ADD COLUMN h_aspire_state TEXT NOT NULL DEFAULT 'unknown';
      CREATE INDEX IF NOT EXISTS idx_word_h_state ON word_senses(h_aspire_state);
    `,
    run(db) {
      const rows = db.prepare('SELECT * FROM word_senses').all();
      const update = db.prepare('UPDATE word_senses SET h_aspire_state = ?, h_aspire = ? WHERE id = ?');
      for (const row of rows) {
        const lemma = String(row.lemma || '');
        if (!/^[hH]/.test(lemma)) { update.run('not_applicable', 0, row.id); continue; }
        const sources = (() => { try { return JSON.parse(row.field_sources || '{}'); } catch { return {}; } })();
        if (normalizeKey(lemma) === 'habitant') {
          update.run('false', 0, row.id);
          continue;
        }
        if (row.h_aspire) { update.run('true', 1, row.id); continue; }
        if (['admin', 'ai_accepted'].includes(sources.h_aspire)) { update.run('false', 0, row.id); continue; }
        update.run('unknown', 0, row.id);
      }
    },
  },
  {
    version: 10,
    sql: `
      UPDATE verbs
      SET verb_group = CAST(CAST(verb_group AS REAL) AS INTEGER)
      WHERE verb_group IS NOT NULL
        AND verb_group LIKE '%.%'
        AND CAST(CAST(verb_group AS REAL) AS INTEGER) IN (1, 2, 3);
    `,
  },
  {
    version: 11,
    sql: `
      ALTER TABLE lessons ADD COLUMN learning_locked_at TEXT;
      ALTER TABLE lessons ADD COLUMN learning_lock_reason TEXT;
      ALTER TABLE lessons ADD COLUMN learning_locked_by TEXT;
      ALTER TABLE lessons ADD COLUMN learning_lock_updated_at TEXT;
      ALTER TABLE lessons ADD COLUMN learning_lock_updated_by TEXT;
      CREATE INDEX IF NOT EXISTS idx_lesson_learning_lock ON lessons(learning_locked_at);

      ALTER TABLE activity_items ADD COLUMN complexity_score REAL;
      ALTER TABLE activity_items ADD COLUMN frame_signature TEXT;
      ALTER TABLE activity_items ADD COLUMN lexical_signature TEXT;
      ALTER TABLE activity_items ADD COLUMN reject_reason TEXT;
      CREATE INDEX IF NOT EXISTS idx_activity_validation ON activity_items(validation_status);
      CREATE INDEX IF NOT EXISTS idx_activity_frame ON activity_items(frame_signature);

      ALTER TABLE activity_batches ADD COLUMN quality_json TEXT;

      CREATE TABLE IF NOT EXISTS session_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        section TEXT NOT NULL DEFAULT 'words',
        created_at TEXT NOT NULL,
        session_limit INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        new_count INTEGER NOT NULL DEFAULT 0,
        due_count INTEGER NOT NULL DEFAULT 0,
        practice_count INTEGER NOT NULL DEFAULT 0,
        l3_count INTEGER NOT NULL DEFAULT 0,
        l2_count INTEGER NOT NULL DEFAULT 0,
        l1_count INTEGER NOT NULL DEFAULT 0,
        l3_quota INTEGER NOT NULL DEFAULT 0,
        new_quota INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_plans_created ON session_plans(created_at);
    `,
    run(db) {
      // x-v8：每日新词软目标默认 20 → 10；只迁移仍是旧默认值的库，用户自定义值保持。
      db.prepare("UPDATE settings SET value = '10' WHERE key = 'daily_new_limit' AND value = '20'").run();
      // 为已有活动题补齐复杂度/句型指纹/近重复签名（种子题在旧库中已存在）。
      const rows = db.prepare(`
        SELECT id, sentence, answer, target, validation_json FROM activity_items
        WHERE complexity_score IS NULL OR frame_signature IS NULL OR lexical_signature IS NULL
      `).all();
      const update = db.prepare(`
        UPDATE activity_items SET complexity_score = ?, frame_signature = ?, lexical_signature = ?
        WHERE id = ?
      `);
      for (const row of rows) {
        const text = fullSentence(row);
        const parts = inferFrameParts(row);
        update.run(complexityScore(text), frameSignatureOf(parts), lexicalSignatureOf(text), row.id);
      }
    },
  },
  {
    version: 12,
    sql: `
      CREATE TABLE IF NOT EXISTS activity_buffer (
        activity_id TEXT PRIMARY KEY,
        target INTEGER NOT NULL DEFAULT 10,
        low_water INTEGER NOT NULL DEFAULT 5,
        batch_size INTEGER NOT NULL DEFAULT 10,
        max INTEGER NOT NULL DEFAULT 20,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity_generation_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL,
        activity_id TEXT NOT NULL DEFAULT 'prepositions',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        requested INTEGER NOT NULL DEFAULT 0,
        inserted INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        prompt_chars INTEGER,
        candidate_count INTEGER,
        latency_ms INTEGER,
        first_byte_ms INTEGER,
        cached INTEGER NOT NULL DEFAULT 0,
        failure_reason TEXT,
        quality_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_generation_runs_created ON activity_generation_runs(started_at);
      CREATE INDEX IF NOT EXISTS idx_generation_runs_batch ON activity_generation_runs(batch_id);
      CREATE INDEX IF NOT EXISTS idx_activity_seed_source ON activity_items(source, validation_status, in_pool);
    `,
    run(db) {
      // x-v9：活动缓冲默认参数；已有库补一行，之后可在 activity_buffer 中调整。
      db.prepare(`
        INSERT OR IGNORE INTO activity_buffer (activity_id, target, low_water, batch_size, max, updated_at)
        VALUES ('prepositions', 10, 5, 10, 20, ?)
      `).run(nowIso());
    },
  },
  {
    version: 13,
    // 法语规则审计修复：阴性/复数/一致性建模 + 数据层法语错误修正。
    sql: `
      ALTER TABLE word_senses ADD COLUMN feminine_kind TEXT;
      ALTER TABLE word_senses ADD COLUMN plural_kind TEXT;
      ALTER TABLE word_senses ADD COLUMN agreement TEXT;
    `,
    run(db) {
      const word = db.prepare('SELECT * FROM word_senses WHERE lemma = ? AND deleted_at IS NULL ORDER BY id LIMIT 1');
      const patch = db.prepare(`
        UPDATE word_senses SET
          gender = COALESCE(?, gender), feminine_form = ?, feminine_kind = ?,
          plural_form = ?, plural_kind = ?, agreement = ?,
          grammar_tags = ?, answer_display = ?, accepted_json = ?,
          accepted_article_variants = NULL, updated_at = ?
        WHERE id = ?
      `);
      const dropPluralForms = db.prepare("DELETE FROM word_forms WHERE word_id = ? AND form_type = 'plural'");
      const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');
      const now = nowIso();

      // 应用单条数据修复：rebuildAnswer 时用 nounAcceptedAnswers 重算接受集合。
      const fix = (lemma, changes) => {
        const row = word.get(lemma);
        if (!row) return false;
        const next = { ...row, ...changes };
        if (changes.answer_display === undefined) {
          if (String(row.pos_raw || '').startsWith('n.') && ['gender', 'feminine_form'].some((k) => changes[k] !== undefined)) {
            const pos = String(row.pos_raw || '');
            const gender = ['m', 'f', 'epicene', 'both'].includes(String(next.gender || '')) ? next.gender : null;
            const feminine = String(next.feminine_form || '').trim();
            const mode = String(row.article_mode || '');
            if (gender === 'epicene' || mode === 'epicene') next.answer_display = `un/une ${row.lemma}`;
            else if (gender === 'm' && feminine && feminine !== row.lemma) next.answer_display = `un ${row.lemma}, une ${feminine}`;
            else if (gender === 'f') next.answer_display = `une ${row.lemma}`;
            else if (gender === 'm') next.answer_display = `un ${row.lemma}`;
          }
        }
        const accepted = (() => {
          if (!String(row.pos_raw || '').startsWith('n.')) {
            return next.answer_display ? [next.answer_display, row.lemma] : [row.lemma];
          }
          const variants = nounAcceptedAnswers({ ...next, accepted: [] });
          return variants.length ? variants : [next.answer_display || row.lemma];
        })();
        patch.run(
          changes.gender !== undefined ? (changes.gender || null) : null,
          'feminine_form' in changes ? changes.feminine_form : row.feminine_form,
          'feminine_kind' in changes ? changes.feminine_kind : row.feminine_kind,
          'plural_form' in changes ? changes.plural_form : row.plural_form,
          'plural_kind' in changes ? changes.plural_kind : row.plural_kind,
          'agreement' in changes ? changes.agreement : row.agreement,
          'grammar_tags' in changes ? JSON.stringify(changes.grammar_tags) : row.grammar_tags,
          next.answer_display || row.answer_display,
          JSON.stringify([...new Set(accepted.filter(Boolean))]),
          now, row.id,
        );
        if ('plural_form' in changes) {
          dropPluralForms.run(row.id);
          if (changes.plural_form) insertForm.run(row.id, changes.plural_form, 'plural');
        }
        return true;
      };

      // R-2：épicène 名词与缺失的阴性形式。
      fix('peintre', { gender: 'epicene', feminine_form: null });
      fix('avocat', { feminine_form: 'avocate' });
      fix('chat', { feminine_form: 'chatte' });

      // R-13：复合名词复数两个成分都变。
      fix('petite-fille', { plural_form: 'petites-filles' });
      fix('belle-mère', { plural_form: 'belles-mères' });

      // R-14：不变形容词/体育/问候语复数无意义。
      fix('super', { plural_form: null, plural_kind: 'none' });
      fix('badminton', { plural_form: null, plural_kind: 'none', feminine_kind: 'none' });
      fix('football', { plural_form: null, plural_kind: 'none', feminine_kind: 'none' });
      fix('yoga', { plural_form: null, plural_kind: 'none' });
      fix('bonjour', { plural_form: null, plural_kind: 'none', feminine_kind: 'none' });
      fix('salut', { plural_form: null, plural_kind: 'none', feminine_kind: 'none' });

      // 分类/结案字段修复与重算（新种子库在 initializeContent 里也会跑同一函数）。
      frenchRuleFixes(db);
      recomputeWordMeta(db);
    },
  },
  {
    version: 14,
    // P2：导入 merge 主键换成 natural_key（课次 + 规范化词形 + 词性），
    // in_lesson_order 降级为纯展示字段；管理员改词形/词性后旧键记入 former_natural_keys。
    sql: `
      ALTER TABLE word_senses ADD COLUMN natural_key TEXT;
      ALTER TABLE word_senses ADD COLUMN former_natural_keys TEXT;
    `,
    run(db) {
      backfillNaturalKeys(db);
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_word_natural_key ON word_senses(natural_key) WHERE deleted_at IS NULL');
    },
  },
  {
    version: 15,
    // P13：补齐热路径索引（已出题去重、到期队列、按课活行查询）。
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_seen ON activity_seen(user_id, item_hash);
      CREATE INDEX IF NOT EXISTS idx_uws_due ON user_word_state(due_at) WHERE srs_enabled = 1 AND introduced_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_word_lesson_live ON word_senses(lesson_id) WHERE deleted_at IS NULL;
    `,
  },
  {
    version: 16,
    // M1：语音引擎设置、答题耗时/提取费力度/中文提示记录，以及 horreur 哑音 h 勘误。
    sql: `
      ALTER TABLE question_attempts ADD COLUMN response_ms INTEGER;
      ALTER TABLE question_attempts ADD COLUMN effort TEXT;
      ALTER TABLE question_attempts ADD COLUMN zh_hint_used INTEGER NOT NULL DEFAULT 0;
    `,
    run(db) {
      const now = nowIso();
      const seedDefaults = [
        ['tts_voice', JSON.stringify('vivienne')],
        ['tts_rate', JSON.stringify(1)],
        ['audio_autoplay', JSON.stringify(true)],
        ['accent_shortcuts', JSON.stringify(true)],
      ];
      const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of seedDefaults) insertSetting.run(k, v);

      // 勘误：horreur 为哑音 h（une horreur / l'horreur），不应标为 h aspiré。
      db.prepare(`
        UPDATE word_senses SET
          h_aspire = 0,
          h_aspire_state = 'false',
          answer_display = 'une horreur',
          accepted_json = '["une horreur","l''horreur"]',
          accepted_article_variants = NULL,
          updated_at = ?
        WHERE LOWER(lemma) = 'horreur' AND deleted_at IS NULL
      `).run(now);
    },
  },
  {
    version: 17,
    // 勘误：将默认朗读声线由 MultilingualNeural（vivienne）切换为严格单语法语声线 denise，
    // 防止在无重音短词（如 la confiture）上误判成其他语种读出尾音。
    sql: '',
    run(db) {
      db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('tts_voice', JSON.stringify('denise'));
      db.prepare('UPDATE settings SET value = ? WHERE key = ? AND value = ?').run(
        JSON.stringify('denise'),
        'tts_voice',
        JSON.stringify('vivienne'),
      );
    },
  },
  {
    version: 18,
    // 勘误：修复 blanc 误存的残缺阴性字段 che -> blanche，以便紧凑展示为 blanc, che。
    sql: '',
    run(db) {
      const now = nowIso();
      db.prepare(`
        UPDATE word_senses SET
          feminine_form = 'blanche',
          answer_display = 'blanc, blanche',
          updated_at = ?
        WHERE LOWER(lemma) = 'blanc' AND feminine_form = 'che' AND deleted_at IS NULL
      `).run(now);
    },
  },
  {
    version: 19,
    // M2：错题主动闭环（重输确认开关、变位错因标记、14 天诊断热索引）。
    sql: `
      ALTER TABLE conjugation_answers ADD COLUMN feedback_type TEXT;
      CREATE INDEX IF NOT EXISTS idx_attempts_date_correct ON question_attempts(local_date, correct);
      CREATE INDEX IF NOT EXISTS idx_activity_attempts_date_correct ON activity_attempts(local_date, correct);
      CREATE INDEX IF NOT EXISTS idx_conj_answers_created_correct ON conjugation_answers(created_at, correct);
    `,
    run(db) {
      db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('type_to_confirm', JSON.stringify(true));
    },
  },
  {
    version: 20,
    // M3-A：FSRS-Lite 记忆状态（stability_days / difficulty / reps / last_review_at / last_question_type）
    // 与抗噪活跃作答耗时（active_ms / latency_valid）；对已有词条做无损初始回填且原样保留 due_at。
    sql: `
      ALTER TABLE user_word_state ADD COLUMN stability_days REAL;
      ALTER TABLE user_word_state ADD COLUMN difficulty REAL;
      ALTER TABLE user_word_state ADD COLUMN reps INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE user_word_state ADD COLUMN last_review_at TEXT;
      ALTER TABLE user_word_state ADD COLUMN last_question_type TEXT;
      ALTER TABLE question_attempts ADD COLUMN active_ms INTEGER;
      ALTER TABLE question_attempts ADD COLUMN latency_valid INTEGER NOT NULL DEFAULT 1;
    `,
    run(db) {
      const intervalDaysMap = [10 / 1440, 1, 2, 4, 7, 15, 30, 60, 120];
      const rows = db.prepare(`
        SELECT word_id, stage, interval_index, lapses, correct_total, introduced_at, last_answer_at
        FROM user_word_state
        WHERE introduced_at IS NOT NULL AND stability_days IS NULL
      `).all();
      const update = db.prepare(`
        UPDATE user_word_state
        SET stability_days = ?, difficulty = ?, reps = ?, last_review_at = COALESCE(last_review_at, ?)
        WHERE word_id = ?
      `);
      for (const row of rows) {
        const idx = Number(row.interval_index ?? -1);
        const sDays = idx <= 0 ? intervalDaysMap[0] : intervalDaysMap[Math.min(idx, intervalDaysMap.length - 1)];
        const rawDiff = 5.0 + (Number(row.lapses) || 0) * 0.8 - (Number(row.stage) >= 2 ? 0.5 : 0);
        const difficulty = Math.max(1.0, Math.min(10.0, Math.round(rawDiff * 100) / 100));
        const reps = Math.max(0, Number(row.correct_total) || 0);
        const lastReviewAt = row.last_answer_at || row.introduced_at || null;
        update.run(sDays, difficulty, reps, lastReviewAt, row.word_id);
      }
      const m3Defaults = [
        ['srs_engine', JSON.stringify('fsrs')],
        ['fsrs_retention', JSON.stringify(0.88)],
        ['discover_first_encounter', JSON.stringify(true)],
        ['keyboard_shortcuts', JSON.stringify(true)],
      ];
      const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of m3Defaults) insertSetting.run(k, v);
    },
  },
  {
    version: 21,
    // M3-B：动词独立 FSRS 状态表与碎片化微冲刺会话表
    sql: `
      CREATE TABLE IF NOT EXISTS user_verb_state (
        verb_id TEXT NOT NULL,
        person TEXT NOT NULL,
        stability_days REAL NOT NULL DEFAULT 0.0,
        difficulty REAL NOT NULL DEFAULT 5.0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        correct_streak INTEGER NOT NULL DEFAULT 0,
        due_at TEXT,
        last_review_at TEXT,
        last_question_type TEXT,
        last_latency_ms INTEGER,
        introduced_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (verb_id, person)
      );
      CREATE INDEX IF NOT EXISTS idx_uvs_due ON user_verb_state(due_at);

      CREATE TABLE IF NOT EXISTS micro_sprint_sessions (
        id TEXT PRIMARY KEY,
        preset TEXT NOT NULL,
        silent INTEGER NOT NULL DEFAULT 0,
        review_only INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'course',
        queue_json TEXT NOT NULL,
        cursor_idx INTEGER NOT NULL DEFAULT 0,
        completed_count INTEGER NOT NULL DEFAULT 0,
        total_count INTEGER NOT NULL DEFAULT 0,
        retries_used INTEGER NOT NULL DEFAULT 0,
        answers_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sprint_active ON micro_sprint_sessions(status, started_at);
    `,
    run(db) {
      const hasConjAnswers = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conjugation_answers'")
        .get();
      if (hasConjAnswers) {
        const rows = db.prepare(`
          SELECT ca.verb_id AS raw_verb_id,
                 ca.person AS person,
                 COUNT(*) AS total,
                 SUM(CASE WHEN ca.correct = 1 THEN 1 ELSE 0 END) AS ok_count,
                 SUM(CASE WHEN ca.correct = 0 THEN 1 ELSE 0 END) AS fail_count,
                 MAX(ca.created_at) AS last_at,
                 MIN(ca.created_at) AS first_at,
                 v.id AS resolved_verb_id
          FROM conjugation_answers ca
          JOIN verbs v ON v.id = ca.verb_id OR v.lemma = ca.verb_id
          GROUP BY COALESCE(v.id, ca.verb_id), ca.person
        `).all();

        const insertUvs = db.prepare(`
          INSERT OR IGNORE INTO user_verb_state (
            verb_id, person, stability_days, difficulty, reps, lapses, correct_streak,
            due_at, last_review_at, last_question_type, last_latency_ms, introduced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const r of rows) {
          const vid = r.resolved_verb_id || r.raw_verb_id;
          const ok = Number(r.ok_count || 0);
          const fail = Number(r.fail_count || 0);
          const total = Number(r.total || 0);
          const ratio = total > 0 ? ok / total : 0;
          const stability = ok === 0 ? 0.4 : Math.min(21, Math.max(1.0, Number((1.0 + ok * (0.6 + ratio)).toFixed(2))));
          const difficulty = Number(Math.min(9.5, Math.max(2.0, 5.0 + fail * 0.6 - ok * 0.15)).toFixed(2));
          const streak = fail === 0 ? ok : Math.min(2, Math.max(0, ok - fail));
          const lastAt = r.last_at || new Date().toISOString();
          const baseMs = Date.parse(lastAt.includes('T') ? lastAt : `${lastAt.replace(' ', 'T')}Z`);
          const dueAt = Number.isFinite(baseMs)
            ? new Date(baseMs + stability * 86400_000).toISOString()
            : new Date().toISOString();
          insertUvs.run(
            vid,
            r.person,
            stability,
            difficulty,
            total,
            fail,
            streak,
            dueAt,
            lastAt,
            'conjugation_type',
            null,
            r.first_at || lastAt,
          );
        }
      }

      db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(
        'daily_sprint_goal',
        JSON.stringify(4),
      );
    },
  },
  {
    version: 22,
    // 第 97 课衣物颜色速背：仅记录已过关状态（无记忆曲线/SRS 字段）。
    sql: `
      CREATE TABLE IF NOT EXISTS drill_cleared (
        word_id TEXT PRIMARY KEY,
        cleared_count INTEGER NOT NULL DEFAULT 1,
        last_cleared_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 23,
    // 文章听写（Dictée）：短文、三段式音频路径、多模态识别文本、百分制成绩与五维批改详情。
    sql: `
      CREATE TABLE IF NOT EXISTS dictee_sessions (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL DEFAULT 'random',
        length_preset TEXT NOT NULL DEFAULT 'medium',
        title TEXT NOT NULL DEFAULT '',
        passage_fr TEXT NOT NULL,
        passage_zh TEXT NOT NULL DEFAULT '',
        sentences_json TEXT NOT NULL DEFAULT '[]',
        target_words_json TEXT NOT NULL DEFAULT '[]',
        out_of_scope_json TEXT NOT NULL DEFAULT '[]',
        audio_file TEXT NOT NULL DEFAULT '',
        audio_duration_ms INTEGER NOT NULL DEFAULT 0,
        voice TEXT NOT NULL DEFAULT 'denise',
        status TEXT NOT NULL DEFAULT 'ready',
        submission_type TEXT,
        typed_text TEXT,
        recognized_text TEXT,
        score INTEGER,
        grade_json TEXT,
        created_at TEXT NOT NULL,
        graded_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_dictee_sessions_created ON dictee_sessions(created_at DESC);
    `,
  },
  {
    version: 24,
    // 文章分析（精读）：课文解析、三关闯关记录与自定义课文生词收录（L98 联动）。
    sql: `
      CREATE TABLE IF NOT EXISTS article_analyses (
        id TEXT PRIMARY KEY,
        lesson_no INTEGER,
        title TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'text',
        raw_text TEXT NOT NULL,
        analysis_json TEXT NOT NULL,
        pinned_sentences_json TEXT NOT NULL DEFAULT '[]',
        stage_status_json TEXT NOT NULL DEFAULT '{}',
        model TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_articles_lesson_sort
        ON article_analyses(lesson_no, created_at DESC);

      CREATE TABLE IF NOT EXISTS article_quiz_runs (
        id TEXT PRIMARY KEY,
        article_id TEXT NOT NULL,
        stage INTEGER NOT NULL,
        total_items INTEGER NOT NULL,
        total_attempts INTEGER NOT NULL,
        wrong_count INTEGER NOT NULL DEFAULT 0,
        wrong_items_json TEXT NOT NULL DEFAULT '[]',
        passed INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_article_quiz_runs_article
        ON article_quiz_runs(article_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS drill_custom_words (
        word_id TEXT PRIMARY KEY,
        article_id TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '课文生词',
        sub_group TEXT NOT NULL DEFAULT '',
        lemma TEXT NOT NULL,
        pos_raw TEXT NOT NULL DEFAULT 'expr.',
        gender TEXT NOT NULL DEFAULT 'none',
        answer_display TEXT NOT NULL,
        fr_speech TEXT NOT NULL,
        zh_speech TEXT NOT NULL,
        sense_zh TEXT NOT NULL,
        zh_synonyms_json TEXT NOT NULL DEFAULT '[]',
        accepted_json TEXT NOT NULL DEFAULT '[]',
        grading_rule TEXT NOT NULL DEFAULT 'relaxed_phrase',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 25,
    // 文章听写（Dictée）区分课内与课外：既有 AI 听写默认归为 extra，新增课内课次与排序字段。
    sql: `
      ALTER TABLE dictee_sessions ADD COLUMN category TEXT NOT NULL DEFAULT 'extra';
      ALTER TABLE dictee_sessions ADD COLUMN lesson_no INTEGER;
      ALTER TABLE dictee_sessions ADD COLUMN course_order INTEGER;
      CREATE INDEX IF NOT EXISTS idx_dictee_sessions_category
        ON dictee_sessions(category, course_order, created_at DESC);
    `,
  },
];

export const XV1_KNOWN_INTRODUCED_AT = '2026-01-01T00:00:00.000Z';
export const XV1_KNOWN_ON = '2026-01-01';

export const DEFAULT_SETTINGS = {
  // x-v8：每日新词软目标默认为 10（设置页支持 5–40 调节；不拦截继续学习与摸底速通）。
  daily_new_limit: 10,
  daily_review_limit: 60,
  session_limit: 20,
  auto_unlock: true,
  review_known_lessons: false,
  llm_mode: 'auto', // auto | disabled
  llm_provider: 'auto', // auto | gemini | deepseek
  auto_activate_import: true, // 补全完成且无硬错误时自动启用导入批次（false = 保留手动启用）
  debug_enabled: false,
  show_answer_hint: true,
  current_lesson: null,
  tts_voice: 'denise', // denise | henri | eloise
  tts_rate: 1, // 0.65 | 0.8 | 1 | 1.15
  audio_autoplay: true,
  accent_shortcuts: true,
  type_to_confirm: true,
  srs_engine: 'fsrs', // fsrs | legacy
  fsrs_retention: 0.88,
  discover_first_encounter: true,
  keyboard_shortcuts: true,
  daily_sprint_goal: 4,
};

function nowIso() {
  return new Date().toISOString();
}

export function localDate(now = new Date(), timeZone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      if (typeof migration.run === 'function') migration.run(db);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(migration.version, nowIso());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // 默认设置
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(key, JSON.stringify(value));

  try { db.exec('PRAGMA optimize;'); } catch { /* ignore */ }
  return db;
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function getSettings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
  }
  return out;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

/** 将内容数据写入 SQL（幂等，不覆盖学习进度）。 */
export function seedContent(db, content, { prepositionSeed, bank }) {
  const tagsOf = (w) => JSON.stringify(w.grammar_tags || []);
  const acceptedOf = (w) => JSON.stringify(w.accepted || []);

  withTransaction(db, () => {
    const upsertLesson = db.prepare(`
      INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, theme = excluded.theme, grammar_tags = excluded.grammar_tags
    `);
    for (const lesson of content.lessons) {
      const unlocked = lesson.unlock_order === 1 ? 1 : 0;
      const existing = db.prepare('SELECT id FROM lessons WHERE id = ?').get(lesson.id);
      if (existing) {
        upsertLesson.run(lesson.id, lesson.title, lesson.theme, JSON.stringify(lesson.grammar_tags), existing.unlocked ?? 0, null, null);
      } else {
        upsertLesson.run(lesson.id, lesson.title, lesson.theme, JSON.stringify(lesson.grammar_tags), unlocked, unlocked ? nowIso() : null, unlocked ? 'default' : null);
      }
    }

    const upsertWord = db.prepare(`
      INSERT INTO word_senses (
        id, lesson_id, lemma, kind, pos_raw, pos_label, sense_zh, gender, feminine_form, plural_form,
        article_mode, answer_display, accepted_json, h_aspire, elision, reflexive, proper, phrase,
        audio_url, grammar_tags, note, expose_json, content_status, source,
        in_lesson_order, raw_french, entry_type, proper_noun, import_batch_id, review_status, content_origin,
        accepted_article_variants, possessive_person, possessor_number, possessed_gender, possessed_number,
        starts_with_vowel_or_mute_h, possessive_form, prompt_noun
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'seed_json',
        ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        lesson_id = excluded.lesson_id, lemma = excluded.lemma, kind = excluded.kind,
        pos_raw = excluded.pos_raw, pos_label = excluded.pos_label, sense_zh = excluded.sense_zh,
        gender = excluded.gender, feminine_form = excluded.feminine_form, plural_form = excluded.plural_form,
        article_mode = excluded.article_mode, answer_display = excluded.answer_display,
        accepted_json = excluded.accepted_json, h_aspire = excluded.h_aspire, elision = excluded.elision,
        reflexive = excluded.reflexive, proper = excluded.proper, phrase = excluded.phrase,
        audio_url = excluded.audio_url, grammar_tags = excluded.grammar_tags, note = excluded.note,
        expose_json = excluded.expose_json, content_status = excluded.content_status, source = excluded.source,
        in_lesson_order = excluded.in_lesson_order, raw_french = excluded.raw_french,
        entry_type = excluded.entry_type, proper_noun = excluded.proper_noun,
        review_status = excluded.review_status,
        accepted_article_variants = excluded.accepted_article_variants,
        possessive_person = excluded.possessive_person, possessor_number = excluded.possessor_number,
        possessed_gender = excluded.possessed_gender, possessed_number = excluded.possessed_number,
        starts_with_vowel_or_mute_h = excluded.starts_with_vowel_or_mute_h,
        possessive_form = excluded.possessive_form, prompt_noun = excluded.prompt_noun,
        content_origin = 'seed_json'
    `);
    const deleteWordForms = db.prepare('DELETE FROM word_forms WHERE word_id = ?');
    const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');
    const usedOrders = new Map();
    for (const w of content.words) {
      const hasL2 = (content.bankByWord.get(w.id)?.cloze?.length || 0)
        + (content.bankByWord.get(w.id)?.word_order?.length || 0) > 0;
      const contentStatus = w.kind === 'word' && !hasL2 ? 'partial' : 'ready';
      // x-v7 审计 C-06：保留 CSV 的课内序号；拆分义项用 9.5 这样的稳定槽位，避免覆盖后续行。
      const used = usedOrders.get(w.lesson_id) || new Set();
      let order = Number(w.order) || (Math.max(0, ...used) + 1);
      while (used.has(order)) order += 0.5;
      used.add(order);
      usedOrders.set(w.lesson_id, used);
      const entryType = w.kind === 'phrase'
        ? 'phrase'
        : w.proper ? 'proper_noun' : w.kind === 'sentence' ? 'sentence' : 'word';
      // x-v5：主有形容词必须有完整语境；缺语境时进入待审核，不生成歧义默写题。
      let possessiveInfo = null;
      if (isPossessiveEntry(w)) {
        const merged = { ...w };
        const seed = possessiveSeedFields(w.lemma);
        if (seed) {
          for (const [key, value] of Object.entries(seed)) {
            if (merged[key] === undefined || merged[key] === null || merged[key] === '') merged[key] = value;
          }
        }
        const status = possessiveContextStatus(merged);
        possessiveInfo = { status, fields: possessiveFieldsOf(merged) };
      }
      const reviewStatus = hardErrors({ ...w, ...(possessiveInfo?.fields || {}) }).length ? 'needs_review' : 'ready';
      const acceptedVariants = isNounAnswerEntry(w) ? nounAcceptedAnswers(w) : [];
      const sourceWord = fieldSourcesFor({
        ...w, ...(possessiveInfo?.fields || {}),
        context_zh: w.context_zh || w.context_text || null,
      }, 'csv');
      const v7 = (() => {
        const cap = genderCapability(w);
        const invariable = isInvariable(w) ? 1 : 0;
        const gender = (() => {
          const value = String(w.gender || '').toLowerCase();
          if (cap.applicable === false) return 'none';
          if (value === 'm' || value === 'f' || value === 'epicene' || value === 'both') return value;
          if (w.article_mode === 'epicene') return 'epicene';
          return 'unknown';
        })();
        const contextZh = w.context_zh || w.context_text || null;
        const merged = {
          ...w, ...(possessiveInfo?.fields || {}), invariable, gender,
          context_zh: contextZh, review_status: reviewStatus,
          field_sources: JSON.stringify(sourceWord),
        };
        const status = fieldStatusFor(merged);
        const optional = optionalMissingFields({ ...merged, field_status: JSON.stringify(status) });
        return {
          cap, invariable, gender, contextZh, status, optional,
          hAspireState: /^[hH]/.test(w.lemma) ? (w.h_aspire ? 'true' : 'unknown') : 'not_applicable',
          sources: sourceWord,
        };
      })();
      upsertWord.run(
        w.id, w.lesson_id, w.lemma, w.kind, w.pos_raw, w.pos_label, w.sense_zh, w.gender,
        w.feminine_form, w.plural_form, w.article_mode, w.answer_display, acceptedOf(w),
        w.h_aspire ? 1 : 0, w.elision ? 1 : 0, w.reflexive ? 1 : 0, w.proper ? 1 : 0, w.phrase ? 1 : 0,
        w.audio_url, tagsOf(w), w.note || '', JSON.stringify(w.expose || []), contentStatus,
        w.source || 'canonical', order, w.lemma, entryType, w.proper ? 1 : 0,
        reviewStatus,
        acceptedVariants.length ? JSON.stringify(acceptedVariants) : null,
        possessiveInfo?.fields.possessive_person ?? null,
        possessiveInfo?.fields.possessor_number ?? null,
        possessiveInfo?.fields.possessed_gender ?? null,
        possessiveInfo?.fields.possessed_number ?? null,
        possessiveInfo?.fields.starts_with_vowel_or_mute_h == null
          ? null : (possessiveInfo.fields.starts_with_vowel_or_mute_h ? 1 : 0),
        possessiveInfo?.status.complete
          ? possessiveInfo.status.expected_form
          : (possessiveInfo?.fields.possessive_form ?? null),
        possessiveInfo?.fields.prompt_noun ?? null,
      );
      const sources = v7.sources;
      const enrichment = enrichmentStatusFor({
        ...w, ...(possessiveInfo?.fields || {}), gender: v7.gender,
        invariable: v7.invariable, context_zh: v7.contextZh,
        review_status: reviewStatus, field_sources: JSON.stringify(sources),
        field_status: JSON.stringify(v7.status),
      });
      db.prepare(`
        UPDATE word_senses SET
          field_sources = ?, enrichment_status = ?, updated_at = ?,
          invariable = ?, feminine_same_as_masculine_info = ?,
          gender_applicable = ?, gender = ?, field_status = ?, context_zh = ?,
          optional_missing = ?, quality_notes = ?, h_aspire_state = ?, ai_verification = NULL
        WHERE id = ?
      `).run(
        JSON.stringify(sources), enrichment, nowIso(),
        v7.invariable,
        String(w.pos_raw || '').startsWith('adj.') && w.feminine_form && w.feminine_form === w.lemma ? 1 : 0,
        v7.cap.applicable === null ? null : (v7.cap.applicable ? 1 : 0),
        v7.gender, JSON.stringify(v7.status), v7.contextZh,
        JSON.stringify(v7.optional),
        JSON.stringify(v7.optional.length ? [{ code: 'optional_missing', fields: v7.optional, note: '可选字段缺失，不阻塞学习' }] : []),
        v7.hAspireState,
        w.id,
      );
      deleteWordForms.run(w.id);
      insertForm.run(w.id, w.lemma, 'lemma');
      if (w.feminine_form) insertForm.run(w.id, w.feminine_form, 'feminine');
      if (w.plural_form) insertForm.run(w.id, w.plural_form, 'plural');
      for (const accepted of w.accepted || []) insertForm.run(w.id, accepted, 'answer');
    }

    const insertVerb = db.prepare(`
      INSERT INTO verbs (id, lemma, lesson, verb_group, is_common, reflexive, supplementary, h_aspire, h_muet, note, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        lemma = excluded.lemma, lesson = excluded.lesson, verb_group = excluded.verb_group,
        is_common = excluded.is_common,
        reflexive = excluded.reflexive, supplementary = excluded.supplementary,
        h_aspire = excluded.h_aspire, h_muet = excluded.h_muet, note = excluded.note,
        source = excluded.source
    `);
    const deleteVerbForms = db.prepare('DELETE FROM verb_forms WHERE verb_id = ?');
    const insertVerbForm = db.prepare(`
      INSERT INTO verb_forms (verb_id, mood, tense, person, form, accepted_json, elision_required)
      VALUES (?, 'indicatif', 'présent', ?, ?, ?, ?)
    `);
    for (const verb of content.verbs) {
      deleteVerbForms.run(verb.id);
      const rawGroup = String(verb.verb_group ?? verb.group ?? '').trim();
      const groupMatch = rawGroup.match(/^([123])(?:er|e|ème|eme)?\s*groupe/i);
      const groupNumber = ['1', '2', '3'].includes(rawGroup) ? rawGroup : (groupMatch ? groupMatch[1] : null);
      insertVerb.run(
        verb.id, verb.lemma, verb.lesson, groupNumber, verb.is_common ? 1 : 0, verb.reflexive ? 1 : 0,
        verb.supplementary ? 1 : 0, verb.h_aspire ? 1 : 0, verb.h_muet ? 1 : 0, verb.note || '',
        verb.source || (verb.supplementary ? 'supplementary' : 'canonical'),
      );
      const persons = content.persons.map((p) => p.id);
      verb.forms.forEach((form, index) => {
        const person = persons[index];
        const variants = verb.variants?.[person] || [];
        const elision = person === 'je' && !verb.reflexive && !verb.h_aspire
          && /^[aeiouàâäéèêëîïôöùûüÿœæh]/i.test(form);
        insertVerbForm.run(verb.id, person, form, JSON.stringify(variants), elision ? 1 : 0);
      });
    }

    upsertPrepositionSeedItems(db, prepositionSeed);
    upsertActivitySeedItems(db, 'measure-words', content.measureWordsSeed);
  });
}

/**
 * 泛化活动种子题同步：已有数据库启动时补齐缺失种子题，不重置已出题记录。
 */
export function upsertActivitySeedItems(db, activityId, seed) {
  const items = seed?.items || [];
  if (!items.length) return 0;
  try {
    db.prepare(`
      INSERT OR IGNORE INTO activity_buffer (activity_id, target, low_water, batch_size, max, updated_at)
      VALUES (?, 10, 5, 10, 20, ?)
    `).run(activityId, nowIso());
  } catch { /* 迁移前无表 */ }
  const insertActivity = db.prepare(`
    INSERT INTO activity_items (
      id, activity_id, sentence, answer, zh, target, sense, difficulty, why_unique,
      source, validation_status, validation_json, hash, contrast, in_pool, created_at,
      complexity_score, frame_signature, lexical_signature
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      activity_id = excluded.activity_id,
      sentence = excluded.sentence, answer = excluded.answer, zh = excluded.zh,
      target = excluded.target, sense = excluded.sense, difficulty = excluded.difficulty,
      why_unique = excluded.why_unique, source = excluded.source,
      validation_status = excluded.validation_status, validation_json = excluded.validation_json,
      hash = excluded.hash, contrast = excluded.contrast,
      complexity_score = excluded.complexity_score,
      frame_signature = excluded.frame_signature,
      lexical_signature = excluded.lexical_signature
  `);
  let inserted = 0;
  for (const item of items) {
    const hash = normalizeKey(item.sentence);
    const text = fullSentence(item);
    insertActivity.run(
      item.id, activityId, item.sentence, item.answer, item.zh, item.target, item.sense, item.difficulty,
      item.why_unique, item.source || 'seed', item.validation_status || 'validated',
      JSON.stringify({ rejected: item.rejected || [] }), hash, item.contrast || '', nowIso(),
      complexityScore(text), frameSignatureOf(inferFrameParts(item)), lexicalSignatureOf(text),
    );
    inserted += 1;
  }
  return inserted;
}

/**
 * x-v9：种子题库可随版本增补；已有数据库启动时也补齐缺失的种子题，不重置已出题记录。
 */
export function upsertPrepositionSeedItems(db, prepositionSeed) {
  return upsertActivitySeedItems(db, 'prepositions', prepositionSeed);
}


export function contentSeedHash(content) {
  return crypto.createHash('sha256').update(JSON.stringify({
    words: content.words,
    lessons: content.lessons,
    verbs: content.verbs,
  })).digest('hex');
}

/**
 * x-v3：初始化后 SQL 是所有课次的唯一内容权威；words.json 只做首次播种/灾难恢复。
 */
/** x-v7 审计 A-08：人名（sense 含“人名”）不应作为普通名词加冠词。 */
export function repairProperNames(db) {
  const rows = db.prepare(`
    SELECT id, lemma, answer_display, entry_type, proper_noun FROM word_senses
    WHERE sense_zh LIKE '%人名%' AND deleted_at IS NULL
  `).all();
  const update = db.prepare(`
    UPDATE word_senses SET entry_type = 'proper_noun', kind = 'phrase', proper = 1,
      proper_noun = 1, phrase = 1, article_mode = 'none',
      answer_display = ?, accepted_json = ?, accepted_article_variants = NULL,
      review_status = 'active', content_origin = CASE WHEN content_origin = 'seed_json' THEN 'seed_json' ELSE content_origin END
    WHERE id = ?
  `);
  let changed = 0;
  for (const row of rows) {
    if (row.entry_type === 'proper_noun' && row.proper_noun && row.answer_display === row.lemma) continue;
    changed += update.run(row.lemma, JSON.stringify([row.lemma]), row.id).changes;
    db.prepare('DELETE FROM word_forms WHERE word_id = ?').run(row.id);
    db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)').run(row.id, row.lemma, 'lemma');
  }
  return { changed };
}

/** 修复 history：按 words.json 的 order 重排种子词条，拆分义项使用 9.5 槽位。 */
export function repairSeedOrders(db, content) {
  const used = new Map();
  const update = db.prepare("UPDATE word_senses SET in_lesson_order = ? WHERE id = ? AND content_origin IN ('seed_json', 'legacy_preseeded')");
  let changed = 0;
  for (const w of content.words || []) {
    const set = used.get(w.lesson_id) || new Set();
    let order = Number(w.order) || (Math.max(0, ...set) + 1);
    while (set.has(order)) order += 0.5;
    set.add(order);
    used.set(w.lesson_id, set);
    const row = db.prepare('SELECT in_lesson_order FROM word_senses WHERE id = ?').get(w.id);
    if (row && Number(row.in_lesson_order) !== order) {
      changed += update.run(order, w.id).changes;
    }
  }
  return { changed };
}

/**
 * x-v7 审计修复：把存储的 field_status/optional_missing/review_status 当成可重建缓存。
 * 启动/重播种/导入后调用，修正旧版本或导入 bug 留下的陈旧状态。
 */
export function recomputeWordMeta(db) {
  const rows = db.prepare('SELECT * FROM word_senses').all();
  const update = db.prepare(`
    UPDATE word_senses SET
      gender = ?, invariable = ?, gender_applicable = ?, field_status = ?,
      context_zh = ?, optional_missing = ?, quality_notes = ?, h_aspire = ?, h_aspire_state = ?,
      review_status = ?
    WHERE id = ?
  `);
  for (const row of rows) {
    const cap = genderCapability(row);
    const invariable = isInvariable(row) ? 1 : 0;
    const genderValue = String(row.gender || '');
    const gender = cap.applicable === false
      ? 'none'
      : (['m', 'f', 'epicene', 'both'].includes(genderValue) ? genderValue
        : (row.article_mode === 'epicene' ? 'epicene' : 'unknown'));
    const contextZh = row.context_zh || row.context_text || null;
    const sources = (() => { try { return JSON.parse(row.field_sources || '{}'); } catch { return {}; } })();
    const hState = /^[hH]/.test(String(row.lemma || ''))
      ? (row.h_aspire_state || (['true', 'false'].includes(sources.h_aspire) || row.h_aspire ? (row.h_aspire ? 'true' : 'false') : 'unknown'))
      : 'not_applicable';
    const merged = {
      ...row, gender, invariable, context_zh: contextZh,
      h_aspire: hState === 'true', h_aspire_state: hState,
      gender_applicable: cap.applicable === null ? null : (cap.applicable ? 1 : 0),
      field_sources: JSON.stringify(sources),
    };
    const status = fieldStatusFor(merged);
    for (const field of ['gender', 'feminine_form', 'h_aspire', 'context_zh']) {
      if (sources[field] === 'ai_accepted' && status[field] === 'filled') status[field] = 'ai_filled';
    }
    const optional = optionalMissingFields({ ...merged, field_status: JSON.stringify(status) });
    const hard = hardErrors(merged);
    const review = hard.length
      ? 'needs_review'
      : (row.review_status === 'ready' ? 'ready' : 'active');
    const notes = optional.length
      ? [{ code: 'optional_missing', fields: optional, note: '可选字段缺失，不阻塞启用/学习' }]
      : [];
    if (hState === 'false' && /^(le|la)\s/i.test(String(row.answer_display || ''))) {
      const answerDisplay = `${gender === 'f' ? 'une' : 'un'} ${row.lemma}`;
      db.prepare('UPDATE word_senses SET answer_display = ?, accepted_json = ?, accepted_article_variants = NULL WHERE id = ?')
        .run(answerDisplay, JSON.stringify([answerDisplay, row.lemma]), row.id);
    }
    update.run(
      gender, invariable,
      cap.applicable === null ? null : (cap.applicable ? 1 : 0),
      JSON.stringify(status), contextZh,
      JSON.stringify(optional), JSON.stringify(notes), hState === 'true' ? 1 : 0, hState,
      review, row.id,
    );
  }
  return { rows: rows.length };
}

/**
 * 法语规则审计修复（幂等）：feminine_kind/plural_kind/agreement 分类与元数据清理。
 * 迁移 v13 与 initializeContent（新种子库）共用；只写分类/标签字段，不改正文。
 */
function frenchRuleFixes(db) {
  const now = nowIso();

  // R-1：常见“无阴性对应词”的阳性名词结案（仅当当前没有阴性值）。
  const noFeminine = [
    'jour', 'parc', 'cinéma', 'temps', 'logement', 'matin', 'soir', 'an',
    'restaurant', 'téléphone', 'télévision', 'appartement', 'bureau', 'cadeau',
    'jardin', 'village', 'hall', 'hamburger', 'hockey', 'monsieur',
  ];
  db.prepare(`
    UPDATE word_senses SET feminine_kind = 'none', updated_at = ?
    WHERE lemma IN (${noFeminine.map(() => '?').join(',')})
      AND pos_raw LIKE 'n.%' AND gender = 'm'
      AND (feminine_form IS NULL OR feminine_form = '') AND deleted_at IS NULL
  `).run(now, ...noFeminine);

  // R-14：体育/问候语复数无意义。
  db.prepare(`
    UPDATE word_senses SET plural_kind = 'none', updated_at = ?
    WHERE lemma IN ('super', 'badminton', 'football', 'yoga', 'bonjour', 'salut')
      AND deleted_at IS NULL AND (plural_kind IS NULL OR plural_kind != 'none')
  `).run(now);

  // R-10：形容词一致性三分类 + 摘除与“性不变”矛盾的标签。
  const adjRows = db.prepare("SELECT * FROM word_senses WHERE pos_raw LIKE 'adj.%' AND deleted_at IS NULL").all();
  const updateAdj = db.prepare('UPDATE word_senses SET agreement = ?, grammar_tags = ?, updated_at = ? WHERE id = ?');
  for (const row of adjRows) {
    const invariable = Boolean(row.invariable) || String(row.pos_raw) === 'adj.inv.';
    const feminine = String(row.feminine_form || '').trim();
    const agreement = invariable ? 'invariable'
      : (feminine && feminine !== row.lemma ? 'gender_number' : 'number_only');
    let tags = (() => { try { return JSON.parse(row.grammar_tags || '[]'); } catch { return []; } })();
    if (agreement !== 'gender_number') tags = tags.filter((tag) => tag !== 'gender_number');
    updateAdj.run(agreement, JSON.stringify(tags), now, row.id);
  }

  // R-15：tout 的完整词形表（tout, toute, tous, toutes）。
  const toutRow = db.prepare("SELECT * FROM word_senses WHERE lemma = 'tout' AND deleted_at IS NULL LIMIT 1").get();
  if (toutRow) {
    const target = 'tout, toute, tous, toutes';
    if (String(toutRow.answer_display || '') !== target) {
      db.prepare(`
        UPDATE word_senses SET answer_display = ?, accepted_json = ?, updated_at = ? WHERE id = ?
      `).run(target, JSON.stringify([target, 'tout']), now, toutRow.id);
    }
    if (!toutRow.agreement) {
      db.prepare("UPDATE word_senses SET agreement = 'gender_number', updated_at = ? WHERE id = ?").run(now, toutRow.id);
    }
  }

  // R-16/R-17：français 形容词摘语言标签；问候语清理考点标签。
  db.prepare(`
    UPDATE word_senses SET grammar_tags = ?, updated_at = ?
    WHERE lemma = 'français' AND pos_raw LIKE 'adj.%' AND deleted_at IS NULL
      AND grammar_tags LIKE '%languages%'
  `).run(JSON.stringify(['determiner']), now);
  db.prepare(`
    UPDATE word_senses SET grammar_tags = '[]', updated_at = ?
    WHERE lemma IN ('bonjour', 'salut', 'monsieur', 'madame') AND deleted_at IS NULL
      AND grammar_tags IS NOT NULL AND grammar_tags != '[]'
  `).run(now);
}

export function initializeContent(db, content, { force = false, seedVersion = 'x-v7.3' } = {}) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM word_senses').get().n;
  const seed = db.prepare("SELECT * FROM seed_state WHERE id = 'words_json'").get();
  if (!force && count > 0) {
    if (!seed) {
      db.prepare(`
        INSERT OR IGNORE INTO seed_state (id, seed_version, seed_hash, applied_at)
        VALUES ('words_json', 'legacy_preseeded', 'legacy', ?)
      `).run(nowIso());
      db.prepare("UPDATE word_senses SET content_origin = 'legacy_preseeded' WHERE content_origin = 'seed_json'").run();
    }
    try { repairSeedOrders(db, content); repairProperNames(db); recomputeWordMeta(db); } catch { /* 旧库缺列时由迁移负责 */ }
    // x-v9：版本升级时补齐新增种子题，已有出题记录/SRS 不受影响。
    try {
      upsertPrepositionSeedItems(db, content.prepositionSeed);
      upsertActivitySeedItems(db, 'measure-words', content.measureWordsSeed);
    } catch { /* 旧库缺列时由迁移负责 */ }
    return { applied: false, reason: seed ? 'existing_content' : 'legacy_preseeded', seed_hash: seed?.seed_hash || null };
  }
  seedContent(db, content, { prepositionSeed: content.prepositionSeed, bank: content.bank });
  // P2：新种子库也要回填稳定身份键（迁移 v14 建的唯一索引在空库上先建好后此处填值）。
  try { withTransaction(db, () => backfillNaturalKeys(db)); } catch { /* 旧库缺列时由迁移负责 */ }
  const hash = contentSeedHash(content);
  db.prepare(`
    INSERT INTO seed_state (id, seed_version, seed_hash, applied_at)
    VALUES ('words_json', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET seed_version = excluded.seed_version,
      seed_hash = excluded.seed_hash, applied_at = excluded.applied_at
  `).run(seedVersion, hash, nowIso());
  try { frenchRuleFixes(db); } catch { /* 旧库缺列时由迁移负责 */ }
  try { repairSeedOrders(db, content); repairProperNames(db); recomputeWordMeta(db); } catch { /* 旧库缺列时由迁移负责 */ }
  return { applied: true, reason: force ? 'forced_reseed' : 'empty_database', seed_hash: hash };
}

export function seedState(db) {
  return db.prepare("SELECT * FROM seed_state WHERE id = 'words_json'").get() || null;
}

export function defaultState(wordId) {
  return {
    word_id: wordId,
    stage: 0,
    known: 0,
    srs_enabled: 0,
    sentence_ready: 0,
    productive: 0,
    due_at: null,
    interval_index: -1,
    lapses: 0,
    introduced_at: null,
    introduced_on: null,
    correct_total: 0,
    stage_correct: 0,
    stage_types: [],
    stage_days: [],
    free_pass_days: [],
    free_passes: 0,
    last_answer_at: null,
    stability_days: null,
    difficulty: null,
    reps: 0,
    last_review_at: null,
    last_question_type: null,
  };
}

export function getState(db, wordId) {
  const row = db.prepare('SELECT * FROM user_word_state WHERE word_id = ?').get(wordId);
  if (!row) return defaultState(wordId);
  return {
    ...row,
    reps: Number(row.reps) || 0,
    stage_types: JSON.parse(row.stage_types || '[]'),
    stage_days: JSON.parse(row.stage_days || '[]'),
    free_pass_days: JSON.parse(row.free_pass_days || '[]'),
  };
}

export function getAllStates(db) {
  const map = new Map();
  for (const row of db.prepare('SELECT * FROM user_word_state').all()) {
    map.set(row.word_id, {
      ...row,
      reps: Number(row.reps) || 0,
      stage_types: JSON.parse(row.stage_types || '[]'),
      stage_days: JSON.parse(row.stage_days || '[]'),
      free_pass_days: JSON.parse(row.free_pass_days || '[]'),
    });
  }
  return map;
}

export function saveState(db, state) {
  db.prepare(`
    INSERT INTO user_word_state (
      word_id, stage, known, srs_enabled, sentence_ready, productive, due_at, interval_index, lapses,
      introduced_at, introduced_on, correct_total, stage_correct, stage_types, stage_days,
      free_pass_days, free_passes, last_answer_at,
      stability_days, difficulty, reps, last_review_at, last_question_type, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(word_id) DO UPDATE SET
      stage = excluded.stage, known = excluded.known, srs_enabled = excluded.srs_enabled,
      sentence_ready = excluded.sentence_ready, productive = excluded.productive,
      due_at = excluded.due_at, interval_index = excluded.interval_index, lapses = excluded.lapses,
      introduced_at = excluded.introduced_at, introduced_on = excluded.introduced_on,
      correct_total = excluded.correct_total, stage_correct = excluded.stage_correct,
      stage_types = excluded.stage_types, stage_days = excluded.stage_days,
      free_pass_days = excluded.free_pass_days, free_passes = excluded.free_passes,
      last_answer_at = excluded.last_answer_at,
      stability_days = excluded.stability_days, difficulty = excluded.difficulty,
      reps = excluded.reps, last_review_at = excluded.last_review_at,
      last_question_type = excluded.last_question_type,
      updated_at = excluded.updated_at
  `).run(
    state.word_id, state.stage, state.known ? 1 : 0, state.srs_enabled ? 1 : 0,
    state.sentence_ready ? 1 : 0, state.productive ? 1 : 0,
    state.due_at, state.interval_index, state.lapses, state.introduced_at, state.introduced_on,
    state.correct_total, state.stage_correct, JSON.stringify(state.stage_types || []),
    JSON.stringify(state.stage_days || []), JSON.stringify(state.free_pass_days || []),
    state.free_passes || 0, state.last_answer_at,
    Number.isFinite(Number(state.stability_days)) ? Number(state.stability_days) : null,
    Number.isFinite(Number(state.difficulty)) ? Number(state.difficulty) : null,
    Math.max(0, Number(state.reps) || 0),
    state.last_review_at || null,
    state.last_question_type || null,
    nowIso(),
  );
}

export function logReview(db, event) {
  db.prepare(`
    INSERT INTO review_events (
      word_id, request_id, session_id, question_type, correct, stage_before, stage_after,
      interval_before, interval_after, due_before, due_after, lapses, reason, local_date, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.word_id, event.request_id || null, event.session_id || null, event.question_type || null,
    event.correct ? 1 : 0, event.stage_before ?? null, event.stage_after ?? null,
    event.interval_before ?? null, event.interval_after ?? null, event.due_before ?? null,
    event.due_after ?? null, event.lapses ?? null, event.reason || null,
    event.local_date || localDate(), nowIso(),
  );
}

export function logAttempt(db, attempt) {
  const info = db.prepare(`
    INSERT INTO question_attempts (
      request_id, session_id, word_id, question_type, layer, prompt, answer, normalized_answer,
      correct, expected, hint_used, is_new, feedback_type, local_date, created_at,
      response_ms, effort, zh_hint_used, active_ms, latency_valid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    attempt.request_id || null, attempt.session_id || null, attempt.word_id, attempt.question_type,
    attempt.layer || null, attempt.prompt || '', attempt.answer || '', attempt.normalized_answer || '',
    attempt.correct ? 1 : 0, attempt.expected || '', attempt.hint_used ? 1 : 0,
    attempt.is_new ? 1 : 0, attempt.feedback_type || null, attempt.local_date || localDate(), nowIso(),
    Number.isFinite(Number(attempt.response_ms)) ? Math.max(0, Math.round(Number(attempt.response_ms))) : null,
    attempt.effort || null,
    attempt.zh_hint_used ? 1 : 0,
    Number.isFinite(Number(attempt.active_ms)) ? Math.max(0, Math.round(Number(attempt.active_ms))) : null,
    attempt.latency_valid === false || attempt.latency_valid === 0 ? 0 : 1,
  );
  return Number(info.lastInsertRowid || 0);
}

export function countIntroducedToday(db, date) {
  return db.prepare('SELECT COUNT(*) AS n FROM user_word_state WHERE introduced_on = ?').get(date).n;
}

export function countReviewsToday(db, date) {
  return db.prepare("SELECT COUNT(DISTINCT word_id) AS n FROM question_attempts WHERE local_date = ? AND is_new = 0 AND word_id NOT LIKE 'verb:%'").get(date).n;
}

export function countCompletedToday(db, date) {
  return db.prepare(`
    SELECT COUNT(DISTINCT word_id) AS n FROM question_attempts
    WHERE local_date = ? AND correct = 1
      AND question_type IN ('mcq_zh_fr', 'mcq_fr_zh')
      AND word_id NOT LIKE 'verb:%'
  `).get(date).n;
}

/** x-v2：已有 introduced_at 但 stage=0，且有 L1 正确记录 → stage 1。 */
export function repairStageZero(db) {
  const rows = db.prepare(`
    SELECT s.word_id FROM user_word_state s
    WHERE s.stage = 0 AND s.introduced_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM question_attempts q
        WHERE q.word_id = s.word_id AND q.correct = 1
          AND q.question_type IN ('mcq_zh_fr', 'mcq_fr_zh')
      )
  `).all();
  const update = db.prepare(`
    UPDATE user_word_state SET stage = 1, stage_correct = 0, stage_types = '[]',
      stage_days = '[]', updated_at = ? WHERE word_id = ?
  `);
  for (const row of rows) update.run(nowIso(), row.word_id);
  return rows.length;
}

/** x-v2：重算并持久化每日进度快照。 */
export function recomputeUserProgress(db, { date = localDate(), goal = 20 } = {}) {
  const totalLearned = db.prepare('SELECT COUNT(*) AS n FROM user_word_state WHERE introduced_at IS NOT NULL').get().n;
  const mastered = db.prepare('SELECT COUNT(*) AS n FROM user_word_state WHERE sentence_ready = 1').get().n;
  const newToday = countIntroducedToday(db, date);
  const completedToday = countCompletedToday(db, date);
  const last = db.prepare('SELECT MAX(local_date) AS d FROM question_attempts').get()?.d || null;
  db.prepare(`
    INSERT INTO user_progress (
      user_id, date, new_words_today, new_words_completed_today, total_learned,
      mastered_total, daily_new_goal, last_study_date, updated_at
    ) VALUES ('local', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      new_words_today = excluded.new_words_today,
      new_words_completed_today = excluded.new_words_completed_today,
      total_learned = excluded.total_learned,
      mastered_total = excluded.mastered_total,
      daily_new_goal = excluded.daily_new_goal,
      last_study_date = excluded.last_study_date,
      updated_at = excluded.updated_at
  `).run(date, newToday, completedToday, totalLearned, mastered, goal, last, nowIso());
  return {
    date,
    new_words_today: newToday,
    new_words_completed_today: completedToday,
    total_learned: totalLearned,
    mastered_total: mastered,
    daily_new_goal: goal,
    last_study_date: last,
  };
}

export function getUserProgress(db, { date = localDate(), goal = 20 } = {}) {
  const row = db.prepare('SELECT * FROM user_progress WHERE user_id = ? AND date = ?').get('local', date);
  if (row) return row;
  return recomputeUserProgress(db, { date, goal });
}

/** 补齐导入/旧库缺失的课内序号，并保证 entry_type 可用。 */
export function ensureWordOrder(db) {
  const rows = db.prepare('SELECT id, lesson_id, in_lesson_order FROM word_senses ORDER BY lesson_id, id').all();
  const next = new Map();
  for (const row of rows) {
    if (row.in_lesson_order && row.in_lesson_order > (next.get(row.lesson_id) || 0)) {
      next.set(row.lesson_id, row.in_lesson_order);
    }
  }
  const update = db.prepare('UPDATE word_senses SET in_lesson_order = ? WHERE id = ?');
  let changed = 0;
  for (const row of rows) {
    if (row.in_lesson_order) continue;
    const order = (next.get(row.lesson_id) || 0) + 1;
    next.set(row.lesson_id, order);
    update.run(order, row.id);
    changed += 1;
  }
  db.exec(`
    UPDATE word_senses SET entry_type = CASE
      WHEN phrase = 1 THEN 'phrase'
      WHEN proper = 1 THEN 'proper_noun'
      WHEN kind = 'sentence' THEN 'sentence'
      ELSE 'word' END
    WHERE entry_type IS NULL;
    UPDATE word_senses SET raw_french = lemma WHERE raw_french IS NULL;
  `);
  return changed;
}

export function exportAll(db) {
  const tables = [
    'lessons', 'word_senses', 'word_forms', 'verbs', 'verb_forms',
    'user_word_state', 'user_verb_state', 'user_progress', 'review_events', 'question_attempts',
    'activity_items', 'activity_attempts', 'activity_seen', 'activity_configs',
    'activity_batches', 'import_batches', 'llm_cache', 'session_plans',
    'micro_sprint_sessions', 'activity_buffer', 'activity_generation_runs',
    'drill_cleared', 'dictee_sessions',
    'article_analyses', 'article_quiz_runs', 'drill_custom_words',
  ];
  const out = { version: 1, exported_at: nowIso(), tables: {} };
  for (const table of tables) out.tables[table] = db.prepare(`SELECT * FROM ${table}`).all();
  // 密钥永不进入导出文件；管理员账号/会话也不导出。
  out.tables.settings = db.prepare("SELECT * FROM settings WHERE key NOT LIKE 'llm_api_key%'").all();
  return out;
}

export function importAll(db, payload) {
  if (!payload || payload.version !== 1 || !payload.tables) throw new Error('备份格式不正确');
  const allowed = [
    'lessons', 'word_senses', 'word_forms', 'verbs', 'verb_forms',
    'user_word_state', 'user_verb_state', 'user_progress', 'review_events', 'question_attempts',
    'activity_items', 'activity_attempts', 'activity_seen', 'activity_configs',
    'activity_batches', 'import_batches', 'llm_cache', 'settings', 'session_plans',
    'micro_sprint_sessions', 'activity_buffer', 'activity_generation_runs',
    'drill_cleared', 'dictee_sessions',
    'article_analyses', 'article_quiz_runs', 'drill_custom_words',
  ];
  withTransaction(db, () => {
    for (const table of allowed) {
      if (!Array.isArray(payload.tables[table])) continue;
      const rows = payload.tables[table];
      if (table === 'settings') {
        // 导入备份不删除/覆盖当前 LLM Key；备份也不应包含 Key。
        db.prepare("DELETE FROM settings WHERE key NOT LIKE 'llm_api_key%'").run();
      } else {
        db.prepare(`DELETE FROM ${table}`).run();
      }
      for (const row of rows) {
        if (table === 'settings' && /^llm_api_key/.test(String(row.key || ''))) continue;
        const columns = Object.keys(row);
        if (!columns.length) continue;
        const placeholders = columns.map(() => '?').join(', ');
        db.prepare(`INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`)
          .run(...columns.map((c) => row[c]));
      }
    }
  });
}

export function resetProgress(db) {
  withTransaction(db, () => {
    db.exec('DELETE FROM user_word_state');
    db.exec('DELETE FROM user_verb_state');
    db.exec('DELETE FROM review_events');
    db.exec('DELETE FROM question_attempts');
    db.exec('DELETE FROM activity_attempts');
    db.exec('DELETE FROM activity_seen');
    db.exec('DELETE FROM llm_cache');
    db.exec('DELETE FROM user_progress');
    db.exec('DELETE FROM session_plans');
    db.exec('DELETE FROM micro_sprint_sessions');
    db.exec('DELETE FROM settings WHERE key = \'x_v1_initialized\'');
    db.exec('UPDATE lessons SET unlocked = 0, unlocked_at = NULL, unlock_source = NULL WHERE id NOT IN (97, 98, 99)');
    db.exec('UPDATE activity_items SET in_pool = 1, times_seen = 0, last_served_at = NULL');
  });
}

export function defaultVerbState(verbId, person) {
  return {
    verb_id: verbId,
    person,
    stability_days: 0.0,
    difficulty: 5.0,
    reps: 0,
    lapses: 0,
    correct_streak: 0,
    due_at: null,
    last_review_at: null,
    last_question_type: null,
    last_latency_ms: null,
    introduced_at: new Date().toISOString(),
  };
}

export function getVerbState(db, verbId, person) {
  return db
    .prepare('SELECT * FROM user_verb_state WHERE verb_id = ? AND person = ?')
    .get(verbId, person) || null;
}

export function getAllVerbStates(db) {
  const rows = db.prepare('SELECT * FROM user_verb_state').all();
  const map = new Map();
  for (const r of rows) {
    map.set(`${r.verb_id}::${r.person}`, r);
  }
  return map;
}

export function saveVerbState(db, s) {
  db.prepare(`
    INSERT INTO user_verb_state (
      verb_id, person, stability_days, difficulty, reps, lapses, correct_streak,
      due_at, last_review_at, last_question_type, last_latency_ms, introduced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
    ON CONFLICT(verb_id, person) DO UPDATE SET
      stability_days = excluded.stability_days,
      difficulty = excluded.difficulty,
      reps = excluded.reps,
      lapses = excluded.lapses,
      correct_streak = excluded.correct_streak,
      due_at = excluded.due_at,
      last_review_at = excluded.last_review_at,
      last_question_type = excluded.last_question_type,
      last_latency_ms = excluded.last_latency_ms
  `).run(
    s.verb_id,
    s.person,
    Number(s.stability_days ?? 0),
    Number(s.difficulty ?? 5.0),
    Number(s.reps ?? 0),
    Number(s.lapses ?? 0),
    Number(s.correct_streak ?? 0),
    s.due_at ?? null,
    s.last_review_at ?? null,
    s.last_question_type ?? null,
    s.last_latency_ms ?? null,
    s.introduced_at ?? null,
  );
}

export function countCompletedSprintsToday(db, sinceIso = null) {
  if (sinceIso) {
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM micro_sprint_sessions WHERE status = 'completed' AND completed_at >= ?")
      .get(sinceIso);
    return Number(row?.c || 0);
  }
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM micro_sprint_sessions WHERE status = 'completed' AND date(completed_at, 'localtime') = date('now', 'localtime')")
    .get();
  return Number(row?.c || 0);
}

/**
 * x-v1 初始状态：
 * - 第 1–4 课 canonical 词条预置为熟词（known + sentence_ready + stage 2 + introduced_at，srs_enabled=0）；
 * - 第 1–6 课开放，第 7 课及以后锁定（未来课程行存在时）；
 * - 不做任何 supplementary 词条预置。
 * 通过 settings.x_v1_initialized 保证只执行一次；reset 时 force 重放。
 */
export function initializeXV1(db, content, { force = false } = {}) {
  const flag = db.prepare("SELECT value FROM settings WHERE key = 'x_v1_initialized'").get();
  if (flag && !force) return { applied: false };
  withTransaction(db, () => {
    db.prepare(`
      UPDATE lessons
      SET unlocked = CASE WHEN id <= 6 THEN 1 ELSE 0 END,
          unlocked_at = CASE WHEN id <= 6 THEN COALESCE(unlocked_at, ?) ELSE NULL END,
          unlock_source = CASE WHEN id <= 6 THEN COALESCE(unlock_source, 'x_v1_default') ELSE NULL END
      WHERE id NOT IN (97, 98, 99)
    `).run(nowIso());

    const upsert = db.prepare(`
      INSERT INTO user_word_state (
        word_id, stage, known, srs_enabled, sentence_ready, productive, due_at, interval_index, lapses,
        introduced_at, introduced_on, correct_total, stage_correct, stage_types, stage_days,
        free_pass_days, last_answer_at, updated_at
      ) VALUES (?, 2, 1, 0, 1, 0, NULL, -1, 0, ?, ?, 0, 0, '[]', '[]', '[]', NULL, ?)
      ON CONFLICT(word_id) DO UPDATE SET
        stage = 2, known = 1, srs_enabled = 0, sentence_ready = 1, productive = 0,
        due_at = NULL, interval_index = -1, lapses = 0,
        introduced_at = excluded.introduced_at, introduced_on = excluded.introduced_on,
        stage_correct = 0, stage_types = '[]', stage_days = '[]', free_pass_days = '[]',
        free_passes = 0, updated_at = excluded.updated_at
    `);
    const seen = new Set();
    for (const word of content.words) {
      if (word.lesson_id > 4) continue;
      if (word.source === 'supplementary') continue;
      if (seen.has(word.id)) continue;
      seen.add(word.id);
      upsert.run(word.id, XV1_KNOWN_INTRODUCED_AT, XV1_KNOWN_ON, nowIso());
    }
    db.prepare(`
      INSERT INTO settings (key, value) VALUES ('x_v1_initialized', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify({ at: nowIso(), version: 'x-v1', known_lessons: [1, 2, 3, 4] }));
  });
  return { applied: true };
}

export const SUPPLEMENTARY_NOUNS_LESSON = 98;
export const CLOTHING_DRILL_LESSON = 97;

/**
 * 根据补充名词字段推导规范的冠词展示形式、接受变体和 h aspiré 状态。
 */
export function buildSupplementaryNounFields(item) {
  const lemma = String(item.lemma || '').trim();
  const posRaw = String(item.pos_raw || 'n.m.').trim();
  const gender = item.gender === 'f' || /^n\.f\./i.test(posRaw) ? 'f' : 'm';
  const isPlural = /\.pl\.$/i.test(posRaw);
  const hAspire = item.h_aspire === true;
  const hState = /^[hH]/.test(lemma) ? (hAspire ? 'true' : 'false') : 'not_applicable';
  const articleMode = isPlural ? 'les' : (elidesNoun(lemma, hAspire) ? 'indef' : 'def');
  const answerDisplay = isPlural
    ? `les ${lemma}`
    : (articleMode === 'indef'
      ? `${gender === 'f' ? 'une' : 'un'} ${lemma}`
      : `${gender === 'f' ? 'la' : 'le'} ${lemma}`);
  const entry = {
    kind: 'word',
    pos_raw: posRaw,
    lemma,
    gender,
    article_mode: articleMode,
    h_aspire: hAspire,
    h_aspire_state: hState,
    answer_display: answerDisplay,
  };
  const accepted = nounAcceptedAnswers(entry);
  return {
    lemma,
    pos_raw: posRaw,
    gender,
    is_plural: isPlural,
    h_aspire: hAspire,
    h_aspire_state: hState,
    article_mode: articleMode,
    answer_display: answerDisplay,
    accepted,
  };
}

/**
 * 幂等同步第 98 课「补充名词」种子表（现实物品：食物、厨具、家电、量词等）。
 * 不覆盖管理员手工编辑（content_origin = 'manual'）或已软删除的条目。
 */
export function upsertSupplementaryNouns(db, seed) {
  const items = Array.isArray(seed?.items) ? seed.items : [];
  if (!items.length) return { lesson_id: SUPPLEMENTARY_NOUNS_LESSON, total: 0, inserted: 0, updated: 0 };
  const now = nowIso();
  let inserted = 0;
  let updated = 0;
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
      VALUES (?, ?, ?, ?, 1, ?, 'supplementary')
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        theme = excluded.theme,
        unlocked = 1,
        unlocked_at = COALESCE(lessons.unlocked_at, excluded.unlocked_at),
        unlock_source = 'supplementary'
    `).run(
      SUPPLEMENTARY_NOUNS_LESSON,
      seed?.title || '补充名词',
      seed?.theme || '现实生活物品（食物、厨具、家电与量词）',
      JSON.stringify(['articles', 'gender_number']),
      now,
    );

    const findById = db.prepare('SELECT id, content_origin, deleted_at FROM word_senses WHERE id = ?');
    const findByKey = db.prepare('SELECT id, content_origin, deleted_at FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL');
    const insertWord = db.prepare(`
      INSERT INTO word_senses (
        id, lesson_id, in_lesson_order, lemma, pos_raw, kind, entry_type,
        gender, gender_applicable, article_mode, answer_display, accepted_json,
        accepted_article_variants, sense_zh, grammar_tags, source, content_origin,
        h_aspire, h_aspire_state, note, review_status, draft,
        natural_key, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, 'word', 'word',
        ?, 1, ?, ?, ?,
        ?, ?, '["articles","gender_number"]', 'supplementary', 'seed_json',
        ?, ?, ?, 'ready', 0,
        ?, ?
      )
    `);
    const updateWord = db.prepare(`
      UPDATE word_senses SET
        in_lesson_order = ?, lemma = ?, pos_raw = ?, gender = ?, article_mode = ?,
        answer_display = ?, accepted_json = ?, accepted_article_variants = ?,
        sense_zh = ?, h_aspire = ?, h_aspire_state = ?, note = ?,
        natural_key = ?, updated_at = ?
      WHERE id = ?
    `);
    const deleteForms = db.prepare('DELETE FROM word_forms WHERE word_id = ?');
    const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const order = Number(item.order) || (i + 1);
      const id = `supp-n98-${String(order).padStart(3, '0')}`;
      const f = buildSupplementaryNounFields(item);
      const nkey = wordNaturalKey(SUPPLEMENTARY_NOUNS_LESSON, f.lemma, f.pos_raw);
      const category = String(item.category || '').trim();
      const senseZh = String(item.sense_zh || '').trim();
      const acceptedJson = JSON.stringify(f.accepted);

      const existing = findById.get(id) || findByKey.get(nkey);
      if (existing) {
        if (existing.deleted_at || existing.content_origin === 'manual') continue;
        updateWord.run(
          order, f.lemma, f.pos_raw, f.gender, f.article_mode,
          f.answer_display, acceptedJson, acceptedJson,
          senseZh, f.h_aspire ? 1 : 0, f.h_aspire_state, category,
          nkey, now, existing.id,
        );
        deleteForms.run(existing.id);
        insertForm.run(existing.id, f.lemma, 'lemma');
        updated += 1;
    } else {
      insertWord.run(
        id, SUPPLEMENTARY_NOUNS_LESSON, order, f.lemma, f.pos_raw,
        f.gender, f.article_mode, f.answer_display, acceptedJson,
        acceptedJson, senseZh,
        f.h_aspire ? 1 : 0, f.h_aspire_state, category,
        nkey, now,
      );
      deleteForms.run(id);
      insertForm.run(id, f.lemma, 'lemma');
      inserted += 1;
    }
  }
  });
  return { lesson_id: SUPPLEMENTARY_NOUNS_LESSON, total: items.length, inserted, updated };
}

/**
 * 幂等同步第 97 课「衣物、颜色与描述」分类词汇库（81 词，覆盖第 9 课同类词）。
 */
export function upsertLesson97Vocabulary(db, seed) {
  const items = Array.isArray(seed?.items) ? seed.items : [];
  if (!items.length) return { lesson_id: CLOTHING_DRILL_LESSON, total: 0, inserted: 0, updated: 0 };
  const now = nowIso();
  let inserted = 0;
  let updated = 0;
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO lessons (id, title, theme, grammar_tags, unlocked, unlocked_at, unlock_source)
      VALUES (?, ?, ?, ?, 1, ?, 'supplementary')
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        theme = excluded.theme,
        unlocked = 1,
        unlocked_at = COALESCE(lessons.unlocked_at, excluded.unlocked_at),
        unlock_source = 'supplementary'
    `).run(
      CLOTHING_DRILL_LESSON,
      seed?.title || '衣物、颜色与描述',
      seed?.theme || '衣物、颜色、花纹、材质与尺寸感觉（含第9课同类词）',
      JSON.stringify(['articles', 'gender_number', 'adjective_agreement']),
      now,
    );

    const findById = db.prepare('SELECT id, content_origin, deleted_at FROM word_senses WHERE id = ?');
    const findByKey = db.prepare('SELECT id, content_origin, deleted_at FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL');
    const insertWord = db.prepare(`
      INSERT INTO word_senses (
        id, lesson_id, in_lesson_order, lemma, pos_raw, kind, entry_type,
        gender, gender_applicable, feminine_form, plural_form, article_mode, answer_display, accepted_json,
        accepted_article_variants, sense_zh, grammar_tags, source, content_origin,
        h_aspire, h_aspire_state, note, review_status, draft,
        natural_key, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, '["articles","gender_number","adjective_agreement"]', 'supplementary', 'seed_json',
        ?, ?, ?, 'ready', 0,
        ?, ?
      )
    `);
    const updateWord = db.prepare(`
      UPDATE word_senses SET
        in_lesson_order = ?, lemma = ?, pos_raw = ?, kind = ?, entry_type = ?,
        gender = ?, gender_applicable = ?, feminine_form = ?, plural_form = ?, article_mode = ?,
        answer_display = ?, accepted_json = ?, accepted_article_variants = ?,
        sense_zh = ?, h_aspire = ?, h_aspire_state = ?, note = ?,
        natural_key = ?, updated_at = ?
      WHERE id = ?
    `);
    const deleteForms = db.prepare('DELETE FROM word_forms WHERE word_id = ?');
    const insertForm = db.prepare('INSERT INTO word_forms (word_id, form, form_type) VALUES (?, ?, ?)');

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const order = Number(item.order) || (i + 1);
      const id = `l97-${String(order).padStart(3, '0')}`;
      const isNounRule = item.grading_rule === 'noun_article';
      const lemma = String(item.lemma || '').trim();
      const posRaw = String(item.pos_raw || 'word').trim();
      const isPhrase = posRaw.startsWith('loc') || lemma.includes(' ');
      const kind = isPhrase ? 'phrase' : 'word';
      const entryType = isPhrase ? 'phrase' : 'word';
      const nounFields = isNounRule ? buildSupplementaryNounFields(item) : null;
      const gender = isNounRule ? nounFields.gender : (item.gender || 'none');
      const genderApplicable = isNounRule ? 1 : (item.grading_rule === 'color_pair' ? 1 : 0);
      const feminineForm = item.feminine_form || null;
      const pluralForm = item.plural_form || null;
      const articleMode = isNounRule ? nounFields.article_mode : 'none';
      const answerDisplay = String(item.answer_display || nounFields?.answer_display || lemma).trim();
      const acceptedList = Array.isArray(item.accepted) && item.accepted.length
        ? [...new Set([...(nounFields?.accepted || []), ...item.accepted])]
        : (nounFields?.accepted || [answerDisplay]);
      const acceptedJson = JSON.stringify(acceptedList);
      const hAspire = Boolean(item.h_aspire);
      const hState = /^[hH]/.test(lemma) ? (hAspire ? 'true' : 'false') : 'not_applicable';
      const category = String(item.category || '').trim();
      const senseZh = String(item.sense_zh || '').trim();
      const nkey = wordNaturalKey(CLOTHING_DRILL_LESSON, lemma, posRaw);

      const existing = findById.get(id) || findByKey.get(nkey);
      if (existing) {
        if (existing.deleted_at || existing.content_origin === 'manual') continue;
        updateWord.run(
          order, lemma, posRaw, kind, entryType,
          gender, genderApplicable, feminineForm, pluralForm, articleMode,
          answerDisplay, acceptedJson, acceptedJson,
          senseZh, hAspire ? 1 : 0, hState, category,
          nkey, now, existing.id,
        );
        deleteForms.run(existing.id);
        insertForm.run(existing.id, lemma, 'lemma');
        if (feminineForm) insertForm.run(existing.id, feminineForm, 'feminine');
        updated += 1;
      } else {
        insertWord.run(
          id, CLOTHING_DRILL_LESSON, order, lemma, posRaw, kind, entryType,
          gender, genderApplicable, feminineForm, pluralForm, articleMode, answerDisplay, acceptedJson,
          acceptedJson, senseZh,
          hAspire ? 1 : 0, hState, category,
          nkey, now,
        );
        deleteForms.run(id);
        insertForm.run(id, lemma, 'lemma');
        if (feminineForm) insertForm.run(id, feminineForm, 'feminine');
        inserted += 1;
      }
    }
  });
  return { lesson_id: CLOTHING_DRILL_LESSON, total: items.length, inserted, updated };
}

/**
 * 幂等锁定第 98 课「补充名词」，将其移出一切学习与复习队列。
 */
export function lockLesson98ForDrill(db) {
  const now = nowIso();
  const res = db.prepare(`
    UPDATE lessons
    SET learning_locked_at = COALESCE(learning_locked_at, ?),
        learning_lock_reason = COALESCE(learning_lock_reason, ?),
        learning_locked_by = COALESCE(learning_locked_by, ?)
    WHERE id = ?
  `).run(now, '第 98 课已统一移入「活动 · 词汇速背」分类模式，不与常规课程混背', 'l97_drill', SUPPLEMENTARY_NOUNS_LESSON);
  return { locked: res.changes > 0 };
}

/**
 * 幂等导入由 scripts/export-clean-seed.mjs 导出的纯净扩展课程种子（L7–L9 / L98 / L99）。
 * 仅使用 INSERT OR IGNORE，绝不覆写已有词条、学习状态或个人进度。
 */
export function applyCuratedSeed(db, seed) {
  if (!seed || typeof seed !== 'object') return { applied: false, lessons: 0, words: 0, verbs: 0, verb_forms: 0 };
  const lessons = Array.isArray(seed.lessons) ? seed.lessons : [];
  const words = Array.isArray(seed.word_senses) ? seed.word_senses : [];
  const verbs = Array.isArray(seed.verbs) ? seed.verbs : [];
  const verbForms = Array.isArray(seed.verb_forms) ? seed.verb_forms : [];
  if (!lessons.length && !words.length && !verbs.length && !verbForms.length) {
    return { applied: false, lessons: 0, words: 0, verbs: 0, verb_forms: 0 };
  }

  const WORD_COLS = [
    'id', 'lesson_id', 'lemma', 'kind', 'pos_raw', 'pos_label', 'sense_zh', 'gender',
    'feminine_form', 'plural_form', 'article_mode', 'answer_display', 'accepted_json',
    'h_aspire', 'elision', 'reflexive', 'proper', 'phrase', 'audio_url', 'grammar_tags',
    'note', 'expose_json', 'content_status', 'source', 'in_lesson_order', 'raw_french',
    'entry_type', 'proper_noun', 'review_status', 'content_origin', 'accepted_article_variants',
    'possessive_person', 'possessor_number', 'possessed_gender', 'possessed_number',
    'starts_with_vowel_or_mute_h', 'possessive_form', 'prompt_noun',
    'enrichment_status', 'context_text', 'invariable', 'feminine_same_as_masculine_info',
    'gender_applicable', 'field_status', 'context_zh', 'example_sentence_fr',
    'example_sentence_zh', 'quality_notes', 'optional_missing', 'draft',
    'h_aspire_state', 'feminine_kind', 'plural_kind', 'agreement', 'natural_key', 'former_natural_keys',
  ];
  const VERB_COLS = [
    'id', 'lemma', 'lesson', 'verb_group', 'reflexive', 'supplementary',
    'h_aspire', 'h_muet', 'note', 'source', 'conjugation_status', 'is_common', 'generated_by',
  ];
  const FORM_COLS = ['verb_id', 'mood', 'tense', 'person', 'form', 'accepted_json', 'elision_required', 'generated_by'];

  const tableCols = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
  const existingWordCols = tableCols('word_senses');
  const existingVerbCols = tableCols('verbs');
  const existingFormCols = tableCols('verb_forms');
  const activeWordCols = WORD_COLS.filter((c) => existingWordCols.has(c));
  const activeVerbCols = VERB_COLS.filter((c) => existingVerbCols.has(c));
  const activeFormCols = FORM_COLS.filter((c) => existingFormCols.has(c));

  let lessonsAdded = 0;
  let wordsAdded = 0;
  let verbsAdded = 0;
  let formsAdded = 0;

  withTransaction(db, () => {
    const insertLesson = db.prepare(`
      INSERT OR IGNORE INTO lessons (id, title, theme, grammar_tags, unlocked, archived_at, learning_locked_at, learning_lock_reason)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    `);
    for (const l of lessons) {
      if (!l || l.id == null) continue;
      const res = insertLesson.run(
        Number(l.id),
        String(l.title || `第 ${l.id} 课`),
        String(l.theme || ''),
        String(l.grammar_tags || '[]'),
        l.archived_at ?? null,
        l.learning_locked_at ?? null,
        l.learning_lock_reason ?? null,
      );
      lessonsAdded += Number(res.changes || 0);
    }

    if (activeWordCols.length && words.length) {
      const findWordById = db.prepare('SELECT 1 FROM word_senses WHERE id = ?');
      const findWordByKey = db.prepare('SELECT 1 FROM word_senses WHERE natural_key = ? AND deleted_at IS NULL');
      const insertWord = db.prepare(`
        INSERT OR IGNORE INTO word_senses (${activeWordCols.join(', ')})
        VALUES (${activeWordCols.map(() => '?').join(', ')})
      `);
      for (const w of words) {
        if (!w?.id || !w.lemma) continue;
        if (findWordById.get(w.id)) continue;
        if (w.natural_key && findWordByKey.get(w.natural_key)) continue;
        const vals = activeWordCols.map((col) => (w[col] === undefined ? null : w[col]));
        const res = insertWord.run(...vals);
        wordsAdded += Number(res.changes || 0);
      }
    }

    if (activeVerbCols.length && verbs.length) {
      const findVerbById = db.prepare('SELECT 1 FROM verbs WHERE id = ?');
      const insertVerb = db.prepare(`
        INSERT OR IGNORE INTO verbs (${activeVerbCols.join(', ')})
        VALUES (${activeVerbCols.map(() => '?').join(', ')})
      `);
      for (const v of verbs) {
        if (!v?.id || !v.lemma || findVerbById.get(v.id)) continue;
        const vals = activeVerbCols.map((col) => (v[col] === undefined ? null : v[col]));
        const res = insertVerb.run(...vals);
        verbsAdded += Number(res.changes || 0);
      }
    }

    if (activeFormCols.length && verbForms.length) {
      const hasForm = db.prepare('SELECT 1 FROM verb_forms WHERE verb_id = ? AND mood = ? AND tense = ? AND person = ?');
      const insertForm = db.prepare(`
        INSERT OR IGNORE INTO verb_forms (${activeFormCols.join(', ')})
        VALUES (${activeFormCols.map(() => '?').join(', ')})
      `);
      for (const f of verbForms) {
        if (!f?.verb_id || !f.person) continue;
        const mood = f.mood || 'indicatif';
        const tense = f.tense || 'présent';
        if (hasForm.get(f.verb_id, mood, tense, f.person)) continue;
        const vals = activeFormCols.map((col) => (f[col] === undefined ? null : f[col]));
        const res = insertForm.run(...vals);
        formsAdded += Number(res.changes || 0);
      }
    }
  });

  return { applied: true, lessons: lessonsAdded, words: wordsAdded, verbs: verbsAdded, verb_forms: formsAdded };
}

/**
 * 与第 98 课同义重复的主课（L8–L11）词条 ID；严禁包含异义同形词（imp-l7-40 café 咖啡馆、imp-l8-32 entrée 头盘、imp-l11-24 toilette 梳妆台）。
 */
export const CURATED_L98_DUPLICATE_WORD_IDS = [
  'imp-l8-4', 'imp-l8-5', 'imp-l8-6', 'imp-l8-15', 'imp-l8-16', 'imp-l8-17', 'imp-l8-19', 'imp-l8-22',
  'imp-l8-33', 'imp-l8-37', 'imp-l8-38', 'imp-l8-39', 'imp-l8-40', 'imp-l8-41', 'imp-l8-45', 'imp-l8-49',
  'imp-l8-56', 'imp-l8-59', 'imp-l8-60', 'imp-l8-69', 'imp-l8-70', 'imp-l8-71', 'imp-l8-83', 'imp-l8-84',
  'imp-l8-85', 'imp-l8-86', 'imp-l8-87', 'imp-l8-88', 'imp-l8-89', 'imp-l8-90', 'imp-l8-91', 'imp-l8-92',
  'imp-l8-93', 'imp-l8-94', 'imp-l8-95', 'imp-l8-96', 'imp-l8-97', 'imp-l8-99', 'imp-l8-100', 'imp-l8-101',
  'imp-l8-102', 'imp-l8-103', 'imp-l8-104', 'imp-l8-105', 'imp-l8-106', 'imp-l8-107', 'imp-l8-109', 'imp-l8-110',
  'imp-l8-111', 'imp-l8-112', 'imp-l8-113', 'imp-l8-115', 'imp-l8-117', 'imp-l8-118',
  'imp-l9-3', 'imp-l9-5', 'imp-l9-10', 'imp-l9-11', 'imp-l9-13', 'imp-l9-14',
  'imp-l9-23', 'imp-l9-24', 'imp-l9-25', 'imp-l9-26', 'imp-l9-51',
  'imp-l10-4', 'imp-l10-5', 'imp-l10-6', 'imp-l10-7', 'imp-l10-9', 'imp-l10-10', 'imp-l10-14', 'imp-l10-24',
  'imp-l11-2', 'imp-l11-5', 'imp-l11-6', 'imp-l11-7', 'imp-l11-8', 'imp-l11-9', 'imp-l11-18', 'imp-l11-21',
  'imp-l11-22', 'imp-l11-25', 'imp-l11-29', 'imp-l11-30', 'imp-l11-31', 'imp-l11-32', 'imp-l11-34', 'imp-l11-35',
  'imp-l11-36',
];

/**
 * 幂等软删除既有 SQLite 库中与第 98 课同义重复的主课扩展词条，绝不误删手工新增词条或异义词。
 */
export function dedupeMainLessonOverlapsWithL98(db) {
  const ts = nowIso();
  let removed = 0;
  withTransaction(db, () => {
    const stmt = db.prepare(`
      UPDATE word_senses
      SET deleted_at = COALESCE(deleted_at, ?), updated_at = ?
      WHERE id = ? AND deleted_at IS NULL AND COALESCE(content_origin, '') != 'manual'
    `);
    for (const id of CURATED_L98_DUPLICATE_WORD_IDS) {
      const res = stmt.run(ts, ts, id);
      removed += Number(res.changes || 0);
    }
  });
  return { removed };
}
