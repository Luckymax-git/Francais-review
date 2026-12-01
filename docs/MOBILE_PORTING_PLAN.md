# 手机端完整移植计划（GitHub + Fly.io + Android Capacitor + 分层热更新）

本文档串联 **Phase 1（已完成）→ Phase 2（Android 建包上线）→ Phase 3（GitHub 托管后的日常迭代与维护）** 全流程。

---

## 一、总体架构与三层更新模型

```mermaid
flowchart TB
  subgraph PC["Windows 本地开发环境"]
    Admin["本地 /admin 维护词库与内容"]
    Scripts["scripts/* 本地工具集"]
  end

  subgraph GH["GitHub 仓库 + Actions + Releases"]
    Source["脱敏源码 (无 app.db / .master.key / 60MB 模型)"]
    OTA["web-v* 标签 → dist/web-bundle.zip + update-manifest.json"]
    APK["apk-v* 标签 → francais-review-vX.Y.Z.apk"]
  end

  subgraph Cloud["Fly.io 云端节点 (HTTPS)"]
    Backend["Node 22.5 + edge-tts + APP_ACCESS_TOKEN"]
    Volume["持久化 Volume /data (app.db + audio_cache)"]
  end

  subgraph Android["Android 客户端 (Capacitor)"]
    Shell["内置 web/public/ + mobile-bridge.js"]
    Updater["@capgo/capacitor-updater"]
  end

  Admin --> Scripts --> Source
  Source --> OTA
  Source --> APK
  Scripts -. "fly deploy" .-> Backend
  Backend <--> Volume
  Shell -- "HTTPS + X-App-Token" --> Backend
  Updater -- "拉取 manifest" --> OTA
  Updater -- "minNativeVersion 不足时跳转" --> APK
```

### 为什么这套架构最适合你的场景？
1. **零 VPN 冲突**：手机通过标准 HTTPS 连接 Fly.io，彻底绕开 Tailscale 抢占 Android VPN 槽位的问题。
2. **双端绝对同步**：FSRS 记忆曲线、微冲刺断点、动词卡片与错题诊断全部保存在云端单个 `app.db`，换设备立刻接着刷。
3. **更新极省心**：
   - **后端改动**（出题规则、判分、词库、FSRS）：`fly deploy` 瞬间全端生效，手机不用下载任何东西；
   - **前端小改动**（样式、提示、交互优化）：打 `web-v*` 标签由 GitHub Actions 生成约几十 KB 的 `web-bundle.zip`，手机内通过 `@capgo/capacitor-updater` 免重装热更新；
   - **原生底层大改**（改图标、加原生插件/权限）：升 `minNativeVersion` 并打 `apk-v*` 标签，App 弹窗引导下载最新 `.apk`。

---

## 二、Phase 1（本轮已全部落地）

| 能力模块 | 已落地文件 | 说明 |
| :--- | :--- | :--- |
| GitHub 脱敏守卫 | `.gitignore`、`web/.gitignore`、`scripts/git-preflight.mjs`、`scripts/install-git-hooks.ps1` | 自动拦截数据库、备份、密钥、`.env`、Keystore 与 >5 MB 大文件 |
| 课程种子 & 迁移导出 | `scripts/export-clean-seed.mjs`、`scripts/export-personal-db.mjs`、`web/data/curated_seed.json` | 已将 L7–L9/L98/L99 纯净词库抽离；个人库用 `VACUUM INTO` 无损导出 |
| 后端云端适配 | `web/server/api.mjs`、`web/server/index.mjs`、`web/server/db.mjs` | `APP_ACCESS_TOKEN`、`APP_CORS_ORIGINS`、`/api/health`、`applyCuratedSeed` |
| 容器与 Fly.io 配置 | `Dockerfile`、`.dockerignore`、`scripts/docker-entrypoint.sh`、`fly.toml` | `node:22-slim` + Python `edge-tts` + `/data` Volume 挂载 |
| 前端远程与热更桥接 | `web/public/js/api.js`、`audio.js`、`app.js`、`settings.js`、`mobile-bridge.js` | 支持服务器地址/口令弹窗、Blob 鉴权播音、双层更新检查 |
| 打包与发版脚本 | `scripts/build-web-bundle.mjs`、`prepare-mobile.mjs`、`github-init-push.ps1`、`fly-deploy.ps1`、`release.ps1` | 跨平台纯 Node ZIP 打包 + Windows 一键引导脚本 |
| GitHub Actions 流水线 | `.github/workflows/ci.yml`、`.github/workflows/release-mobile.yml` | 推送自动质检；推标签自动发 `web-bundle.zip` / `.apk` |

---

## 三、Phase 2：首次推上 GitHub 并生成 Android APK

### 3.1 第一步：确认仓库名并推送到 GitHub
1. 你的 GitHub 仓库地址为 `https://github.com/Luckymax-git/Francais-review.git`（已写入 [mobile/release-meta.json](../mobile/release-meta.json) 的 `"githubRepo": "Luckymax-git/Francais-review"`）。
2. 如需预演或再次同步本地改动到 GitHub，可执行：
   ```powershell
   .\scripts\github-init-push.ps1 -RepoUrl "https://github.com/Luckymax-git/Francais-review.git" -DryRun
   ```
3. 去掉 `-DryRun` 即可完成推送（脚本会自动挂载 `.git/hooks/pre-push` 防误推守卫）：
   ```powershell
   .\scripts\github-init-push.ps1 -RepoUrl "https://github.com/Luckymax-git/Francais-review.git"
   ```

