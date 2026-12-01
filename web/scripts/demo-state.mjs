/**
 * 开发/演示用：恢复到 x-v1 初始状态，并构造一些到期的第 5、6 课词，
 * 便于检查 L1/L2/L3 题型与变位。会重置当前进度！
 * 用法：node scripts/demo-state.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, initializeContent, resetProgress, defaultState, saveState, localDate, initializeXV1 } from '../server/db.mjs';
import { createContent } from '../server/content.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '..', 'data');
const dbPath = process.env.APP_DB || path.resolve(dataDir, 'app.db');
const content = createContent(dataDir);
const db = openDatabase(dbPath);
initializeContent(db, content);
const now = Date.now();
const yesterday = new Date(now - 24 * 60 * 60 * 1000);

resetProgress(db);
initializeXV1(db, content, { force: true });

function setDue(id, { stage = 1, dueSecondsAgo = 0, stageTypes = [], sentenceReady = 0 } = {}) {
  const state = defaultState(id);
  state.known = 1;
  state.srs_enabled = 1;
  state.stage = stage;
  state.sentence_ready = sentenceReady;
  state.stage_types = stageTypes;
  state.stage_correct = stageTypes.length;
  state.stage_days = [localDate(yesterday)];
  state.introduced_at = yesterday.toISOString();
  state.introduced_on = localDate(yesterday);
  state.due_at = new Date(now - dueSecondsAgo * 1000).toISOString();
  state.interval_index = 2;
  saveState(db, state);
  console.log('demo due', id, 'stage', stage, stageTypes.join(','));
}

// 阶段 2：L3 语境填词 / 中翻法
setDue('w3-28', { stage: 2, dueSecondsAgo: 900, sentenceReady: 1 }); // joli → context_fill
setDue('w3-38', { stage: 2, dueSecondsAgo: 800, sentenceReady: 1 }); // parc → translate
// 阶段 1：L2 选词填空 / 连词成句 / 默写
setDue('w5-24', { stage: 1, dueSecondsAgo: 700, stageTypes: ['dictation'] }); // jeu → cloze
setDue('w5-28', { stage: 1, dueSecondsAgo: 600, stageTypes: ['dictation', 'cloze'] }); // médiathèque → word_order
setDue('w5-1', { stage: 1, dueSecondsAgo: 500 }); // question
setDue('w5-20', { stage: 1, dueSecondsAgo: 400 }); // dortoir
setDue('w5-39', { stage: 1, dueSecondsAgo: 300 }); // magasin

const counts = db.prepare('SELECT stage, COUNT(*) n FROM user_word_state GROUP BY stage').all();
console.log('stage counts', counts);
db.close();
