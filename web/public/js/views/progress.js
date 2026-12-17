/** 进度：阶段分布、14天错因诊断与顽固词、课程进度、活动统计、最近复习。 */
import { get } from '../api.js';
import { el, icon, pageHead, errorBox, stageLabel, questionTypeLabel } from '../ui.js';
import { playFrench, getVoice, getSavedRate, stopActiveAudio } from '../audio.js';

const CATEGORY_CLS = {
  gender: 'diag-gender',
  accent: 'diag-accent',
  spelling: 'diag-spelling',
  verb_person: 'diag-verb',
  preposition: 'diag-prep',
};

export class ProgressView {
  constructor(ctx) {
    this.ctx = ctx;
    this.container = null;
    this.report = null;
    this.loading = true;
    this.error = null;
  }

  async mount(container) {
    this.container = container;
    this.render();
    await this.load();
  }

  unmount() {
    stopActiveAudio();
  }

  startWeakness(focusCategory = null) {
    this.ctx.cache.pendingStart = {
      mode: 'weakness',
      words: 10,
      focusCategory: focusCategory || null,
    };
    this.ctx.navigate('words');
  }

  async load() {
    this.loading = true;
    this.error = null;
    this.render();
    try {
      const { data } = await get('/api/progress');
      this.report = data;
    } catch (error) {
      this.error = error;
    } finally {
      this.loading = false;
      this.render();
    }
  }

  render() {
    if (this.loading) {
      this.container.replaceChildren(el('div', { class: 'page stack' },
        el('div', { class: 'skeleton skeleton-title' }),
        el('div', { class: 'skeleton skeleton-card' }),
        el('div', { class: 'skeleton skeleton-line' }),
      ));
      return;
    }
    if (this.error) {
      this.container.replaceChildren(el('div', { class: 'page' },
        pageHead({ eyebrow: '进度', title: '加载失败' }),
        errorBox(this.error, () => this.load()),
      ));
      return;
    }
    const report = this.report;
    const totalIntroduced = report.stages[0] + report.stages[1] + report.stages[2];
    const stageRows = [
      { key: 0, label: '阶段 0 · 新词', count: report.stages[0], cls: '' },
      { key: 1, label: '阶段 1 · 识别', count: report.stages[1], cls: 'gold' },
      { key: 2, label: '阶段 2 · 回忆', count: report.stages[2], cls: 'ok' },
    ];
    const diag = report.diagnostics || { window_days: 14, total_errors: 0, categories: [], stubborn_words: [], can_start_weakness: false };
    const ttsAvailable = Boolean(this.ctx.state.bootstrap?.tts?.available);

    const diagCard = el('div', { class: 'card' },
      el('div', { class: 'row-between', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        el('div', {},
          el('h2', { class: 'section-title' }, `近 ${diag.window_days || 14} 天错因诊断`),
          el('p', { class: 'section-desc' },
            diag.total_errors > 0
              ? `共记录 ${diag.total_errors} 次错误（含单词、变位、介词/量词活动）；点击任意错因可定向加练`
              : '最近 14 天暂无错误记录，保持得很好！仍可基于历史难点发起巩固。'),
        ),
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          id: 'start-weakness-btn',
          disabled: !diag.can_start_weakness,
          onclick: () => this.startWeakness(null),
        }, el('span', { html: icon('sparkle', 16), 'aria-hidden': 'true' }), '5 分钟错题强化 (10 题)'),
      ),
      el('div', { class: 'bar-chart diag-chart', style: 'margin-top:12px' },
        ...(diag.categories || []).map((cat) => {
          const rowCls = CATEGORY_CLS[cat.key] || '';
          const clickable = cat.count > 0 && diag.can_start_weakness;
          return el('button', {
            class: `diag-bar-row ${clickable ? 'clickable' : ''}`.trim(),
            type: 'button',
            disabled: !clickable,
            title: clickable ? `点击只练「${cat.label}」类错题（10 题）` : '近 14 天暂无此类错题',
            onclick: () => this.startWeakness(cat.key),
          },
          el('span', { class: 'diag-cat-name' }, cat.label),
          el('div', { class: 'track' },
            el('div', { class: `fill ${rowCls}`, style: `width:${cat.pct || 0}%` }),
          ),
          el('span', { class: 'diag-cat-val mono' }, `${cat.count} 次 · ${cat.pct}%`));
        }),
      ),
    );

