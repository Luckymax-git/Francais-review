# 法语学习与间隔重复复习平台（`web/` 技术手册）

单用户、本地运行的法语学习 Web 应用（配套《新经典法语 1》L1–L9 + L98 补充名词 + L99 补充动词），采用 **Node.js ≥ 22.5 原生 `node:sqlite`** + **原生 ES Module SPA** + **Edge Neural / Piper 法语 TTS**。无任何第三方 Node 运行时依赖，SQLite 为唯一运行时权威数据源（当前 **Schema v21**）。

---

## 快速开始

### 环境要求
- **Node.js ≥ 22.5**（使用内置 `node:sqlite` 与 `node --test`）
- 无需执行 `npm install`

### 启动

```bash
cd web
npm start
```

Windows 可双击 `start.bat`，macOS / Linux 可运行 `./start.sh`。

- 学习端：<http://127.0.0.1:8123>
- 管理员后台：<http://127.0.0.1:8123/admin>（首次使用需设置管理员密码）

首次启动会自动检查运行环境（`runtime-check.mjs`）、执行 SQLite 迁移至 Schema v21（空库从 `data/*.json` 播种并初始化前 4 课熟词与开放 L5/L6；已有库仅做增量迁移，绝不覆写学习状态），随后执行 `PRAGMA optimize`。

```bash
APP_PORT=8124 npm start            # 自定义端口
APP_DB=/path/to/app.db npm start   # 自定义数据库路径
ALLOW_LAN=1 APP_HOST=0.0.0.0 npm start  # 显式授权局域网监听（/admin 仍只允许本机访问）
```

---

## 学习端五大栏目（`#/words`、`#/sprint`、`#/verbs`、`#/activities`、`#/progress`、`#/settings`）

### 1. 单词（`#/words`）与 FSRS-Lite 记忆引擎
- **一卡一义项**：同形异义词独立建卡（如 `le tour` / `la tour`）。
- **记忆调度引擎（`fsrs.mjs` + `srs.mjs`）**：
  - **FSRS-Lite（默认）**：使用 FSRS-4.5 标准权重维护连续稳定性 `stability_days`（最高 180 天）和难度 `difficulty`（1.0–10.0），按目标记忆保留率（`0.85` / `0.88` / `0.92`）反算最佳到期时间 `due_at`。
  - **Legacy 双轨兼容**：可在设置页切回 9 档固定间隔（`10m → 1d → 2d → 4d → 7d → 15d → 30d → 60d → 120d`）。
  - **切屏抗噪耗时分级（`classifyLatency`）**：前端记录聚焦活跃毫秒数 `active_ms`，切屏/失焦（`latency_valid = 0`）或超过 25 秒的外部打断不计入速度判定；绝不把答对改成答错。
  - **Minor slip 温和衰减**：已有稳定性的词仅因重音或空格失误答错时温和下调稳定性，不做断崖重置。
- **阶段体系与分层题型（`questions.mjs` / `morphology-questions.mjs` / `duolingo-questions.mjs`）**：
  - **阶段 0（新词）**：支持**首遇语境探索（`context_discover`）**——有真线索例句时先在句中高亮生词四选一猜词义，再展开词卡与脱离句子校验；关闭或无句词自动走经典呈现 → L1 识别 → L2 本轮巩固三段式。
  - **阶段 1（识别）→ 阶段 2（回忆）**：覆盖中→法/法→中四选一、听音辨义（`audio_mcq`）、听音默写（`audio_dictation`，短同音功能词如 `en/on/un/à` 等自动屏蔽以防歧义）、词块拼词（`tile_spell`）、词义快配（`match_pairs`）、性数与限定词（`gender_article_drill`）、词形变化（`form_transform`）、默写（`dictation`）、选词填空（`cloze`）、连词成句（`word_order`）、语境填词（`context_fill`）、中翻法（`translate`）、自由造句（`free_write`）。
  - 答错触发字符级拼写差异对照（`diff.js`）与主动拼写巩固（Type-to-Confirm），并由错题重排（`scheduleRetryInQueue`）确保间隔至少 2–3 题（每会话重试上限受控）。
- **主课程（L1–L9）与第 98 课补充名词独立专区**：
  - 首页将**主课程学习区**与 **L98 补充名词专区（257 词，21 个生活分类）**完全隔离为两个入口（`scope = 'course' | 'l98'`），各用各自词数、到期待复习数与新词池，互不串队列；全库混合（`scope = 'auto'`）时保持教材新词优先级高于 L98。
  - **课后摸底速通（`mode: 'triage'`）**：针对同步上线下法语课的学习者，跳过呈现直接出 `triage_mcq` 盲测分级；熟词采用 **错峰分布（`staggeredTriageDue`）** 均匀铺散在 1.5–4.5 天内防止复习海啸，盲区词立即入 L1 巩固。
