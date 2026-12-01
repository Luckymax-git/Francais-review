<#
.SYNOPSIS
  Phase 3 分级发版自动化脚本：按改动范围分别执行「仅后端部署」「前端热更 web-v*」「原生大更新 apk-v*」「词库内容同步」。
.EXAMPLE
  .\scripts\release.ps1 -Mode web -Version 2.11.0 -Notes "修复微冲刺翻译提示" -DryRun
  .\scripts\release.ps1 -Mode backend
  .\scripts\release.ps1 -Mode apk -Version 1.1.0 -Notes "升级 Capacitor 插件" -DryRun
  .\scripts\release.ps1 -Mode sync-content
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("backend", "web", "apk", "sync-content")]
  [string]$Mode,
  [string]$Version = "",
  [string]$Notes = "",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

Write-Host "[release] 模式=$Mode DryRun=$DryRun" -ForegroundColor Cyan

# 前置强制校验
npm --prefix web run validate
if ($LASTEXITCODE -ne 0) { throw "内容校验 validate 失败" }

node scripts/git-preflight.mjs
if ($LASTEXITCODE -ne 0) { throw "git-preflight 安全检查未通过" }

switch ($Mode) {
  "sync-content" {
    Write-Host "[release:sync-content] 导出纯净 L7+ / 动词种子 (curated_seed.json)..." -ForegroundColor Yellow
    if ($DryRun) {
      Write-Host "[DryRun] node scripts/export-clean-seed.mjs && git status --short && .\scripts\fly-deploy.ps1 -Action deploy" -ForegroundColor Gray
      exit 0
    }
    node scripts/export-clean-seed.mjs
    if ($LASTEXITCODE -ne 0) { throw "export-clean-seed 失败" }
    node scripts/git-preflight.mjs
    if ($LASTEXITCODE -ne 0) { throw "导出后体检失败" }
    Write-Host "[release:sync-content] ✓ 已更新 web/data/curated_seed.json。请 git add/commit 后运行 .\scripts\fly-deploy.ps1 -Action deploy。" -ForegroundColor Green
  }

  "backend" {
    if ($DryRun) {
      Write-Host "[DryRun] git push && .\scripts\fly-deploy.ps1 -Action deploy" -ForegroundColor Gray
      exit 0
    }
    if (Test-Path (Join-Path $Root ".git")) {
      git push
      if ($LASTEXITCODE -ne 0) { throw "git push 失败" }
    }
    & (Join-Path $PSScriptRoot "fly-deploy.ps1") -Action deploy
  }

  "web" {
    if (-not $Version -or $Version -notmatch '^\d+\.\d+\.\d+$') {
      throw "web 热更发版必须传入合法语义化版本号，例如 -Version 2.11.0"
    }
    $Tag = "web-v$Version"
    if ($DryRun) {
      Write-Host "[DryRun] 1) 更新 web/package.json version -> $Version" -ForegroundColor Gray
      Write-Host "[DryRun] 2) 运行 node scripts/build-web-bundle.mjs 校验热更包" -ForegroundColor Gray
      Write-Host "[DryRun] 3) git commit + git tag -a $Tag + git push --follow-tags" -ForegroundColor Gray
      exit 0
    }
    node -e "const fs=require('fs');const p='web/package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.version='$Version';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');"
    if ($Notes) {
      node -e "const fs=require('fs');const p='mobile/release-meta.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.changelog=process.argv[1];fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');" $Notes
    }
    node scripts/build-web-bundle.mjs
    if ($LASTEXITCODE -ne 0) { throw "热更包构建校验失败" }

    git add web/package.json mobile/release-meta.json
    git commit -m "chore(release): $Tag"
    if ($LASTEXITCODE -ne 0) { throw "git commit 失败" }
    git tag -a $Tag -m ($Notes ? $Notes : "Web hot update $Version")
    git push --follow-tags
    if ($LASTEXITCODE -ne 0) { throw "git push --follow-tags 失败" }
    Write-Host "[release:web] ✓ 已推送标签 $Tag，GitHub Actions 将自动发布热更包到 Releases。" -ForegroundColor Green
  }

  "apk" {
    if (-not $Version -or $Version -notmatch '^\d+\.\d+\.\d+$') {
      throw "APK 大版本发版必须传入合法语义化版本号，例如 -Version 1.1.0"
    }
    $Tag = "apk-v$Version"
    if ($DryRun) {
      Write-Host "[DryRun] 1) 更新 mobile/release-meta.json nativeVersion & minNativeVersion -> $Version" -ForegroundColor Gray
      Write-Host "[DryRun] 2) git commit + git tag -a $Tag + git push --follow-tags" -ForegroundColor Gray
      exit 0
    }
    node -e "const fs=require('fs');const p='mobile/release-meta.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.nativeVersion='$Version';j.minNativeVersion='$Version';if(process.argv[1])j.changelog=process.argv[1];fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');" $Notes
    git add mobile/release-meta.json
    git commit -m "chore(mobile): release $Tag"
    if ($LASTEXITCODE -ne 0) { throw "git commit 失败" }
    git tag -a $Tag -m ($Notes ? $Notes : "Android APK release $Version")
    git push --follow-tags
    if ($LASTEXITCODE -ne 0) { throw "git push --follow-tags 失败" }
    Write-Host "[release:apk] ✓ 已推送标签 $Tag，GitHub Actions 将自动构建发布 APK。" -ForegroundColor Green
  }
}
