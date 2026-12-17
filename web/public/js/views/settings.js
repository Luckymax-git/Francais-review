/** 设置：每日上限、课程解锁、LLM/隐私、数据导入导出、开发者选项。 */
import { api, getAuthHeaders, getConnectionConfig, post, resolveApiUrl } from '../api.js';
import { el, icon, pageHead, toast, confirmDialog, createDropdown, openTokenModal } from '../ui.js';
import { renderAudioBar, stopActiveAudio, clearPrimaryAudio } from '../audio.js';
import {
  clearClientErrorLogs, copyTextReliable, formatDiagnosticReport, getClientErrorLogs,
} from '../error-log.js';

export class SettingsView {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = ctx.cache.settings ||= { tab: 'all' };
    this.container = null;
    this.busy = false;
    this.voiceDropdown = null;
    this.rateDropdown = null;
    this.engineDropdown = null;
    this.retentionDropdown = null;
  }

  async mount(container) {
    this.container = container;
    this.render();
  }

  unmount() {
    this.voiceDropdown?.destroy();
    this.rateDropdown?.destroy();
    this.engineDropdown?.destroy();
    this.retentionDropdown?.destroy();
    this.voiceDropdown = null;
    this.rateDropdown = null;
    this.engineDropdown = null;
    this.retentionDropdown = null;
    stopActiveAudio();
    clearPrimaryAudio();
  }

  get settings() {
    return this.ctx.state.bootstrap.settings;
  }

  async save(patch, { silent = false } = {}) {
    if (this.busy) return;
    this.busy = true;
    try {
      const { data } = await post('/api/settings', patch);
      this.ctx.state.bootstrap.settings = data.settings;
      if (!silent) toast('设置已保存', { type: 'ok' });
      if (patch.debug_enabled !== undefined) this.ctx.onDebugChange?.(Boolean(data.settings.debug_enabled));
      this.syncLabels();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.busy = false;
    }
  }

  syncLabels() {
    for (const node of this.container.querySelectorAll('[data-setting-label]')) {
      const key = node.dataset.settingLabel;
      node.textContent = this.settings[key] ? '已开启' : '已关闭';
    }
  }

  numberField({ key, label, desc = '', min, max }) {
    const value = this.settings[key];
    const input = el('input', {
      class: 'number-input', type: 'number', min, max, step: '1', value,
      'aria-label': label,
      onchange: (event) => {
        const next = Number(event.target.value);
        if (!Number.isFinite(next)) return;
        this.save({ [key]: next }, { silent: true });
      },
    });
    return el('div', { class: 'field-row' },
      el('div', {},
        el('div', { class: 'field-label' }, label),
        desc ? el('div', { class: 'field-desc' }, desc) : null,
      ),
      el('div', { class: 'field-control' }, input),
    );
  }

  lessons() {
    const lessons = this.ctx.state.bootstrap.lessons;
    return el('div', {},
      ...lessons.map((lesson) => el('div', { class: `lesson-row ${lesson.unlocked ? 'unlocked' : ''}` },
        el('div', { class: 'lesson-num' }, String(lesson.id)),
        el('div', { class: 'lesson-main' },
          el('div', { class: 'lesson-title' }, `${lesson.title} · ${lesson.theme}`),
          el('div', { class: 'lesson-sub' },
            lesson.preset_known
              ? `熟词 · ${lesson.known} / ${lesson.word_count} · 可自由造句 · 已解锁`
              : `${lesson.introduced} / ${lesson.word_count} 已学 · 进度 ${lesson.progress}% · ${lesson.unlocked ? '已解锁' : '未解锁'}`),
        ),
        el('div', { class: 'lesson-progress' },
          el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: `width:${lesson.progress}%` })),
          el('div', { class: 'lesson-pct' }, `${lesson.progress}%`),
        ),
        lesson.preset_known
          ? el('span', { class: 'badge badge-l1' }, '熟词')
          : lesson.unlocked
            ? el('span', { class: 'badge badge-ok' }, el('span', { html: icon('unlock', 13) }), '已解锁')
            : el('button', {
              class: 'btn btn-sm', type: 'button',
              onclick: () => this.unlock(lesson),
            }, '手动解锁'),
      )),
    );
  }

  async unlock(lesson) {
    const ok = await confirmDialog({
      title: `解锁${lesson.title}？`,
      body: '手动解锁只代表可以排新词，不代表已掌握。之后仍可按顺序学习。',
      confirmLabel: '解锁',
    });
    if (!ok) return;
    try {
      const { data } = await post(`/api/lessons/${lesson.id}/unlock`, {});
      this.ctx.state.bootstrap.lessons = data.lessons;
      toast(`${lesson.title} 已解锁`, { type: 'ok' });
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  async exportData() {
    try {
      const res = await fetch(resolveApiUrl('/api/export'), { headers: getAuthHeaders() });
      if (!res.ok) throw new Error('导出失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `francais-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('备份已下载', { type: 'ok' });
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  async importData(file) {
    if (!file) return;
    const ok = await confirmDialog({
      title: '导入备份？',
      body: '导入会覆盖当前进度、错题、生成题和设置。建议先导出一份当前备份。',
      confirmLabel: '选择文件并覆盖',
      danger: true,
    });
    if (!ok) return;
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const { data } = await post('/api/import', payload);
      this.ctx.state.bootstrap = data;
      this.ctx.cache = {};
      toast('导入完成', { type: 'ok' });
      this.ctx.renderAll?.();
    } catch (error) {
      toast(`导入失败：${error.message}`, { type: 'err', timeout: 6000 });
    }
  }

  async resetProgress() {
    const first = await confirmDialog({
      title: '重置全部学习进度？',
      body: '会删除所有单词状态、复习记录、答题记录和活动作答记录，并恢复到初始状态（前四课熟词、第 5、6 课开放）。此操作不可撤销。',
      confirmLabel: '继续',
      danger: true,
    });
    if (!first) return;
    const second = await confirmDialog({
      title: '再次确认',
      body: '最后确认：真的要清空所有进度吗？建议先导出备份。',
      confirmLabel: '确认清空',
      danger: true,
    });
    if (!second) return;
    try {
      const { data } = await post('/api/reset', { confirm: 'RESET' });
      this.ctx.state.bootstrap = data;
      this.ctx.cache = {};
      toast('进度已重置', { type: 'ok' });
      this.ctx.renderAll?.();
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  async saveKey(input, provider = 'gemini') {
    const value = (input?.value || '').trim();
    const label = provider === 'deepseek' ? 'DeepSeek' : 'Gemini';
    if (!value) {
      toast(`输入为空，不修改已有 ${label} Key。`);
      return;
    }
    try {
      const { data } = await post('/api/llm/key', { provider, api_key: value });
      this.ctx.state.bootstrap.llm = data.llm;
      if (input) input.value = '';
      toast(data.changed ? `${label} API Key 已保存（只存后端加密存储）` : '未修改', { type: 'ok' });
      this.render();
    } catch (error) {
      toast(`保存失败：${error.message}${error.requestId ? `（ID …${String(error.requestId).slice(-8)}）` : ''}`, {
        type: 'err', timeout: 6500,
      });
    }
  }

  async testKey(provider = null) {
    if (this.keyBusy) return;
    this.keyBusy = true;
    const label = provider === 'deepseek' ? 'DeepSeek' : provider === 'gemini' ? 'Gemini' : 'AI';
    toast(`正在测试 ${label} 连接…`);
    try {
      const payload = provider ? { provider } : {};
      const { data } = await post('/api/llm/test', payload);
      this.ctx.state.bootstrap.llm = data.llm;
      const used = data.provider === 'deepseek' ? 'DeepSeek' : data.provider === 'gemini' ? 'Gemini' : label;
      if (data.ok) {
        toast(`${used} 连接成功${data.mock ? '（模拟模式）' : ''}${data.proxy ? ' · 已自动走代理' : ''} · ${data.latency_ms ?? 0} ms`, { type: 'ok' });
      } else {
        toast(`${used} 连接失败：${data.error_type || 'unknown'}${data.hint ? `（${data.hint}）` : ''}`, { type: 'err', timeout: 7500 });
      }
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    } finally {
      this.keyBusy = false;
    }
  }

  async deleteKey(provider = 'gemini') {
    const label = provider === 'deepseek' ? 'DeepSeek' : 'Gemini';
    const first = await confirmDialog({
      title: `删除 ${label} API Key？`,
      body: `删除后将停用 ${label} 通道（若另一家通道仍已配置，文本 AI 功能会自动切换继续可用）。`,
      confirmLabel: '继续',
      danger: true,
    });
    if (!first) return;
    const second = await confirmDialog({
      title: '再次确认删除',
      body: `删除后需要重新输入 ${label} Key 才能恢复该通道。`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!second) return;
    try {
      const { data } = await api('/api/llm/key', { method: 'DELETE', body: { provider, confirm: 'DELETE' } });
      this.ctx.state.bootstrap.llm = data.llm;
      toast(`${label} API Key 已删除`, { type: 'ok' });
      this.render();
    } catch (error) {
      toast(error.message, { type: 'err' });
    }
  }

  providerKeyBlock(provider, meta) {
    const isDeepSeek = provider === 'deepseek';
    const label = meta?.label || (isDeepSeek ? 'DeepSeek API Key' : 'Gemini API Key');
    const hasKey = Boolean(meta?.has_key);
    const source = meta?.key_source ?? meta?.source ?? null;
    const hint = meta?.key_hint ?? meta?.hint ?? null;
    const modelName = meta?.model || (isDeepSeek ? 'deepseek-chat' : 'gemini-4-hydrogen');
    const keyInput = el('input', {
      class: 'text-input',
      type: 'password',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: hasKey
        ? '已配置；输入新 Key 以替换'
        : (isDeepSeek ? '粘贴 DeepSeek API Key（sk-...）' : '粘贴 Gemini API Key（AIza...）'),
      'aria-label': label,
    });
    const toggle = el('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `显示或隐藏 ${label} 输入` }, '显示');
    toggle.addEventListener('click', () => {
      const show = keyInput.type === 'password';
      keyInput.type = show ? 'text' : 'password';
      toggle.textContent = show ? '隐藏' : '显示';
      keyInput.focus();
    });
    const saveBtn = el('button', { class: 'btn btn-primary', type: 'button', onclick: () => this.saveKey(keyInput, provider) }, '保存 Key');
    const testBtn = el('button', { class: 'btn', type: 'button', onclick: () => this.testKey(provider) }, '测试连接');
    const deleteBtn = el('button', {
      class: 'btn btn-danger', type: 'button', onclick: () => this.deleteKey(provider),
      disabled: !(hasKey && source === 'settings'),
      title: source === 'env' ? '环境变量中的 Key 需要在后端配置中移除' : `删除设置页保存的 ${label}`,
    }, '删除 Key');

    const statusText = hasKey
      ? `已配置 · ${source === 'settings' ? '设置页保存' : '环境变量'}${hint ? ` · ${hint}` : ''} · ${modelName}`
      : `未配置 · ${modelName}${isDeepSeek ? '（文本 / 听写打字批改 / 容灾）' : '（文本 + 听写手写拍照识别）'}`;

    return el('div', { style: isDeepSeek ? 'margin-top:16px;padding-top:16px;border-top:1px solid var(--line)' : '' },
      el('div', { class: 'field-row' },
        el('div', {},
          el('div', { class: 'field-label' }, label),
          el('div', { class: 'field-desc' }, statusText),
        ),
        el('span', { class: hasKey ? 'badge badge-ok' : 'badge badge-partial' }, hasKey ? '已配置' : '未配置'),
      ),
      el('div', { class: 'key-row' },
        keyInput,
        toggle,
      ),
      el('div', { class: 'row', style: 'margin-top:10px' },
        saveBtn, testBtn, deleteBtn,
      ),
    );
  }

  keySection(llm) {
    const geminiMeta = llm?.providers?.gemini || {
      label: 'Gemini API Key',
      has_key: Boolean(llm?.has_key && llm?.provider !== 'deepseek'),
      key_source: llm?.key_source || null,
      key_hint: llm?.key_hint || null,
      model: 'gemini-4-hydrogen',
    };
    const deepseekMeta = llm?.providers?.deepseek || {
      label: 'DeepSeek API Key',
      has_key: Boolean(llm?.has_key && llm?.provider === 'deepseek'),
      key_source: null,
      key_hint: null,
      model: 'deepseek-chat',
    };

    return el('div', {},
      this.providerKeyBlock('gemini', geminiMeta),
      this.providerKeyBlock('deepseek', deepseekMeta),
      el('div', { class: 'prompt-hint', style: 'margin-top:12px' },
        el('span', {}, '两把密钥均只保存在后端 SQLite 加密存储中；前端不回显、不写 localStorage/sessionStorage、不进入日志和导出文件。文本请求支持自动容灾；手写听写照片识别需配置 Gemini。'),
      ),
    );
  }

  render() {
    const s = this.settings;
    const llm = this.ctx.state.bootstrap.llm;
    const tts = this.ctx.state.bootstrap.tts || { available: false };
    const debug = this.ctx.state.bootstrap.debug;

    this.voiceDropdown?.destroy();
    this.rateDropdown?.destroy();
    this.engineDropdown?.destroy();
    this.retentionDropdown?.destroy();
    this.engineDropdown = createDropdown({
      value: s.srs_engine || 'fsrs',
      ariaLabel: '记忆调度引擎',
      options: [
        { value: 'fsrs', label: 'FSRS-Lite 记忆曲线（推荐）' },
        { value: 'legacy', label: '经典固定间隔' },
      ],
      onChange: (value) => this.save({ srs_engine: value }),
    });
    this.retentionDropdown = createDropdown({
      value: String(s.fsrs_retention ?? 0.88),
      ariaLabel: '目标记忆保留率',
      options: [
        { value: '0.85', label: '85% · 省时轻量' },
        { value: '0.88', label: '88% · 平衡推荐' },
        { value: '0.92', label: '92% · 高牢固' },
      ],
      onChange: (value) => this.save({ fsrs_retention: Number(value) }),
    });
    this.voiceDropdown = createDropdown({
      value: s.tts_voice || 'denise',
      ariaLabel: '朗读声线',
      options: [
        { value: 'denise', label: 'Denise · 标准法语女声（推荐）' },
        { value: 'henri', label: 'Henri · 标准法语男声' },
        { value: 'eloise', label: 'Éloïse · 轻柔法语女声' },
      ],
      onChange: (value) => this.save({ tts_voice: value }),
    });
    this.rateDropdown = createDropdown({
      value: String(s.tts_rate ?? 1),
      ariaLabel: '默认朗读语速',
      options: [
        { value: '0.65', label: '0.65x · 精听慢速' },
        { value: '0.8', label: '0.80x · 教学慢速（原生合成）' },
        { value: '1', label: '1.00x · 标准常速' },
        { value: '1.15', label: '1.15x · 进阶流利' },
      ],
      onChange: (value) => this.save({ tts_rate: Number(value) }),
    });
    const sampleAudioBar = tts.available
      ? renderAudioBar({
        text: 'Bonjour ! Un ami, l’université et les haricots verts.',
        autoPlay: false,
        compact: true,
        primary: true,
        label: '试听当前声线',
        ctx: this.ctx,
        onRateChange: (r) => this.save({ tts_rate: r }, { silent: true }),
      })
      : null;

    const activeTab = this.cache.tab || 'all';
    const showGroup = (group) => activeTab === 'all' || activeTab === group;
    const TAB_OPTIONS = [
      ['all', '全部设置'],
      ['schedule', '学习与排期'],
      ['audio', '语音与输入'],
      ['lessons', '课程解锁'],
      ['ai', 'AI 与密钥'],
      ['data', '数据与诊断'],
    ];

    const categoryBar = el('div', { class: 'session-bar' },
      el('div', { class: 'segmented-tabs', role: 'tablist', 'aria-label': '设置分组筛选' },
        ...TAB_OPTIONS.map(([key, label]) => el('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': String(activeTab === key),
          class: `segmented-tab ${activeTab === key ? 'active' : ''}`,
          onclick: () => { this.cache.tab = key; this.render(); },
        }, label)),
      ),
    );

    const sectionsList = [
      showGroup('schedule') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, '每日目标与记忆调度'),
        this.numberField({ key: 'daily_new_limit', label: '每日新词软目标', desc: '建议 5–40（达标不拦截继续学习与课后摸底）', min: 1, max: 100 }),
        this.numberField({ key: 'daily_review_limit', label: '每日复习目标', min: 1, max: 300 }),
        this.numberField({ key: 'daily_sprint_goal', label: '每日微冲刺目标', desc: '建议 3–6 次，每次 2–10 分钟，用碎片时间点亮每日能量条', min: 1, max: 20 }),
        this.numberField({ key: 'session_limit', label: '单次默认词数', min: 5, max: 100 }),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '记忆调度引擎'),
            el('div', { class: 'field-desc' }, 'FSRS-Lite 结合稳定性与切屏抗噪耗时自动排期'),
          ),
          el('div', { class: 'field-control' }, this.engineDropdown.node),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '目标记忆保留率'),
            el('div', { class: 'field-desc' }, '越高复习越密集，88% 适合碎片化长效记忆'),
          ),
          el('div', { class: 'field-control' }, this.retentionDropdown.node),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '首遇语境探索'),
            el('div', { class: 'field-desc' }, '遇到有真线索例句的新词时先在句中高亮猜词义，再脱离句子校验（无句词自动回退词卡）'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: s.discover_first_encounter !== false,
              onchange: (event) => this.save({ discover_first_encounter: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'discover_first_encounter' } }, s.discover_first_encounter !== false ? '已开启' : '已关闭'),
          ),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '复习前四课基础词'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: Boolean(s.review_known_lessons),
              onchange: (event) => this.save({ review_known_lessons: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'review_known_lessons' } }, s.review_known_lessons ? '已开启' : '已关闭'),
          ),
        ),
      ) : null,

      showGroup('audio') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, '语音与输入'),
        el('p', { class: 'section-desc' },
          tts.available
            ? `已缓存 ${tts.cache_files ?? 0} 个单词永久音频 · 句子 LRU 池 ${tts.sentence_cache?.files ?? 0}/${tts.sentence_cache?.max_files ?? 300}`
            : '未检测到本地语音环境'),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '法语朗读声线'),
          ),
          el('div', { class: 'field-control' }, this.voiceDropdown.node),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '默认朗读语速'),
          ),
          el('div', { class: 'field-control' }, this.rateDropdown.node),
        ),
        sampleAudioBar ? el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '试听效果'),
          ),
          el('div', { class: 'field-control' }, sampleAudioBar),
        ) : null,
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '自动朗读法语'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: s.audio_autoplay !== false,
              onchange: (event) => this.save({ audio_autoplay: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'audio_autoplay' } }, s.audio_autoplay !== false ? '已开启' : '已关闭'),
          ),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '物理键盘重音快捷输入（零冲突）'),
            el('div', { class: 'field-desc' }, 'e/→é  e\\→è  a\\→à  e^→ê  c/→ç  oe/→œ（或 Alt+e/a/u/c），不影响省音符与逗号'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: (s.keyboard_shortcuts ?? s.accent_shortcuts) !== false,
              onchange: (event) => this.save({ keyboard_shortcuts: event.target.checked, accent_shortcuts: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'keyboard_shortcuts' } }, (s.keyboard_shortcuts ?? s.accent_shortcuts) !== false ? '已开启' : '已关闭'),
          ),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '答错主动重输确认'),
            el('div', { class: 'field-desc' }, '短文本拼写答错后先对照差异重输一遍正确形式，再进入下一题（仍可单题跳过）'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: s.type_to_confirm !== false,
              onchange: (event) => this.save({ type_to_confirm: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'type_to_confirm' } }, s.type_to_confirm !== false ? '已开启' : '已关闭'),
          ),
        ),
      ) : null,

      showGroup('lessons') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, '课程解锁'),
        this.lessons(),
      ) : null,

      showGroup('ai') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, 'AI 与 API Key（Gemini / DeepSeek）'),
        el('p', { class: 'section-desc' },
          !llm.has_key
            ? '未配置任何 API Key（自由造句、听写生成与 AI 扩展题暂不可用）'
            : `当前主用：${llm.provider === 'deepseek' ? 'DeepSeek' : 'Gemini'} · ${llm.model}${llm.mode === 'mock' ? '（模拟模式）' : ''}${llm.vision_available === false ? ' · 仅文本（手写拍照需 Gemini）' : ''}`),
        el('div', { class: 'field-row', style: 'margin-bottom:14px' },
          el('div', {},
            el('div', { class: 'field-label' }, '模型通道偏好'),
            el('div', { class: 'field-desc' }, '文本任务在主通道失败或熔断时自动切换到另一家备用通道；手写听写照片固定走 Gemini。'),
          ),
          el('div', { class: 'pill-strip', role: 'radiogroup', 'aria-label': '模型通道偏好' },
            ...[
              ['auto', '自动容灾（优先 Gemini）'],
              ['gemini', '优先 Gemini'],
              ['deepseek', '优先 DeepSeek'],
            ].map(([value, label]) => el('button', {
              class: `pill-btn${(s.llm_provider || 'auto') === value ? ' active' : ''}`,
              type: 'button',
              'aria-pressed': (s.llm_provider || 'auto') === value ? 'true' : 'false',
              onclick: () => this.save({ llm_provider: value }),
            }, label)),
          ),
        ),
        this.keySection(llm),
        el('div', { class: 'radio-group', style: 'margin-top:18px' },
          el('label', { class: 'radio-option' },
            el('input', {
              type: 'radio', name: 'llm_mode', value: 'auto', checked: s.llm_mode === 'auto',
              onchange: () => this.save({ llm_mode: 'auto' }),
            }),
            el('span', {}, el('strong', {}, '自动使用 AI（默认）')),
          ),
          el('label', { class: 'radio-option' },
            el('input', {
              type: 'radio', name: 'llm_mode', value: 'disabled', checked: s.llm_mode === 'disabled',
              onchange: () => this.save({ llm_mode: 'disabled' }),
            }),
            el('span', {}, el('strong', {}, '仅本地，不调用 AI')),
          ),
        ),
        llm.privacy ? el('div', { class: 'prompt-hint', style: 'margin-top:14px' },
          el('span', {}, llm.privacy)) : null,
      ) : null,

      showGroup('data') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, '数据'),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '导出备份'),
          ),
          el('button', { class: 'btn', type: 'button', onclick: () => this.exportData() },
            el('span', { html: icon('download', 16) }), '导出 JSON'),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '导入备份'),
          ),
          el('label', { class: 'btn', for: 'import-file' },
            el('span', { html: icon('upload', 16) }), '选择文件'),
        ),
        el('input', {
          class: 'file-input', type: 'file', id: 'import-file', accept: '.json,application/json',
          onchange: (event) => { this.importData(event.target.files?.[0]); event.target.value = ''; },
        }),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '重置进度'),
            el('div', { class: 'field-desc' }, '清空学习记录并恢复初始进度。'),
          ),
          el('button', { class: 'btn btn-danger', type: 'button', onclick: () => this.resetProgress() },
            el('span', { html: icon('trash', 16) }), '重置进度'),
        ),
      ) : null,

      showGroup('data') ? el('section', { class: 'card settings-section' },
        el('h2', { class: 'section-title' }, '开发者选项'),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '显示调试抽屉'),
            el('div', { class: 'field-desc' },
              debug.server_enabled ? '后端调试已开启' : '后端调试未开启'),
          ),
          el('label', { class: 'switch' },
            el('input', {
              type: 'checkbox', checked: Boolean(s.debug_enabled),
              onchange: (event) => this.save({ debug_enabled: event.target.checked }),
            }),
            el('span', { class: 'switch-track' }),
            el('span', { dataset: { settingLabel: 'debug_enabled' } }, s.debug_enabled ? '已开启' : '已关闭'),
          ),
        ),
        el('div', { class: 'field-row' },
          el('div', {},
            el('div', { class: 'field-label' }, '内容覆盖'),
            el('div', { class: 'field-desc' },
              `词条 ${this.ctx.state.bootstrap.content.words_total} · 选词 ${this.ctx.state.bootstrap.content.cloze_items} · 连词 ${this.ctx.state.bootstrap.content.word_order_items}`),
          ),
          el('a', { class: 'btn btn-sm', href: '?debug=1' }, '打开调试页'),
        ),
      ) : null,

      showGroup('data') ? this.accessTokenSection() : null,
      showGroup('data') ? this.errorDiagnosticsSection() : null,
    ].filter(Boolean);

    const body = el('div', { class: 'page' },
      pageHead({
        eyebrow: '设置',
        title: '学习设置',
      }),
      categoryBar,
      ...sectionsList,
    );

    this.container.replaceChildren(body);
  }

  accessTokenSection() {
    const conn = getConnectionConfig();
    const version = this.ctx.state.bootstrap?.content?.version || '';
    const desc = el('p', { class: 'section-desc' },
      `当前服务：同源网页${version ? ` · v${version}` : ''} · 口令：${conn.token ? '已配置' : '未设置（本机默认免口令）'}`);

    return el('section', { class: 'card settings-section' },
      el('h2', { class: 'section-title' }, '访问口令（局域网 / 自建服务可选）'),
      desc,
      el('div', { class: 'field-row' },
        el('div', {},
          el('div', { class: 'field-label' }, '访问口令（APP_ACCESS_TOKEN）'),
          el('div', { class: 'field-desc' }, '启用 ALLOW_LAN 局域网分享或 Docker 自建时，若服务端配置了 APP_ACCESS_TOKEN，可在此填写访问口令。'),
        ),
        el('button', {
          class: 'btn btn-sm', type: 'button',
          onclick: () => openTokenModal({ onSaved: () => this.render() }),
        }, '配置口令'),
      ),
    );
  }

  errorDiagnosticsSection() {
    const countDesc = el('p', { class: 'section-desc' }, '');
    const listWrap = el('div', {
      style: 'margin-top:12px;max-height:260px;overflow-y:auto;display:flex;flex-direction:column;gap:8px',
    });

    const renderList = () => {
      const logs = getClientErrorLogs();
      countDesc.textContent = logs.length
        ? `最近自动保存了 ${logs.length} 条脱敏错误日志（即使刷新或重启 App 也不会丢失）。`
        : '暂无错误日志。遇到网络错误、更新失败或脚本异常时会自动保存在本地。';
      if (!logs.length) {
        listWrap.replaceChildren(el('div', { class: 'small muted' }, '一切正常，暂无待排查错误。'));
        return;
      }
      const items = logs.slice(0, 25).map((entry) => {
        const hasDetail = entry.detail && Object.keys(entry.detail).length > 0;
        return el('div', {
          class: 'card-tight',
          style: 'padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)',
        },
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'badge badge-partial' }, entry.category || 'error'),
          entry.route ? el('span', { class: 'badge' }, entry.route) : null,
          el('span', { class: 'tiny muted' }, String(entry.ts || '').replace('T', ' ').slice(0, 19)),
        ),
        el('div', { class: 'small', style: 'margin-top:4px;word-break:break-word' }, entry.message || '(无描述)'),
        hasDetail
          ? el('details', { style: 'margin-top:4px' },
            el('summary', { class: 'tiny muted', style: 'cursor:pointer' }, '查看详情'),
            el('pre', {
              class: 'tiny',
              style: 'margin-top:4px;white-space:pre-wrap;word-break:break-all;background:var(--surface);padding:6px 8px;border-radius:6px;border:1px solid var(--line)',
            }, JSON.stringify(entry.detail, null, 2)),
          )
          : null);
      });
      listWrap.replaceChildren(...items);
    };

    this.refreshDiagList = () => {
      if (listWrap.isConnected) renderList();
    };
    renderList();

    const copyBtn = el('button', {
      class: 'btn btn-primary btn-sm',
      type: 'button',
      onclick: async () => {
        const conn = getConnectionConfig();
        const report = formatDiagnosticReport({
          webVersion: this.ctx.state.bootstrap?.content?.version || '',
          nativeVersion: '',
          baseUrl: conn.baseUrl || '',
        });
        const ok = await copyTextReliable(report);
        toast(ok ? '已复制诊断日志，可直接粘贴反馈' : '复制失败，请使用导出 JSON', { type: ok ? 'ok' : 'err' });
      },
    }, el('span', { html: icon('copy', 15) }), '一键复制诊断日志');

    const exportBtn = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      onclick: () => {
        const logs = getClientErrorLogs();
        const payload = JSON.stringify({ exported_at: new Date().toISOString(), entries: logs }, null, 2);
        const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `francais-error-log-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('已导出错误日志 JSON', { type: 'ok' });
      },
    }, el('span', { html: icon('download', 15) }), '导出 JSON');

    const clearBtn = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      onclick: () => {
        clearClientErrorLogs();
        renderList();
        toast('已清空本地错误日志', { type: 'ok' });
      },
    }, el('span', { html: icon('trash', 15) }), '清空日志');

    return el('section', { class: 'card settings-section' },
      el('h2', { class: 'section-title' }, '错误日志与诊断'),
      countDesc,
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:8px' },
        copyBtn, exportBtn, clearBtn,
      ),
      listWrap,
    );
  }
}