- **课次连续解锁**：前四课（L1–L4）预置为熟词，第 5–6 课初始开放；第 7 课起必须前一课全部教材生词首次学习后才自动解锁（`ensureLessonUnlocks`），第 98 课不影响教材课次解锁链。

### 2. 碎片化微冲刺（`#/sprint` 与首页 Hero 卡片）
由 `server/sprint.mjs` 统一编排单词、动词语境变位与 L3 产出题，配合 `micro_sprint_sessions` SQLite 表实现无损断点续练：
- **三档预设**：
  - `2m`：**5 题单焦点**（只取单词，或单词空时只取动词，0 领域切换税）；
  - `5m`：**10 题两段平滑过渡**（7 词 + 3 动词，保持词在前、动词在后）；
  - `10m`：**18 题全交错**（12 词 + 4 动词 + 2 道 L3/产出题，按节奏交织）。
- **通勤静音模式（`silent: true`）**：单词严格过滤为纯点击题型（禁听音与默写），动词全部转为 `verb_mcq` 4 选 1 变位快选。
- **峰终原则纯重排（`applyPeakEndOrder`）**：纯排列（输出长度严格等于输入，0 额外凑数题），第 1 题优先高把握热身题、最后 1 题保留高把握收尾题。
- **跨切片词元去重与重试上限**：动词切片排除同局已选单词原形；单局错题重排硬上限 `MAX_SPRINT_RETRIES = 2`。
- **每日微冲刺能量条**：设置项 `daily_sprint_goal` 默认 `4`（支持 `1–20`），在首页 Hero 卡片与微冲刺页实时展示完成进度。
- **接口**：`GET /api/sprint/active`、`POST /api/sprint/start`、`POST /api/sprint/next`、`POST /api/sprint/answer`、`POST /api/sprint/abandon`。

### 3. 动词变位与独立 FSRS 调度（`#/verbs`）
- **独立 FSRS 状态表（`user_verb_state`）**：按 `(verb_id, person)` 跟踪，Migration v21 仅从历史 `conjugation_answers` 懒加载回填实际练过的组合（不预建 384 张积压卡）；任何动词练习**均不修改** `user_word_state`。
- **四种模式**：
  - **智能到期推荐（`smart_due`）**：优先安排遗忘曲线可提取度 `R` 最低的到期卡片；懒加载引入新卡时优先第 3 组不规则动词，纯规则无音变第一组 `-er` 动词（`isRegularFirstGroupSimple`）仅采样 2 个代表性人称（`je` / `nous`），而 `-ger` / `-cer` / `-yer` / `-eler` / `-eter` / `-e_er` / `-é_er` 与自反动词仍保留完整 6 人称覆盖；自动去重跨课同形动词（L8/L99 的 `pouvoir`/`prendre`）与已上锁课次。
  - **抽查（18 题） / 全部顺序 / 全部打乱**：保持芯片（chip）多选、1er/2e/3e 分组、托盘与 200ms 防抖多维搜索（`GET /api/conjugation/verbs?q=`）；手动预习未学动词时不污染 `user_verb_state`。
- **100% 离线确定性语境造句引擎（`verb-sentences.mjs`）**：为库内全部 64 个动词提供 A1 语境填充句，自动处理省音（如 `J'___` 对 `aimer`，`Je ___` 对 `haïr`/`s'appeler`）并通过 `content.checkFrench`（目标变位白名单 + 脚手架降级）确保不超纲；答后支持**按需**整句发音（`scope: 'sentence'`，不预取）。

### 4. 多活动系统（`#/activities`）
通过 `ACTIVITY_IDS = ['prepositions', 'measure-words']`（`server/activities.mjs` + `activity-quality.mjs`）提供隔离的多活动能力，各自拥有独立 `/api/activities/:id/*` 接口与 `activity_seen` 去重记录：
- **介词填空（`prepositions`）**：
  - 36 道静态校验种子题（`data/prepositions_seed.json`）兜底，支持管理端动态增删启用介词及权重（总和 100%，最大余数法分配）；
  - 后台 10 题批量预出题（`activity_buffer`：目标 `10` / 低水位 `5` / 批次 `10` / 上限 `20`），只携带 30–50 个确定性抽样候选词（P5）与 5 个输出字段，逐题本地校验（8–18 词、复杂结构 ≥30%、Jaccard/3-gram/中文近重复阈值 `0.75`、近 20 题 `frame_signature` 与介词+核心名词去重）。
