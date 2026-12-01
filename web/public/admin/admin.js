/* x-v2 管理员前端：独立 /admin 页面，不进入学生导航；复用主站 DOM/弹窗/下拉基础组件。 */
import { el as h, createDropdown, confirmDialog, toast, setBusy } from '/js/ui.js';
import { renderWeightsView } from './weights.js';

const root = document.getElementById('admin-root');
const state = { session: null, stats: null, view: 'dashboard', stream: null, poll: null, lastError: null, wordScope: 'needs_review' };
const wordView = {
  lessonId: null, page: 1, pageSize: 20,
  filters: { q: '', pos: '', gender: '', review_status: '', source: '', missing: false, archived: false },
  data: null, selected: new Set(), enriching: false,
};

function allocate(weights, count = 8) {
  const keys = Object.keys(weights || {});
  const total = keys.reduce((sum, key) => sum + (Number(weights[key]) || 0), 0);
  if (total !== 100) return null;
  const exact = keys.map((key) => ({ key, value: ((Number(weights[key]) || 0) * count) / 100 }));
  const out = Object.fromEntries(exact.map(({ key, value }) => [key, Math.floor(value)]));
  let remaining = count - Object.values(out).reduce((a, b) => a + b, 0);
  const order = [...exact].sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)));
  for (let i = 0; remaining > 0; i += 1) { out[order[i % order.length].key] += 1; remaining -= 1; }
  return out;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'francais-review' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (res.status === 401) {
    state.session = null;
    showLogin('登录已过期，请重新登录。');
    throw new Error('登录已过期');
  }
  if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`);
  return data;
}

function pageHead(title, sub) {
  return h('div', { class: 'page-head' },
    h('div', { class: 'eyebrow' }, '管理'),
    h('h1', { class: 'page-title' }, title),
    sub ? h('p', { class: 'page-sub' }, sub) : null,
  );
}

function nav() {
  return h('nav', { class: 'admin-nav', 'aria-label': '管理导航' },
    h('a', { href: '#/dashboard', class: state.view === 'dashboard' ? 'active' : '' }, '看板'),
    h('a', { href: '#/import', class: state.view === 'import' ? 'active' : '' }, '导入词库'),
    h('a', { href: '#/weights', class: state.view === 'weights' ? 'active' : '' }, '活动配置'),
    h('a', { href: '#/words', class: state.view === 'words' ? 'active' : '' }, '待审核词条'),
    h('a', { href: '#/verbs', class: state.view === 'verbs' ? 'active' : '' }, '补充动词'),
    h('a', { href: '#/nouns', class: state.view === 'nouns' ? 'active' : '' }, '补充名词'),
    h('button', { class: 'btn btn-sm', type: 'button', onclick: logout }, '退出'),
  );
}

function shell(content) {
  root.replaceChildren(
    h('header', { class: 'admin-header' },
      h('div', { class: 'admin-brand' },
        h('div', { class: 'logo' }, 'Fr'),
        h('div', {}, h('h1', {}, '管理员模式'), h('p', {}, '独立于三个学习栏目 · 仅 localhost')),
      ),
      nav(),
    ),
    content,
  );
}

function errorBox(error) {
  return h('div', { class: 'card admin-card' },
    h('h2', {}, '操作失败'),
    h('p', { class: 'admin-error' }, error.message || String(error)),
    h('button', { class: 'btn', type: 'button', onclick: boot }, '返回'),
  );
}

function showLogin(message) {
  stopStream();
  const form = h('form', { class: 'admin-form', onsubmit: async (event) => {
    event.preventDefault();
    const username = form.querySelector('[name=username]').value.trim();
    const password = form.querySelector('[name=password]').value;
    try {
      await api('/api/admin/login', { method: 'POST', body: { username, password } });
      await boot();
    } catch (error) {
      status.textContent = error.message;
    }
  } },
  h('label', {}, '用户名', h('input', { name: 'username', autocomplete: 'username', required: true, value: 'admin' })),
  h('label', {}, '密码', h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
  h('button', { class: 'btn btn-primary', type: 'submit' }, '登录'),
  );
  const status = h('p', { class: 'admin-error' }, message || '');
  root.replaceChildren(h('div', { class: 'admin-login' },
    h('div', { class: 'card' },
      h('h2', {}, '管理员登录'),
      h('p', { class: 'admin-small' }, '首次使用请先设置管理员密码。管理入口不在学生学习界面显示。'),
      form, status,
    ),
  ));
}

function showSetup() {
  stopStream();
  const form = h('form', { class: 'admin-form', onsubmit: async (event) => {
    event.preventDefault();
    const username = form.querySelector('[name=username]').value.trim() || 'admin';
    const password = form.querySelector('[name=password]').value;
    const confirm = form.querySelector('[name=confirm]').value;
    if (password !== confirm) { status.textContent = '两次密码不一致。'; return; }
    try {
      await api('/api/admin/setup', { method: 'POST', body: { username, password } });
      await boot();
    } catch (error) {
      status.textContent = error.message;
    }
  } },
  h('label', {}, '用户名', h('input', { name: 'username', autocomplete: 'username', required: true, value: 'admin' })),
  h('label', {}, '设置密码（至少 8 位）', h('input', { name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 })),
  h('label', {}, '再次输入密码', h('input', { name: 'confirm', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 })),
  h('button', { class: 'btn btn-primary', type: 'submit' }, '创建管理员'),
  );
  const status = h('p', { class: 'admin-error' }, '');
  root.replaceChildren(h('div', { class: 'admin-login' },
    h('div', { class: 'card' },
      h('h2', {}, '首次设置管理员'),
      h('p', { class: 'admin-small' }, '无默认密码。密码使用 scrypt 哈希保存；该入口仅允许 localhost。'),
      form, status,
    ),
  ));
}

function stopStream() {
  if (state.stream) { state.stream.close(); state.stream = null; }
  if (state.poll) { clearInterval(state.poll); state.poll = null; }
}

function startStream() {
  if (state.stream || state.poll) return;
  stopStream();
  try {
    state.stream = new EventSource('/api/admin/stats/stream');
    state.stream.onmessage = (event) => {
      try {
        state.stats = JSON.parse(event.data);
        if (state.view === 'dashboard') renderDashboard();
      } catch { /* ignore */ }
    };
    state.stream.onerror = () => {
      state.stream?.close();
      state.stream = null;
      if (!state.poll) {
        state.poll = setInterval(async () => {
          try { state.stats = await api('/api/admin/stats'); if (state.view === 'dashboard') renderDashboard(); } catch { /* ignore */ }
        }, 5000);
      }
    };
  } catch {
    state.poll = setInterval(async () => {
      try { state.stats = await api('/api/admin/stats'); if (state.view === 'dashboard') renderDashboard(); } catch { /* ignore */ }
    }, 5000);
  }
}

async function boot() {
  stopStream();
  try {
    const session = await api('/api/admin/session');
    if (session.setup_required) { showSetup(); return; }
    if (!session.authenticated) { showLogin(); return; }
    state.session = session;
    if (location.pathname.includes('/activities/preposition-cloze')) location.hash = '#/weights';
    else if (location.pathname.includes('/admin/words')) location.hash = '#/words';
    else if (location.pathname.includes('/admin/imports')) location.hash = '#/import';
    if (!location.hash) location.hash = '#/dashboard';
    await route();
  } catch (error) {
    showLogin(error.message);
  }
}

async function logout() {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* ignore */ }
  state.session = null;
  showLogin();
}

async function route() {
  const hash = location.hash || '#/dashboard';
  state.view = hash.replace('#/', '').split('?')[0] || 'dashboard';
  if (!state.stats) {
    try { state.stats = await api('/api/admin/stats'); } catch (error) { shell(errorBox(error)); return; }
  }
  const lessonWords = state.view.match(/^lesson\/(\d+)\/words$/);
  if (lessonWords) await renderLessonWords(Number(lessonWords[1]));
  else if (state.view === 'import') renderImport();
  else if (state.view === 'weights') await renderWeights();
  else if (state.view === 'words') await renderWords();
  else if (state.view === 'verbs') await renderVerbs();
  else if (state.view === 'nouns') await renderNouns();
  else renderDashboard();
}

function metric(value, label) {
  return h('div', { class: 'admin-stat' }, h('b', {}, value), h('span', {}, label));
}

function renderDashboard() {
  const s = state.stats;
  if (!s) { shell(h('p', { class: 'muted' }, '加载中…')); return; }
  const p = s.progress;
  const lessons = s.lessons || [];
  const imports = s.imports;
  const activity = s.activity || {};
  const body = h('div', {},
    pageHead('实时学习看板', `最后更新：${new Date(s.updated_at).toLocaleString('zh-CN')}`),
    h('div', { class: 'admin-grid' },
      metric(`${p.new_words_today}/${p.daily_new_goal}`, '今日新词 / 软目标'),
      metric(p.total_learned, '累计学习'),
      metric(`${p.mastered_total}/${p.total_learned}`, '已掌握 / 已学'),
      metric(s.totals.due, '今日到期'),
      metric(`${s.activity?.today_correct_rate ?? 0}%`, '今日活动正确率'),
      metric(s.activity?.ready_count ?? 0, '活动未出题缓冲'),
      metric(s.words?.needs_review ?? 0, '待审核词条'),
      metric(s.words?.missing_conjugation ?? 0, '缺变位动词'),
      metric(s.llm?.configured ? '已配置' : '未配置', 'LLM API Key'),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '课程进度'),
      h('div', { class: 'admin-table', style: 'overflow:auto' },
        h('table', { class: 'admin-table' },
          h('thead', {}, h('tr', {}, ['课次', '词条', '已学', '待审核', '最近导入', '状态', '学习锁信息', '操作'].map((t) => h('th', {}, t)))),
          h('tbody', {}, lessons.map((lesson) => {
            const statusLabel = lesson.archived ? '已归档'
              : lesson.learning_locked ? '学习已上锁'
                : (lesson.unlocked ? '已解锁' : '未解锁（前一课学完自动解锁）');
            const lockInfo = lesson.learning_locked
              ? `上锁：${lesson.learning_lock_updated_by || lesson.learning_locked_by || '—'} · ${new Date(lesson.learning_lock_updated_at || lesson.learning_locked_at).toLocaleString('zh-CN')}${lesson.learning_lock_reason ? ` · ${lesson.learning_lock_reason}` : ''}`
              : (lesson.learning_lock_updated_at
                ? `最近解锁：${lesson.learning_lock_updated_by || '—'} · ${new Date(lesson.learning_lock_updated_at).toLocaleString('zh-CN')}`
                : '—');
            return h('tr', {},
              h('td', {}, `${lesson.id} · ${lesson.title}`),
              h('td', {}, `${lesson.total}${lesson.deleted ? `（归档 ${lesson.deleted}）` : ''}`),
              h('td', {}, lesson.introduced),
              h('td', {}, lesson.needs_review || 0),
              h('td', { class: 'admin-small' }, lesson.last_import_at ? new Date(lesson.last_import_at).toLocaleDateString('zh-CN') : '—'),
              h('td', {}, statusLabel),
              h('td', { class: 'admin-small' }, lockInfo),
              h('td', { class: 'admin-actions-cell' },
                h('button', {
                  class: 'btn btn-sm', type: 'button',
                  onclick: () => { location.hash = `#/lesson/${lesson.id}/words`; },
                }, '查看词库'),
                h('button', {
                  class: 'btn btn-sm', type: 'button',
                  onclick: () => { location.hash = `#/import?lesson=${lesson.id}`; },
                }, '导入/补充'),
                !lesson.archived ? (lesson.learning_locked
                  ? h('button', {
                    class: 'btn btn-sm', type: 'button',
                    onclick: () => unlockLessonLearning(lesson),
                  }, '解锁学习')
                  : h('button', {
                    class: 'btn btn-sm', type: 'button',
                    onclick: () => lockLessonLearning(lesson),
                  }, '上锁本课')) : null,
                lesson.archived
                  ? h('button', {
                    class: 'btn btn-sm', type: 'button',
                    onclick: () => restoreLessonWords(lesson),
                  }, '恢复本课')
                  : h('button', {
                    class: 'btn btn-sm btn-danger', type: 'button',
                    onclick: () => deleteLessonWords(lesson),
                  }, '删除本课词库'),
                h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editLesson(lesson) }, '编辑'),
              ),
            );
          })),
        ),
      ),
      h('p', { class: 'admin-small' }, '“上锁本课”是学习锁：只暂停该课新词、复习和变位排题，不删除数据、不禁止编辑；已学词仍可用于活动。归档/删除与上锁是两种状态。'),
      h('div', { class: 'admin-actions' },
        h('button', { class: 'btn', type: 'button', onclick: recompute }, '重算今日进度 / 修复阶段 0'),
        h('button', { class: 'btn', type: 'button', onclick: compareSeed }, '对比 JSON 种子'),
        h('button', { class: 'btn btn-danger', type: 'button', onclick: applySeed }, '重新播种（高风险）'),
        h('a', { class: 'btn', href: '#/import' }, '导入词库'),
        h('a', { class: 'btn', href: '#/weights' }, '配置介词比例'),
      ),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '活动缓冲与比例'),
      (() => {
        const aq = s.activity_quality || {};
        const buffer = aq.buffer || {};
        const gen = aq.generation || {};
        return h('div', {},
          h('div', { class: 'admin-inline' },
            h('span', { class: 'admin-status' }, `可出题 ${activity.ready_count ?? 0}（缓冲 ${buffer.count ?? 0} + 种子 ${buffer.seed_available ?? 0}）`),
            h('span', { class: 'admin-pill' }, `目标 ${buffer.target ?? 10} · 低水位 ${buffer.low_water ?? 5} · 上限 ${buffer.max ?? 20}`),
            h('span', { class: 'admin-pill' }, `生成状态 ${buffer.generation_status ?? '—'}`),
            activity.last_batch ? h('span', { class: 'admin-pill' }, `最近批次接受 ${activity.last_batch.accepted || 0}，拒绝 ${activity.last_batch.rejected || 0}`) : null,
          ),
          gen.warning ? h('p', { class: 'admin-warn' }, `⚠ ${gen.warning}`) : null,
          gen.recent_runs?.length ? h('p', { class: 'admin-small' },
            `最近生成 ${gen.recent_runs.length} 批 · 平均 ${gen.avg_latency_ms || 0}ms · P95 ${gen.p95_latency_ms || 0}ms · 平均提示词 ${gen.avg_prompt_tokens || 0} tokens · 目标 ≤${gen.target_latency_ms || 20000}ms`) : null,
          aq.seed_coverage && !aq.seed_coverage.ok ? h('p', { class: 'admin-warn' },
            `种子覆盖不足：${aq.seed_coverage.seed_total} 道种子题，缺少启用介词 ${aq.seed_coverage.gaps.join('、')}。首题可能依赖生成。`) : null,
          h('h3', {}, '目标比例 / 最近实际比例 / 缓冲分布'),
          h('table', { class: 'admin-table' },
            h('thead', {}, h('tr', {}, ['介词', '目标', '最近实际', '缓冲'].map((t) => h('th', {}, t)))),
            h('tbody', {}, Object.keys(activity.weights || {}).map((key) => h('tr', {},
              h('td', { lang: 'fr' }, key),
              h('td', {}, `${activity.weights?.[key] ?? 0}%`),
              h('td', {}, `${activity.recent_ratio?.percentages?.[key] ?? 0}%`),
              h('td', {}, activity.buffer_distribution?.[key] ?? 0),
            ))),
          ),
        );
      })(),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '会话结构（最近 20 次）'),
      (() => {
        const plan = s.word_plan || {};
        return h('div', {},
          h('div', { class: 'admin-inline' },
            h('span', { class: 'admin-status' }, `新词 ${plan.new_count || 0}/${plan.total || 0}（${plan.new_pct || 0}%，单次上限 4）`),
            h('span', { class: 'admin-pill' }, `旧词 ${plan.old_count || 0}（${plan.old_pct || 0}%）`),
            h('span', { class: 'admin-pill' }, `L3 ${plan.l3_count || 0}（${plan.l3_pct || 0}%，目标 ≥3/20）`),
            h('span', { class: 'admin-pill' }, `L2 ${plan.l2_count || 0} · L1 ${plan.l1_count || 0}`),
          ),
          h('p', { class: 'admin-small' }, `当前配额：新词 ≤${plan.target?.new_quota ?? 4}/次 · 旧词 ≥16/20 · L3 ≥${plan.target?.l3_quota ?? 3}/20；每日新词软目标 10。`),
          plan.actual ? h('p', { class: 'admin-small' },
            `最近 ${plan.sessions} 次实际作答：新词 ${plan.actual.new_pct}%（${plan.actual.new_count}/${plan.actual.total}） · 旧词 ${plan.actual.old_pct}% · L3 ${plan.actual.l3_pct}%（${plan.actual.l3_count} 题）。`) : null,
          s.content_gap ? h('p', { class: 'admin-small' },
            `L3 内容缺口：已掌握可练 ${s.content_gap.l3_ready} 个，缺 L3 内容 ${s.content_gap.l3_gap} 个${s.content_gap.llm_available ? '（LLM 可用，自由造句可补足）' : '（LLM 关闭，仅句库可用）'}。`) : null,
        );
      })(),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '活动复杂度与覆盖（最近 50 题）'),
      (() => {
        const aq = s.activity_quality;
        if (!aq) return h('p', { class: 'muted' }, '暂无数据。');
        const reasons = Object.entries(aq.rejections?.by_reason || {}).slice(0, 6)
          .map(([key, value]) => `${key} ${value}`).join(' · ') || '无';
        const preps = Object.keys(aq.preposition_percentages || {})
          .map((key) => `${key} ${aq.preposition_percentages[key]}%`).join(' · ') || '—';
        return h('div', {},
          h('div', { class: 'admin-inline' },
            h('span', { class: 'admin-status' }, `平均 ${aq.avg_words || 0} 词/句`),
            h('span', { class: 'admin-pill' }, `复杂结构 ${aq.complex_ratio || 0}%`),
            h('span', { class: 'admin-pill' }, `词性 ${aq.pos_family_count || 0} 种`),
            h('span', { class: 'admin-pill' }, `课次 ${(aq.lessons || []).length} 个`),
            h('span', { class: 'admin-pill' }, `近 200 次拒绝 ${aq.rejections?.total ?? 0}`),
          ),
          h('p', { class: 'admin-small' }, '质量约束：8–18 词/句；复杂结构 ≥30%；近 20 题同句型 ≤1 次；近 50 题近重复阈值 0.75；每批 ≥3 种词性、≥2 个课次、含 1 个近期词。'),
          h('p', { class: 'admin-small' }, `常见拒绝原因：${reasons}`),
          h('p', { class: 'admin-small' }, `最近 50 题目标介词比例：${preps}`),
          h('div', { class: 'admin-actions' },
            h('a', { class: 'btn btn-sm', href: '#/weights' }, '查看活动质量详情')),
        );
      })(),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '最近导入'),
      imports ? h('div', { class: 'admin-small' },
        `${imports.file_name || ''} · 课次 ${imports.lesson_numbers?.join(', ') || ''} · 行 ${imports.rows} · 新增 ${imports.inserted} · 更新 ${imports.updated} · 错误 ${imports.errors} · ${new Date(imports.created_at).toLocaleString('zh-CN')}`)
        : h('p', { class: 'admin-small' }, '还没有导入记录。'),
      h('div', { class: 'admin-actions' }, h('a', { class: 'btn', href: '#/import' }, '导入新词表')),
    ),
  );
  shell(body);
  startStream();
}

