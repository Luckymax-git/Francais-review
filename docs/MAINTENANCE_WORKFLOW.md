# GitHub 托管后的合并、发布推送与长期维护指南（Phase 3）

把源码托管到 GitHub、云端运行在 Fly.io、手机装好 Capacitor APK 之后，本文档规定你日常改代码、合并分支、分级发版与出问题回滚的标准动作。

---

## 一、分支管理与合并规范（轻量个人 Git Flow）

1. **核心原则：`main` 分支永远处于可发布（绿灯）状态**。
2. **小修小补**（如改几行提示文案、修一个小 Bug）：确认本地测试通过后可直接提交到 `main`。
3. **中大型改动**（新增课程词库、调整 FSRS 参数、大改页面或原生插件）：
   ```powershell
   # 1. 拉取最新 main 并新建功能分支
   git checkout main
   git pull origin main
   git checkout -b feat/sprint-ui-polish

   # 2. 开发并本地验证
   npm --prefix web run validate
   node scripts/git-preflight.mjs

   # 3. 推送分支到 GitHub，在网页端发起 Pull Request
   git push -u origin feat/sprint-ui-polish
   ```
   - GitHub Actions（`.github/workflows/ci.yml`）会自动跑 `git-preflight`、`validate` 以及包含 HTTP 端口集成测试在内的全部 40 个测试文件。
   - CI 全绿后，在 GitHub PR 页面选 **Squash and merge** 合并进 `main`，并删除远端临时分支。
4. **本地同步与冲突解决**：
   ```powershell
   git checkout main
   git fetch origin
   git rebase origin/main
   # 若遇冲突，解决后 git add . && git rebase --continue
   ```

---

## 二、改动类型 → 推送与发版决策速查表

> [!TIP]
> 所有标准发版动作已封装进 [scripts/release.ps1](../scripts/release.ps1)，推荐直接用脚本触发（支持 `-DryRun` 预演）。

| 你改动了什么 | 本地验证 | GitHub / 标签动作 | Fly.io 云端动作 | 手机端如何更新 |
| :--- | :--- | :--- | :--- | :--- |
| **文档 / 本地脚本** (`docs/`, `scripts/`) | `git-preflight` | 普通 `git push` | 无需部署 | 无需任何操作 |
| **仅后端 / FSRS / 出题 / TTS** (`web/server/`) | `validate` + 测试 | 普通 `git push` | `.\scripts\release.ps1 -Mode backend` | **零下载，立即全端生效** |
| **本地 `/admin` 新增/编辑了词库** | 导出脱敏种子 | `.\scripts\release.ps1 -Mode sync-content` 后提交推送 | `.\scripts\fly-deploy.ps1 -Action deploy` | **零下载，重启/切回即生效** |
| **前端界面 / 交互小修** (`web/public/`) | `validate` + `ui-contract` | `.\scripts\release.ps1 -Mode web -Version X.Y.Z -Notes "..."` | 若也改了后端再 `fly deploy` | **打 `web-v*` 标签触发热更（几十 KB，免重装 APK）** |
| **原生壳 / 插件 / 图标** (`mobile/`, `release-meta.json`) | `prepare-mobile` | `.\scripts\release.ps1 -Mode apk -Version X.Y.Z -Notes "..."` | 无需部署 | **打 `apk-v*` 标签出新 APK，App 弹窗引导重装** |

### 特别注意：在本地 `/admin` 维护新课程后的云端同步流
因为云端 `/admin` 默认锁死不可公网访问，推荐采用「**本地维护 → 脱敏种子上云**」：
1. 在你电脑启动本地服务，访问 `http://127.0.0.1:8123/admin` 录入/审核新词或调整句库；
2. 运行：
   ```powershell
   .\scripts\release.ps1 -Mode sync-content
   ```
   脚本会只读读取本地 `app.db`，把干净课程增量导出到 `web/data/curated_seed.json`（不含任何个人答题状态），并校验零泄露；
3. 提交 `curated_seed.json` 到 GitHub，然后执行 `.\scripts\fly-deploy.ps1 -Action deploy`；
4. 云端容器启动时 `docker-entrypoint.sh` + `applyCuratedSeed()` 会自动用 `INSERT OR IGNORE` 把新词库补进云端 `/data/app.db`，完全不覆盖你在手机和云端已产生的学习进度！

---

## 三、数据安全、防误推与三层回滚预案

### 1. 防误推双保险
- **第一道（本机）**：`scripts/install-git-hooks.ps1` 安装的 `.git/hooks/pre-push` 在每次 `git push` 前自动拦截 `.db`、`.master.key`、`.keystore`、真实 `sk-`/`ghp_` 密钥与 >5 MB 大文件。
- **第二道（云端）**：`.github/workflows/ci.yml` 在每次 Push / PR 上复查一遍 `git-preflight.mjs`。

### 2. 定期云端数据冷备份
在做结构变更（如 Schema 升级）或每周末，跑一次拉回冷备：
```powershell
.\scripts\fly-deploy.ps1 -Action backup-db
```
文件会通过服务端在线 `VACUUM INTO` 安全下载到 `backups/fly-pull/app-YYYYMMDD-HHmmss.db`（已被 `.gitignore` 忽略）。

### 3. 三层故障快速回滚

1. **代码改坏（源码层）**：
   ```powershell
   git revert <坏提交的SHA>
   git push origin main
   ```
2. **云端后端异常（Fly.io 服务层）**：
   ```powershell
   # 查看历史发布版本
   fly releases --image -a francais-review-luckymax
   # 秒级回滚到上一个正常镜像
   fly deploy --image <上一版的镜像引用> -a francais-review-luckymax
   ```
3. **前端热更出 Bug（手机 OTA 层）**：
   - `@capgo/capacitor-updater` 自带启动失败自动回滚（若新包未能走到 `notifyAppReady()`，下次重启会自动退回内置稳定版）。
   - 如果新包已启动但有功能缺陷，直接修复或 `git revert` 后再发一个递增版本标签 `web-vX.Y.(Z+1)` 即可全量覆盖。

---

## 四、定期巡检清单（每月 1 分钟）

- [ ] 用 `.\scripts\fly-deploy.ps1 -Action backup-db` 拉一份云端进度冷备；
- [ ] 检查 Fly.io 卷与 TTS 缓存占用：`fly ssh console -a francais-review-luckymax -C "df -h /data && ls /data/audio_cache | wc -l"`；
- [ ] 如怀疑口令可能泄露，轮换 `APP_ACCESS_TOKEN`：`fly secrets set APP_ACCESS_TOKEN="<新随机串>" -a francais-review-luckymax`，然后在手机端与电脑浏览器「设置 → 云端连接」里更新一次口令。