- **量词填空（`measure-words`）**：
  - 内置 13 个高频法语量词（`bouteille / canette / boîte / paquet / assiette / bol / tasse / verre / sachet / barquette / morceau / tranche / part`）与 39 道离线种子题（`data/measure_words_seed.json`），无 LLM 即可立即作答；严格区分 `un/une` 冠词性别匹配与重音。

### 5. 学习进度与错因诊断闭环（`#/progress`）
- **阶段分布 & 课次进度**：实时统计各阶段（新词 / 识别 / 回忆 / 已掌握）及每日目标达成。
- **14 天跨栏目错因诊断（`word-plan.mjs` `computeErrorDiagnostics`）**：跨单词、动词变位与活动汇总 5 大错因类别（性数/省音、重音、拼写、动词人称、介词）及 Top 10 顽固词，并支持点击一键开启针对性错题强化（`mode: 'weakness'`，混编 `contrast_pair` 最小对比辨析题，未到期词走 `practice = true` 保护 SRS）。

### 6. 法语语音系统（`server/tts.mjs` + `french-speech.mjs` + `public/js/audio.js`）
- **双引擎调度**：
  - 主引擎：Microsoft Edge Neural **严格单语法语声线**（`fr-FR-DeniseNeural` / `fr-FR-HenriNeural` / `fr-FR-EloiseNeural`，禁 `MultilingualNeural` 以防短词跨语种误判），8 秒严格超时。
  - 离线兜底：本地 Piper 神经语音模型（`fr_FR-siwis-medium.onnx`），通过 `web/.tts-venv` 与 `scripts/tts_worker.py` 常驻通信。
- **四档混合变速**：`0.65x`（基于 `0.8x` 慢速变调）/ `0.80x`（原生教学慢速）/ `1.00x`（原生常速）/ `1.15x`；单实例播放防串音；`R`/`Alt+R` 重播、`[`/`]` 快捷键切速。
- **双池磁盘缓存**：
  - **单词永久池（`audio_cache/`）**：支持会话开始时自动后台预取（`prefetchAudio`）；
  - **句子有界 LRU 池（`audio_cache/sentences/`）**：默认上限 300 条（超限自动 LRU 驱逐旧音频），仅在用户点击整句朗读（`scope: 'sentence'`）时按需合成，绝不自动预取。

---

## 管理员模式（`/admin`）

独立页面（<http://127.0.0.1:8123/admin>），仅允许本机回环访问与同源 + `X-Requested-With` 写请求，内置强参数 `crypto.scrypt`（`N=32768, r=8, p=1`）密码鉴权、登录失败限流、审计日志与 2 秒 SSE 实时看板（断线自动降级 5 秒轮询）：
- **课次管理与学习锁**：归档（软删除）/ 恢复（保留 SRS 历史）、影响预览、学习锁（`lock` / `unlock`，仅暂停排题且可完成当前会话）；
- **词库导入与 `natural_key` 幂等合并**：5 列 Anki CSV（`课次,课内序号,法语,词性,中文`）预览/单事务提交；以 `sha1(lesson|norm_lemma|pos)` 作为合并主键并追踪 `former_natural_keys`，修订词形/词性后重导入仍可继承学习进度；
- **后台 AI 自动补全队列**：异步补全缺失性别、阴性、`h aspiré`、中文语境与例句，保留字段来源（`csv` / `admin` / `ai_accepted`）与二次规则校验；
- **专有管理工具**：`#/lesson/:id/words` 课内词条编辑抽屉、主有形容词语境编辑器与推导校验、补充动词（L99）AI 六式生成与编辑、L98 补充名词（`#/nouns`）21 分类管理、多活动权重/质量观测与种子重播（`/admin/seed/compare` & `/apply`）。

---

## 后端模块架构（`web/server/`）