async function recompute() {
  const ok = await confirmDialog({
    title: '重算今日进度？', body: '会修复已学但阶段为 0 的词，并刷新今日进度。',
    confirmLabel: '重算', cancelLabel: '取消',
  });
  if (!ok) return;
  try {
    state.stats = await api('/api/admin/stats');
    const result = await api('/api/admin/recompute', { method: 'POST' });
    state.stats = await api('/api/admin/stats');
    renderDashboard();
    toast(`已重算；修复阶段 0：${result.repaired_stage_zero} 个`, { type: 'ok' });
  } catch (error) { toast(error.message, { type: 'err' }); }
}

async function compareSeed() {
  try {
    const result = await api('/api/admin/seed/compare', { method: 'POST' });
    toast(`SQL ${result.counts.sql_words} / JSON ${result.counts.json_words}；管理员导入 ${result.counts.admin_import}，手工 ${result.counts.manual}；${result.in_sync ? '种子哈希一致' : 'JSON 与最近种子不同'}。SQL 为权威。`, { type: 'ok', timeout: 7000 });
  } catch (error) { toast(error.message, { type: 'err' }); }
}

async function applySeed() {
  const ok = await confirmDialog({
    title: '重新播种？',
    body: '会用 words.json 更新静态词条；会先写备份，但可能覆盖第 1–6 课的管理员修改。此操作不可直接撤销。',
    confirmLabel: '重新播种', cancelLabel: '取消', danger: true,
  });
  if (!ok) return;
  try {
    const result = await api('/api/admin/seed/apply', { method: 'POST', body: { confirm: 'RESEED' } });
    toast(`已重新播种；备份：${result.backup}`, { type: 'ok', timeout: 7000 });
    state.stats = await api('/api/admin/stats');
    renderDashboard();
  } catch (error) { toast(error.message, { type: 'err' }); }
}

// 课程解锁规则收紧：手动解锁课次已移除；唯一解锁方式是前一课全部生词学完（自动解锁）。

function lockImpactRow(label, value) {
  return h('div', { class: 'admin-impact-row' }, h('span', { class: 'admin-small' }, label), h('b', {}, value));
}

