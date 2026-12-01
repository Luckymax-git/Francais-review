<#
.SYNOPSIS
  在 .git/hooks/pre-push 安装防误推守卫，每次 git push 自动运行 scripts/git-preflight.mjs。
#>
$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$GitDir = Join-Path $Root ".git"

if (-not (Test-Path $GitDir)) {
  throw "当前目录尚未初始化 Git 仓库 (.git 不存在)。请先运行 git init 或 scripts/github-init-push.ps1。"
}

$HooksDir = Join-Path $GitDir "hooks"
New-Item -ItemType Directory -Force -Path $HooksDir | Out-Null
$HookFile = Join-Path $HooksDir "pre-push"

$HookScript = @'
#!/bin/sh
echo "[pre-push] Running scripts/git-preflight.mjs..."
node scripts/git-preflight.mjs
STATUS=$?
if [ $STATUS -ne 0 ]; then
  echo "[pre-push] Push blocked by git-preflight.mjs! Clean sensitive or oversized files first."
  exit 1
fi
'@

# 使用 LF 换行写入，兼容 Git for Windows bash
[System.IO.File]::WriteAllText($HookFile, ($HookScript -replace "`r`n", "`n"), [System.Text.UTF8Encoding]::new($false))
Write-Host "[install-git-hooks] ✓ 已安装 .git/hooks/pre-push 防误推检查。" -ForegroundColor Green
