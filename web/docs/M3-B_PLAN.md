# M3-B 实施计划：动词独立 FSRS、离线语境变位与碎片微冲刺总入口

> 本文档为 M3-A（Schema v20）落地并全量验通后的独立可执行工程规格，随时可调用直接执行。
> **前置基线**：M3-A 已落地的核心能力——[`web/server/fsrs.mjs`](../server/fsrs.mjs)（FSRS-Lite 曲线、抗噪耗时分级）、[`web/server/tts.mjs`](../server/tts.mjs)（`audio_cache/` 永久词池 + `audio_cache/sentences/` 有界 LRU 池）、[`web/server/word-plan.mjs`](../server/word-plan.mjs)（软反聚类、L98 独立作用域、60/40 分层、课后摸底）。

---

## 一、核心目标

1. **动词独立 FSRS（`user_verb_state`）**：将动词变位从“仅手动抽题 / 全量一次性轰炸”升级为按 `(verb_id, person, mood, tense)` 颗粒度的独立 FSRS 记忆调度，彻底避免与单词卡 `user_word_state` 互相污染。
2. **100% 离线确定性动词语境变位（`sentence_conjugation`）**：不依赖 LLM API Key，基于已解锁 A1 词汇生成经过 `content.checkFrench()` 校验的确定性法语微语境填空句（答完按需点播句音，走 `sentences/` 有界 LRU 缓存）。
3. **碎片微冲刺统一编排（`2m / 5m / 10m`）**：在前端提供适配 2–5 分钟碎片时间的主控入口（支持断点续练、通勤静音/免打字开关、峰终定律纯重排、短冲刺错题重排上限封顶与每日碎片能量条）。

---

## 二、已知风险、盲区与架构硬约束

| 风险 / 盲区 | 工程硬对策 |
|---|---|
| **首日动词卡片雪崩**：库内 64 动词 × 6 人称 = 384 张变位卡，若迁移后全部到期会瞬间叠加到主课程复习队列造成崩溃 | **惰性激活（Lazy Activation） + 历史平滑回填**：仅用现有 `conjugation_answers` 历史记录回填已练过的人称状态（按最后作答时间错峰算 `due_at`）；未练过的动词留在“待激活池”，每日最多惰性注入 **2–4 张** 新动词人称卡，优先第 3 组高频不规则动词（`être / avoir / aller / faire / prendre / pouvoir / vouloir`）。 |
| **第 1 组 `-er` 规则动词机械刷屏**：如 `parler / travailler` 机械刷满 6 个人称性价比低 | 对第 1 组常规 `-er` 动词启用**代表人称抽样**（每次仅抽取 2 个人称如 `je / nous` 或 `tu / vous` 或 `il / ils`），答对即同步提升同规则组人称的初始稳定性，仅对含拼写变化规则的特殊 `-er`（`-ger`, `-cer`, `-eter`, `é_er`）保留完整覆盖。 |
| **依赖 LLM 现编造句导致无 Key 卡死或超纲词污染** | **100% 离线优先**：新建 `web/server/verb-sentences.mjs`，基于 A1 白名单（时间副词、常见代词、已学课次固定宾语）生成确定性模板，并在构造期统一经 `content.checkFrench(sentence, lexicon)` 二次把关，零 LLM 依赖。 |
| **动态造句音频撑爆磁盘或拖慢首题渲染** | 所有 `sentence_conjugation` 句子音频强制走 `scope: 'sentence'` 的有界 LRU 池（300 文件 / 25 MB / 30 天）；**严格禁止**会话启动时批量预取句子音频，仅在用户点击“听整句”时按需合成。 |
| **2 分钟（5 题）微冲刺被错题重排/跨模块切换撑爆** | 1. **`2m`（5 题）单域聚焦**：纯词汇或纯动词，0 次跨模块跳转；<br>2. **`5m`（10 题）两段平滑过渡**：前 7 题词汇（L1/L2 + 软反聚类）→ 后 3 题语境变位/最小对比收尾；<br>3. **峰终纯重排零注水**：只在已选出的 $N$ 题内部把提取概率 $R$ 最高者放第 1 题、次稳/刚攻克薄弱项放末尾，不额外塞水题；<br>4. **短冲刺重试封顶**：`maxRetriesAdded <= 2`，其余错题实时写库 `due_at = +10min` 顺延至下一次碎片冲刺；<br>5. **同词根去重**：若同一次冲刺词汇池已包含 `prendre`，动词段自动避开 `prendre`。 |
| **碎片途中关闭页面/切标签丢失进度** | 新增 SQLite `micro_sprint_sessions` 表持久化每步游标与进度，首页支持 2 小时内一键“继续未完成冲刺（如 3/10）”。 |
| **前端无原生 `<select>` / `location.reload()` 契约** | 所有时间档位、模式筛选均沿用 `.pill-strip` / `createDropdown()`（参考 [`web/public/js/ui.js`](../public/js/ui.js)），严守 [`web/tests/ui-contract.test.mjs`](../tests/ui-contract.test.mjs)。 |

---

## 三、分模块详细改动规格