async function lockLessonLearning(lesson) {
  let impact;
  try { impact = await api(`/api/admin/lessons/${lesson.id}/lock-impact`); }
  catch (error) { toast(error.message, { type: 'err' }); return; }
  const detail = impact.impact || {};
  const reason = h('input', {
    class: 'text-input', maxlength: 200,
    placeholder: '可选备注，例如：本周暂停本课，先复习旧词',
    'aria-label': '上锁原因',
  });
  const ack = h('input', { type: 'checkbox', id: `lock-ack-${lesson.id}` });
  const confirm = h('button', { class: 'btn btn-primary', type: 'button', disabled: true }, '确认上锁');
  const dialog = h('dialog', { class: 'confirm-dialog admin-delete-dialog', 'aria-labelledby': `lock-title-${lesson.id}` },
    h('div', { class: 'confirm-inner' },
      h('h3', { id: `lock-title-${lesson.id}` }, `上锁第 ${lesson.id} 课的学习入口？`),
      h('p', { class: 'admin-warn' }, '这是学习锁：暂停新词、复习和变位排题；词条、学习历史、SRS 和编辑能力都保留。今日复习会减少。'),
      h('div', { class: 'admin-impact-grid' },
        lockImpactRow('课次', `${lesson.id} · ${lesson.title}`),
        lockImpactRow('词条数', detail.words ?? impact.active ?? 0),
        lockImpactRow('今日到期数', detail.due_today ?? impact.due ?? 0),
        lockImpactRow('阶段 0/1/2', `${detail.stage_distribution?.[0] ?? impact.stage0} / ${detail.stage_distribution?.[1] ?? impact.stage1} / ${detail.stage_distribution?.[2] ?? impact.stage2}`),
        lockImpactRow('关联动词', detail.related_verbs ?? impact.verbs ?? 0),
        lockImpactRow('进行中的会话', `${detail.active_sessions?.total ?? impact.active_sessions?.total ?? 0}（单词 ${detail.active_sessions?.word_sessions ?? 0} / 变位 ${detail.active_sessions?.verb_sessions ?? 0}）`),
      ),
      h('p', { class: 'admin-small' }, '已存在的当前题可以答完，不会被强制中断；已创建的会话可以完成，但不再追加该课新题。'),
      h('label', { class: 'admin-form-label' }, '上锁原因（可选）', reason),
      h('label', { class: 'admin-inline' }, ack, h('span', {}, '我知道上锁后该课暂停进入新词、复习和变位排题，今日复习会减少')),
      h('div', { class: 'confirm-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => { dialog.close(); } }, '取消'),
        confirm,
      ),
    ),
  );
  ack.addEventListener('change', () => { confirm.disabled = !ack.checked; });
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    try {
      await api(`/api/admin/lessons/${lesson.id}/lock`, {
        method: 'POST', body: { reason: reason.value.trim() },
      });
      dialog.close();
      state.stats = await api('/api/admin/stats');
      toast(`第 ${lesson.id} 课学习入口已上锁`, { type: 'ok' });
      renderDashboard();
    } catch (error) {
      toast(error.message, { type: 'err' });
      confirm.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  ack.focus();
}

async function unlockLessonLearning(lesson) {
  // 解锁不需要二次确认（x-v8）。
  try {
    await api(`/api/admin/lessons/${lesson.id}/unlock`, { method: 'POST', body: { scope: 'learning' } });
    state.stats = await api('/api/admin/stats');
    toast(`第 ${lesson.id} 课学习入口已解锁；SRS 与阶段保留，逾期词按逾期处理`, { type: 'ok' });
    renderDashboard();
  } catch (error) { toast(error.message, { type: 'err' }); }
}

async function editLesson(lesson) {
  const title = prompt('课次标题', lesson.title);
  if (title === null) return;
  const tags = prompt('语法标签（逗号分隔）', (lesson.grammar_tags || []).join(','));
  try {
    await api(`/api/admin/lessons/${lesson.id}`, {
      method: 'PATCH',
      body: { title, grammar_tags: tags === null ? undefined : tags.split(',').map((t) => t.trim()).filter(Boolean) },
    });
    state.stats = await api('/api/admin/stats');
    renderDashboard();
  } catch (error) { toast(error.message, { type: 'err' }); }
}

function impactRow(label, value) {
  return h('div', { class: 'admin-impact-row' }, h('span', { class: 'admin-small' }, label), h('b', {}, value));
}

async function deleteLessonWords(lesson) {
  let impact;
  try {
    impact = await api(`/api/admin/lessons/${lesson.id}/words/impact`);
  } catch (error) { toast(error.message, { type: 'err' }); return; }
  const input = h('input', {
    placeholder: `输入课次号 ${lesson.id} 或课名「${lesson.title}」`,
    'aria-label': '确认课次',
  });
  const ack = h('input', { type: 'checkbox', id: `delete-ack-${lesson.id}` });
  const keepHistory = h('input', { type: 'checkbox', checked: true, id: `keep-history-${lesson.id}` });
  const confirm = h('button', { class: 'btn btn-danger', type: 'button', disabled: true }, '确认删除本课词库');
  const backup = h('button', { class: 'btn', type: 'button' }, '先导出备份');
  backup.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = `/api/admin/lessons/${lesson.id}/words/export?format=json&include_archived=1`;
    a.download = `lesson-${lesson.id}-words-backup.json`;
    a.click();
  });
  const dialog = h('dialog', { class: 'confirm-dialog admin-delete-dialog', 'aria-labelledby': `delete-title-${lesson.id}` },
    h('div', { class: 'confirm-inner' },
      h('h3', { id: `delete-title-${lesson.id}` }, `删除第 ${lesson.id} 课词库？`),
      h('p', { class: 'admin-warn' }, '这是软删除/归档：历史答题、SRS 和阶段记录会保留，可在归档后恢复。'),
      impact.is_current ? h('p', { class: 'admin-warn' }, '注意：这是当前正在学习的课。当前题可以完成，但不会生成该课新题。') : null,
      h('div', { class: 'admin-impact-grid' },
        impactRow('课次', `${impact.lesson.id} · ${impact.lesson.title}`),
        impactRow('词条数', impact.total),
        impactRow('已首次学习', impact.introduced),
        impactRow('阶段 0/1/2', `${impact.stage0} / ${impact.stage1} / ${impact.stage2}`),
        impactRow('今日到期', impact.due),
        impactRow('关联动词', impact.verbs),
        impactRow('待审核词条', impact.needs_review),
        impactRow('最近导入', impact.last_import_at ? new Date(impact.last_import_at).toLocaleString('zh-CN') : '无'),
      ),
      h('label', { class: 'admin-form-label' }, '确认课次', input),
      h('label', { class: 'admin-inline' }, ack, h('span', {}, '我知道该课将从学习队列移除')),
      h('label', { class: 'admin-inline' }, keepHistory, h('span', {}, '保留历史学习记录（默认，必须保留）')),
      h('div', { class: 'confirm-actions' },
        backup,
        h('button', { class: 'btn', type: 'button', onclick: () => { dialog.close(); } }, '取消'),
        confirm,
      ),
    ),
  );
  const refreshConfirm = () => {
    const value = input.value.trim();
    confirm.disabled = !(ack.checked && (value === String(lesson.id) || value === String(lesson.title)));
  };
  input.addEventListener('input', refreshConfirm);
  ack.addEventListener('change', refreshConfirm);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    try {
      await api(`/api/admin/lessons/${lesson.id}/words`, {
        method: 'DELETE',
        body: { confirm_lesson: input.value.trim(), keep_history: keepHistory.checked },
      });
      dialog.close();
      state.stats = await api('/api/admin/stats');
      toast(`第 ${lesson.id} 课词库已归档`, { type: 'ok' });
      renderDashboard();
    } catch (error) {
      toast(error.message, { type: 'err' });
      confirm.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
}

async function restoreLessonWords(lesson) {
  const ok = await confirmDialog({
    title: `恢复第 ${lesson.id} 课词库？`,
    body: '恢复后保留原词条 ID、学习状态和 SRS；被单独软删除的词条不会自动恢复。',
    confirmLabel: '恢复本课',
    cancelLabel: '取消',
  });
  if (!ok) return;
  try {
    await api(`/api/admin/lessons/${lesson.id}/words/restore`, { method: 'POST', body: {} });
    state.stats = await api('/api/admin/stats');
    toast(`第 ${lesson.id} 课词库已恢复`, { type: 'ok' });
    renderDashboard();
  } catch (error) { toast(error.message, { type: 'err' }); }
}

function renderImport() {
  stopStream();
  const query = new URLSearchParams((location.hash.split('?')[1] || ''));
  const targetLesson = Number(query.get('lesson')) || null;
  const output = h('div', {});
  const fileInput = h('input', { type: 'file', id: 'import-file', class: 'file-input', accept: '.csv,text/csv', 'aria-label': '选择 CSV 文件' });
  const fileLabel = h('label', { class: 'btn', for: 'import-file' }, '选择 CSV 文件');
  let preview = null;
  const previewButton = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    const file = fileInput.files?.[0];
    if (!file) { output.replaceChildren(h('p', { class: 'admin-error' }, '请选择 CSV 文件。')); return; }
    if (file.size > 5 * 1024 * 1024) { output.replaceChildren(h('p', { class: 'admin-error' }, '文件超过 5MB。')); return; }
    output.replaceChildren(h('p', { class: 'admin-small' }, '解析中…'));
    try {
      preview = await api('/api/admin/imports/preview', { method: 'POST', body: { filename: file.name, csv: await file.text() } });
      output.replaceChildren(renderPreview(preview, targetLesson));
    } catch (error) { output.replaceChildren(h('p', { class: 'admin-error' }, error.message)); }
  } }, '预览');
  const body = h('div', {},
    pageHead('导入词库（Anki CSV）', '5 列：课次,课内序号,法语,词性,中文；支持 UTF-8 BOM、RFC 4180 引号、多课次。'),
    targetLesson ? h('p', { class: 'admin-small' }, `当前入口针对第 ${targetLesson} 课；文件课次列仍需自行填写。`) : null,
    h('section', { class: 'card admin-card' },
      h('div', { class: 'admin-form' },
        fileLabel,
        fileInput,
        h('div', { class: 'admin-actions' }, previewButton),
      ),
      h('p', { class: 'admin-small' }, '预览只解析、不写业务表；提交使用单个事务，硬错误会全部回滚。重复导入按课次 + 课内序号合并，不重置学习进度；重新导入归档课次会恢复该课。导入的新课次不会解锁：前一课全部生词学完后自动解锁。'),
      h('p', { class: 'admin-small' }, 'AI 补全使用设置页的全局 LLM 配置；LLM 未配置或最终失败时，可点“跳过 AI，直接启用”，缺失字段保留为可选完善。'),
      output,
    ),
  );
  shell(body);
}

function renderPreview(preview, targetLesson = null) {
  let errorDownload = null;
  if (preview.errors > 0 && preview.error_csv) {
    const url = URL.createObjectURL(new Blob([preview.error_csv], { type: 'text/csv;charset=utf-8' }));
    errorDownload = h('a', { class: 'btn', href: url, download: 'import-errors.csv' }, '下载错误报告 CSV');
  }
  const statusHost = h('div', { class: 'admin-import-status' });
  const commitBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    if (!preview.can_commit) { toast('存在硬错误，不能提交。', { type: 'err' }); return; }
    const ok = await confirmDialog({
      title: '提交导入并自动补全？',
      body: `新增 ${preview.inserted}，更新 ${preview.updated}，警告 ${preview.warnings}。提交后词条先进入草稿，系统自动补全；补全完成且无硬错误时自动启用（设置 auto_activate_import=false 可改回手动）。`,
      confirmLabel: '提交并自动补全', cancelLabel: '取消',
    });
    if (!ok) return;
    commitBtn.disabled = true;
    try {
      const result = await api('/api/admin/imports/commit', {
        method: 'POST', body: { preview_id: preview.preview_id },
      });
      toast(`导入已提交：新增 ${result.inserted}，更新 ${result.updated}；自动补全已开始。`, { type: 'ok', timeout: 6000 });
      state.stats = null;
      trackImportBatch(result.batch_id, statusHost, preview.lesson_numbers[0] || targetLesson);
    } catch (error) {
      toast(error.message, { type: 'err' });
      commitBtn.disabled = false;
    }
  } }, '提交并按 x-v7 自动补全');
  return h('div', {},
    h('h2', {}, `预览：${preview.filename}`),
    h('div', { class: 'admin-inline' },
      h('span', { class: 'admin-pill' }, `行 ${preview.rows}`),
      h('span', { class: 'admin-pill' }, `课次 ${preview.lesson_numbers.join(', ')}`),
      h('span', { class: 'admin-pill' }, `新增 ${preview.inserted}`),
      h('span', { class: 'admin-pill' }, `更新 ${preview.updated}`),
      h('span', { class: 'admin-pill' }, `自动补全候选 ${preview.enrichment_candidates || 0} 个词条`),
      h('span', { class: preview.errors ? 'admin-error' : 'admin-small' }, `错误 ${preview.errors} · 警告 ${preview.warnings} · 可选缺失 ${preview.missing_fields_total || 0}`),
    ),
    h('p', { class: 'admin-small' }, '提交后立即自动补全，不需要点击“开始 AI 补全”。补全完成且无硬错误时自动启用；有硬错误时停在“等待启用”，处理后再点“启用本课”。阴性形式建议按设计需人工确认，不阻塞启用。'),
    preview.error_rows?.length ? h('pre', { class: 'admin-pre' }, preview.error_rows.map((e) => `第 ${e.row} 行：${e.error}`).join('\n')) : null,
    preview.warning_rows?.length ? h('pre', { class: 'admin-pre' }, preview.warning_rows.slice(0, 20).map((e) => `第 ${e.row} 行：${e.warnings.join('；')}`).join('\n')) : null,
    h('h3', {}, '前 20 行'),
    h('div', { class: 'admin-preview' },
      h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, ['课次', '序号', '法语', '词性', '中文', 'lemma', '答案', '类型', '审核', '可选缺失'].map((t) => h('th', {}, t)))),
        h('tbody', {}, preview.first20.map((row) => h('tr', {},
          h('td', {}, row.lesson), h('td', {}, row.order), h('td', { lang: 'fr' }, row.raw_french),
          h('td', {}, row.pos), h('td', {}, row.zh), h('td', { lang: 'fr' }, row.lemma),
          h('td', { lang: 'fr' }, row.answer_display), h('td', {}, row.entry_type), h('td', {}, row.review_status),
          h('td', { class: 'admin-small' }, (row.missing_fields || []).join('、') || '—'),
        ))),
      ),
    ),
    statusHost,
    h('div', { class: 'admin-actions' }, commitBtn, errorDownload),
  );
}

