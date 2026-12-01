import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase, initializeContent, upsertSupplementaryNouns, initializeXV1, saveState, defaultState,
} from '../server/db.mjs';
import { createContent, hydrateContentFromDb } from '../server/content.mjs';
import { createServices } from '../server/services.mjs';
import { createLLM } from '../server/llm.mjs';
import { applyPeakEndOrder, MAX_SPRINT_RETRIES } from '../server/sprint.mjs';
import { normalizeKey } from '../server/text.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const logger = {
  debug() {}, info() {}, warn() {}, error() {},
  isDebug() { return false; }, isVerbose() { return false; },
};

function makeEnv(prefix = 'm3b-sprint') {
  let nowDate = new Date();
  const baseMs = nowDate.getTime();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `francais-${prefix}-`));
  const dbPath = path.join(tmpDir, 'app.db');
  const db = openDatabase(dbPath);
  const content = createContent(dataDir);
  initializeContent(db, content);
  upsertSupplementaryNouns(db, content.supplementaryNounsSeed);
  hydrateContentFromDb(content, db);
  initializeXV1(db, content);

  // 让几个词在 L5 已引入且到期，确保 review / mixed / verb 混合队列充足
  const l5Words = content.lessonWords(5).slice(0, 12);
  l5Words.forEach((w, idx) => {
    const st = defaultState(w.id);
    st.introduced_at = new Date(baseMs - 10 * 86400000).toISOString();
    st.srs_enabled = 1;
    st.stage = idx % 2 === 0 ? 1 : 2;
    st.stability_days = idx === 0 ? 12 : 2;
    st.due_at = new Date(baseMs - 86400000).toISOString();
    st.last_review_at = new Date(baseMs - 3 * 86400000).toISOString();
    saveState(db, st);
  });

  const llm = createLLM({ db, logger, env: { LLM_MOCK: '1' } });
  const now = () => nowDate;
  const services = createServices({ db, content, logger, llm, now });
  return {
    tmpDir,
    dbPath,
    db,
    content,
    llm,
    services,
    setNow(d) { nowDate = d; },
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('applyPeakEndOrder 纯重排：零填充加题，保持集合与长度严格不变且高把握题在首尾', () => {
  const input = [
    { item_id: 'a', kind: 'word', question_type: 'dictation', plan_layer: 2, stability_days: 1 },
    { item_id: 'b', kind: 'word', question_type: 'mcq_fr_zh', plan_layer: 1, stability_days: 15 },
    { item_id: 'c', kind: 'word', question_type: 'dictation', plan_layer: 2, stability_days: 2 },
    { item_id: 'd', kind: 'verb', question_type: 'verb_mcq', plan_layer: 2, stability_days: 12 },
    { item_id: 'e', kind: 'verb', question_type: 'sentence_conjugation', plan_layer: 2, stability_days: 1 },
  ];
  const reordered = applyPeakEndOrder(input, { twoStage: false });
  assert.equal(reordered.length, input.length, '不得填充新增题量');
  assert.deepEqual(
    reordered.map((x) => x.item_id).sort(),
    input.map((x) => x.item_id).sort(),
    '重排前后题集合必须完全一致',
  );
  assert.equal(reordered[0].item_id, 'b', '最轻松高稳定性题应排首题热身');
  assert.equal(reordered[reordered.length - 1].item_id, 'd', '次高把握题应排末尾作峰终收尾');

  // 两段过渡（5m 模式）应维持单词全部在动词前
  const twoStage = applyPeakEndOrder(input, { twoStage: true });
  assert.equal(twoStage.length, input.length);
  const firstVerbIdx = twoStage.findIndex((x) => x.kind === 'verb');
  assert.ok(twoStage.slice(0, firstVerbIdx).every((x) => x.kind === 'word'));
  assert.ok(twoStage.slice(firstVerbIdx).every((x) => x.kind === 'verb'));
});

test('微冲刺预设 2m / 5m / 10m 容量与跨切片词元去重', () => {
  const env = makeEnv('presets');
  try {
    const s2 = env.services.startSprint({ preset: '2m' });
    assert.ok(s2.total_count >= 1 && s2.total_count <= 5);
    assert.equal(s2.meta.verb_count, 0, '2m 单焦点模式在有单词时不切换动词域名');

    const s5 = env.services.startSprint({ preset: '5m' });
    assert.ok(s5.total_count <= 10 && s5.total_count >= 5);
    const row5 = env.db.prepare('SELECT queue_json FROM micro_sprint_sessions WHERE id = ?').get(s5.sprint_id);
    const q5 = JSON.parse(row5.queue_json);
    const wordLemmas = new Set(q5.filter((i) => i.kind === 'word').map((i) => normalizeKey(i.lemma)));
    const verbLemmas = new Set(q5.filter((i) => i.kind === 'verb').map((i) => normalizeKey(i.lemma)));
    for (const vl of verbLemmas) {
      assert.equal(wordLemmas.has(vl), false, `词元 ${vl} 不得同时出现在单次微冲刺的单词与动词切片中`);
    }

    const s10 = env.services.startSprint({ preset: '10m' });
    assert.ok(s10.total_count <= 18 && s10.total_count >= 8);
  } finally {
    env.close();
  }
});

test('通勤静音模式 silent=true：零听音、零打字，动词全转为 verb_mcq', () => {
  const env = makeEnv('silent');
  try {
    const forbiddenWordTypes = new Set([
      'audio_mcq', 'audio_dictation', 'dictation', 'form_transform', 'translate', 'free_write', 'present',
    ]);
    const sprint = env.services.startSprint({ preset: '5m', silent: true });
    const row = env.db.prepare('SELECT queue_json FROM micro_sprint_sessions WHERE id = ?').get(sprint.sprint_id);
    const queue = JSON.parse(row.queue_json);
    assert.ok(queue.length >= 5);
    for (const item of queue) {
      if (item.kind === 'word') {
        assert.equal(forbiddenWordTypes.has(item.question_type), false, `静音模式出现禁用词题型: ${item.question_type}`);
      } else {
        assert.equal(item.question_type, 'verb_mcq', '静音模式动词必须全部转为 verb_mcq');
        assert.ok(Array.isArray(item.options) && item.options.length >= 2 && item.options.includes(item.expected));
      }
    }
  } finally {
    env.close();
  }
});

test('错题重练硬上限 <= 2 次，且刷新/重建服务可从 SQLite 断点续练并在结束后点亮今日能量条', async () => {
  const env = makeEnv('retry-resume');
  try {
    const sprint = env.services.startSprint({ preset: '2m', silent: true });
    const initTotal = sprint.total_count;
    assert.ok(initTotal >= 3);

    // 前 3 题故意全部答错：前 2 次触发 re_queued=true，第 3 次必须被 MAX_SPRINT_RETRIES=2 拦截
    let reQueuedCount = 0;
    let cur = sprint.current_item;
    for (let i = 0; i < 3; i += 1) {
      const res = await env.services.answerSprintItem({
        sprint_id: sprint.sprint_id,
        item_id: cur.item_id,
        answer: '__WRONG_ANSWER__',
        active_ms: 1500,
      });
      assert.equal(res.correct, false);
      if (res.re_queued) reQueuedCount += 1;
      cur = res.next_item;
    }
    assert.equal(reQueuedCount, MAX_SPRINT_RETRIES, '单次微冲刺错题重练严格不超过 2 次');

    // 模拟浏览器刷新/服务端重建实例，验证从 SQLite 断点恢复精确进度
    const servicesReloaded = createServices({
      db: env.db,
      content: env.content,
      logger,
      llm: env.llm,
      now: () => new Date(),
    });
    const resumed = servicesReloaded.getActiveSprint();
    assert.ok(resumed && resumed.sprint_id === sprint.sprint_id);
    assert.equal(resumed.completed_count, 3);
    assert.equal(resumed.retries_used, MAX_SPRINT_RETRIES);
    assert.equal(resumed.total_count, initTotal + MAX_SPRINT_RETRIES);
    assert.equal(resumed.current_item.item_id, cur.item_id);

    // 跑完剩余全部题目直至完成，确认 daily_sprints.done_today 从 0 变为 1
    let safety = 0;
    let lastRes = null;
    while (cur && safety < 20) {
      safety += 1;
      lastRes = await servicesReloaded.answerSprintItem({
        sprint_id: sprint.sprint_id,
        item_id: cur.item_id,
        answer: '__WRONG_OR_SKIP__',
        active_ms: 1800,
      });
      cur = lastRes.next_item;
    }
    assert.equal(lastRes?.completed, true);
    assert.equal(lastRes?.daily_sprints.done_today, 1, '完成微冲刺后今日完成计数 +1');
    assert.equal(servicesReloaded.getActiveSprint(), null, '完成后不再有 active 微冲刺');

    // 再验证 5m 混练（含动词题目）作答全程无 FK 冲突且正常更新 FSRS
    const sprint5 = servicesReloaded.startSprint({ preset: '5m', silent: true });
    let cur5 = sprint5.current_item;
    let verbAnswered = 0;
    let guard5 = 0;
    while (cur5 && guard5 < 15) {
      guard5 += 1;
      let ans = 'x';
      if (cur5.kind === 'verb') {
        verbAnswered += 1;
        const formRow = env.db.prepare('SELECT form FROM verb_forms WHERE verb_id = ? AND person = ?').get(cur5.verb_id, cur5.person);
        ans = formRow?.form || cur5.options?.[0] || 'x';
      }
      const step = await servicesReloaded.answerSprintItem({
        sprint_id: sprint5.sprint_id,
        item_id: cur5.item_id,
        answer: ans,
        active_ms: 1400,
      });
      if (cur5.kind === 'verb') {
        assert.equal(step.correct, true, '5m 混练动词作答应判对并写入 user_verb_state');
        assert.ok(step.verb_srs?.stability_days > 0);
      }
      cur5 = step.next_item;
    }
    assert.ok(verbAnswered > 0, '5m 混练应包含至少 1 道动词题');
  } finally {
    env.close();
  }
});

test('微冲刺重练/补位练习不输出“同会话变式题”，并透传 accepted 候选且前端无裸露 null append', async () => {
  const sprintJs = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'views', 'sprint.js'), 'utf8');
  assert.equal(/\bwrap\.append\(/.test(sprintJs), false, 'sprint.js 不得使用 wrap.append 传入可空节点导致 nullnullnull');
  assert.equal(/options-grid|option-btn|option-num/.test(sprintJs), false, 'sprint.js 选择题必须复用 app.css 中的 .options / .option / .option-key 样式类');
  assert.equal(sprintJs.includes('Boolean(this.feedback) || this.busy'), false, 'sprint.js 首题选项不得因 startSprint this.busy 未释放而永久 disabled');
  assert.equal(sprintJs.includes('setBusy(triggerBtn, false)'), true, 'sprint.js submitAnswer 异常恢复时需释放 triggerBtn busy 状态');

  const env = makeEnv('sprint-reason-accepted');
  try {
    const sprint = env.services.startSprint({ preset: '2m', silent: false });
    const row = env.db.prepare('SELECT queue_json FROM micro_sprint_sessions WHERE id = ?').get(sprint.sprint_id);
    const queue = JSON.parse(row.queue_json);
    const firstWord = queue.find((it) => it.kind === 'word');
    assert.ok(firstWord);
    // 将第一题标记为 practice 并直接测 answerSprintItem 的 SRS reason 与 accepted 透传
    firstWord.practice = true;
    env.db.prepare('UPDATE micro_sprint_sessions SET queue_json = ?, cursor_idx = ? WHERE id = ?')
      .run(JSON.stringify([firstWord]), 0, sprint.sprint_id);

    const wrongRes = await env.services.answerSprintItem({
      sprint_id: sprint.sprint_id,
      item_id: firstWord.item_id,
      answer: '__WRONG__',
      active_ms: 1200,
    });
    assert.equal(wrongRes.correct, false);
    assert.ok(Array.isArray(wrongRes.accepted) && wrongRes.accepted.length >= 1, '应返回 accepted 候选集合');
    assert.equal(String(wrongRes.srs?.reason || '').includes('同会话变式题'), false, '微冲刺不得显示“同会话变式题”');
    assert.match(String(wrongRes.srs?.reason || ''), /巩固练习|不改变原定复习间隔/);

    // 再作答紧随其后的重练题，确认显示“本轮重练题”原因
    assert.equal(wrongRes.re_queued, true);
    const retryRes = await env.services.answerSprintItem({
      sprint_id: sprint.sprint_id,
      item_id: wrongRes.next_item.item_id,
      answer: '__WRONG_AGAIN__',
      active_ms: 1200,
    });
    assert.match(String(retryRes.srs?.reason || ''), /本轮重练题/);
  } finally {
    env.close();
  }
});