    const stubbornCard = el('div', { class: 'card fluide-table-card' },
      el('div', { class: 'fluide-table-head' },
        el('div', {},
          el('h2', { class: 'section-title' }, 'Top 10 顽固词'),
          el('p', { class: 'tiny muted', style: 'margin-top:2px' }, '综合近 14 天错次与历史遗忘次数（lapses）自动排序'),
        ),
      ),
      (diag.stubborn_words || []).length
        ? el('div', { class: 'table-wrap' },
          el('table', { class: 'fluide-table stubborn-table' },
            el('thead', {}, el('tr', {},
              el('th', {}, '法语'), el('th', {}, '中文与课次'), el('th', {}, '错次 / 遗忘'), el('th', {}, '主要错因'), el('th', {}, '下次复习'),
            )),
            el('tbody', {},
              ...diag.stubborn_words.map((item) => el('tr', {},
                el('td', {},
                  el('div', { class: 'row', style: 'gap:6px;align-items:center' },
                    el('span', { lang: 'fr', style: 'font-family:var(--fr);font-weight:700' }, item.answer_display || item.lemma),
                    ttsAvailable && item.audio?.text ? el('button', {
                      class: 'btn btn-quiet btn-sm',
                      type: 'button',
                      style: 'min-height:28px;padding:2px 7px',
                      'aria-label': `试听 ${item.lemma}`,
                      onclick: () => playFrench({
                        text: item.audio.text,
                        hAspire: Boolean(item.audio.h_aspire),
                        voice: getVoice(this.ctx),
                        rate: getSavedRate(this.ctx),
                      }),
                    }, el('span', { html: icon('volume', 14), 'aria-hidden': 'true' })) : null,
                  ),
                ),
                el('td', {}, `${item.sense_zh || ''} · L${item.lesson_id}`),
                el('td', { class: 'mono' }, `${item.wrong_14d} 错 / ${item.lapses} 遗忘`),
                el('td', {}, el('span', { class: `badge ${item.top_error_category === 'gender' ? 'badge-l2' : item.top_error_category === 'accent' ? 'badge-partial' : 'badge-bad'}` }, item.top_error_label)),
                el('td', { class: 'muted mono tiny' }, item.due_label || '—'),
              )),
            ),
          ),
        )
        : el('div', { style: 'padding:18px 20px' },
          el('p', { class: 'muted small' }, '当前没有高遗忘顽固词，继续保持！')),
    );

    const stageDistCard = el('div', { class: 'card' },
      el('div', { class: 'row-between', style: 'margin-bottom:10px' },
        el('h2', { class: 'section-title' }, '词汇阶段分布'),
        el('span', { class: 'badge mono' }, `共 ${totalIntroduced} 词`),
      ),
      el('div', { class: 'bar-chart' },
        ...stageRows.map((row) => el('div', { class: 'bar-row' },
          el('span', { class: 'muted' }, row.label),
          el('div', { class: 'track' },
            el('div', { class: `fill ${row.cls}`, style: `width:${totalIntroduced ? Math.round((row.count / totalIntroduced) * 100) : 0}%` }),
          ),
          el('b', { class: 'mono' }, String(row.count)),
        )),
      ),
    );

    const activitySummaryCard = el('div', { class: 'card' },
      el('h2', { class: 'section-title', style: 'margin-bottom:12px' }, '专项活动累计'),
      el('div', { class: 'stat-grid', style: 'grid-template-columns:repeat(3,minmax(0,1fr))' },
        el('div', { class: 'stat' }, el('div', { class: 'stat-value mono' }, report.activity.items), el('div', { class: 'stat-label' }, '题库条目')),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value mono' }, report.activity.attempts), el('div', { class: 'stat-label' }, '作答次数')),
        el('div', { class: 'stat ok' }, el('div', { class: 'stat-value mono' }, report.activity.correct), el('div', { class: 'stat-label' }, '答对')),
      ),
    );