function importStateLabel(enrichmentState) {
  return ({
    parsed: '已解析，等待自动补全',
    enriching: '自动补全中',
    ready_for_activation: '补全完成，等待启用（有硬错误或关闭自动启用时手动处理）',
    active: '已启用',
    failed: '补全失败',
  })[state] || state || '未知';
}

function renderImportBatchStatus(data, lessonId) {
  const { batch, counts } = data;
  const enrichmentState = batch.enrichment_state;
  const progress = batch.progress || {};
  const info = h('div', { class: 'admin-inline' },
    h('span', { class: 'admin-pill' }, importStateLabel(enrichmentState)),
    h('span', { class: 'admin-pill' }, `词条 ${counts.total} · 草稿 ${counts.drafts}`),
    h('span', { class: 'admin-pill' }, `待审核 ${counts.needs_review} · 可选完善 ${counts.optional_missing}`),
    h('span', { class: 'admin-pill' }, `尝试 ${batch.enrich_attempt_count || 0}`),
  );
  const bar = h('div', { class: `admin-progress${enrichmentState === 'failed' ? ' admin-progress-error' : ''}` },
    h('div', { class: 'admin-progress-bar', style: `width:${enrichmentState === 'ready_for_activation' || enrichmentState === 'active' ? 100 : enrichmentState === 'enriching' ? 55 : enrichmentState === 'failed' ? 100 : 10}%` }),
  );
  const actions = [];
  if (enrichmentState === 'ready_for_activation' || enrichmentState === 'failed') {
    actions.push(h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      try {
        await api(`/api/admin/imports/${encodeURIComponent(batch.id)}/activate`, { method: 'POST', body: {} });
        toast('本课已启用并加入学习范围', { type: 'ok' });
        state.stats = null;
        const target = batch.lesson_numbers?.[0] || lessonId;
        location.hash = target ? `#/lesson/${target}/words` : '#/dashboard';
      } catch (error) { toast(error.message, { type: 'err' }); }
    } }, enrichmentState === 'failed' ? '跳过 AI，直接启用（可选缺失）' : '启用本课并解锁'));
  }
  if (data.can_reenrich) {
    actions.push(h('button', { class: 'btn', type: 'button', onclick: async () => {
      try {
        await api(`/api/admin/imports/${encodeURIComponent(batch.id)}/re-enrich`, { method: 'POST', body: {} });
        toast('已重新排队自动补全', { type: 'ok' });
      } catch (error) { toast(error.message, { type: 'err' }); }
    } }, '重新补全'));
  }
  if (enrichmentState === 'active') {
    actions.push(h('button', { class: 'btn', type: 'button', onclick: () => { location.hash = `#/lesson/${batch.lesson_numbers?.[0] || lessonId}/words`; } }, '进入本课词库'));
  }
  return h('section', { class: 'card admin-card' },
    h('h3', {}, '导入批次与自动补全'),
    info, bar,
    batch.last_enrich_error ? h('p', { class: 'admin-error' }, `失败原因：${batch.last_enrich_error}`) : null,
    progress.accepted !== undefined
      ? h('p', { class: 'admin-small' }, `建议 ${progress.suggestions ?? 0} 条 · 已写回 ${progress.accepted ?? 0} 条 · 仍 unknown ${progress.failed_fields ?? 0} 条 · AI 尝试 ${progress.attempts ?? 0} 次 · 二次校验 ${progress.verification ?? 0} 个字段`)
      : null,
    h('p', { class: 'admin-small' }, '补全任务由后端队列执行；刷新、关闭页面或切换页面不会取消。重复刷新不会创建第二个任务。'),
    h('div', { class: 'admin-actions' }, ...actions),
  );
}

function trackImportBatch(batchId, host, lessonId) {
  let stopped = false;
  const tick = async () => {
    if (stopped || !host?.isConnected) return;
    try {
      const data = await api(`/api/admin/imports/${encodeURIComponent(batchId)}`);
      host.replaceChildren(renderImportBatchStatus(data, lessonId));
      if (['parsed', 'enriching'].includes(data.batch.enrichment_state)) {
        setTimeout(tick, 1500);
      }
    } catch (error) {
      host.replaceChildren(h('p', { class: 'admin-error' }, error.message));
      setTimeout(tick, 3000);
    }
  };
  tick();
}

function rebalance(rows) {
  const enabled = rows.filter((row) => row.enabled);
  if (!enabled.length) return;
  const sum = enabled.reduce((n, row) => n + (Number(row.weight) || 0), 0);
  const exact = enabled.map((row) => ({
    row,
    value: sum > 0 ? ((Number(row.weight) || 0) / sum) * 100 : 100 / enabled.length,
  }));
  const next = Object.fromEntries(exact.map(({ row, value }) => [row.key, Math.floor(value)]));
  let remaining = 100 - Object.values(next).reduce((a, b) => a + b, 0);
  const order = [...exact].sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)));
  for (let i = 0; remaining > 0; i += 1) {
    next[order[i % order.length].row.key] += 1;
    remaining -= 1;
  }
  for (const row of rows) row.weight = row.enabled ? (next[row.key] || 0) : 0;
}

async function renderWeights() {
  return renderWeightsView({ h, api, shell, pageHead, stopStream, toast, createDropdown, confirmDialog, setBusy, allocate });
}

function lessonWordQuery() {
  const params = new URLSearchParams({
    page: String(wordView.page), page_size: String(wordView.pageSize),
  });
  const filters = wordView.filters;
  if (filters.q) params.set('q', filters.q);
  if (filters.pos) params.set('pos', filters.pos);
  if (filters.gender) params.set('gender', filters.gender);
  if (filters.review_status) params.set('review_status', filters.review_status);
  if (filters.source) params.set('source', filters.source);
  if (filters.missing) params.set('missing', '1');
  if (filters.archived) params.set('archived', '1');
  return params;
}

function filterDropdown(value, options, ariaLabel, onChange, className = '') {
  const dd = createDropdown({ value, options, ariaLabel, className, onChange });
  return dd.node;
}

function dropdownInForm(options, value, ariaLabel) {
  return createDropdown({ value, options, ariaLabel });
}

function wordStatusBadge(word) {
  const nodes = [];
  if (word.archived) nodes.push(h('span', { class: 'admin-pill' }, '已归档'));
  else if (word.review_status === 'needs_review') nodes.push(h('span', { class: 'admin-pill admin-pill-warn' }, '待审核'));
  else nodes.push(h('span', { class: 'admin-pill admin-pill-ok' }, '完整'));
  if (word.draft) nodes.push(h('span', { class: 'admin-pill admin-pill-warn' }, '草稿未启用'));
  if (word.optional_missing?.length) nodes.push(h('span', { class: 'admin-pill' }, `可选完善 ${word.optional_missing.length}`));
  if (word.enrichment_status === 'suggested') nodes.push(h('span', { class: 'admin-pill admin-pill-warn' }, 'AI 建议待处理'));
  return nodes;
}

