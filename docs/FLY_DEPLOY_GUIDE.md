# Fly.io 云端后端部署保姆级指南

本文档一步一步教你把当前法语复习后端（Node.js 22 + `node:sqlite` + Edge Neural TTS）部署到 **Fly.io**，并把你电脑上已有的学习进度（`web/data/app.db`）无损迁移上去。

> [!IMPORTANT]
> 手机与电脑共用同一份云端数据库后：
> - 电脑**不必长开**，手机通过标准 HTTPS 直连云端，**与你手机现有的任何 VPN / 代理零冲突**；
> - 全部公网 API 强制由 `APP_ACCESS_TOKEN` 保护，`/admin` 管理后台在云端继续保持禁用（仅限本地回环访问）。

---

## 第一步：安装并登录 `flyctl`（Windows PowerShell）

在项目根目录 `d:\luckymax\Française` 打开 PowerShell：

```powershell
# 1. 安装 Fly CLI（若尚未安装）
pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"

# 2. 重新打开终端确认可用
fly version

# 3. 登录你已注册的 Fly.io 账号（会弹出浏览器授权）
fly auth login
```

---

## 第二步：确认 `fly.toml` 中的应用名与区域节点

打开根目录的 [fly.toml](../fly.toml)，确认已配置为你的专属应用名与香港节点：

```toml
app = 'francais-review-luckymax'
primary_region = 'sin' # 新加坡节点（亚洲延迟低，且完美支持直连 Google Gemini 4 API；Fly.io 已弃用 hkg）
```

> [!NOTE]
> Fly.io 应用名**只能包含小写字母、数字和短横线 `-`**（不支持大写字母，例如 `francais-review-luckymax`），且必须全平台唯一。

---

## 第三步：在 Fly.io 创建应用与持久化磁盘 Volume

SQLite 数据库必须存放在持久化 Volume 里，否则容器重启会丢数据。

```powershell
# 1. 创建应用（仅注册名称，暂不触发构建）
fly apps create francais-review-luckymax

# 2. 在新加坡（sin）创建 1 GB 持久化卷，卷名必须与 fly.toml 中的 source 一致：francais_data
#    注意：命令会提示 “Every volume is pinned to a specific physical host... Do you still want to use the volumes feature? (y/N)”
#    直接输入 y 回车确认即可（单人 SQLite 本就只能挂单个卷，跨机冗余依赖下面的 backup-db 冷备）。
fly volumes create francais_data --region sin --size 1 --app francais-review-luckymax

# 3. 检查卷状态
fly volumes list --app francais-review-luckymax
```

> [!TIP]
> **为什么是 `1 GB`？**
> 你的 `app.db` 目前约 3.7 MB，缓存全部词库语音也仅约 6 MB，1 GB 绰绰有余且成本极低。
> 如果碰到提示询问 `Do you still want to use the volumes feature? (y/N)`，那是 Fly CLI 提醒单个 Volume 绑定单一物理宿主机，属于预期警告，放心输入 `y` 继续即可。

---

## 第四步：生成并设置云端机密变量（Secrets）

公网服务必须设置一个高强度访问口令 `APP_ACCESS_TOKEN`，防止陌生人访问你的学习接口。

```powershell
# 1. 用本机 Node 生成一个 32 字节随机强口令（请把输出抄录到密码管理器 / 手机备忘录！）
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

# 2. 写入 Fly Secrets（把 <你的随机口令> 换成上一步输出）
fly secrets set APP_ACCESS_TOKEN="<你的随机口令>" --app francais-review-luckymax

# 3. （可选）如果你需要在云端保留 AI 自由造句评分（默认已接入 Google Gemini 4 Hydrogen: gemini-4-hydrogen），可设置 Gemini API Key：
# fly secrets set GEMINI_API_KEY="AIza..." --app francais-review-luckymax
# （完整申请与地区注意事项见 docs/GEMINI_SETUP_GUIDE.md）
```

> [!NOTE]
> 默认情况下，系统会自动放行 Capacitor 手机客户端的源（`https://localhost`、`capacitor://localhost`、`http://localhost`）。如有需要扩展，可通过 `APP_CORS_ORIGINS` 环境变量补充逗号分隔的域名。

---

## 第五步：导出脱敏课程种子并首次部署到 Fly.io

```powershell
# 1. 先运行内容校验并部署（脚本会自动执行 npm --prefix web run validate 后再 fly deploy）
.\scripts\fly-deploy.ps1 -Action deploy
```

首次构建大约需要 1–2 分钟（拉取 `node:22-slim` + 安装 Python `edge-tts` + 复制只读课程种子）。

部署成功后，在浏览器或 PowerShell 测试健康检查接口：

```powershell
Invoke-RestMethod https://francais-review-luckymax.fly.dev/api/health
```

看到 `ok: True` 且 `auth_required: True` 即代表后端已成功跑在云端！

---

## 第六步：把你电脑当前的 `app.db` 进度无损迁移到云端

如果你希望云端直接接管你本地已学进度（而不是从头开始）：

```powershell
# 1. 该脚本会用 SQLite VACUUM INTO 只读合并 WAL 生成干净单文件备份，
#    备份云端旧库后自动 SFTP 上传到 /data/app.db 并重启容器
.\scripts\fly-deploy.ps1 -Action upload-db
```

上传完成后验证数据是否生效：

1. 用电脑浏览器访问 `https://francais-review-luckymax.fly.dev`；
2. 点击页面上的「**配置云端服务器 / 口令**」（或进入右上角「设置 → 云端连接与客户端更新」）；
3. 地址栏保持留空（同源）或填 `https://francais-review-luckymax.fly.dev`，口令填入第四步生成的 `APP_ACCESS_TOKEN`，点击「**测试连接**」→「**保存并连接**」；
4. 核对首页的已学词数、今日微冲刺、动词卡片与 L7–L9 / L98 课程进度是否与本地完全一致，并点击任意法语单词试听读音。

---

## 第七步：日常运维常用命令速查

| 场景 | 命令 |
| :--- | :--- |
| 查看服务状态与健康检查 | `.\scripts\fly-deploy.ps1 -Action check` |
| 查看实时运行日志 | `fly logs -a francais-review-luckymax` |
| 从云端拉回一份本地冷备 | `.\scripts\fly-deploy.ps1 -Action backup-db`（保存在 `backups/fly-pull/`） |
| 更新后端代码并重部署 | `.\scripts\fly-deploy.ps1 -Action deploy` |
| 进入容器查看 `/data` 占用 | `fly ssh console -a francais-review-luckymax -C "ls -lh /data /data/audio_cache"` |

### 关于成本与冷启动延迟
- `fly.toml` 已配置 `auto_stop_machines = 'suspend'` 与 `min_machines_running = 0`：你**不刷题时自动挂起**，不白白消耗计算资源，下次打开网页或手机 App 时约 **1 秒内自动唤醒**。
- 如果你在 Fly.io 账户下看到提示需要开启或调整休眠策略，在 `fly.toml` 中可随时把 `auto_stop_machines` 改为 `'stop'` 或 `'off'`。
