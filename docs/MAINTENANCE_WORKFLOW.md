# GitHub 托管与日常维护指南

本文档规定本仓库日常改代码、自动化校验、推送与备份回滚的标准动作。
（原 Android APK / Capgo OTA 与 Fly.io 部署脚本已封存至 `archive/mobile-apk` 分支，如需找回请切至该分支查阅。）

---

## 一、分支管理与自动化校验规范

1. **核心原则：`main` 分支永远处于可运行（绿灯）状态**。
2. **改动后本地校验顺序**：
   ```powershell
   npm --prefix web run validate
   node scripts/git-preflight.mjs
   npm --prefix web test
   ```
   - GitHub Actions（`.github/workflows/ci.yml`）会在每次 `push` / `pull_request` 时自动运行上述三项检查。
3. **局域网与通用 Docker 自建**：
   - 如需在同 Wi-Fi 下用手机浏览器访问（例如直接拍照上传听写答案），或在其他自建主机使用通用 `Dockerfile` 部署，可设置：
     - `ALLOW_LAN=1` + `APP_HOST=0.0.0.0`
     - `APP_ACCESS_TOKEN=<强随机访问口令>`（可选，推荐在局域网或非本机访问时开启）
   - `/admin` 管理后台始终锁死本机回环地址，禁止任何非回环访问。

---

## 二、数据安全、防误推与回滚预案

### 1. 防误推双保险
- **第一道（本机）**：`scripts/install-git-hooks.ps1` 安装的 `.git/hooks/pre-push` 在每次 `git push` 前自动拦截 `.db`、`.master.key`、`.keystore`、真实 `sk-`/`ghp_`/`AIza` 密钥与 >5 MB 大文件。
- **第二道（云端）**：`.github/workflows/ci.yml` 在每次 Push / PR 上复查一遍 `git-preflight.mjs`。

### 2. 本地数据备份与跨机迁移
- 随时在 `web/` 下运行 `npm run backup`（基于 `VACUUM INTO` 生成在线安全快照）或使用 `node scripts/export-personal-db.mjs` 导出单文件数据库至 `backups/`。

### 3. 故障快速回滚
```powershell
git revert <坏提交的SHA>
git push origin main
```
