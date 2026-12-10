# 法语学习与间隔重复复习平台（《新经典法语 1》）

单用户、本地运行的法语学习与间隔重复（SRS）Web 应用，配套《新经典法语 1》（教材第 1–9 课 + 第 98 课补充名词 + 第 99 课补充动词）。  
采用 **Node.js ≥ 22.5 原生 `node:sqlite`**（零第三方 Node 运行时依赖）+ **无构建原生 ES Module SPA** + **Edge Neural / Piper 离线法语语音合成**，全部学习数据与调度状态本地持久化在 SQLite（当前 Schema v21）。

---

## 核心功能全景

### 1. 碎片化微冲刺（`#/sprint` & 首页入口）
专为 2–10 分钟零碎时间设计的跨题源短时冲刺编排器（`web/server/sprint.mjs`）：
- **三档时长预设**：
  - `2m`（约 5 题，单焦点不切域名）
  - `5m`（约 10 题，7 词 + 3 动词两段平滑过渡）
  - `10m`（约 18 题，12 词 + 4 动词 + 2 道 L3/产出题全交错）
- **通勤静音模式（`silent: true`）**：零听音、零拼写键盘——单词严格限定纯点击题型，动词自动转为 `verb_mcq` 4 选 1。
- **心理学与节奏优化**：
  - **峰终原则纯重排（`applyPeakEndOrder`）**：零填充加题，仅把轻松/高稳定性题放首位热身、高把握题放末位收尾；
  - **跨切片词元去重**：同一词元不在单次微冲刺的单词和动词切片中重复出现；
  - **错题重练硬上限**：单局最多重排 2 次（`MAX_SPRINT_RETRIES = 2`），防止碎片练习被无限拉长；
  - **SQLite 断点续练 & 每日能量条**：进行中的微冲刺保存在 `micro_sprint_sessions`，刷新或重启后可一键继续；完成即点亮每日分段能量条（`daily_sprint_goal` 默认 4 次/天，可设 1–20）。

### 2. 单词学习、独立专区与 FSRS-Lite 记忆引擎（`#/words`）
- **FSRS-Lite 混合间隔重复调度（`web/server/fsrs.mjs` + `srs.mjs`）**：
  - 基于 FSRS-4.5 权重维护连续稳定性 `stability_days`（上限 180 天）与难度 `difficulty`，支持设置目标记忆保留率（`85%` / `88%` / `92%`），并兼容切换回 `legacy` 9 档固定间隔模式；
  - **切屏/失焦抗噪计时**：仅统计页面聚焦时的活跃作答毫秒（`active_ms`），切屏或超过 25 秒的外部打断（`latency_valid = 0`）绝不惩罚稳定性。
- **丰富的分层题型体系（`questions.mjs` / `morphology-questions.mjs` / `contrast-questions.mjs` / `duolingo-questions.mjs`）**：
  - **新词学习三段式 & 首遇语境探索（`context_discover`）**：有真线索例句的新词先在句中高亮猜词义，再展开词卡脱离语境校验；支持关闭后回退传统词卡呈现。
  - **课后摸底速通（`triage_mcq`）**：面向同步上线下课的学习者，跳过新词呈现直接盲测分级，配合 **错峰防复习海啸（`staggeredTriageDue`）** 均匀分布熟词到期日（1.5–4.5 天）。
  - **L1 识别 → L2 记忆 → L3 产出**：覆盖中→法/法→中四选一、听音辨义（`audio_mcq`）、听音默写（`audio_dictation`，自动过滤易混淆短同音词）、单词默写、词块拼词（`tile_spell`）、词义快配（`match_pairs`）、性数与限定词（`gender_article_drill`）、词形变化（`form_transform`）、最小对比辨析（`contrast_pair`）、选词填空（`cloze`）、连词成句（`word_order`）、语境填词（`context_fill`）、中翻法（`translate`）、自由造句（`free_write`）。
- **主课程（L1–L9）与第 98 课补充名词独立专区**：
  - 主课程与 L98 补充名词（257 条生活物品名词，21 个分类）拥有各自独立的学习/复习与分类入口，互不混排；主课新词未学完时总队列自动让位教材新课，但 L98 专区始终可独立按分类背诵。
