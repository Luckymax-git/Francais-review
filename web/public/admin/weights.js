/** x-v4 管理员介词权重页：逐项数字框 + 滑块 + 实时总和校验。 */

function parseWeight(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, reason: '权重不能为空' };
  if (!/^\d+$/.test(text)) return { ok: false, reason: '必须是 0–100 的整数' };
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0 || value > 100) return { ok: false, reason: '必须是 0–100 的整数' };
  return { ok: true, value };
}

function distributeEven(rows) {
  const enabled = rows.filter((row) => row.enabled);
  if (!enabled.length) return;
  const base = Math.floor(100 / enabled.length);
  let remainder = 100 - base * enabled.length;
  for (const row of enabled) row.weight = base;
  for (const row of enabled) {
    if (remainder <= 0) break;
    row.weight += 1;
    remainder -= 1;
  }
}

function distributeRemainder(rows, targetKey, targetValue) {
  const enabled = rows.filter((row) => row.enabled);
  const target = enabled.find((row) => row.key === targetKey);
  if (!target) return { ok: false, reason: '请选择一个启用介词' };
  const rest = enabled.filter((row) => row.key !== targetKey);
  const remaining = 100 - targetValue;
  if (!rest.length) {
    if (targetValue !== 100) return { ok: false, reason: '只有一个启用介词时，目标值必须为 100' };
    target.weight = 100;
    return { ok: true };
  }
  const total = rest.reduce((sum, row) => sum + (Number(row.weight) || 0), 0);
  const exact = rest.map((row) => ({
    row,
    value: total > 0 ? ((Number(row.weight) || 0) / total) * remaining : remaining / rest.length,
  }));
  const out = Object.fromEntries(exact.map(({ row, value }) => [row.key, Math.floor(value)]));
  let left = remaining - Object.values(out).reduce((a, b) => a + b, 0);
  const order = [...exact].sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)));
  for (let i = 0; left > 0; i += 1) {
    out[order[i % order.length].row.key] += 1;
    left -= 1;
  }
  target.weight = targetValue;
  for (const row of rest) row.weight = out[row.key] || 0;
  return { ok: true };
}

function weightErrorMessage(message) {
  const text = String(message || '');
  const [code, detail] = text.split(':');
  if (code === 'invalid_weight') return `介词「${detail || '?'}」的权重必须是 0–100 的整数。`;
  if (code === 'weights_must_sum_100') return `启用介词权重总和是 ${detail || '?'}%，必须为 100%。`;
  if (code === 'duplicate_preposition') return `介词「${detail || '?'}」重复。`;
  if (code === 'duplicate_surface_form') return `表面形式「${detail || '?'}」重复。`;
  if (code === 'surface_forms_required') return `介词「${detail || '?'}」缺少表面形式。`;
  if (code === 'invalid_preposition_key') return `介词 key「${detail || '?'}」不合法，只能是一个法语介词。`;
  if (code === 'at_least_one_preposition') return '至少需要保留一个启用介词。';
  return text || '保存失败，请检查配置。';
}

const ADMIN_ACTIVITIES = [
  { id: 'prepositions', label: '介词填空', unit: '介词' },
  { id: 'measure-words', label: '量词填空', unit: '量词' },
];