function openWordDrawer(word = null) {
  const lessonId = wordView.lessonId;
  const isNew = !word;
  const data = wordView.data;
  const formError = h('div', { class: 'admin-error' });
  const input = (label, value, attrs = {}) => {
    const node = h('input', { value: value ?? '', ...attrs });
    return h('label', { class: 'admin-field' }, h('span', {}, label), node);
  };
  const lemma = input('法语词形 *', word?.lemma || '');
  const pos = input('词性', word?.pos_raw || '');
  const sense = input('中文义 *', word?.sense_zh || '');
  const order = input('课内序号（留空自动取下一个）', isNew ? '' : word?.in_lesson_order, { type: 'number', min: '1' });
  const feminine = input('阴性形式', word?.feminine_form || '');
  const plural = input('复数形式', word?.plural_form || '');
  const tags = input('语法标签（逗号分隔）', (word?.grammar_tags || []).join(', '));
  const context = h('textarea', { rows: 3, placeholder: '中文语境（可选完善）' });
  context.value = word?.context_zh || word?.context_text || '';
  const exampleFr = input('法语例句（可选，需通过词表校验）', word?.example_sentence_fr || '');
  const exampleZh = input('例句中文（可选）', word?.example_sentence_zh || '');
  const hState = dropdownInForm([
    { value: 'not_applicable', label: '不适用（非 h 开头）' },
    { value: 'unknown', label: '未知（只出 un/une）' },
    { value: 'true', label: 'h aspiré（le/un）' },
    { value: 'false', label: "哑音 h（l'）" },
  ], word?.h_aspire_state || (/^[hH]/.test(word?.lemma || '') ? 'unknown' : 'not_applicable'), 'h aspiré 状态');
  const elision = h('input', { type: 'checkbox', checked: Boolean(word?.elision) });
  const invariable = h('input', { type: 'checkbox', checked: Boolean(word?.invariable) });
  const proper = h('input', { type: 'checkbox', checked: word?.entry_type === 'proper_noun' });
  const gender = dropdownInForm([
    { value: '', label: '（未填）' }, { value: 'm', label: '阳性 m' }, { value: 'f', label: '阴性 f' },
    { value: 'epicene', label: '阴阳同形 epicene' }, { value: 'both', label: '阴阳同形 both' },
    { value: 'none', label: '不适用 none' }, { value: 'unknown', label: '未知 unknown' },
  ], word?.gender || '', '性别');
  const entryType = dropdownInForm([
    { value: 'word', label: 'word' }, { value: 'phrase', label: 'phrase' },
    { value: 'sentence', label: 'sentence' }, { value: 'proper_noun', label: 'proper noun' },
  ], word?.entry_type || 'word', '词条类型');
  const articleMode = dropdownInForm([
    { value: '', label: '（自动）' }, { value: 'def', label: '定冠词' }, { value: 'indef', label: '不定冠词' },
    { value: 'pair', label: '阴阳两式' }, { value: 'epicene', label: '阴阳同形' },
    { value: 'les', label: '复数 les' }, { value: 'none', label: '无冠词' },
  ], word?.article_mode || '', '冠词模式');
  const review = dropdownInForm([
    { value: 'active', label: '已启用 active' }, { value: 'ready', label: '完整 ready' },
    { value: 'needs_review', label: '硬错误待审核 needs_review' },
  ], word?.review_status || 'active', '审核状态');
  const conjugation = dropdownInForm([
    { value: '', label: '（不修改）' }, { value: 'complete', label: '变位完整' }, { value: 'missing', label: '缺变位' },
  ], '', '变位状态');

  const owner = dropdownInForm([
    { value: '', label: '（无）' }, { value: '1:sg', label: '我' }, { value: '2:sg', label: '你' },
    { value: '3:sg', label: '他/她' }, { value: '1:pl', label: '我们' }, { value: '2:pl', label: '您/你们' },
    { value: '3:pl', label: '他们/她们' },
  ], word?.possessive?.possessive_person && word?.possessive?.possessor_number
    ? `${word.possessive.possessive_person}:${word.possessive.possessor_number}` : '', '主有拥有者');
  const possessedGender = dropdownInForm([
    { value: 'm', label: '阳性' }, { value: 'f', label: '阴性' }, { value: 'none', label: '不适用' },
  ], word?.possessive?.possessed_gender || 'none', '被拥有名词性别');
  const possessedNumber = dropdownInForm([
    { value: 'sg', label: '单数' }, { value: 'pl', label: '复数' },
  ], word?.possessive?.possessed_number || 'sg', '被拥有名词数');
  const vowel = h('input', { type: 'checkbox', checked: Boolean(word?.possessive?.starts_with_vowel_or_mute_h) });
  const promptNoun = input('题干具体名词（可选）', word?.possessive?.prompt_noun || '');
  const previewBox = h('div', { class: 'admin-context-preview' });
  const collect = () => {
    const [person, ownerNumber] = owner.getValue().split(':');
    const body = {
      lemma: lemma.querySelector('input').value.trim(),
      pos_raw: pos.querySelector('input').value.trim(),
      sense_zh: sense.querySelector('input').value.trim(),
      in_lesson_order: Number(order.querySelector('input').value) || undefined,
      gender: gender.getValue() || null,
      feminine_form: feminine.querySelector('input').value.trim() || null,
      plural_form: plural.querySelector('input').value.trim() || null,
      entry_type: entryType.getValue(),
      proper_noun: proper.checked,
      h_aspire_state: hState.getValue(),
      elision: elision.checked,
      invariable: invariable.checked,
      article_mode: articleMode.getValue() || null,
      context_zh: context.value.trim() || null,
      example_sentence_fr: exampleFr.querySelector('input').value.trim() || null,
      example_sentence_zh: exampleZh.querySelector('input').value.trim() || null,
      grammar_tags: tags.querySelector('input').value.split(',').map((tag) => tag.trim()).filter(Boolean),
      review_status: review.getValue(),
      conjugation_status: conjugation.getValue() || undefined,
    };
    if (body.pos_raw.startsWith('adj.poss.')) {
      Object.assign(body, {
        possessive_person: person || null,
        possessor_number: ownerNumber || null,
        possessed_gender: possessedGender.getValue(),
        possessed_number: possessedNumber.getValue(),
        starts_with_vowel_or_mute_h: vowel.checked,
        prompt_noun: promptNoun.querySelector('input').value.trim() || null,
      });
    }
    return body;
  };
  const preview = h('button', { class: 'btn btn-sm', type: 'button' }, '预览主有语境');
  preview.addEventListener('click', async () => {
    if (!word || !word.possessive) { toast('保存词条后可在主有形容词语境页预览', { type: 'info' }); return; }
    try {
      const result = await api(`/api/admin/words/${encodeURIComponent(word.id)}/possessive-preview`, {
        method: 'POST', body: collect(),
      });
      previewBox.replaceChildren(
        h('div', {}, h('b', {}, '题干：'), result.prompt_context_zh),
        h('div', {}, h('b', {}, '答案：'), result.expected_form || '—'),
        h('div', { class: 'admin-small' }, result.context_provided ? '语境完整' : `缺少：${(result.missing || []).join('、')}`),
      );
    } catch (error) { toast(error.message, { type: 'err' }); }
  });

  const save = h('button', { class: 'btn btn-primary', type: 'button' }, isNew ? '新增词条' : '保存');
  save.addEventListener('click', async () => {
    const body = collect();
    const missing = [];
    if (!body.lemma) missing.push('法语词形');
    if (!body.sense_zh) missing.push('中文义');
    if (missing.length) { formError.textContent = `必填：${missing.join('、')}`; return; }
    if (!isNew && word) {
      const summary = [];
      for (const [key, label] of [['lemma', '词形'], ['pos_raw', '词性'], ['sense_zh', '中文义'], ['gender', '性别'],
        ['feminine_form', '阴性形式'], ['plural_form', '复数形式'], ['context_zh', '语境'], ['example_sentence_fr', '法语例句'], ['review_status', '审核状态']]) {
        if (String(word[key] ?? '') !== String(body[key] ?? '')) summary.push(`${label}：${word[key] ?? '—'} → ${body[key] ?? '—'}`);
      }
      const ok = await confirmDialog({
        title: '确认保存词条？',
        body: summary.length ? summary.join('\n') : '字段没有变化，仍要保存吗？',
        confirmLabel: '保存', cancelLabel: '取消',
      });
      if (!ok) return;
    }
    try {
      setBusy(save, true, '保存中…');
      if (isNew) {
        await api(`/api/admin/lessons/${lessonId}/words`, { method: 'POST', body });
      } else {
        await api(`/api/admin/words/${encodeURIComponent(word.id)}`, { method: 'PATCH', body });
      }
      dialog.close();
      toast(isNew ? '词条已新增' : '词条已保存', { type: 'ok' });
      state.stats = null;
      await renderLessonWords(lessonId);
    } catch (error) {
      formError.textContent = error.message;
      setBusy(save, false);
    }
  });

  const form = h('div', { class: 'admin-drawer-form' },
    h('div', { class: 'admin-form-grid' }, lemma, pos, sense, order),
    h('div', { class: 'admin-form-grid' },
      h('label', { class: 'admin-field' }, h('span', {}, '性别'), gender.node),
      feminine,
      plural,
      h('label', { class: 'admin-field' }, h('span', {}, '词条类型'), entryType.node),
    ),
    h('div', { class: 'admin-form-grid' },
      h('label', { class: 'admin-field' }, h('span', {}, '冠词模式'), articleMode.node),
      h('label', { class: 'admin-field' }, h('span', {}, '审核状态'), review.node),
      h('label', { class: 'admin-field' }, h('span', {}, '变位状态'), conjugation.node),
      tags,
    ),
    h('div', { class: 'admin-inline' },
      h('label', { class: 'admin-field' }, h('span', {}, 'h aspiré 状态'), hState.node),
      h('label', { class: 'admin-inline' }, elision, h('span', {}, '省音')),
      h('label', { class: 'admin-inline' }, invariable, h('span', {}, '不变词形')),
      h('label', { class: 'admin-inline' }, proper, h('span', {}, '专有名词')),
    ),
    h('div', { class: 'admin-form-grid' }, exampleFr, exampleZh),
    h('label', { class: 'admin-field' }, h('span', {}, '中文语境（可选完善）'), context),
    h('details', { class: 'admin-possessive-details' },
      h('summary', {}, '主有形容词语境（仅 adj.poss. 需要）'),
      h('div', { class: 'admin-form-grid' },
        h('label', { class: 'admin-field' }, h('span', {}, '拥有者'), owner.node),
        h('label', { class: 'admin-field' }, h('span', {}, '名词性别'), possessedGender.node),
        h('label', { class: 'admin-field' }, h('span', {}, '名词数'), possessedNumber.node),
        h('label', { class: 'admin-inline' }, vowel, h('span', {}, '元音/哑音 h 开头')),
      ),
      h('div', { class: 'admin-inline' }, promptNoun, preview),
      previewBox,
    ),
    formError,
  );
  const dialog = h('dialog', { class: 'admin-word-drawer', 'aria-label': isNew ? '新增词条' : '编辑词条' },
    h('div', { class: 'admin-drawer-head' },
      h('h2', {}, isNew ? '新增词条' : `编辑 ${word.lemma}`),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => dialog.close() }, '关闭'),
    ),
    form,
    h('div', { class: 'admin-drawer-actions' },
      h('span', { class: 'admin-small' }, '保存使用事务；学习进度、SRS 和答题记录不会重置。'),
      h('span', { class: 'spacer' }),
      save,
    ),
  );
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  lemma.querySelector('input').focus();
}