### 3.2 第二步：完成 Fly.io 部署与个人进度上传
严格按 [FLY_DEPLOY_GUIDE.md](./FLY_DEPLOY_GUIDE.md) 完成：
- 创建应用与 `francais_data` 卷；
- 设置 `APP_ACCESS_TOKEN`；
- 执行 `.\scripts\fly-deploy.ps1 -Action deploy` 和 `.\scripts\fly-deploy.ps1 -Action upload-db`。

### 3.3 第三步：配置 Android 签名密钥（强烈推荐，否则无法覆盖安装升级）
如果不固定签名证书，每次重装正式 APK 会提示「签名冲突」需要卸载重装。

在本机生成一次签名证书（**生成在仓库外，例如 `D:\Secrets\`，绝不要放进项目仓库提交！**）：

```powershell
mkdir D:\Secrets -Force
keytool -genkey -v -keystore D:\Secrets\francais-release.keystore `
  -alias francais -keyalg RSA -keysize 2048 -validity 10000
```

将证书转为 Base64 并添加到 GitHub 仓库的 **Settings → Secrets and variables → Actions → New repository secret**：

```powershell
# 复制输出的 Base64 文本（不要带换行以外的杂字符）
[Convert]::ToBase64String([IO.File]::ReadAllBytes("D:\Secrets\francais-release.keystore")) | Set-Clipboard
```

在 GitHub Repository Secrets 中配置以下 4 项：
- `ANDROID_KEYSTORE_BASE64`：剪贴板里的 Base64 字符串
- `ANDROID_KEYSTORE_PASSWORD`：你设置的 keystore 密码
- `ANDROID_KEY_ALIAS`：`francais`
- `ANDROID_KEY_PASSWORD`：你设置的 key 密码

> [!TIP]
> 请把 `D:\Secrets\francais-release.keystore` 和密码另存一份到网盘/U盘冷备份！即使还没配 Secrets，CI 也会先自动产出 Debug APK 供你体验。

### 3.4 第四步：初始化 `mobile/`（本地可选）或直接触发 CI 出首个 APK

**方式一：纯云端 GitHub Actions 出包（本机无需装 Android Studio）**

由于 `.github/workflows/release-mobile.yml` 已内置 Capacitor 自动初始化与构建逻辑，只需打一个 `apk-v1.0.0` 标签即可出包：

```powershell
.\scripts\release.ps1 -Mode apk -Version 1.0.0 -Notes "首个 Android 客户端正式版"
```

等待 GitHub Actions 运行约 3–5 分钟，在仓库右侧 **Releases** 下载 `francais-review-v1.0.0.apk`！

**方式二：本地初始化 `mobile/` 以便定制图标/启动屏与 `adb` 直装**

如果你希望后续定制应用图标、开屏图或本地微调 `AndroidManifest.xml`：

```powershell
node scripts/prepare-mobile.mjs
cd mobile
npm init -y
npm install @capacitor/core@^6.0.0 @capacitor/android@^6.0.0 @capgo/capacitor-updater@^6.0.0
npx cap init "法语复习" "com.francais.review" --web-dir www
npx cap add android
npx cap sync android
```

然后可配置 `@capgo/capacitor-updater` 的 `capacitor.config.json`：

```json
{
  "appId": "com.francais.review",
  "appName": "法语复习",
  "webDir": "www",
  "plugins": {
    "CapacitorUpdater": {
      "autoUpdate": false
    }
  }
}
```
> 设为 `autoUpdate: false` 是因为我们由 `web/public/js/mobile-bridge.js` 手动对比 GitHub Releases `update-manifest.json` 决定走“热下载 zip”还是“跳转下载 APK”，完全可控且零额外收费。

### 3.5 第五步：手机安装与真机验收清单
1. 用数据线或传输软件把 `.apk` 装上手机（本机已备有 `D:\ADB\adb.exe`，也可用 `adb install -r francais-review-v1.0.0.apk`）。
2. 首次打开 App，若提示配置服务器：点击「**配置云端服务器 / 口令**」：
   - **服务器地址**：`https://francais-review-luckymax.fly.dev`
   - **访问口令**：填入你在 Fly.io 配置的 `APP_ACCESS_TOKEN`
   - 点击「测试连接」→「保存并连接」。
3. **真机验收 6 项**：
   - [ ] 打开 `单词` / `微冲刺` / `动词变位` / `活动` 显示真实进度；
   - [ ] 打开手机原有 VPN/代理状态下仍可正常刷题提交、FSRS 正常推进；
   - [ ] 点击朗读能正常播放 Edge Neural 法语声音（Blob 鉴权通道）；
   - [ ] 做一局微冲刺并提交 1 题，电脑浏览器刷新后实时可见该条记录；
   - [ ] 断网时出现友好重连弹窗而非白屏崩溃；
   - [ ] 进入 `设置 → 云端连接与客户端更新 → 检查客户端更新`，不报错且能正确识别当前版本。

---

## 四、Phase 3（日常维护与协作规范）

关于**推上 GitHub 仓库后的分支合并、分级更新推送（后端 / 前端热更 / 大版本 APK）以及灾备回滚**，请直接查阅：
- [MAINTENANCE_WORKFLOW.md](./MAINTENANCE_WORKFLOW.md)