- **法语规则精准判分与输入辅助**：
  - 完整支持名词定/不定冠词接受集合、部分/缩合冠词、元音/哑音 h 与 `h aspiré`、主有形容词语境化出题、复合名词复数、软连字符/零宽字符自动剥离；
  - 答错展示字符级 Diff 对照与主动拼写巩固（Type-to-Confirm）；
  - 物理键盘零冲突快捷重音（`e/→é`、`e\→è`、`a\→à`、`c/→ç`、`oe/→œ` 及 `Alt+`）+ 法语软键盘 + 数字键/Enter 全键盘流。

### 3. 动词变位与独立 FSRS 调度（`#/verbs`）
- **独立动词 SRS 表（`user_verb_state`）**：按 `(verb_id, person)` 独立跟踪，按需懒加载激活，绝不一次性膨胀成 384 张积压卡，也**绝不篡改**单词 `user_word_state`。
- **四种练习模式**：
  - **智能到期推荐（`smart_due`）**：按遗忘曲线可提取度 `R` 升序排到期复习卡；新增卡片时优先引入第三组不规则动词与变干动词，纯规则 `-er` 动词只采样 2 个代表性人称（`je` / `nous`）避免重复爆炸；支持不选词一键开练。
  - **抽查练习（18 题） / 全部顺序 / 全部打乱**：保持芯片（chip）多选、1er/2e/3e 分组、吸底/可折叠已选托盘与 200ms 防抖多维搜索（法语/中文/课次/组别）。
- **100% 离线确定性动词语境句引擎（`web/server/verb-sentences.mjs`）**：覆盖库内全部 64 个动词，自动处理省音（`J'___` vs `Je ___`），经 `content.checkFrench()` 校验不超纲。

### 4. 多活动系统（`#/activities`）
- **卡片目录化（`ACTIVITY_IDS = ['prepositions', 'measure-words']`）**：各子活动题库、缓冲与已出题去重（`activity_seen`）完全隔离：
  - **介词填空**：内置 36 道种子题 + LLM 后台 10 题批量预出题（缓冲目标 10 / 低水位 5 / 上限 20）、本地复杂度/词性课次覆盖/近重复与句型指纹闸门、动态介词权重配置。
  - **量词填空**：内置 13 个高频法语量词与 39 道离线种子题（无需 API Key 即可作答），精准判定冠词性数匹配与重音。

### 5. 法语语音引擎（TTS）与双池缓存（`web/server/tts.mjs`）
- **双引擎**：优先使用 Edge Neural 严格单语法语声线（`Denise` / `Henri` / `Éloïse`，禁用 Multilingual 以防短词外语腔，8 秒严格超时），异常或离线时自动回退本地 **Piper 神经模型**（`fr_FR-siwis-medium.onnx`）。
- **四档混合变速**：`0.65x` / `0.80x`（原生慢速） / `1.00x`（原生常速） / `1.15x`；支持单实例播放防串音、`R`/`Alt+R` 重播、`[`/`]` 快捷键切速。
- **双池磁盘缓存**：单词朗读存入 `audio_cache/` 永久复用并支持后台预取；完整句子朗读强制路由至有界 LRU 缓存池（`audio_cache/sentences/`，默认上限 300 条，严格按需点击合成、绝不预取）。

### 6. 学习进度、错因诊断与后台管理（`#/progress`、`#/settings`、`/admin`）
- **错因诊断与针对性强化（`#/progress`）**：聚合最近 14 天跨三栏目的错因分布（阴阳性/省音、重音、拼写、动词人称、介词）与 Top 10 顽固词，可一键启动 `mode: weakness` 强化训练（含最小对比辨析 `contrast_pair`，未到期词走 practice 不扰动 SRS）。
- **独立管理员后台（`/admin`）**：使用强参数 `scrypt`（`N=32768`）+ `HttpOnly`/`SameSite=Lax` Cookie + 限流 + 审计日志与 2 秒 SSE 实时看板，支持课次学习锁、软删除/归档与恢复、5 列 Anki CSV 导入与 `natural_key` 幂等合并、后台队列 AI 字段自动补全、主有语境编辑器、补充动词 AI 六式变位生成、L98 补充名词分类管理及多活动权重与生成质量观测。

---

## 快速开始

### 运行要求
- **Node.js ≥ 22.5**（使用内置 `node:sqlite`，无需执行 `npm install` 安装第三方 Node 依赖）。
- （可选）法语离线/在线语音合成由 `web/.tts-venv` 与 `web/scripts/tts_worker.py` 提供支持；未配置语音环境时界面自动降级为纯视觉模式，不影响核心学习流程。

### 启动应用

```bash
cd web
npm start
```