### 1. 数据库迁移 v21 与备份版本同步
- **`[MODIFY]` [`web/server/db.mjs`](../server/db.mjs)** & **`[MODIFY]` [`web/scripts/backup-restore.mjs`](../scripts/backup-restore.mjs)**
  - `CURRENT_SCHEMA_VERSION = 21`（同步更新 `exportAll` / `importAll` 表白名单，确保 `user_verb_state` 与 `micro_sprint_sessions` 可备份恢复）。
  - **Migration v21 SQL**：
    ```sql
    CREATE TABLE IF NOT EXISTS user_verb_state (
      verb_id TEXT NOT NULL REFERENCES verbs(id) ON DELETE CASCADE,
      person TEXT NOT NULL,
      mood TEXT NOT NULL DEFAULT 'indicatif',
      tense TEXT NOT NULL DEFAULT 'présent',
      stability_days REAL NOT NULL DEFAULT 0.007,
      difficulty REAL NOT NULL DEFAULT 5.0,
      reps INTEGER NOT NULL DEFAULT 0,
      lapses INTEGER NOT NULL DEFAULT 0,
      due_at TEXT,
      last_review_at TEXT,
      activated_at TEXT,
      PRIMARY KEY (verb_id, person, mood, tense)
    );
    CREATE INDEX IF NOT EXISTS idx_uvs_due ON user_verb_state(due_at);

    CREATE TABLE IF NOT EXISTS micro_sprint_sessions (
      id TEXT PRIMARY KEY,
      preset TEXT NOT NULL,           -- '2m' | '5m' | '10m'
      scope TEXT NOT NULL DEFAULT 'course',
      options_json TEXT NOT NULL DEFAULT '{}',
      queue_json TEXT NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0,
      completed_count INTEGER NOT NULL DEFAULT 0,
      correct_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'finished' | 'abandoned'
      local_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sprint_active ON micro_sprint_sessions(status, updated_at);
    ```
  - **Migration v21 `run(db)` 历史回填**：
    - 查询 `conjugation_answers` 中每对 `(verb_id, person)` 的最近作答时间、历史正确次数与错误次数；
    - 仅对**实际被练习过**的 `(verb_id, person)` 插入 `user_verb_state`，按错题率初始化 `difficulty` 与错峰 `due_at`（不激活未练过的 250+ 张卡）。
  - `DEFAULT_SETTINGS` 新增：`daily_sprint_goal: 4`（每日 4 轮碎片冲刺能量条目标）。

### 2. 离线确定性动词语境引擎
- **`[NEW]` `web/server/verb-sentences.mjs`**
  - 提供纯离线确定性构造器 `buildVerbContextSentence({ verb, person, expectedForm, content, lexicon, rng })`：
    - 基于动词语义属性（及物饮食、移动、学习/交流、自反代动词等）与 A1 时间框架（`Aujourd'hui`, `Chaque matin`, `Le week-end`, `Maintenant`, `À l'université`）+ 安全代词/宾语，拼接完整 `___` 挖空句与对应中文译文；
    - 构造后必须经过 `content.checkFrench(fullSentence, lexicon).ok` 校验；若某冷门补充动词匹配不到带宾语框架，自动回落为干净的主语+时间副词确定性句式（如 `Maintenant, ___ (verb) ...`）或纯人称变位题，保证 **100% 不超纲、0 报错**；
    - 判分规则复用 [`web/server/grading.mjs`](../server/grading.mjs) 中 `gradeVerb` 对人称代词省音/重复主语错因标记（`subject` / `accent` / `spelling`）。

### 3. 动词独立 FSRS 调度扩展
- **`[MODIFY]` [`web/server/conjugation.mjs`](../server/conjugation.mjs)**
  - 引入 [`web/server/fsrs.mjs`](../server/fsrs.mjs)（`updateFsrsState`、`retrievability`、`classifyLatency`）。
  - `createSession()` 新增模式 `mode: 'smart_due'`（**「智能到期复习（推荐）」**）：
    1. 优先从 `user_verb_state` 中提取 `due_at <= now` 且未上锁课次的卡，按 $1 - R$ 紧急度降序排列；
    2. 不足配额时，从“已解锁/已学动词”惰性激活最多 `newVerbCap = 4` 张新卡（优先不规则第 3 组；第 1 组 `-er` 动词抽样 2 个人称）；
    3. 每题可选择附带 `sentence_conjugation` 语境题或传统人称表变位题。
  - `answerSession()` 提交变位作答后同步更新 `user_verb_state`（写回 `stability_days`, `difficulty`, `reps`, `lapses`, `due_at`），不改动 `user_word_state`。