    const lessonsCard = el('div', { class: 'card fluide-table-card' },
      el('div', { class: 'fluide-table-head' },
        el('h2', { class: 'section-title' }, '主课程进度总览'),
      ),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'fluide-table' },
          el('thead', {}, el('tr', {},
            el('th', {}, '课次'), el('th', {}, '状态'), el('th', {}, '已学'), el('th', {}, '阶段 1 比例'), el('th', {}, '解锁方式'),
          )),
          el('tbody', {},
            ...(report.lessons || []).map((lesson) => el('tr', {},
              el('td', {}, el('strong', { style: 'font-family:var(--fr)' }, lesson.title), el('span', { class: 'muted tiny', style: 'margin-left:8px' }, lesson.theme)),
              el('td', {}, el('span', { class: `badge ${lesson.unlocked ? 'badge-ok' : ''}` }, lesson.unlocked ? '已解锁' : '未解锁')),
              el('td', { class: 'mono' }, `${lesson.introduced} / ${lesson.word_count}`),
              el('td', {},
                el('div', { class: 'fluide-progress-cell' },
                  el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: `width:${lesson.progress}%` })),
                  el('span', { class: 'tiny mono muted' }, `${lesson.progress}%`),
                ),
              ),
              el('td', { class: 'tiny muted' }, lesson.unlock_source === 'manual' ? '手动' : lesson.unlock_source === 'auto' ? '自动' : lesson.unlocked ? '默认' : '—'),
            )),
          ),
        ),
      ),
    );

    const recentCard = el('div', { class: 'card fluide-table-card' },
      el('div', { class: 'fluide-table-head' },
        el('h2', { class: 'section-title' }, '最近复习记录'),
      ),
      (report.recent || []).length
        ? el('div', { class: 'table-wrap' },
          el('table', { class: 'fluide-table' },
            el('thead', {}, el('tr', {},
              el('th', {}, '日期'), el('th', {}, '词'), el('th', {}, '题型'), el('th', {}, '结果'), el('th', {}, '阶段'),
            )),
            el('tbody', {},
              ...report.recent.map((row) => el('tr', {},
                el('td', { class: 'mono tiny muted' }, row.local_date || ''),
                el('td', { lang: 'fr', style: 'font-family:var(--fr);font-weight:600' }, row.lemma || row.word_id),
                el('td', {}, questionTypeLabel(row.question_type) || row.question_type || ''),
                el('td', {}, el('span', { class: `badge ${row.correct ? 'badge-ok' : 'badge-bad'}` }, row.correct ? '✓ 正确' : '✗ 错误')),
                el('td', { class: 'tiny muted' }, stageLabel(row.stage_after)),
              )),
            ),
          ),
        )
        : el('div', { style: 'padding:18px 20px' },
          el('p', { class: 'muted small' }, '还没有复习记录。去“单词”开始第一轮吧。')),
    );

    const body = el('div', { class: 'page stack' },
      pageHead({
        eyebrow: '进度与诊断',
        title: '学习进度总览',
        actions: el('div', { class: 'row', style: 'gap:8px' },
          el('button', { class: 'btn btn-sm', type: 'button', onclick: () => this.load() }, '刷新数据'),
          el('a', { class: 'btn btn-primary btn-sm', href: '#/words' }, '去复习单词'),
        ),
      }),

      el('div', { class: 'stat-grid' },
        el('div', { class: 'stat accent' }, el('div', { class: 'stat-value mono' }, `${report.progress?.new_words_today ?? 0}/${report.progress?.daily_new_goal ?? 10}`), el('div', { class: 'stat-label' }, '今日新词')),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value mono' }, report.progress?.total_learned ?? totalIntroduced), el('div', { class: 'stat-label' }, '累计学习')),
        el('div', { class: 'stat ok' }, el('div', { class: 'stat-value mono' }, report.progress?.mastered_total ?? report.sentence_ready), el('div', { class: 'stat-label' }, '已掌握')),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value mono' }, report.practice), el('div', { class: 'stat-label' }, '错题加练')),
      ),

      el('div', { class: 'words-hero-grid' },
        stageDistCard,
        activitySummaryCard,
      ),

      diagCard,
      stubbornCard,
      lessonsCard,
      recentCard,
    );
    this.container.replaceChildren(body);
  }
}