Windows 用户也可直接双击 [start.bat](file:///d:/luckymax/Française/web/start.bat)，macOS / Linux 可运行 `./start.sh`。

- 学习端：<http://127.0.0.1:8123>
- 管理后台：<http://127.0.0.1:8123/admin>（首次进入需设置管理员密码）

> 默认仅监听本机回环 `127.0.0.1`（`runtime-check.mjs` 守卫非回环地址；若明确需要局域网/Docker 容器内跨设备用浏览器访问，须显式设置 `ALLOW_LAN=1` 并建议配置 `APP_ACCESS_TOKEN` 口令，但 `/admin` 仍强制仅限本机访问）。
>
> 如需打包通用 Docker 镜像自建运行，可直接使用根目录 `Dockerfile` 与 `scripts/docker-entrypoint.sh` 挂载持久化卷 `/data`。
>
> （历史 Android APK 与 Fly.io 部署代码已归档至 `archive/mobile-apk` 分支，`main` 分支仅维护轻量 Web 与桌面/局域网体验。）

---

## 常用脚本（在 `web/` 下运行）

| 命令 | 说明 |
|---|---|
| `npm start` | 启动服务（默认监听 `127.0.0.1:8123`） |
| `npm run dev` | 监听文件变化自动重启开发服务 |
| `npm test` | 运行 269 项自动化单元与集成测试（`node --test`） |
| `npm run validate` | 校验静态词表、句库、介词种子、名词/主有规则完整性 |
| `npm run backup` | 创建全量备份（含 `VACUUM INTO` 数据库快照，默认隔离 `.master.key`） |
| `npm run backup:list` | 查看历史备份列表 |
| `npm run tts:warm` | 预热常用单词语音缓存 |
| `npm run build:words` | 从 CSV 重新生成静态结构化词表 JSON |

---

## 目录与词库资产

```text
.
├── README.md                                 # 本项目总览（你在这里）
├── web/                                      # Web 应用主体
│   ├── README.md                             # 完整架构、规则、API 与配置手册
│   ├── docs/M3-B_PLAN.md                     # M3-B 动词 FSRS 与微冲刺设计方案
│   ├── UI-AUDIT-x-v4.md                      # UI 巡检记录
│   ├── server/                               # Node 后端（index, api, services, db, fsrs, srs, sprint, conjugation, verb-sentences, word-plan, questions, morphology-questions, contrast-questions, duolingo-questions, grading, nouns, possessive, wordmeta, eligibility, activities, activity-quality, tts, french-speech, french-inflection, llm, llm-policy, secrets, admin, runtime-check, logger, utils, text, verb-legacy）
│   ├── public/                               # 原生 ES Module 前端（index.html, css/app.css, js/views/{words,sprint,verbs,activities,progress,settings}.js, admin/）
│   ├── data/                                 # 结构化内容（words.json 282 义项, verbs.json 33 动词, supplementary_nouns.json 257 名词, sentence_bank.json, prepositions_seed.json 36 题, measure_words_seed.json 39 题, scaffold.json）与运行时 app.db
│   ├── scripts/                              # backup-restore, build-words, validate-content, warm-tts, tts_worker, demo-state, smoke
│   └── tests/                                # 39 个 node:test 测试文件（共 269 项用例）
├── 新经典法语1_第1-6课_词库_Anki导入.csv      # L1–L6 基础词库
├── 新经典法语1_第7课_词库_Anki导入.csv        # L7 词库
├── 新经典法语1_第8课_词库_Anki导入.csv        # L8 词库（含拓展食物词共 118 条）
├── 新经典法语1_第9课_词库_Anki导入.csv        # L9 词库（55 条，含 11 个动词完整变位）
├── 新经典法语1_第98课_补充名词_Anki导入.csv   # L98 生活补充名词（257 条，21 类）
└── scripts/ & word_bank/                     # 词库整理资料（不参与运行时）
```

---

## 延伸阅读

- [web/README.md](file:///d:/luckymax/Française/web/README.md) — 详细模块说明、记忆调度参数、法语判分规则、环境变量与备份恢复操作指南
- [web/docs/M3-B_PLAN.md](file:///d:/luckymax/Française/web/docs/M3-B_PLAN.md) — 碎片微冲刺与动词独立 FSRS 架构规格
- [web/UI-AUDIT-x-v4.md](file:///d:/luckymax/Française/web/UI-AUDIT-x-v4.md) — 无刷新交互与样式审计规范
