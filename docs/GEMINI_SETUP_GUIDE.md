# Google Gemini 4 自由造句评分配置指南

本项目现已默认将 **AI 自由造句评分（`free_write`）、错题解释与词库补全** 的底层大模型切换为 **Google Gemini 4 Hydrogen**（默认模型 ID：`gemini-4-hydrogen`，通过官方 OpenAI 兼容接口 `https://generativelanguage.googleapis.com/v1beta/openai` 调用，默认使用 `reasoning_effort="low"` 以兼顾秒级响应与法语语法判断精度，并自动扩大 `max_tokens` 余量避免思考 token 截断 JSON）。

> [!NOTE]
> 配置完成后，**只需保存一次 API Key**，即可同时用于：
> 1. **自由造句实时批改**（四维评分、语法纠错、自然改写与中文点评）；
> 2. **介词/量词错题动态解释**；
> 3. **本地 `/admin` 后台的词条属性 AI 辅助补全**。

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

## 第二步：配置到你的运行环境（按你使用的场景二选一或全配）

### 场景 A：Fly.io 云端后端（推荐，手机 APK 与电脑浏览器共享生效）

> [!WARNING]
> **极其重要的地区限制提示（香港节点 `hkg` 用户必看）**：
> Google Gemini API **屏蔽来自香港 IP（`hkg`）的请求**，若你的 Fly.io 机器运行在 `hkg`，直接调用 Gemini 可能会收到 **`HTTP 400 (User location is not supported for the API use)`** 报错。
> - **如果你要在 Fly.io 上启用直连 Gemini**：建议将主区域切换为 **新加坡（`sin`）** 或 **东京（`nrt`）**（对手机与电脑连通同样友好，且完美支持 Gemini）。
> - **如果你希望保留 `hkg` 节点**：可在下一步额外配置支持 Gemini 的中转代理地址 `LLM_BASE_URL`。

#### A1. 如果需要从香港 `hkg` 改用新加坡 `sin`（新部署可直接照做）
如果当前尚未在 Fly.io 导入个人数据库或刚刚创建应用，修改 [fly.toml](../fly.toml) 为 `primary_region = 'sin'` 并把 Volume 建在 `sin` 即可：
```powershell
# 查看已有卷
fly volumes list --app francais-review-luckymax
# 若还没有数据需要保留，可删掉 hkg 卷并在 sin 重建（如已有线上进度请先 backup-db 备份！）
# fly volumes create francais_data --region sin --size 1 --app francais-review-luckymax
```

#### A2. 将 Gemini Key 写入 Fly.io Secrets
```powershell
# 1. 写入你的 Gemini API Key（模型默认即 gemini-4-hydrogen，无需再额外配 base_url）
fly secrets set GEMINI_API_KEY="在这里粘贴你的AIza开头的Key" --app francais-review-luckymax

# 2. （可选）如果你想改用其他 Gemini 4 / Gemini 3 Flash 模型或推理深度：
# fly secrets set LLM_MODEL="gemini-3.5-flash-lite" LLM_REASONING_EFFORT="none" --app francais-review-luckymax
# 或更强推理版本：
# fly secrets set LLM_MODEL="gemini-4-argon" LLM_REASONING_EFFORT="medium" --app francais-review-luckymax

# 3. 检查是否生效
fly secrets list --app francais-review-luckymax
```

> [!TIP]
> **关于 Google Cloud 赠金（\$10 开发者抵用金 / Prepay 账号）**：
> - 若你的 Google Cloud 结算账号是**预付费制（Prepay）**，AI Studio 里的红点「无赠金」其实是 *No credit*（现金余额为 0）的翻译：只需完成一次最低额度预充激活，之后调用会**优先消耗你的 Cloud 赠金**，不会先动本金（建议同时关闭“自动充值”）。
> - 若不想充值，也可新建一个**不绑任何结算账号的项目**走 AI Studio 免费档（`gemini-4-hydrogen` 等带免费额度的模型直接可用）。
> 写入 Fly Secrets 后 Fly.io 会自动重启应用生效；此后**无需再在手机客户端里填写 Gemini Key**（手机和云端共享同一个加密后端配置）。

---

### 场景 B：Windows 本地电脑运行（支持界面保存或环境变量）

#### 方式 1：直接在网页「设置」页加密保存（最推荐）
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

#### 方式 2：通过环境变量临时启动
```powershell
$env:GEMINI_API_KEY = "在这里粘贴你的AIza开头的Key"
npm --prefix web start
```

---

## 第三步：实测验证 AI 造句评分效果

1. 进入网页或手机端 **「设置」→「AI 与 API Key」**，确认状态显示 **已配置**，模型为 **`gemini-4-hydrogen`**。
2. 确认单选模式处于 **「自动使用 AI（默认）」**（而非「仅本地，不调用 AI」）。
3. 任意完成一个已解锁词条达到 L3 阶段，或进入微冲刺 **10 分钟模式** 触发自由造句题（也可在词库满足 L3 条件时进入自由造句），写一句包含目标词的法语句子提交：
   - 页面反馈区会出现 **四维分数条**（任务/语法/语义/自然度）、**80 分及格线判定**、**纠正参考句** 与 **中文讲解**；
   - 同一句+同一提示词版本第二次提交会命中本地 `llm_cache` 缓存，零延迟且不重复消耗额度。

---

## 第四步：可选模型与环境变量速查

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | 无 | 首选 Gemini 密钥环境变量（与 `LLM_API_KEY` / `OPENAI_API_KEY` 互通，优先读「设置」页保存的加密 Key） |
| `LLM_MODEL` / `GEMINI_MODEL` | `gemini-4-hydrogen` | 可选：`gemini-4-hydrogen`（默认 · 速度快带免费档）、`gemini-4-argon`（付费高阶推理）、`gemini-4-neon`、`gemini-4-carbon`、`gemini-3.8-flash`、`gemini-3.5-flash-lite`（极速轻量） |
| `LLM_BASE_URL` / `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | 默认走官方兼容接口；如使用中转站可改写此处 |
| `LLM_REASONING_EFFORT` | Gemini 4 默认 `low` | Gemini 4 仅支持 `low` / `medium` / `high` / `xhigh`（**不支持 `none` 与 `minimal`**）；仅 Gemini 3/2.5 等旧系支持 `none` |

---

## 第五步：常见报错排查

| 提示错误码 | 常见原因 | 解决办法 |
| :--- | :--- | :--- |
| `llm_http_400` | Fly.io 服务器位于被限制地区（如 `hkg` 香港）或 `maxTokens` / 模型名异常 | 将 Fly.io 节点改为 `sin` / `nrt`，或检查 `LLM_MODEL` 是否拼写正确 |
| `llm_http_401` / `llm_http_403` | API Key 粘贴错漏、已过期或对应项目未启用 Generative Language API | 在 Google AI Studio 重新生成 Key 并重新保存 |
| `llm_http_429` | 触发免费档每分钟/每日请求上限 | 稍等 1 分钟再试（系统自带熔断与限流保护，不会影响正常词汇/动词刷题） |
| `llm_timeout` | 本机网络无法直连 Google 接口 | 检查系统/终端 `HTTPS_PROXY` 代理端口设置，或改用 Fly.io 新加坡节点运行 |