export async function renderWeightsView({
  h, api, shell, pageHead, stopStream, toast, createDropdown, confirmDialog, setBusy, allocate,
  activityId = 'prepositions',
}) {
  stopStream();
  const currentMeta = ADMIN_ACTIVITIES.find((a) => a.id === activityId) || ADMIN_ACTIVITIES[0];
  const isMeasure = currentMeta.id === 'measure-words';
  const unit = currentMeta.unit;
  const switcher = h('div', { class: 'admin-actions', style: 'margin-bottom:14px', role: 'tablist', 'aria-label': '选择活动' },
    ...ADMIN_ACTIVITIES.map((act) => h('button', {
      class: `btn ${act.id === currentMeta.id ? 'btn-primary' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': String(act.id === currentMeta.id),
      onclick: () => renderWeightsView({
        h, api, shell, pageHead, stopStream, toast, createDropdown, confirmDialog, setBusy, allocate,
        activityId: act.id,
      }),
    }, act.label)),
  );
  let config;
  try { config = (await api(`/api/admin/activities/${encodeURIComponent(currentMeta.id)}/config`)).config; }
  catch (error) {
    shell(h('div', {}, pageHead(`${currentMeta.label}配置`, '无法加载配置'), switcher, h('div', { class: 'admin-error' }, error.message)));
    return;
  }
  let quality = null;
  try { quality = (await api(`/api/admin/activity/quality?activity_id=${encodeURIComponent(currentMeta.id)}`)).quality; } catch { /* 质量统计不可用不阻塞配置 */ }
  const allowCustom = config.allow_custom !== false && !isMeasure;
  let rows = (config.prepositions || []).map((item) => ({
    ...item,
    weight: Number(item.weight) || 0,
    raw: String(Number(item.weight) || 0),
    invalid: null,
  }));
  let targetKey = rows.find((row) => row.enabled)?.key || rows[0]?.key || '';

  const rowsHost = h('div', { class: 'admin-weights-list' });
  const total = h('div', { class: 'weights-total' }, '');
  const hint = h('div', { class: 'admin-small' }, '');
  const errorNode = h('div', { class: 'admin-error-inline', hidden: true });
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '保存配置');
  const enabledRows = () => rows.filter((row) => row.enabled);
  const anyInvalid = () => rows.some((row) => row.invalid);

  const targetDropdown = createDropdown({
    value: targetKey,
    options: rows.map((row) => ({ value: row.key, label: row.key })),
    ariaLabel: '选择预设目标介词',
    onChange: (value) => { targetKey = value; },
  });
  const targetValue = h('input', {
    type: 'number', min: 0, max: 100, step: 1, value: 30, 'aria-label': '预设目标权重',
  });

  function syncTargetOptions() {
    targetDropdown.setOptions(rows.map((row) => ({ value: row.key, label: row.key })), targetKey);
    if (!rows.some((row) => row.key === targetKey)) targetKey = rows[0]?.key || '';
  }

  function updateSummary() {
    const enabled = enabledRows();
    const totalValue = enabled.reduce((n, row) => n + (Number(row.weight) || 0), 0);
    const invalid = anyInvalid();
    const diff = 100 - totalValue;
    if (invalid) {
      total.textContent = '存在非法输入，请先修正标红的权重。';
      total.className = 'weights-total bad';
    } else if (totalValue === 100) {
      total.textContent = `当前总和 100% · 启用 ${enabled.length} 个 · 可以保存`;
      total.className = 'weights-total ok';
    } else {
      total.textContent = `当前总和 ${totalValue}% · ${diff > 0 ? `还差 ${diff}%` : `超出 ${Math.abs(diff)}%`}`;
      total.className = 'weights-total bad';
    }
    hint.textContent = invalid
      ? '非法输入不会被静默纠正；请按行提示修正，或使用预设后继续。'
      : totalValue === 100
        ? '修改一个介词不会自动改动其他介词；需要快捷调整时使用下方预设。'
        : '启用项总和必须为 100% 才能保存。';
    const weights = Object.fromEntries(enabled.map((row) => [row.key, Number(row.weight) || 0]));
    const estimate = !invalid && totalValue === 100 ? allocate(weights, 8) : null;
    if (estimate) hint.textContent += ` · 预计每 8 题：${enabled.map((row) => `${row.key} ${estimate[row.key] || 0}`).join('，')}`;
    saveBtn.disabled = invalid || totalValue !== 100 || enabled.length === 0;
  }

  function updateRow(row) {
    if (!row.refs) return;
    const { card, number, range, status } = row.refs;
    card.classList.toggle('invalid', Boolean(row.invalid));
    number.disabled = !row.enabled;
    range.disabled = !row.enabled;
    number.value = row.raw;
    range.value = String(row.weight);
    status.textContent = !row.enabled ? '已暂停，不参与出题' : (row.invalid || '权重合法');
    status.className = row.enabled && !row.invalid ? 'weight-ok' : 'weight-error';
  }

  function renderRows() {
    rowsHost.replaceChildren(...rows.map((row) => {
      const number = h('input', {
        type: 'number', min: 0, max: 100, step: 1, inputmode: 'numeric',
        value: row.raw, 'aria-label': `${row.key} 权重百分比`,
      });
      const range = h('input', {
        type: 'range', min: 0, max: 100, step: 1, value: String(row.weight),
        'aria-label': `${row.key} 权重滑块`,
      });
      const status = h('div', { class: 'weight-ok', 'aria-live': 'polite' }, '权重合法');
      const enabled = h('input', { type: 'checkbox', checked: row.enabled, 'aria-label': `启用 ${row.key}` });
      const toggle = h('label', { class: 'switch' }, enabled, h('span', { class: 'switch-track' }), h('span', {}, '启用'));
      const remove = h('button', { class: 'btn btn-sm btn-danger', type: 'button' }, '删除');
      const card = h('div', { class: 'admin-weights-card' },
        h('div', { class: 'weights-row-grid' },
          h('div', {},
            h('div', { class: 'key', lang: 'fr' }, isMeasure ? `${row.gender === 'f' ? 'une' : 'un'} ${row.label || row.key}` : row.key),
            isMeasure
              ? h('div', { class: 'admin-small' }, row.domain || '')
              : h('div', { class: 'surfaces', lang: 'fr' }, (row.surface_forms || []).join(', ') || '无表面形式'),
            h('div', { class: 'admin-small' }, isMeasure ? `答案：${row.key}` : (row.builtin ? '系统介词' : '自定义介词')),
          ),
          h('div', {},
            h('div', { class: 'weight-control' }, number, range),
            status,
          ),
          h('div', {},
            toggle,
            h('div', { class: 'admin-small', style: 'margin-top:6px' }, row.enabled ? '参与下一批出题' : '暂停出题'),
          ),
          allowCustom ? h('div', { class: 'actions' }, remove) : h('div', {}),
        ),
      );
      row.refs = { card, number, range, status, remove };

      const invalidState = (reason) => {
        row.invalid = reason;
        card.classList.add('invalid');
        status.textContent = reason;
        status.className = 'weight-error';
      };
      const validState = (value) => {
        row.invalid = null;
        row.weight = value;
        card.classList.remove('invalid');
        status.textContent = '权重合法';
        status.className = 'weight-ok';
      };
      number.addEventListener('input', (event) => {
        row.raw = event.target.value;
        const parsed = parseWeight(row.raw);
        if (!parsed.ok) {
          invalidState(parsed.reason);
          console.warn('admin.activity.weight.invalid', { key: row.key, raw: row.raw, reason: parsed.reason });
        } else {
          validState(parsed.value);
          range.value = String(parsed.value);
          console.debug('admin.activity.weight.edit', { key: row.key, weight: parsed.value, source: 'number' });
        }
        updateSummary();
      });
      number.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); number.blur(); }
      });
      range.addEventListener('input', () => {
        row.raw = String(range.value);
        number.value = row.raw;
        validState(Number(range.value));
        console.debug('admin.activity.weight.edit', { key: row.key, weight: Number(range.value), source: 'slider' });
        updateSummary();
      });
      enabled.addEventListener('change', () => {
        if (!enabled.checked && row.enabled && enabledRows().length <= 1) {
          enabled.checked = true;
          toast('至少保留一个启用介词。', { type: 'err' });
          return;
        }
        row.enabled = enabled.checked;
        updateRow(row);
        updateSummary();
      });
      remove.addEventListener('click', async () => {
        if (row.enabled && enabledRows().length <= 1) {
          toast('至少保留一个启用介词，不能删除最后一项。', { type: 'err' });
          return;
        }
        const ok = await confirmDialog({
          title: `删除介词「${row.key}」？`,
          body: '删除会立即清理该介词的未出题缓冲；已出题和历史记录保留。',
          confirmLabel: '删除', cancelLabel: '取消', danger: true,
        });
        if (!ok) return;
        rows = rows.filter((item) => item.key !== row.key);
        syncTargetOptions();
        renderRows();
        updateSummary();
      });
      updateRow(row);
      return card;
    }));
  }

  const evenBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    distributeEven(rows);
    rows.forEach((row) => { row.raw = String(row.weight); row.invalid = null; updateRow(row); });
    updateSummary();
  } }, '均衡分配');
  const remainderBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    const parsed = parseWeight(targetValue.value);
    if (!parsed.ok) { toast(`目标权重：${parsed.reason}`, { type: 'err' }); return; }
    const result = distributeRemainder(rows, targetKey, parsed.value);
    if (!result.ok) { toast(result.reason, { type: 'err' }); return; }
    rows.forEach((row) => { row.raw = String(row.weight); row.invalid = null; updateRow(row); });
    updateSummary();
  } }, '按剩余量补足');
  const onlyBtn = h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => {
    const target = rows.find((row) => row.key === targetKey);
    if (!target) { toast('请选择一个介词。', { type: 'err' }); return; }
    const ok = await confirmDialog({
      title: `只保留「${target.key}」？`,
      body: '该介词设为 100%，其他介词设为 0% 并暂停。保存后才会生效。',
      confirmLabel: '设为 100%', cancelLabel: '取消', danger: true,
    });
    if (!ok) return;
    for (const row of rows) {
      row.enabled = row.key === targetKey;
      row.weight = row.key === targetKey ? 100 : 0;
      row.raw = String(row.weight);
      row.invalid = null;
    }
    renderRows();
    updateSummary();
  } }, '只保留当前项');

  saveBtn.addEventListener('click', async () => {
    const enabled = enabledRows();
    if (!enabled.length) { toast('至少需要一个启用介词。', { type: 'err' }); return; }
    const invalid = rows.find((row) => row.invalid);
    if (invalid) { toast(`「${invalid.key}」：${invalid.invalid}`, { type: 'err' }); return; }
    const totalValue = enabled.reduce((n, row) => n + (Number(row.weight) || 0), 0);
    if (totalValue !== 100) { toast(`当前总和 ${totalValue}%，必须为 100%。`, { type: 'err' }); return; }
    const applyMode = document.querySelector('[name=apply-mode]:checked')?.value || 'next_batch';
    const ok = await confirmDialog({
      title: `保存${unit}配置？`,
      body: applyMode === 'rebuild' ? '立即重建未出题缓冲；已出题和当前题不受影响。' : '从下一批生效；已出题和当前题不受影响。',
      confirmLabel: '保存', cancelLabel: '取消',
    });
    if (!ok) return;
    setBusy(saveBtn, true, '保存中…');
    errorNode.hidden = true;
    try {
      const payloadRows = rows.map(({ key, label, surface_forms, weight, enabled: on, builtin, sort_order, gender, domain }) => ({
        key, label, surface_forms, weight: Number(weight), enabled: on, builtin, sort_order,
        ...(gender ? { gender } : {}),
        ...(domain ? { domain } : {}),
      }));
      const result = await api(`/api/admin/activities/${encodeURIComponent(currentMeta.id)}/config`, {
        method: 'PUT', body: { prepositions: payloadRows, apply_mode: applyMode },
      });
      toast(`${unit}配置已保存。`, { type: 'ok' });
      rows = (result.config?.prepositions || []).map((item) => ({
        ...item, weight: Number(item.weight) || 0, raw: String(Number(item.weight) || 0), invalid: null,
      }));
      syncTargetOptions();
      renderRows();
      updateSummary();
    } catch (error) {
      const message = weightErrorMessage(error.message);
      errorNode.textContent = message;
      errorNode.hidden = false;
      toast(message, { type: 'err', timeout: 5000 });
    } finally {
      setBusy(saveBtn, false);
    }
  });

  const commonOptions = () => [
    { value: '', label: '选择常用介词…', disabled: true },
    ...(config.common_prepositions || []).filter((key) => !rows.some((row) => row.key === key))
      .map((key) => ({ value: key, label: key })),
  ];
  const addSelect = createDropdown({
    value: '',
    options: commonOptions(),
    ariaLabel: '选择常用介词',
    onChange: (value) => { addKeyInput.value = value; },
  });
  const addKeyInput = h('input', { class: 'text-input', placeholder: '或输入单个介词，如 sur', 'aria-label': '自定义介词' });
  const addBtn = h('button', { class: 'btn', type: 'button', onclick: () => {
    const key = addKeyInput.value.trim().toLowerCase() || addSelect.getValue();
    if (!key) { toast('请输入介词。', { type: 'err' }); return; }
    if (!/^[a-zàâäéèêëîïôöùûüÿœæ'-]+$/i.test(key)) { toast('必须是单个法语介词（不含空格）。', { type: 'err' }); return; }
    if (rows.some((row) => row.key === key)) { toast('这个介词已经存在。', { type: 'err' }); return; }
    rows.push({
      key, label: key, surface_forms: [key], weight: 0, raw: '0', enabled: true,
      builtin: false, sort_order: rows.length + 1, invalid: null,
    });
    addKeyInput.value = '';
    addSelect.setOptions(commonOptions(), '');
    targetKey = key;
    syncTargetOptions();
    renderRows();
    updateSummary();
  } }, '添加介词');

  const recent = config.recent_ratio?.percentages || {};
  const buffer = config.buffer_distribution || {};
  const body = h('div', {},
    pageHead(
      isMeasure ? '量词填空与出题比例' : '动态介词与出题比例',
      `逐项编辑${unit}权重与启停：数字框或滑块都会立即更新总和；修改一项不会自动改动其他项。`,
    ),
    switcher,
    h('section', { class: 'card admin-card' },
      rowsHost,
      total,
      hint,
      errorNode,
      h('div', { class: 'admin-save-row' },
        saveBtn,
        h('span', { class: 'admin-small' }, `启用项总和必须为 100%；0% 合法，但暂停生成该${unit}的新题。`),
      ),
      allowCustom ? h('h3', {}, '添加介词') : null,
      allowCustom ? h('div', { class: 'admin-dropdown-row' }, addSelect.node, addKeyInput, addBtn) : null,
      h('h3', {}, `快捷预设（作用于当前所有启用${unit}）`),
      h('div', { class: 'admin-actions' }, evenBtn),
      h('div', { class: 'preset-card' },
        h('div', { class: 'row' },
          h('span', { class: 'admin-small' }, `目标${unit}`), targetDropdown.node,
          h('span', { class: 'admin-small' }, '目标值'), targetValue,
          h('span', { class: 'admin-small' }, '%'),
          remainderBtn, onlyBtn,
        ),
        h('div', { class: 'admin-small', style: 'margin-top:6px' }, '按剩余量补足：目标设为指定值，剩余比例按其他启用项的当前权重分配。'),
      ),
      h('h3', {}, '生效方式'),
      h('label', { class: 'admin-inline' }, h('input', { type: 'radio', name: 'apply-mode', value: 'next_batch', checked: true }), '下一批生效（默认）'),
      h('label', { class: 'admin-inline' }, h('input', { type: 'radio', name: 'apply-mode', value: 'rebuild' }), '立即重建未出题缓冲（只清除未出题，不影响已出题/当前题）'),
      h('div', { class: 'admin-actions' },
        h('button', { class: 'btn btn-danger', type: 'button', onclick: async () => {
          const ok = await confirmDialog({
            title: '重建未出题缓冲？',
            body: '只清除尚未出过的题，不影响已出题和学习记录。',
            confirmLabel: '重建', cancelLabel: '取消', danger: true,
          });
          if (!ok) return;
          try {
            const r = await api(`/api/admin/activities/${encodeURIComponent(currentMeta.id)}/rebuild`, { method: 'POST' });
            toast(`已清除 ${r.cleared} 道未出题。`, { type: 'ok' });
            await renderWeightsView({
              h, api, shell, pageHead, stopStream, toast, createDropdown, confirmDialog, setBusy, allocate,
              activityId: currentMeta.id,
            });
          } catch (error) { toast(error.message, { type: 'err' }); }
        } }, '立即重建缓冲'),
      ),
      h('p', { class: 'admin-small' }, `最近 50 题实际比例：${rows.map((row) => `${row.key} ${recent[row.key] ?? 0}%`).join(' · ')}`),
      h('p', { class: 'admin-small' }, `当前缓冲：${rows.map((row) => `${row.key} ${buffer[row.key] ?? 0}`).join(' · ')}`),
      h('p', { class: 'admin-small' }, `缓冲参数：目标 ${config.target_buffer ?? 10} · 低水位 ${config.low_watermark ?? 5} · 每次补 ${config.batch_size ?? 10} · 上限 ${config.pool_max ?? 20}`),
      config.last_batch ? h('p', { class: 'admin-small' }, `最近批次目标 ${JSON.stringify(config.last_batch.target)} / 实际 ${JSON.stringify(config.last_batch.actual)} / 拒绝 ${config.last_batch.rejected} / 耗时 ${config.last_batch.latency_ms ?? '—'}ms`) : null,
    ),
    quality ? h('section', { class: 'card admin-card' },
      h('h2', {}, '出题质量（最近 50 题）'),
      h('div', { class: 'admin-inline' },
        h('span', { class: 'admin-status' }, `题量 ${quality.recent_count}`),
        h('span', { class: 'admin-pill' }, `平均 ${quality.avg_words} 词/句`),
        h('span', { class: 'admin-pill' }, `复杂结构 ${quality.complex_ratio}%`),
        h('span', { class: 'admin-pill' }, `词性 ${quality.pos_family_count} 种`),
        h('span', { class: 'admin-pill' }, `课次 ${(quality.lessons || []).length} 个`),
        h('span', { class: 'admin-pill' }, `近重复/复杂度等拒绝 ${quality.rejections?.total ?? 0}`),
      ),
      quality.buffer ? h('div', { class: 'admin-inline' },
        h('span', { class: 'admin-status' }, `缓冲 ${quality.buffer.count}/${quality.buffer.target}（低水位 ${quality.buffer.low_water}，上限 ${quality.buffer.max}）`),
        h('span', { class: 'admin-pill' }, `种子可出 ${quality.buffer.seed_available} 题`),
        h('span', { class: 'admin-pill' }, `生成状态 ${quality.buffer.generation_status}`),
        h('span', { class: 'admin-pill' }, `最近 20 批平均 ${quality.generation?.avg_latency_ms ?? 0}ms · P95 ${quality.generation?.p95_latency_ms ?? 0}ms`),
        h('span', { class: 'admin-pill' }, `平均提示词 ${quality.generation?.avg_prompt_tokens ?? 0} tokens`),
      ) : null,
      quality.generation?.warning ? h('p', { class: 'admin-warn' }, `⚠ ${quality.generation.warning}`) : null,
      quality.seed_coverage && !quality.seed_coverage.ok
        ? h('p', { class: 'admin-warn' }, `种子题库 ${quality.seed_coverage.seed_total} 题，缺少启用介词：${quality.seed_coverage.gaps.join('、') || '无'}。`)
        : null,
      h('p', { class: 'admin-small' }, `约束：${quality.targets.min_words}–${quality.targets.max_words} 词；复杂结构 ≥${Math.round(quality.targets.complex_ratio * 100)}%；近 ${quality.targets.frame_window} 题同句型 ≤1 次；近 ${quality.targets.recent_window} 题近重复阈值 ${quality.targets.similarity_threshold}；每种“介词 + 核心名词”近 ${quality.targets.prep_noun_window} 题 ≤1 次。`),
      h('h3', {}, '最近题目的复杂度与覆盖'),
      h('div', { class: 'admin-table', style: 'overflow:auto' },
        h('table', { class: 'admin-table' },
          h('thead', {}, h('tr', {}, ['句子', '词数', '结构', '介词', '句型指纹'].map((t) => h('th', {}, t)))),
          h('tbody', {}, (quality.recent_items || []).slice(0, 10).map((item) => h('tr', {},
            h('td', { lang: 'fr' }, item.sentence),
            h('td', {}, item.words),
            h('td', { class: 'admin-small' }, (item.structures || []).join(' / ') || '无'),
            h('td', { lang: 'fr' }, item.answer),
            h('td', { class: 'admin-small', lang: 'fr' }, item.frame_signature || '—'),
          ))),
        ),
      ),
      h('h3', {}, '常见拒绝原因'),
      h('p', { class: 'admin-small' }, Object.entries(quality.rejections?.by_reason || {})
        .map(([key, value]) => `${key}: ${value}`).join(' · ') || '暂无拒绝记录。'),
      h('h3', {}, '最近批次'),
      h('div', { class: 'admin-small' }, (quality.recent_batches || []).slice(0, 5).map((batch) => h('div', {},
        `${new Date(batch.created_at).toLocaleString('zh-CN')} · 拒绝 ${batch.rejected} · 复杂比例 ${batch.quality?.complex_ratio ?? '—'}% · 覆盖 ${(batch.quality?.coverage?.lessons || []).length} 课次`,
      ))),
    ) : null,
  );
  renderRows();
  updateSummary();
  shell(body);
}
