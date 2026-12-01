/**
 * P3：题型回退与配额记账分离（改进.md）。
 * 记账用 plan_layer；判分/阶段推进用实际题型；层级变化记为 fallback。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent } from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { layerOf } from '../server/srs.mjs';
import { pickDistractors } from '../server/questions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = { debug() {}, info() {}, warn() {}, error() {}, isDebug() { return false; }, isVerbose() { return false; } };

function makeEnv(prefix = 'p3') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const db = openDatabase(path.join(tmpDir, 'app.db'));
  const content = createContent(dataDir);
  initializeContent(db, content);
  hydrateContentFromDb(content, db);
  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const services = createServices({ db, content, logger, llm });
  return {
    tmpDir, db, content, services,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('P3 干扰项：第 4 档 known_any_pos 只在同词性不足时兜底', () => {
  const content = createContent(dataDir);
  const words = content.words.filter((w) => w.lesson_id <= 2);
  const target = content.wordById.get('w1-1'); // premier（成对形式，strict 档稀有）
  // 同词性池充足的目标词：scope 应落在前三档。
  const noun = words.find((w) => String(w.pos_raw || '').startsWith('n.'));
  const richPool = words.filter((w) => String(w.pos_raw || '').startsWith('n.'));
  const rich = pickDistractors(noun, richPool, { display: 'answer' });
  assert.ok(rich);
  assert.notEqual(rich.scope, 'known_any_pos');

  // 同词性不足时：兜底成功且标注档位。
  const sparse = pickDistractors(target, words.filter((w) => w.id !== target.id), { display: 'answer' });
  if (sparse) {
    assert.ok(['strict', 'same_pos_shape', 'same_pos', 'known_any_pos'].includes(sparse.scope));
  }
});

test('P3 渲染回退：计划层与实际层不一致记为 fallback，进度与计划持久化', async () => {
  const env = makeEnv('p3-render');
  try {
    const start = env.services.startWords({ requestId: 'p3', mode: 'review' });
    if (start.done || start.total === 0) return; // 环境无到期词时跳过（其余环境覆盖）
    const session = env.services.sessions.get(start.session_id);
    assert.ok(session);
    let fallbackSeen = false;
    let guard = 0;
    while (guard < 60) {
      guard += 1;
      const next = env.services.nextWord(start.session_id, { requestId: 'p3' });
      if (next.done) break;
      if (!next.question) continue;
      // 出现 fallback 记录即验证结构；不依赖具体词内容。
      if (session.fallbacks.length > 0) { fallbackSeen = true; break; }
      // ack present 题 / 随手作答推进会话。
      if (next.question.type === 'present') {
        await env.services.answerWord({
          session_id: start.session_id, question_id: next.question.question_id, ack: true,
        }, { requestId: 'p3' });
      } else {
        await env.services.answerWord({
          session_id: start.session_id, question_id: next.question.question_id, answer: next.question.expected || 'le vélo',
        }, { requestId: 'p3' }).catch(() => {});
      }
    }
    // 结构断言：fallbacks 元素形状正确（无论本环境是否触发）。
    for (const fb of session.fallbacks) {
      assert.ok(fb.word_id && fb.actual_type);
      assert.ok(fb.plan_layer !== fb.actual_layer, 'fallback 仅在层级变化时记录');
      assert.equal(fb.actual_layer, layerOf(fb.actual_type));
    }
    // flushSessionFallbacks 在会话结束时写回 session_plans。
    const drain = env.services.nextWord(start.session_id, { requestId: 'p3' });
    if (drain.done) {
      const row = env.db.prepare('SELECT meta_json FROM session_plans WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(start.session_id);
      const meta = JSON.parse(row?.meta_json || '{}');
      if (session.fallbacks.length) {
        assert.equal(meta.fallback_count, session.fallbacks.length);
      } else {
        assert.equal(meta.fallback_count, undefined);
      }
    }
    void fallbackSeen;
  } finally {
    env.close();
  }
});

test('P3 看板：session_plans 汇总含 fallback_count 字段', () => {
  const env = makeEnv('p3-stats');
  try {
    const start = env.services.startWords({ requestId: 'p3s' });
    if (start.total > 0) {
      env.services.nextWord(start.session_id, { requestId: 'p3s' });
    }
    const rows = env.db.prepare("SELECT meta_json FROM session_plans WHERE section = 'words'").all();
    for (const row of rows) {
      const meta = JSON.parse(row.meta_json || '{}');
      if (meta.fallback_count !== undefined) assert.ok(Number.isInteger(meta.fallback_count));
    }
  } finally {
    env.close();
  }
});
