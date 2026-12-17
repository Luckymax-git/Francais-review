# Française Review 工作区工程规范

## 1. Git 提交与自动推送工作流
- **日常改动自动推送**：在本仓库完成代码修改并依次通过 `npm --prefix web run validate`、`node scripts/git-preflight.mjs` 以及相关回归测试后，**自动执行** `git add`、`git commit` 与 `git push origin main`，无需再次向用户确认是否推送。
- **严禁入库文件**：绝不暂存、提交或推送 `password.txt`、`web/data/*.db*`、`web/data/.master.key`、`backups/`、`.env*`、`*.keystore`、`*.log` 或 `dist/`；推送前必须确认 `node scripts/git-preflight.mjs` 退出码为 0。

## 2. 核心架构与数据安全不变量
- **个人数据库零污染**：所有自动化测试与诊断脚本严禁读写或修改真实 `web/data/app.db`；测试数据库一律创建于 `os.tmpdir()`，导出迁移库一律使用 `VACUUM INTO` 输出至 `backups/`。
- **零第三方运行时依赖（`web/`）**：`web/package.json` 不引入第三方运行时依赖，仅使用 Node.js 22+ 内置能力（`node:sqlite`、`node:http`、`node:crypto`、`node:zlib` 等）。
- **前端 UI 契约**：所有前端 JS（含管理员端）严禁创建浏览器原生 `<select>`，严禁调用 `location.reload()`；微冲刺等选择题必须复用 `app.css` 的 `.options` / `.option` / `.option-key` / `.option-text`，且仅在存在 `feedback` 时禁用选项（禁止在异步启动期间渲染永久 `disabled` 按钮）。
- **TTS 严守按需策略**：整句朗读（`scope: 'sentence'`）绝不预取（`prefetch`），仅在用户主动点播时合成并写入有界缓存；在开启 `APP_ACCESS_TOKEN` 鉴权模式下，音频通过 `fetch()` + `X-App-Token` + 瞬态重试拉取 Blob URL 播放。
- **默认 LLM 配置**：默认使用 Google `gemini-4-hydrogen`（OpenAI 兼容端点 `https://generativelanguage.googleapis.com/v1beta/openai`、`reasoning_effort: 'low'`、`max_tokens` 保底防 thinking 截断），不再使用 `gemini-2.5-flash`。

## 3. 跨平台测试与 CI 隔离
- **行尾一致**：`.gitattributes` 已锁定 `*.sh` / `gradlew` 为 `LF`、`新经典法语1_第98课_补充名词_Anki导入.csv` 为 `CRLF`；CSV/文本解析测试需兼容 `/\r?\n/`，避免 Windows 与 Ubuntu runner 检出差异导致误报。
- **集成测试隔离**：`web/tests/api.test.mjs` 启动子进程服务时必须保留 `APP_DISABLE_CURATED_SEED: '1'`，并清空宿主可能注入的 `GEMINI_API_KEY`、`LLM_API_KEY`、`OPENAI_API_KEY`、`APP_ACCESS_TOKEN`，确保 `x-v1` 初始基线断言稳定通过。
- **新词学习漏斗**：`mode: 'new'` 会话的 `new_l2`、`retry` 与 `spacer` 不得退回纯手打 `dictation`、`audio_dictation` 或 `form_transform`。

## 4. 前端架构与视觉验收不变量
- **局部交互零闪白**：高频局部状态变化（如切换选中句、点选生词、切换筛选/标签）必须采用精准 DOM patch（切换 class / 仅刷新局部容器），严禁调用全页 `render()` 销毁重建导致白屏闪烁或滚动跳动。
- **领域心智优先于数据结构**：界面布局应服从用户使用心智而非后端表结构（如正文精读采用连续自然段落流 + 悬停高亮，严禁将每个句子套进独立边框盒；每课模型默认支持多篇课文与多小标题）。
- **粘性与溢出安全**：严禁在 `html` / `body` 上使用 `overflow-x: hidden`（会在 Chromium 下导致 `position: sticky` 静默失效），防横向滚动一律使用 `overflow-x: clip`。
- **显著 UI 改动必须双视口验真**：改动页面布局或全局样式后，必须以隔离临时库（环境变量 `APP_DB` 指向 `os.tmpdir()`，严禁读写 `web/data/app.db`）启动本地服务，完成桌面端（`1280×860`）与移动端（`390×844`）浏览器截图逐张审阅后再提交。
