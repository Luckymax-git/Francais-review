---
name: cloud-mobile-ops
description: >-
  Runbook for operating Fly.io backend deployments, inspecting uploaded mobile client error logs,
  maintaining GitHub Actions Android APK builds, and shipping two-tier OTA updates for Francais Review.
  Use when deploying to Fly.io, debugging mobile fetch/TTS/OTA errors, fixing Android Gradle/SDK CI,
  or releasing web-v* / apk-v* tags.
---

# Cloud & Mobile Operations Runbook

## 1. Fly.io 云端运维与手机日志排查
- **应用与区域**：`francais-review-luckymax`，区域 `sin`（新加坡；`hkg` 已弃用且受 Gemini API 地区限制），持久化卷 `/data`（含 `app.db`、`audio_cache/`、`logs/client-errors.jsonl`）。
- **CLI 路径**（Windows 未必注入 `PATH`）：`C:\Users\26763\.fly\bin\flyctl.exe`（本地运维优先用 `.\scripts\fly-deploy.ps1`）。
- **拉取手机端上传日志与实例日志**：
  - 查看手机上传日志：`C:\Users\26763\.fly\bin\flyctl.exe ssh console -a francais-review-luckymax -C "cat /data/logs/client-errors.jsonl"`
  - 查看最近服务端日志：`C:\Users\26763\.fly\bin\flyctl.exe logs -a francais-review-luckymax --no-tail`
- **Fly.io Trial 5 分钟休眠与优雅停机**：无信用卡 Trial 实例每运行满 5 分钟会被平台发送 `SIGINT` 强停重启。`web/server/index.mjs` 必须在 `shutdown()` 中先调用 `server.close()` 放行在途 HTTP/TTS 请求，再关闭 `tts` 与 `db`；前端 `audio.js` 对 `500/502/503/504` 与网络瞬断自动重试最多 3 次。

## 2. GitHub Actions Android APK 构建契约
- **Android SDK 安装**：禁止使用 `android-actions/setup-android@v3`（在最新 `ubuntu-latest` 上执行 `sdkmanager tools` 会失败）。应直接定位 runner 预装 `$ANDROID_HOME/cmdline-tools/*/bin/sdkmanager`，自动接受协议并安装 `"platform-tools"` `"platforms;android-35"` `"build-tools;35.0.0"`。
- **工具链版本对齐**：`@capgo/capacitor-updater@6.53+` 依赖 `androidx.work:work-runtime:2.10.5` 与 `androidx.lifecycle:lifecycle-process:2.10.0`，要求：
  - `mobile/android/variables.gradle`：`minSdkVersion = 23`、`compileSdkVersion = 35`、`targetSdkVersion = 34`（避免 Android 15 强制 edge-to-edge 遮挡）。
  - `mobile/android/build.gradle`：AGP `8.7.2`。
  - `mobile/android/gradle/wrapper/gradle-wrapper.properties`：`gradle-8.9-all.zip`。
  - Java 17，官方 Actions（`checkout` / `setup-node` / `setup-java`）保持 `@v5`（Node 24 运行时）。
- **Keystore 安全**：CI 仅从 GitHub **Repository secrets**（非 Environment secrets）读取 `ANDROID_KEYSTORE_*`，解码时 `tr -d '[:space:]'` 去空白并用 `trap 'rm -f app/release.keystore' EXIT` 自动清理。

## 3. 两级 OTA 热更新契约（Web Proxy + Capgo）
- **版本分级**：
  - 仅改动 `web/public/**` 时，走轻量化热更新：`.\scripts\release.ps1 -Mode web -Version X.Y.Z -Notes "..."`。
  - 改动原生插件、Gradle、`capacitor.config.json` 或应用图标/桥接更新逻辑时，发完整原生包：`.\scripts\release.ps1 -Mode apk -Version X.Y.Z -Notes "..."`。
- **云端代理防 CORS / 断连**：手机端 `checkForAppUpdate()` 与 `applyWebHotUpdate()` 优先请求后端 `/api/mobile/update-manifest?refresh=1` 与 `/api/mobile/update-bundle?token=...`（`web/server/api.mjs` 仅代理白名单仓库 `Luckymax-git/Francais-review`，限制包体 `<= 25 MB`）。
- **Capgo 下载强制校验**：`CapacitorUpdater.download({ url, version, checksum })` **必须**传入 64 位小写 Hex SHA-256 `checksum`，否则原生层直接拒绝并报错 `Checksum required` / `Failed to download from: ...`。
- **打包自举防循环**：`scripts/build-web-bundle.mjs` 必须把最新的 `mobile-config.json` 打入 `web-bundle.zip` 并在打完包后计算整体 `sha256`，防止热更重启后前端读不到新 `webVersion` 而重复弹窗提示更新。