async function deleteWordRow(word) {
  const ok = await confirmDialog({
    title: `归档词条 ${word.lemma}？`,
    body: '软删除：学习历史、SRS 和阶段记录保留；可在“只看归档”中恢复。',
    confirmLabel: '归档', cancelLabel: '取消', danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/admin/words/${encodeURIComponent(word.id)}`, { method: 'DELETE' });
    toast('词条已归档', { type: 'ok' });
    state.stats = null;
    await renderLessonWords(wordView.lessonId);
  } catch (error) { toast(error.message, { type: 'err' }); }
}

async function restoreWordRow(word) {
  try {
    await api(`/api/admin/words/${encodeURIComponent(word.id)}/restore`, { method: 'POST', body: {} });
    toast('词条已恢复', { type: 'ok' });
    state.stats = null;
    await renderLessonWords(wordView.lessonId);
  } catch (error) { toast(error.message, { type: 'err' }); }
}

async function batchWordAction(action) {
  const ids = [...wordView.selected];
  if (!ids.length) { toast('请先选择词条', { type: 'info' }); return; }
  const ok = await confirmDialog({
    title: action === 'archive' ? `归档 ${ids.length} 个词条？` : `恢复 ${ids.length} 个词条？`,
    body: '批量操作会写入审计日志；学习历史不会被删除。',
    confirmLabel: '继续', cancelLabel: '取消', danger: action === 'archive',
  });
  if (!ok) return;
  try {
    const result = await api('/api/admin/words/batch', { method: 'POST', body: { action, ids } });
    toast(`已处理 ${result.changed} 个，跳过 ${result.skipped.length} 个`, { type: 'ok' });
    wordView.selected.clear();
    state.stats = null;
    await renderLessonWords(wordView.lessonId);
  } catch (error) { toast(error.message, { type: 'err' }); }
}

function renderEnrichmentPanel(host, result) {
  if (!result) { host.replaceChildren(); return; }
  if (result.available === false) {
    host.replaceChildren(h('section', { class: 'card admin-card admin-enrich-panel' },
      h('h3', {}, 'AI 补全不可用'),
      h('p', { class: 'admin-warn' }, result.error === 'llm_not_configured'
        ? 'LLM 未配置：可跳过 AI 直接启用；可选字段保留 unknown，题型自动降级。可在设置页配置全局 LLM。'
        : `补全失败：${result.error || '未知错误'}`),
      h('p', { class: 'admin-small' }, `涉及词条 ${result.candidates || 0} 个，使用全局 LLM 配置，不使用独立 Key。`),
    ));
    return;
  }
  const suggestions = result.suggestions || [];
  if (!suggestions.length) {
    host.replaceChildren(h('section', { class: 'card admin-card admin-enrich-panel' },
      h('h3', {}, '没有需要补全的字段'),
      h('p', { class: 'admin-small' }, '当前词条字段完整，或缺失字段无法由 AI 给出建议。'),
    ));
    return;
  }
  const rows = [];
  const controls = [];
  for (const suggestion of suggestions) {
    const action = dropdownInForm([
      { value: '', label: '不处理' }, { value: 'accept', label: '接受' }, { value: 'reject', label: '拒绝' },
    ], suggestion.status === 'suggested' ? 'accept' : '', '处理建议');
    const valueInput = h('input', { value: suggestion.suggested_value === null || suggestion.suggested_value === undefined ? '' : String(suggestion.suggested_value) });
    controls.push({ suggestion, action, valueInput });
    rows.push(h('tr', {},
      h('td', {}, `${suggestion.lesson_id}-${suggestion.lemma}`),
      h('td', {}, suggestion.field_label || suggestion.field),
      h('td', { class: 'admin-small' }, String(suggestion.original ?? '—')),
      h('td', {}, valueInput),
      h('td', {}, `${Math.round((suggestion.confidence || 0) * 100)}%`),
      h('td', { class: 'admin-small' }, suggestion.reason || ''),
      h('td', { class: 'admin-small' }, suggestion.status === 'unknown' ? '无法确定' : '建议'),
      h('td', {}, action.node),
    ));
  }
  const auto = h('button', { class: 'btn', type: 'button' }, '接受全部高置信度');
  auto.addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/words/enrich/commit', {
        method: 'POST', body: { batch_id: result.batch_id, auto: true, threshold: 0.85 },
      });
      toast(`已接受 ${r.accepted_count} 条，拒绝 ${r.rejected_count} 条`, { type: 'ok' });
      host.replaceChildren();
      await renderLessonWords(wordView.lessonId);
    } catch (error) { toast(error.message, { type: 'err' }); }
  });
  const submit = h('button', { class: 'btn btn-primary', type: 'button' }, '提交所选建议');
  submit.addEventListener('click', async () => {
    const decisions = {};
    const parseValue = (field, raw) => {
      if (['h_aspire', 'elision', 'starts_with_vowel_or_mute_h'].includes(field)) {
        if (raw === 'true') return true;
        if (raw === 'false') return false;
      }
      return raw;
    };
    for (const item of controls) {
      const action = item.action.getValue();
      if (!action) continue;
      const raw = item.valueInput.value.trim();
      if (action === 'accept' && raw !== '' && raw !== String(item.suggestion.suggested_value ?? '')) {
        decisions[item.suggestion.id] = { action: 'accept', value: parseValue(item.suggestion.field, raw) };
      } else {
        decisions[item.suggestion.id] = action;
      }
    }
    try {
      const r = await api('/api/admin/words/enrich/commit', {
        method: 'POST', body: { batch_id: result.batch_id, decisions },
      });
      toast(`已接受 ${r.accepted_count} 条，拒绝 ${r.rejected_count} 条，失败 ${r.error_count} 条`, { type: r.error_count ? 'err' : 'ok' });
      host.replaceChildren();
      await renderLessonWords(wordView.lessonId);
    } catch (error) { toast(error.message, { type: 'err' }); }
  });
  host.replaceChildren(h('section', { class: 'card admin-card admin-enrich-panel' },
    h('div', { class: 'row-between' },
      h('div', {},
        h('h3', {}, `AI 补全建议（${suggestions.length} 条）`),
        h('p', { class: 'admin-small' }, `共用全局 LLM 配置 · 模型 ${result.model || '—'} · 尝试 ${result.attempts || 0} 次；h aspiré 不允许自动接受。`),
      ),
      h('div', { class: 'admin-actions' }, auto, submit),
    ),
    h('div', { class: 'admin-preview', style: 'max-height:420px' },
      h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, ['词条', '字段', '原值', '建议值（可修改）', '置信度', '理由', '状态', '处理'].map((t) => h('th', {}, t)))),
        h('tbody', {}, rows),
      ),
    ),
  ));
}

async function runEnrichment() {
  if (wordView.enriching) return;
  wordView.enriching = true;
  const host = document.getElementById('enrich-host');
  if (host) host.replaceChildren(h('p', { class: 'admin-small' }, '正在请求 AI 补全（首次请求 + 最多 3 次自动重试）…'));
  try {
    const result = await api('/api/admin/words/enrich/preview', {
      method: 'POST', body: { lesson_id: wordView.lessonId },
    });
    renderEnrichmentPanel(host, result);
  } catch (error) {
    if (host) host.replaceChildren(h('p', { class: 'admin-error' }, error.message));
  } finally {
    wordView.enriching = false;
  }
}

async function renderLessonWords(lessonId) {
  stopStream();
  if (wordView.lessonId !== lessonId) {
    wordView.lessonId = lessonId;
    wordView.page = 1;
    wordView.filters = { q: '', pos: '', gender: '', review_status: '', source: '', missing: false, archived: false };
    wordView.selected.clear();
    wordView.data = null;
  }
  let data;
  try {
    data = await api(`/api/admin/lessons/${lessonId}/words?${lessonWordQuery().toString()}`);
  } catch (error) {
    shell(errorBox(error));
    return;
  }
  wordView.data = data;
  const lesson = data.lesson;
  const search = h('input', { value: wordView.filters.q, placeholder: '法语 / 中文 / 课内序号', 'aria-label': '搜索词条' });
  const applyFilters = () => {
    wordView.filters.q = search.value.trim();
    wordView.page = 1;
    renderLessonWords(lessonId);
  };
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      applyFilters();
    }
  });
  const filterNode = (value, options, label, key) => filterDropdown(value, options, label, (next) => {
    wordView.filters[key] = next;
    wordView.page = 1;
    renderLessonWords(lessonId);
  });
  const missing = h('input', { type: 'checkbox', checked: wordView.filters.missing });
  missing.addEventListener('change', () => {
    wordView.filters.missing = missing.checked;
    wordView.page = 1;
    renderLessonWords(lessonId);
  });
  const archived = h('input', { type: 'checkbox', checked: wordView.filters.archived });
  archived.addEventListener('change', () => {
    wordView.filters.archived = archived.checked;
    wordView.page = 1;
    renderLessonWords(lessonId);
  });
  const clear = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    wordView.filters = { q: '', pos: '', gender: '', review_status: '', source: '', missing: false, archived: false };
    wordView.page = 1;
    renderLessonWords(lessonId);
  } }, '清空筛选');
  const addButton = h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => openWordDrawer(null) }, '新增词条');
  const exportCsv = h('a', { class: 'btn btn-sm', href: `/api/admin/lessons/${lessonId}/words/export?format=csv`, download: `lesson-${lessonId}-words.csv` }, '导出 CSV');
  const exportJson = h('a', { class: 'btn btn-sm', href: `/api/admin/lessons/${lessonId}/words/export?format=json`, download: `lesson-${lessonId}-words.json` }, '导出 JSON');
  const enrich = h('button', { class: 'btn btn-sm', type: 'button', onclick: runEnrichment }, 'AI 补全缺失字段');
  const restoreLesson = lesson.archived
    ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => restoreLessonWords(lesson) }, '恢复本课词库')
    : null;

  const selectedCount = wordView.selected.size;
  const batchArchive = h('button', { class: 'btn btn-sm btn-danger', type: 'button', disabled: !selectedCount, onclick: () => batchWordAction('archive') }, `归档所选（${selectedCount}）`);
  const batchRestore = h('button', { class: 'btn btn-sm', type: 'button', disabled: !selectedCount, onclick: () => batchWordAction('restore') }, `恢复所选（${selectedCount}）`);

  const allChecked = data.words.length > 0 && data.words.every((word) => wordView.selected.has(word.id));
  const selectAll = h('input', { type: 'checkbox', checked: allChecked, 'aria-label': '全选本页' });
  selectAll.addEventListener('change', () => {
    for (const word of data.words) {
      if (selectAll.checked) wordView.selected.add(word.id);
      else wordView.selected.delete(word.id);
    }
    renderLessonWords(lessonId);
  });

  const rows = data.words.map((word) => {
    const check = h('input', { type: 'checkbox', checked: wordView.selected.has(word.id), 'aria-label': `选择 ${word.lemma}` });
    check.addEventListener('change', () => {
      if (check.checked) wordView.selected.add(word.id);
      else wordView.selected.delete(word.id);
      renderLessonWords(lessonId);
    });
    return h('tr', { class: word.archived ? 'admin-word-row archived' : 'admin-word-row' },
      h('td', {}, check),
      h('td', {}, word.in_lesson_order),
      h('td', { lang: 'fr' }, word.lemma),
      h('td', {}, word.pos_raw),
      h('td', {}, word.sense_zh),
      h('td', {}, word.gender || '—'),
      h('td', {}, word.feminine_form || '—'),
      h('td', {}, word.plural_form || '—'),
      h('td', {}, ({ true: 'h aspiré', false: '哑音 h', unknown: '未知', not_applicable: '—' })[word.h_aspire_state] || (word.h_aspire ? 'h aspiré' : '—')),
      h('td', {}, word.elision ? '是' : '否'),
      h('td', {}, word.entry_type),
      h('td', { class: 'admin-small' }, word.context_text || word.possessive?.prompt_context_zh || word.note || '—'),
      h('td', {}, wordStatusBadge(word)),
      h('td', {}, word.source),
      h('td', { class: 'admin-small' }, word.updated_at ? new Date(word.updated_at).toLocaleString('zh-CN') : '—'),
      h('td', { class: 'admin-actions-cell' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openWordDrawer(word) }, '编辑'),
        word.archived
          ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => restoreWordRow(word) }, '恢复')
          : h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: () => deleteWordRow(word) }, '归档'),
      ),
    );
  });

  const pager = h('div', { class: 'admin-inline' },
    h('button', { class: 'btn btn-sm', type: 'button', disabled: data.page <= 1, onclick: () => { wordView.page -= 1; renderLessonWords(lessonId); } }, '上一页'),
    h('span', { class: 'admin-small' }, `第 ${data.page} / ${data.pages} 页 · 共 ${data.total} 条`),
    h('button', { class: 'btn btn-sm', type: 'button', disabled: data.page >= data.pages, onclick: () => { wordView.page += 1; renderLessonWords(lessonId); } }, '下一页'),
  );

  shell(h('div', {},
    pageHead(`${lesson.id} · ${lesson.title}`, `${lesson.theme || ''}${lesson.archived ? ' · 已归档' : ''} · 当前词条 ${data.counts.active}，已归档 ${data.counts.deleted}，待审核 ${data.counts.needs_review}`),
    h('div', { class: 'admin-inline', style: 'margin-bottom:10px' },
      h('a', { class: 'btn btn-sm', href: '#/dashboard' }, '返回看板'),
      h('span', { class: 'admin-pill' }, `已学 ${data.counts.introduced} · 阶段 ${data.counts.stage0}/${data.counts.stage1}/${data.counts.stage2}`),
      h('span', { class: 'admin-pill' }, `今日到期 ${data.counts.due} · 关联动词 ${data.counts.verbs}`),
      h('span', { class: 'admin-pill' }, `最近导入 ${data.counts.last_import_at ? new Date(data.counts.last_import_at).toLocaleString('zh-CN') : '无'}`),
      restoreLesson,
    ),
    h('section', { class: 'card admin-card' },
      h('div', { class: 'admin-toolbar' },
        h('div', { class: 'admin-inline' }, search,
          h('button', { class: 'btn btn-sm', type: 'button', onclick: applyFilters }, '搜索')),
        filterNode(wordView.filters.pos, [
          { value: '', label: '全部词性' }, { value: 'noun', label: '名词' }, { value: 'verb', label: '动词' },
          { value: 'adj', label: '形容词' }, { value: 'adv', label: '副词' }, { value: 'prep', label: '介词' },
          { value: 'pron', label: '代词' }, { value: 'conj', label: '连词' }, { value: 'interj', label: '感叹词' },
        ], '词性筛选', 'pos'),
        filterNode(wordView.filters.gender, [
          { value: '', label: '全部性别' }, { value: 'm', label: '阳性' }, { value: 'f', label: '阴性' }, { value: 'none', label: '未填' },
        ], '性别筛选', 'gender'),
        filterNode(wordView.filters.review_status, [
          { value: '', label: '全部审核状态' }, { value: 'ready', label: '完整' }, { value: 'needs_review', label: '待审核' },
          { value: 'missing_context', label: '缺语境' }, { value: 'missing_conjugation', label: '缺变位' },
          { value: 'missing_fields', label: '只看缺失字段' },
        ], '审核状态筛选', 'review_status'),
        filterNode(wordView.filters.source, [
          { value: '', label: '全部来源' }, { value: 'seed', label: '种子' }, { value: 'admin', label: '管理员' }, { value: 'ai', label: 'AI 接受' },
        ], '来源筛选', 'source'),
        h('label', { class: 'admin-inline' }, missing, h('span', {}, '只看缺失字段')),
        h('label', { class: 'admin-inline' }, archived, h('span', {}, '只看归档')),
        clear,
      ),
      h('div', { class: 'admin-inline', style: 'margin:10px 0' },
        addButton, exportCsv, exportJson, enrich,
        h('span', { class: 'spacer' }), batchArchive, batchRestore,
      ),
      h('div', { id: 'enrich-host' }),
      data.words.length ? h('div', { class: 'admin-preview', style: 'max-height:none' },
        h('table', { class: 'admin-table admin-word-table' },
          h('thead', {}, h('tr', {},
            h('th', {}, selectAll), h('th', {}, '#'), h('th', {}, '法语'), h('th', {}, '词性'), h('th', {}, '中文'),
            h('th', {}, '性别'), h('th', {}, '阴性'), h('th', {}, '复数'), h('th', {}, 'h aspiré'), h('th', {}, '省音'),
            h('th', {}, '类型'), h('th', {}, '语境'), h('th', {}, '审核'), h('th', {}, '来源'), h('th', {}, '更新时间'), h('th', {}, '操作'),
          )),
          h('tbody', {}, rows),
        ),
      ) : h('p', { class: 'admin-small' }, '没有符合条件的词条。'),
      pager,
    ),
  ));
}

async function renderVerbs() {
  stopStream();
  let data;
  try { data = await api('/api/admin/verbs'); } catch (error) { shell(errorBox(error)); return; }
  const lemma = h('input', { placeholder: '动词原形，如 prendre', 'aria-label': '补充动词原形' });
  const sense = h('input', { placeholder: '中文义，如 拿；乘坐', 'aria-label': '中文义' });
  const group = createDropdown({
    value: '3', ariaLabel: '动词组',
    options: [{ value: '1', label: '第一组 -er' }, { value: '2', label: '第二组 -ir' }, { value: '3', label: '第三组不规则' }],
  });
  const reflexive = h('input', { type: 'checkbox' });
  const resultHost = h('div', {});
  const add = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    if (!lemma.value.trim()) { toast('请填写动词原形', { type: 'err' }); return; }
    try {
      setBusy(add, true, '创建并补全变位…');
      const result = await api('/api/admin/verbs', {
        method: 'POST',
        body: {
          lemma: lemma.value.trim(), sense_zh: sense.value.trim() || '补充动词',
          verb_group: Number(group.getValue()), reflexive: reflexive.checked, auto_conjugate: true,
        },
      });
      resultHost.replaceChildren(h('p', { class: result.conjugated?.ok ? 'admin-small' : 'admin-error' },
        result.conjugated?.ok ? '已创建补充动词并写入 AI 变位。' : `已创建，但变位生成失败：${result.conjugated?.error || '未知错误'}；可稍后重试。`));
      state.stats = null;
      await renderVerbs();
    } catch (error) { toast(error.message, { type: 'err' }); setBusy(add, false); }
  } }, '新增补充动词并 AI 补全');
  const openForms = async (verb) => {
    let detail;
    try { detail = await api(`/api/admin/verbs/${encodeURIComponent(verb.id)}/forms`); } catch (error) { toast(error.message, { type: 'err' }); return; }
    const labels = ['je', 'tu', 'il/elle', 'nous', 'vous', 'ils/elles'];
    const inputs = labels.map((label, index) => {
      const input = h('input', { value: detail.forms[index]?.form || '', 'aria-label': label });
      return h('label', { class: 'admin-field' }, h('span', {}, label), input);
    });
    const dialog = h('dialog', { class: 'admin-word-drawer' },
      h('div', { class: 'admin-drawer-head' }, h('h2', {}, `变位：${verb.lemma}`),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => dialog.close() }, '关闭')),
      h('div', { class: 'admin-drawer-form' },
        h('p', { class: 'admin-small' }, `状态：${detail.verb.conjugation_status}${detail.verb.conjugation_error ? ` · ${detail.verb.conjugation_error}` : ''} · 来源：${detail.verb.source}`),
        h('div', { class: 'admin-form-grid' }, ...inputs),
        h('p', { class: 'admin-small' }, '自反动词需带 me/te/se/nous/vous 等代词；只写变位形式，不写主语。'),
      ),
      h('div', { class: 'admin-drawer-actions' }, h('span', { class: 'spacer' }),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          try {
            await api(`/api/admin/verbs/${encodeURIComponent(verb.id)}/forms`, {
              method: 'PATCH', body: { forms: inputs.map((label) => label.querySelector('input').value.trim()) },
            });
            toast('变位已保存', { type: 'ok' }); dialog.close(); await renderVerbs();
          } catch (error) { toast(error.message, { type: 'err' }); }
        } }, '保存变位')),
    );
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog); dialog.showModal();
  };
  const rows = (data.verbs || []).filter((verb) => verb.supplementary);
  const missing = (data.verbs || []).filter((verb) => verb.forms_count < 6);
  shell(h('div', {},
    pageHead('补充动词', '补充动词可进入复习与变位库；AI 生成现在时变位，失败时仍可复习但不能变位。'),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '新增补充动词'),
      h('div', { class: 'admin-form-grid' }, lemma, sense),
      h('div', { class: 'admin-inline' }, h('label', { class: 'admin-field' }, h('span', {}, '动词组'), group.node),
        h('label', { class: 'admin-inline' }, reflexive, h('span', {}, '自反动词'))),
      h('div', { class: 'admin-actions' }, add), resultHost,
      h('p', { class: 'admin-small' }, '新增后自动标记为已学习并加入复习；使用全局 LLM Key。'),
    ),
    h('section', { class: 'card admin-card' },
      h('h2', {}, `补充动词（${rows.length}）`),
      rows.length ? h('div', { class: 'admin-preview' }, h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, ['动词', '组', '变位状态', '形式数', '操作'].map((text) => h('th', {}, text)))),
        h('tbody', {}, rows.map((verb) => h('tr', {},
          h('td', { lang: 'fr' }, verb.lemma), h('td', {}, verb.verb_group || '—'),
          h('td', {}, `${verb.conjugation_status}${verb.conjugation_error ? ` · ${verb.conjugation_error}` : ''}`),
          h('td', {}, verb.forms_count),
          h('td', { class: 'admin-actions-cell' },
            h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openForms(verb) }, '查看/编辑'),
            h('button', { class: 'btn btn-sm', type: 'button', onclick: async (event) => {
              try {
                setBusy(event.target, true, 'AI 生成中…');
                const result = await api(`/api/admin/verbs/${encodeURIComponent(verb.id)}/conjugate`, { method: 'POST', body: {} });
                toast(result.ok ? 'AI 变位已写入' : `失败：${result.error}`, { type: result.ok ? 'ok' : 'err' });
                await renderVerbs();
              } catch (error) { toast(error.message, { type: 'err' }); }
            } }, 'AI 重新生成'),
            h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => {
              const ok = await confirmDialog({
                title: `删除补充动词 ${verb.lemma}？`,
                body: '将删除该动词的现在时变位，并把它对应的词条移出学习/复习范围；历史答题记录保留。',
                confirmLabel: '删除', cancelLabel: '取消', danger: true,
              });
              if (!ok) return;
              try {
                await api(`/api/admin/verbs/${encodeURIComponent(verb.id)}`, { method: 'DELETE' });
                toast('补充动词已删除', { type: 'ok' });
                state.stats = null;
                await renderVerbs();
              } catch (error) { toast(error.message, { type: 'err' }); }
            } }, '删除'),
          ),
        ))),
      )) : h('p', { class: 'admin-small' }, '还没有补充动词。'),
    ),
    h('section', { class: 'card admin-card' },
      h('div', { class: 'row-between' },
        h('h2', {}, `缺少变位的动词（${missing.length}）`),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async (event) => {
          try {
            setBusy(event.target, true, '补全中…');
            const result = await api('/api/admin/verbs/complete-missing', { method: 'POST', body: {} });
            toast(`补全完成：成功 ${result.completed?.length || 0}，失败 ${result.failed?.length || 0}`, {
              type: result.failed?.length ? 'err' : 'ok',
            });
            await renderVerbs();
          } catch (error) { toast(error.message, { type: 'err' }); }
        } }, '补全所有缺失变位'),
      ),
      missing.length ? h('div', { class: 'admin-preview' }, h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, ['动词', '课次', '来源', '现有形式', '状态', '操作'].map((text) => h('th', {}, text)))),
        h('tbody', {}, missing.map((verb) => h('tr', {},
          h('td', { lang: 'fr' }, verb.lemma),
          h('td', {}, verb.lesson),
          h('td', {}, verb.source || '—'),
          h('td', {}, `${verb.forms_count} / 6`),
          h('td', {}, `${verb.conjugation_status}${verb.conjugation_error ? ` · ${verb.conjugation_error}` : ''}`),
          h('td', { class: 'admin-actions-cell' },
            h('button', { class: 'btn btn-sm', type: 'button', onclick: async (event) => {
              try {
                setBusy(event.target, true, 'AI 生成中…');
                const result = await api(`/api/admin/verbs/${encodeURIComponent(verb.id)}/conjugate`, { method: 'POST', body: {} });
                toast(result.ok ? 'AI 变位已写入' : `失败：${result.error}`, { type: result.ok ? 'ok' : 'err' });
                await renderVerbs();
              } catch (error) { toast(error.message, { type: 'err' }); }
            } }, 'AI 补全'),
            h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openForms(verb) }, '手动编辑'),
          ),
        ))),
      )) : h('p', { class: 'admin-small' }, '所有动词都已有 6 个现在时形式。'),
      h('p', { class: 'admin-small' }, '启动时也会自动尝试补全 missing 状态动词；失败会保留可复习、暂不可变位，可在此重试。'),
    ),
  ));
}

async function renderNouns() {
  stopStream();
  const activeCat = state.nounCategory || '';
  const activeQ = state.nounQuery || '';
  let data;
  try {
    const params = new URLSearchParams();
    if (activeCat) params.set('category', activeCat);
    if (activeQ) params.set('q', activeQ);
    const qs = params.toString();
    data = await api(`/api/admin/nouns${qs ? `?${qs}` : ''}`);
  } catch (error) { shell(errorBox(error)); return; }

  const lemma = h('input', { placeholder: '法语名词，如 poêle', 'aria-label': '补充名词法语原形' });
  const sense = h('input', { placeholder: '中文释义，如 平底锅', 'aria-label': '补充名词中文释义' });
  const category = h('input', {
    placeholder: '分类，如 厨房用具 / 蔬菜 / 家用电器',
    value: activeCat || '',
    'aria-label': '补充名词分类',
  });
  const posDd = createDropdown({
    value: 'n.m.',
    ariaLabel: '词性与性数',
    options: [
      { value: 'n.m.', label: '阳性单数 (n.m.)' },
      { value: 'n.f.', label: '阴性单数 (n.f.)' },
      { value: 'n.m.pl.', label: '阳性复数 (n.m.pl.)' },
      { value: 'n.f.pl.', label: '阴性复数 (n.f.pl.)' },
    ],
  });
  const hAspire = h('input', { type: 'checkbox', 'aria-label': '嘘音 h (h aspiré)' });
  const status = h('div', { class: 'admin-small' });
  const submit = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    try {
      setBusy(submit, true, '添加中…');
      const result = await api('/api/admin/nouns', {
        method: 'POST',
        body: {
          lemma: lemma.value.trim(),
          pos_raw: posDd.getValue(),
          category: category.value.trim() || '其他物品',
          sense_zh: sense.value.trim(),
          h_aspire: hAspire.checked,
        },
      });
      toast(`已新增补充名词：${result.noun.answer_display}`, { type: 'ok' });
      await renderNouns();
    } catch (error) {
      status.replaceChildren(h('p', { class: 'admin-error' }, error.message));
    } finally { setBusy(submit, false); }
  } }, '新增补充名词');

  const searchInput = h('input', {
    placeholder: '搜索法语 / 中文 / 分类…',
    value: activeQ,
    'aria-label': '搜索补充名词',
    onkeydown: (e) => {
      if (e.key === 'Enter') {
        state.nounQuery = searchInput.value.trim();
        renderNouns();
      }
    },
  });
  const searchBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    state.nounQuery = searchInput.value.trim();
    renderNouns();
  } }, '搜索');
  const clearBtn = activeQ || activeCat ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    state.nounQuery = '';
    state.nounCategory = '';
    renderNouns();
  } }, '重置筛选') : null;

  const categories = data.categories || [];
  const nouns = data.nouns || [];
  const catBar = h('div', { class: 'admin-actions', style: 'flex-wrap:wrap;gap:6px;margin-bottom:12px' },
    h('button', {
      class: `btn btn-sm${!activeCat ? ' btn-primary' : ''}`,
      type: 'button',
      onclick: () => { state.nounCategory = ''; renderNouns(); },
    }, `全部（${data.total || 0}）`),
    ...categories.map((cat) => h('button', {
      class: `btn btn-sm${activeCat === cat.name ? ' btn-primary' : ''}`,
      type: 'button',
      onclick: () => { state.nounCategory = cat.name; renderNouns(); },
    }, `${cat.name}（${cat.count}）`)),
  );

  shell(h('div', { class: 'admin-stack' },
    pageHead('补充名词（第 98 课）', '专门记录现实生活中的物品名词（食物、厨具、家电、量词容器等）。可进入正常背诵队列，但背诵优先级始终最低——当有教材新课/未学新词时自动暂停，待教材新词学完后恢复。'),
    h('section', { class: 'card admin-card' },
      h('h2', {}, '新增补充名词'),
      h('div', { class: 'admin-form-grid' },
        h('label', {}, '法语名词', lemma),
        h('label', {}, '词性与性数', posDd.el),
        h('label', {}, '分类', category),
        h('label', {}, '中文释义', sense),
        h('label', { class: 'admin-inline' }, hAspire, h('span', {}, '嘘音 h（h aspiré，不省音）')),
      ),
      h('div', { class: 'admin-actions' }, submit),
      status,
    ),
    h('section', { class: 'card admin-card' },
      h('div', { class: 'admin-head' },
        h('h2', {}, `补充名词表（显示 ${nouns.length} / 总计 ${data.total || 0}）`),
        h('div', { class: 'admin-actions' }, searchInput, searchBtn, clearBtn),
      ),
      catBar,
      nouns.length ? h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {},
          h('th', {}, '#'), h('th', {}, '法语（带冠词）'), h('th', {}, '词性'),
          h('th', {}, '分类'), h('th', {}, '中文释义'), h('th', {}, '操作'),
        )),
        h('tbody', {}, ...nouns.map((noun) => h('tr', {},
          h('td', {}, String(noun.order ?? '—')),
          h('td', { lang: 'fr' }, noun.answer_display || noun.lemma),
          h('td', {}, noun.pos_raw),
          h('td', {}, noun.category),
          h('td', {}, noun.sense_zh),
          h('td', { class: 'admin-actions-cell' },
            h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: () => {
              confirmAction({
                title: `删除补充名词 ${noun.answer_display}？`,
                detail: '将从第 98 课补充名词表中软删除该词条。',
                confirmLabel: '确认删除',
                danger: true,
                onConfirm: async () => {
                  await api(`/api/admin/nouns/${encodeURIComponent(noun.id)}`, { method: 'DELETE' });
                  toast('补充名词已删除', { type: 'ok' });
                  state.stats = null;
                  await renderNouns();
                },
              });
            } }, '删除'),
          ),
        ))),
      ) : h('p', { class: 'admin-small' }, '当前筛选条件下没有补充名词。'),
    ),
  ));
}

async function renderWords() {
  stopStream();
  const scope = state.wordScope || 'needs_review';
  let words;
  try {
    const query = scope === 'possessive' ? 'scope=possessive' : 'status=needs_review';
    words = (await api(`/api/admin/words?${query}`)).words;
  } catch (error) { shell(errorBox(error)); return; }
  const rows = [];
  for (const word of words) {
    rows.push(renderWordMainRow(word));
    if (word.possessive) rows.push(renderPossessiveDetailRow(word));
  }
  const scopeBar = h('div', { class: 'admin-inline admin-word-scope' },
    h('button', {
      class: `btn btn-sm ${scope === 'needs_review' ? 'btn-primary' : ''}`,
      type: 'button',
      onclick: () => { state.wordScope = 'needs_review'; renderWords(); },
    }, '待审核词条'),
    h('button', {
      class: `btn btn-sm ${scope === 'possessive' ? 'btn-primary' : ''}`,
      type: 'button',
      onclick: () => { state.wordScope = 'possessive'; renderWords(); },
    }, '主有形容词语境'),
    h('span', { class: 'admin-small' },
      scope === 'possessive'
        ? '补全拥有者、名词性数、元音/哑音 h 信息后才能出主有形容词默写题；题干不会泄露形式。'
        : '这里只列硬错误（空词形/空释义/非法类型/答案冲突）；性别、阴性、语境、复数等可选缺失请到课次词库按“可选完善”筛选。'),
  );
  shell(h('div', {},
    pageHead('词条审核与主有语境', '待审核词条与主有形容词的语境补全；主有语境不完整时不会生成歧义默写题。'),
    scopeBar,
    h('section', { class: 'card admin-card' },
      words.length ? h('div', { class: 'admin-preview', style: 'max-height:none' }, h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {}, ['课次-序号', 'lemma', '词性', '中文', '性别 / 语境 / h aspiré', '阴性形式', '类型', '审核状态', '操作'].map((t) => h('th', {}, t)))),
        h('tbody', {}, rows),
      )) : h('p', { class: 'admin-small' }, scope === 'possessive' ? '没有主有形容词词条。' : '没有待审核词条。'),
    ),
  ));
}

function renderWordMainRow(word) {
  if (!word.possessive) {
    const feminine = h('input', { value: word.feminine_form || '', 'aria-label': '阴性形式' });
    const gender = h('input', { value: word.gender || '', 'aria-label': '性别' });
    const hAspire = h('input', { type: 'checkbox', checked: Boolean(word.h_aspire), 'aria-label': 'h aspiré' });
    const review = h('input', { value: word.review_status || '', 'aria-label': '审核状态' });
    const save = h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
      try {
        await api(`/api/admin/words/${encodeURIComponent(word.id)}`, {
          method: 'PATCH',
          body: {
            feminine_form: feminine.value || null,
            gender: gender.value || null,
            h_aspire: hAspire.checked,
            review_status: review.value,
          },
        });
        await renderWords();
      } catch (error) { toast(error.message, { type: 'err' }); }
    } }, '保存');
    return h('tr', { class: 'admin-word-row' },
      h('td', {}, `${word.lesson_id}-${word.in_lesson_order}`),
      h('td', { lang: 'fr' }, word.lemma),
      h('td', {}, word.raw_pos),
      h('td', {}, word.sense_zh),
      h('td', {},
        gender,
        h('label', { class: 'admin-inline' }, hAspire, h('span', {}, 'h aspiré'))),
      h('td', {}, feminine),
      h('td', {}, word.entry_type),
      h('td', {}, review),
      h('td', {}, save),
    );
  }
  const p = word.possessive;
  return h('tr', { class: 'admin-word-row' },
    h('td', {}, `${word.lesson_id}-${word.in_lesson_order}`),
    h('td', { lang: 'fr' }, word.lemma),
    h('td', {}, word.raw_pos),
    h('td', {}, word.sense_zh),
    h('td', {},
      h('div', { class: 'admin-small' },
        p.complete
          ? '语境完整'
          : (p.form_mismatch
            ? '语境完整，但形式与词条不一致'
            : `缺：${(p.context_missing || p.missing || []).join('、')}`)),
      h('div', { class: 'admin-small' }, p.prompt_context_zh || ''),
    ),
    h('td', {}, '—'),
    h('td', {}, word.entry_type),
    h('td', {}, word.review_status),
    h('td', {}, h('span', { class: 'admin-small' }, '在下方编辑语境')),
  );
}

function renderPossessiveDetailRow(word) {
  const p = word.possessive || {};
  const ownerValue = p.possessive_person && p.possessor_number
    ? `${p.possessive_person}:${p.possessor_number}`
    : '1:sg';
  const previewBox = h('div', { class: 'admin-context-preview' });
  const clearPreview = () => previewBox.replaceChildren();
  const owner = createDropdown({
    value: ownerValue,
    ariaLabel: '拥有者',
    options: [
      { value: '1:sg', label: '我（我的）' },
      { value: '2:sg', label: '你（你的）' },
      { value: '3:sg', label: '他/她（他/她的）' },
      { value: '1:pl', label: '我们（我们的）' },
      { value: '2:pl', label: '您/你们（您/你们的）' },
      { value: '3:pl', label: '他们/她们（他们/她们的）' },
    ],
    onChange: clearPreview,
  });
  const gender = createDropdown({
    value: p.possessed_gender || 'm',
    ariaLabel: '被拥有名词性别',
    options: [
      { value: 'm', label: '阳性' },
      { value: 'f', label: '阴性' },
      { value: 'none', label: '不适用' },
    ],
    onChange: clearPreview,
  });
  const number = createDropdown({
    value: p.possessed_number || 'sg',
    ariaLabel: '被拥有名词数',
    options: [
      { value: 'sg', label: '单数' },
      { value: 'pl', label: '复数' },
    ],
    onChange: clearPreview,
  });
  const vowel = h('input', { type: 'checkbox', id: `poss-vowel-${word.id}`, checked: Boolean(p.starts_with_vowel_or_mute_h) });
  vowel.addEventListener('change', clearPreview);
  const promptNoun = h('input', {
    value: p.prompt_noun || '', placeholder: '可选，如 vélo', 'aria-label': '题干具体名词',
  });
  promptNoun.addEventListener('input', clearPreview);
  const review = h('input', { value: word.review_status || 'ready', 'aria-label': '审核状态' });
  const collect = () => {
    const [person, ownerNumber] = owner.getValue().split(':');
    return {
      possessive_person: person,
      possessor_number: ownerNumber,
      possessed_gender: gender.getValue(),
      possessed_number: number.getValue(),
      starts_with_vowel_or_mute_h: vowel.checked,
      prompt_noun: promptNoun.value.trim() || null,
    };
  };
  const preview = h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
    try {
      const result = await api(`/api/admin/words/${encodeURIComponent(word.id)}/possessive-preview`, {
        method: 'POST', body: collect(),
      });
      previewBox.replaceChildren(
        h('div', {}, h('b', {}, '题干：'), result.prompt_context_zh),
        h('div', {}, h('b', {}, '答案：'), result.expected_form || '—'),
        h('div', { class: 'admin-small' },
          result.context_provided
            ? (result.matches_lemma ? '语境完整，可出默写题。' : '语境完整，但推导形式与词条不一致。')
            : `缺少：${(result.missing || []).join('、')}`),
        result.expected_form && !result.matches_lemma
          ? h('div', { class: 'admin-warn' }, `推导形式 ${result.expected_form} 与词条 ${result.lemma} 不一致，保存会被拒绝。`)
          : null,
      );
    } catch (error) { toast(error.message, { type: 'err' }); }
  } }, '预览题干');
  const save = h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: async () => {
    try {
      await api(`/api/admin/words/${encodeURIComponent(word.id)}`, {
        method: 'PATCH', body: { ...collect(), review_status: review.value || 'ready' },
      });
      toast('主有语境已保存', { type: 'ok' });
      await renderWords();
    } catch (error) { toast(error.message, { type: 'err' }); }
  } }, '保存语境');
  return h('tr', { class: 'admin-word-detail' },
    h('td', { colspan: '9' },
      h('div', { class: 'admin-possessive-grid' },
        h('label', {}, '拥有者', owner.node),
        h('label', {}, '名词性别', gender.node),
        h('label', {}, '名词数', number.node),
        h('label', { class: 'admin-inline' }, vowel, h('span', {}, '元音或哑音 h 开头')),
        h('label', {}, '题干具体名词', promptNoun),
        h('label', {}, '审核状态', review),
        h('div', { class: 'admin-possessive-actions' }, preview, save),
      ),
      previewBox,
    ),
  );
}

window.addEventListener('hashchange', () => { if (state.session) route(); });
boot();
