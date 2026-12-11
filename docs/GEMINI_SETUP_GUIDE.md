# AI API 配置指南（Google Gemini & DeepSeek 双通道）

Française Review 同时支持配置 **Google Gemini**（默认模型 `gemini-4-hydrogen`）与 **DeepSeek**（默认模型 `deepseek-chat`）两把 API Key，并提供主备偏好选择与文本任务自动容灾切换。

---

## 一、快速获取 API Key

### 1. Google Gemini API Key（支持全部功能含手写照片识别）
1. 登录 [Google AI Studio](https://aistudio.google.com/apikey)。
2. 点击 **Create API key** 生成密钥（通常以 `AIza` 开头）。
3. 建议在设置页填入 Gemini Key；系统默认使用 OpenAI 兼容端点 `https://generativelanguage.googleapis.com/v1beta/openai` 与模型 `gemini-4-hydrogen`。

### 2. DeepSeek API Key（文本生成、批改与自动容灾）
1. 登录 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys)。
2. 创建新的 API Key（通常以 `sk-` 开头）。
3. 系统默认使用 `https://api.deepseek.com/v1` 与模型 `deepseek-chat`。

> **能力差异说明**：自由造句、AI 扩展练习、听写短文生成以及「直接键盘输入」的听写批改均同时兼容 Gemini 与 DeepSeek；**听写手写照片上传识别**依赖多模态视觉能力，必须配置 Gemini API Key。若仅配置 DeepSeek，听写页允许生成文章及键盘打字提交，并在照片区域提示补充 Gemini Key。

---

## 二、在应用内配置与切换

1. 打开前端页面 **设置 (`#/settings`) → AI 与 API Key（Gemini / DeepSeek）**。
2. 在 **模型通道偏好** 中选择：
   - **自动容灾（默认 `auto`）**：优先使用 Gemini；当 Gemini 未配置、请求失败或触发熔断冷却时，文本任务自动无缝切换到 DeepSeek。
   - **优先 Gemini（`gemini`）**：优先走 Gemini，失败时若已配置 DeepSeek 仍会自动容灾兜底。
   - **优先 DeepSeek（`deepseek`）**：文本任务优先走 DeepSeek（省成本/稳定直连），失败时若已配置 Gemini 仍会容灾兜底；手写照片识别仍固定走 Gemini。
3. 分别粘贴 Gemini Key 与/或 DeepSeek Key，点击对应区域的 **保存 Key** 与 **测试连接**。

---

## 三、通过环境变量配置（可选）

若通过环境变量注入（启动时无需在设置页再次保存，设置页保存的 Key 优先级高于环境变量）：

| 环境变量 | 对应通道 | 说明 |
| --- | --- | --- |
| `GEMINI_API_KEY` | Gemini | 首选 Gemini 环境变量（兼容旧 `LLM_API_KEY` / `OPENAI_API_KEY`） |
| `DEEPSEEK_API_KEY` | DeepSeek | DeepSeek 官方 API Key |
| `LLM_BASE_URL` / `LLM_MODEL` | Gemini / 覆盖 | 如需覆盖默认 Gemini 兼容端点或模型名时设置 |
| `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` | DeepSeek / 覆盖 | 如需覆盖默认 `https://api.deepseek.com/v1` 或 `deepseek-chat` 时设置 |
| `LLM_DISABLED=1` | 全局 | 强制关闭一切 LLM 请求，仅保留本地词库与变位功能 |
| `LLM_MOCK=1` | 全局 | 本地测试用模拟响应模式 |

---

## 四、加密存储与安全说明

- 通过设置页保存的两把密钥均使用 **AES-256-GCM** 加密后分别存入本地 SQLite（`llm_api_key_enc` 与 `llm_api_key_deepseek_enc`），主密钥位于 `web/data/.master.key`。
- 前端永远无法读取明文 Key（仅展示前后缀脱敏提示与来源），导出学习备份时会自动剔除所有加密密钥字段。