### 4. 碎片微冲刺统一编排器与 API
- **`[NEW]` `web/server/sprint.mjs`**
  - 导出 `createSprintService({ db, content, wordPlanner, conjugation, fsrs, services, logger, now, today })`：
    - `startSprint({ preset = '5m', scope = 'course', silent = false, reviewOnly = false, focus = 'auto', ttsEnabled = false })`：
      - **`preset === '2m'`（5 题）**：单域聚焦（`focus: 'words' | 'verbs'`，默认按到期紧急度自动择一），零跨模块切换；
      - **`preset === '5m'`（10 题）**：7 题词汇（调用 M3-A `wordPlanner` 60/40 分层 + 软反聚类，若 `reviewOnly = false` 按配额包含新词）+ 3 题动词语境变位/最小对比；
      - **`preset === '10m'`（18 题）**：12 题词汇 + 4 题语境变位 + 2 题 L3 语境填词/自由造句。
      - **`silent = true`（通勤/静音免打字模式）**：强制跳过 `audio_mcq` / `audio_dictation` / 手写 `dictation`，全部映射为单手点选型题目（`mcq_fr_zh`、`mcq_zh_fr`、`gender_article_drill`、`contrast_pair`、`cloze`），并标注 `{ silent_capped_stage: true }` 提醒用户不计入 Stage 2 盲拼门控。
      - **Peak-End 纯重排**：对切片后的序列内部微调——首题选高可提取率（$R \ge 0.85$）卡热身，末题选次高可提取率卡正向收尾；**绝不追加额外题数**。
      - **同词根去重**：排好词汇后，动词段排除同 `lemma` 项。
    - `getActiveSprint()`：读取 2 小时内 `status = 'active'` 的断点记录与今日已完成冲刺轮数（`today_sprints / daily_sprint_goal`）。
    - `answerSprint({ sprintId, itemId, payload })`：
      - 逐题复用词/动各自的服务层判分与 FSRS 更新，同时刷新 `micro_sprint_sessions.cursor` 与 `completed_count`；
      - 错题在 `2m`/`5m` 内最多触发 **2 次**同轮延迟复测（间隔 `>= 2`），其余自动走数据库 10 分钟后下轮到期。
- **`[MODIFY]` [`web/server/api.mjs`](../server/api.mjs)**
  - 新增路由：
    - `GET /api/sprint/active`
    - `POST /api/sprint/start`
    - `POST /api/sprint/next`
    - `POST /api/sprint/answer`

### 5. 前端视图改造（微冲刺卡片 + 动词智能复习 + 首页重构）
- **`[NEW]` `web/public/js/views/sprint.js`**
  - 实现微冲刺答题界面（支持词汇题、最小对比、语境变位无缝衔接、进度胶囊、单手选项与“听整句”按需播放按钮 `scope: 'sentence'`）。
- **`[MODIFY]` `web/public/js/views/verbs.js`**
  - 动词页模式选择器新增**「智能到期复习（推荐 · FSRS）」**（使用自定义胶囊按钮，不用原生 `<select>`），并显示待到期人称卡数量与语境变位题干；答完后可点击朗读整句。
- **`[MODIFY]` `web/public/js/views/home.js`**（或当前路由主入口 [`web/public/js/app.js`](../public/js/app.js)）& **`[MODIFY]` `web/public/css/app.css`**
  - 在主页顶部置入**「碎片微冲刺」卡片**：
    - 若存在 `active` 断点会话，优先显示 **`继续未完成冲刺（X / Y 题）`**；
    - 三档一键启动：**`2 分钟 · 5 题`** / **`5 分钟 · 10 题（推荐）`** / **`10 分钟 · 18 题`**；
    - 两个轻量切换开关：**`静音免打字（通勤）`**、**`仅清积压不学新词`**；
    - **今日碎片能量条**（`已完成 k / 4 轮`，直接由数据库聚合，刷新页面不丢失）；
    - 原单词卡 / L98 补充名词专区 / 动词变位 / 活动练习入口保留在下方快捷区，完全兼容旧流程。

---

## 四、M3-B 验收与回归测试清单

1. **新增单测（接入 `web/package.json` `scripts.test`）**：
   - `web/tests/verb-fsrs.test.mjs`：
     - 验证 Migration v21 只回填历史有练习记录的 `user_verb_state`，未练动词保持惰性激活（无首日 180+ 到期雪崩）；
     - 验证 `-er` 规则动词代表人称抽样逻辑；
     - 验证 `verb-sentences.mjs` 生成的 64 动词微语境句 100% 通过 `content.checkFrench`（零超纲词）且与词汇总库 SRS 隔离。
   - `web/tests/sprint.test.mjs`：
     - 验证 `2m`（5 题，0 跨模块切换）、`5m`（10 题，词汇+动词过渡、同词根去重）、`10m`（18 题）；
     - 验证 Peak-End 纯重排后总数严格等于预设题数且首尾为高可提取率题；
     - 验证 `silent = true` 不出听力/手写打字题；
     - 验证短冲刺错题同轮最多追加 2 次，且刷新重载后 `/api/sprint/active` 能从准确游标断点续练。
2. **全量回归与静态检查**：
   - `node --test web/tests/verb-fsrs.test.mjs web/tests/sprint.test.mjs`
   - 既有核心测试（含 M3-A 的 `fsrs.test.mjs`、`m3a-planner.test.mjs`、`tts-lru.test.mjs`、`keyboard-shortcuts.test.mjs` 与 `ui-contract.test.mjs`、`refactor.test.mjs`）100% 通过；
   - `npm --prefix web run validate` 通过；
   - 所有 `.js` / `.mjs` 文件 `node --check` 零语法错误。
