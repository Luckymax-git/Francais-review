<#
.SYNOPSIS
  Git 仓库初始化 + 脱敏体检 + 首次推送到 GitHub 引导脚本（Windows PowerShell）。
.EXAMPLE
  .\scripts\github-init-push.ps1 -RepoUrl "https://github.com/你的用户名/francais-review.git" -DryRun
  .\scripts\github-init-push.ps1 -RepoUrl "https://github.com/你的用户名/francais-review.git"
#>
param(
  [string]$RepoUrl = "",
  [string]$Branch = "main",
  [string]$CommitMessage = "chore: initialize sanitized repo for cloud and mobile release",
  [switch]$DryRun,
  [switch]$SkipPreflight
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

Write-Host "[github-init-push] 工作区: $Root" -ForegroundColor Cyan

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "未检测到 git，请先安装 Git for Windows。"
}

if (-not $SkipPreflight) {
  Write-Host "[1/4] 运行脱敏与大文件体检 (git-preflight.mjs)..." -ForegroundColor Yellow
  node scripts/git-preflight.mjs
  if ($LASTEXITCODE -ne 0) {
    throw "安全体检未通过！请先处理上方风险文件再推送。"
  }
}

$hasGit = Test-Path (Join-Path $Root ".git")
if (-not $hasGit) {
  if ($DryRun) {
    Write-Host "[DryRun] 将执行: git init -b $Branch" -ForegroundColor Gray
  } else {
    Write-Host "[2/4] 初始化 Git 仓库 (默认分支: $Branch)..." -ForegroundColor Yellow
    git init -b $Branch
    if ($LASTEXITCODE -ne 0) { throw "git init 失败" }
  }
} else {
  Write-Host "[2/4] 检测到已有 .git 目录，跳过初始化。" -ForegroundColor Green
}

if (-not $SkipPreflight -and $hasGit) {
  node scripts/git-preflight.mjs
  if ($LASTEXITCODE -ne 0) { throw "二次安全体检未通过" }
}

if ($DryRun) {
  Write-Host "[DryRun] 将执行:" -ForegroundColor Gray
  Write-Host "  1) node scripts/export-clean-seed.mjs"
  Write-Host "  2) powershell -File scripts/install-git-hooks.ps1"
  Write-Host "  3) git add -A && git status --short"
  Write-Host "  4) git commit -m `"$CommitMessage`""
  if ($RepoUrl) {
    Write-Host "  5) git remote add origin $RepoUrl (或 set-url)"
    Write-Host "  6) git push -u origin $Branch"
  } else {
    Write-Host "  5) 请传入 -RepoUrl 关联 GitHub 远程仓库地址"
  }
  exit 0
}

Write-Host "[3/4] 安装本地防误推 pre-push 钩子 & 暂存变更..." -ForegroundColor Yellow
& (Join-Path $PSScriptRoot "install-git-hooks.ps1")

git add -A
Write-Host "待提交文件概览 (前 40 项):" -ForegroundColor Cyan
git status --short | Select-Object -First 40

# 再以真实 git 索引运行一次 preflight 确保绝对安全
node scripts/git-preflight.mjs
if ($LASTEXITCODE -ne 0) {
  throw "暂存区存在敏感文件，已中止提交！"
}

$pending = git status --porcelain
if ($pending) {
  git commit -m $CommitMessage
  if ($LASTEXITCODE -ne 0) { throw "git commit 失败" }
} else {
  Write-Host "工作区无新变更需要提交。" -ForegroundColor Green
}

if (-not $RepoUrl) {
  Write-Host "[4/4] 未传入 -RepoUrl，已完成本地提交。" -ForegroundColor Yellow
  Write-Host "请先在 GitHub 创建空仓库，然后执行："
  Write-Host "  .\scripts\github-init-push.ps1 -RepoUrl `"https://github.com/<你的用户名>/<仓库名>.git`""
  exit 0
}

$existingOrigin = git remote get-url origin 2>$null
if ($LASTEXITCODE -eq 0 -and $existingOrigin) {
  if ($existingOrigin -ne $RepoUrl) {
    git remote set-url origin $RepoUrl
  }
} else {
  git remote add origin $RepoUrl
}

Write-Host "[4/4] 推送到 origin/$Branch ..." -ForegroundColor Yellow
git branch -M $Branch
git push -u origin $Branch
if ($LASTEXITCODE -ne 0) { throw "git push 失败" }

Write-Host "[github-init-push] ✓ 已成功安全推送到 $RepoUrl ($Branch)" -ForegroundColor Green
