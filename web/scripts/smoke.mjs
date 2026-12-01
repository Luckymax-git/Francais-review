/**
 * 手动冒烟测试：对运行中的服务跑一遍单词会话、变位会话、活动题。
 * 用法：node scripts/smoke.mjs [baseUrl]
 * 注意：会写入当前数据库（用于开发环境检查）。
 */
const base = process.argv[2] || process.env.APP_URL || 'http://127.0.0.1:8123';

async function api(path, body) {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`${path} 非 JSON：${text.slice(0, 300)}`); }
  if (!res.ok) throw new Error(`${path} ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

const started = await api('/api/sessions/words/start', {});
console.log('会话：', started.session_id, '题目数：', started.total, 'meta：', JSON.stringify(started.meta));
let sessionId = started.session_id;
let presented = 0;
let graded = 0;
let correct = 0;
let types = {};

for (let i = 0; i < 60; i += 1) {
  const next = await api('/api/sessions/words/next', { session_id: sessionId });
  if (next.done) {
    console.log('完成：', JSON.stringify(next.summary));
    break;
  }
  const q = next.question;
  types[q.type] = (types[q.type] || 0) + 1;
  if (q.type === 'present') {
    await api('/api/sessions/words/answer', {
      session_id: sessionId, question_id: q.question_id, ack: true,
    });
    presented += 1;
    continue;
  }
  const reveal = await api('/api/sessions/words/reveal', { question_id: q.question_id });
  const answer = reveal.expected;
  const result = await api('/api/sessions/words/answer', {
    session_id: sessionId, question_id: q.question_id, answer, revealed: true,
  });
  graded += 1;
  if (result.correct) correct += 1;
  console.log(`- ${q.type} → ${JSON.stringify(answer)} ${result.correct ? '✓' : '✗'} 期望=${result.expected} 阶段=${result.srs?.stage_after} 下次=${result.srs?.due_label}`);
}
console.log('呈现新词：', presented, '判分：', graded, '正确：', correct, '题型：', JSON.stringify(types));

const verbs = await api('/api/sessions/verbs/start', {});
console.log('变位会话：', verbs.session_id, '题目数：', verbs.total, '动词：', (verbs.verbs || []).map((v) => v.lemma).join(', '));
if (verbs.session_id) {
  let verbCorrect = 0;
  for (let i = 0; i < verbs.total; i += 1) {
    const next = await api('/api/sessions/verbs/next', { session_id: verbs.session_id });
    if (next.done) break;
    const q = next.question;
    const result = await api('/api/sessions/verbs/answer', {
      session_id: verbs.session_id, question_id: q.question_id, answer: q.prompt.split(' ___')[0].startsWith('j') ? 'test' : 'test',
    });
    if (result.correct) verbCorrect += 1;
  }
  console.log('变位判分链路 ok，正确（故意乱答）：', verbCorrect);
}

const activity = await api('/api/activities/prepositions/next', {});
console.log('活动题：', activity.status, activity.item ? `${activity.item.id} ${activity.item.sentence}` : activity.message);
if (activity.item) {
  const wrong = await api('/api/activities/prepositions/answer', {
    item_id: activity.item.id, answer: 'xxx',
  });
  console.log('错题反馈：', wrong.correct, wrong.error_type, wrong.explanation?.slice(0, 60), '相似题：', wrong.similar?.length);
}

console.log('SMOKE OK');
