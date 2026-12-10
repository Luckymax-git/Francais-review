# Google Gemini 4 API 配置指南

本项目现已默认将 **文章听写出文与手写照批改（Dictée）、自由造句评分（`free_write`）、错题解释与词库补全** 的底层大模型统一切换为 **Google Gemini 4 Hydrogen**（默认模型 ID：`gemini-4-hydrogen`，通过官方 OpenAI 兼容接口 `https://generativelanguage.googleapis.com/v1beta/openai` 调用，默认使用 `reasoning_effort="low"` 以兼顾秒级响应与法语语法判断精度，并自动扩大 `max_tokens` 余量避免思考 token 截断 JSON）。

> [!NOTE]
> 配置完成后，**只需保存一次 API Key**，即可同时用于：
> 1. **文章听写（Dictée）**：自动抽词生成短文 + 识别手写照片/文本并百分制批改；
> 2. **自由造句实时批改**（四维评分、语法纠错、自然改写与中文点评）；
> 3. **介词/量词错题动态解释**；
> 4. **本地 `/admin` 后台的词条属性 AI 辅助补全**。

---

## 第一步：免费申请 Google Gemini API Key

1. 打开浏览器（需确保当前网络可正常访问 Google 服务），登录 Google 账号后前往 **Google AI Studio**：
   - https://aistudio.google.com/apikey
2. 点击右上角或页面中的 **「Create API key」**。
3. 选择一个已有的 Google Cloud 项目（或让向导自动新建一个免费默认项目），确认生成。
4. 复制生成的 Key（格式以 `AIza...` 开头，共 39 位字符），妥善保存到你的密码管理器中。

> [!IMPORTANT]
> **切勿将 `AIza...` 密钥写进源码、文档或提交到 GitHub**；本项目已配置 `scripts/git-preflight.mjs` 并在 `.git/hooks/pre-push` 自动拦截泄露。

---

## 第二步：配置到你的运行环境（支持界面保存或环境变量）

### 方式 1：直接在网页「设置」页加密保存（最推荐）
1. 本地启动服务并打开 `http://127.0.0.1:8123/#/settings`；
2. 向下滚动到 **「AI 与 API Key」** 卡片；
3. 在输入框粘贴你申请到的 `AIza...` Key；
4. 点击 **「保存 Key」**（后端会使用 AES-256-GCM 加密存入本地数据库，绝不明文落盘或回传前端）；
5. 立即点击右侧 **「测试连接」**，看到绿色提示 `连接成功 · xxx ms` 即表示配置完毕！

> [!NOTE]
> 在中国大陆本机直接请求 Google Gemini 官方接口时，若本地 Node 进程未走代理可能出现 `llm_timeout`。在启动服务前先为当前 PowerShell 窗口设置本机代理环境变量即可（与你电脑的代理端口保持一致，如 `7897`）：
> ```powershell
> $env:HTTPS_PROXY = "http://127.0.0.1:7897"
> $env:HTTP_PROXY  = "http://127.0.0.1:7897"
> npm --prefix web start
> ```

### 方式 2：通过环境变量临时启动
```powershell
$env:GEMINI_API_KEY = "在这里粘贴你的AIza开头的Key"
npm --prefix web start
```

---

## 第三步：可选模型与环境变量速查

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | 无 | 首选 Gemini 密钥环境变量（与 `LLM_API_KEY` / `OPENAI_API_KEY` 互通，优先读「设置」页保存的加密 Key） |
| `LLM_MODEL` / `GEMINI_MODEL` | `gemini-4-hydrogen` | 可选：`gemini-4-hydrogen`（默认 · 速度快带免费档）、`gemini-4-argon`（付费高阶推理）、`gemini-4-neon`、`gemini-4-carbon`、`gemini-3.8-flash`、`gemini-3.5-flash-lite`（极速轻量） |
| `LLM_BASE_URL` / `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | 默认走官方兼容接口；如使用中转站可改写此处 |
| `LLM_REASONING_EFFORT` | Gemini 4 默认 `low` | Gemini 4 仅支持 `low` / `medium` / `high` / `xhigh`（**不支持 `none` 与 `minimal`**）；仅 Gemini 3/2.5 等旧系支持 `none` |

---

## 第四步：常见报错排查

| 提示错误码 | 常见原因 | 解决办法 |
| :--- | :--- | :--- |
| `llm_http_400` | 当前出口 IP 地区受限，或 `maxTokens` / 模型名异常 | 切换可用的代理出口节点，或检查 `LLM_MODEL` 是否拼写正确 |
| `llm_http_401` / `llm_http_403` | API Key 粘贴错漏、已过期或对应项目未启用 Generative Language API | 在 Google AI Studio 重新生成 Key 并重新保存 |
| `llm_http_429` | 触发免费档每分钟/每日请求上限 | 稍等 1 分钟再试（系统自带熔断与限流保护，不会影响正常词汇/动词刷题） |
| `llm_timeout` | 本机网络无法直连 Google 接口 | 检查系统/终端 `HTTPS_PROXY` 代理端口设置 |