| 模块 | 职责 |
|---|---|
| `index.mjs` / `runtime-check.mjs` | 服务启动、Node ≥ 22.5 与目录/主机安全校验 |
| `api.mjs` | HTTP / SSE 路由分发与写接口同源守卫 |
| `services.mjs` | 应用核心服务聚合（单词会话、判分、设置、导入导出、引导数据） |
| `db.mjs` | SQLite 建表与迁移（v1–v21）、进度重算、状态读写 |
| `fsrs.mjs` / `srs.mjs` | FSRS-Lite 引擎、抗噪耗时分级、错峰分发、Legacy 双轨映射与阶段判定 |
| `word-plan.mjs` | 单词排题计划（新词/复习/混合/摸底/错题强化）、防聚集与错因诊断 |
| `sprint.mjs` | 碎片化微冲刺队列编排、静音转换、峰终重排、重试上限与 SQLite 持久化 |
| `conjugation.mjs` / `verb-sentences.mjs` / `verb-legacy.mjs` | 动词表、FSRS `smart_due` 调度、离线全库语境句、变位会话管理 |
| `questions.mjs` / `morphology-questions.mjs` / `contrast-questions.mjs` / `duolingo-questions.mjs` | 15+ 题型构造器、真线索首遇句筛选与干扰项策略 |
| `grading.mjs` / `nouns.mjs` / `possessive.mjs` / `text.mjs` | 规范化判分、零宽字符剥离、名词冠词接受集、主有语境推导、错因诊断 |
| `activities.mjs` / `activity-quality.mjs` | 多活动注册表（介词/量词）、批量预取缓冲、复杂度与近重复质量闸门 |
| `content.mjs` / `eligibility.mjs` / `wordmeta.mjs` / `pos-schema.mjs` | 静态/动态词表装载、`checkFrench()` 不超纲校验、单一准入判决与词性矩阵 |
| `tts.mjs` / `french-speech.mjs` / `french-inflection.mjs` | Edge + Piper 法语 TTS 调度、双池 LRU 缓存、法语连诵与省音规格 |
| `llm.mjs` / `llm-policy.mjs` / `secrets.mjs` | 分级并发信号量与分账预算、AES-256-GCM Key 加密、缓存与熔断 |
| `admin.mjs` / `logger.mjs` / `utils.mjs` | 管理员认证/看板/导入/审计、结构化 JSONL 日志、公共工具与 LRU 缓存 |

---

## 环境变量与配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `APP_PORT` | `8123` | HTTP 监听端口 |
| `APP_HOST` | `127.0.0.1` | HTTP 监听地址（非回环地址须设 `ALLOW_LAN=1`） |
| `APP_DB` | `data/app.db` | SQLite 数据库文件路径 |
| `APP_TIMEZONE` | `Asia/Shanghai` | 日界线时区 |
| `APP_DEBUG` / `APP_DEBUG_VERBOSE` | 关闭 | 开启调试端点/SSE 日志或完整脱敏调试输出 |
| `APP_SECRET` | 自动生成 `.master.key` | API Key 加密主密钥来源 |
| `GEMINI_API_KEY` / `LLM_API_KEY` / `OPENAI_API_KEY` | 无 | 环境变量回退 Key（优先使用设置页保存值） |
| `LLM_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI 兼容接口地址（默认直连 Google Gemini） |
| `LLM_MODEL` | `gemini-4-hydrogen` | 使用模型名（Gemini 4 Hydrogen） |
| `LLM_REASONING_EFFORT` | Gemini 4 默认 `low` | 推理深度预算（Gemini 4：`low` / `medium` / `high` / `xhigh`） |
| `LLM_MOCK` / `LLM_DISABLED` | 关闭 | `1` 时启用模拟响应或全局禁用 LLM |
| `LLM_TIMEOUT_MS` / `_ENRICH_MS` / `_BATCH_MS` | `18000` / `30000` / `90000` | 分任务类超时上限（毫秒） |
| `LLM_DAILY_TOKEN_LIMIT` / `LLM_MONTHLY_TOKEN_LIMIT` | `200000` / `2000000` | 日/月 Token 预算（另有 `_INTERACTIVE` / `_ENRICH` / `_ACTIVITY` 独立上限） |
| `TTS_PYTHON` / `TTS_MODEL_PATH` | `.tts-venv` / `data/tts_models/` | 自定义语音 Python 与 Piper 模型路径 |

---

## 备份、恢复与校验

```bash
cd web
npm run backup               # 在 ../backups/ 创建完整快照（默认不打包 .master.key）
npm run backup:list          # 查看全部快照
node scripts/backup-restore.mjs verify ../backups/<name>
node scripts/backup-restore.mjs restore ../backups/<name> --confirm RESTORE --dry-run
node scripts/backup-restore.mjs restore ../backups/<name> --confirm RESTORE
```

- `scripts/backup-restore.mjs` 当前锁定 `CURRENT_SCHEMA_VERSION = 21`，在 `manifest.json` 校验文件 SHA-256、`VACUUM INTO` 数据库完整性与 Schema 版本，并支持 `--wrap-key` 口令加密包裹主密钥；
- 设置页内亦支持一键「导出 JSON」与「导入备份 / 重置进度（保留导入词条与管理员配置，永不导出 API Key）」。

---

## 测试与内容校验

```bash
cd web
npm run validate   # 校验静态词表、句库、介词/量词种子、名词/主有与变位完整性
npm test           # 运行全部 39 个测试文件、共 269 项自动化测试（node --test）
```

> 说明：`tests/api.test.mjs`（14 项）与 `tests/measure-words.test.mjs`（1 项）会启动真实子进程 HTTP 服务监听本地回环端口，在禁端口隔离沙盒中运行会被操作系统拦截，在常规本机环境下全部 269 项均可执行。
