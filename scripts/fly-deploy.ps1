<#
.SYNOPSIS
  Fly.io 本地运维脚本（环境自检、部署后端、安全上传个人 app.db、拉回冷备）。
.EXAMPLE
  .\scripts\fly-deploy.ps1 -Action check
  .\scripts\fly-deploy.ps1 -Action deploy
  .\scripts\fly-deploy.ps1 -Action upload-db
  .\scripts\fly-deploy.ps1 -Action backup-db
#>
param(
  [ValidateSet("check", "deploy", "upload-db", "backup-db")]
  [string]$Action = "check",
  [string]$AppName = "",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

function Resolve-FlyBin {
  $cmd = Get-Command fly -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command flyctl -ErrorAction SilentlyContinue }
  if (-not $cmd) {
    $fallback = Join-Path $env:USERPROFILE ".fly\bin\flyctl.exe"
    if (Test-Path $fallback) { return $fallback }
    throw "未找到 fly / flyctl CLI，请先按 docs/FLY_DEPLOY_GUIDE.md 安装 Fly CLI。"
  }
  return $cmd.Source
}

function Read-AppName {
  if ($AppName) { return $AppName }
  $toml = Join-Path $Root "fly.toml"
  if (Test-Path $toml) {
    $m = Select-String -Path $toml -Pattern "^app\s*=\s*['`"]([^'`"]+)['`"]" | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
  }
  throw "无法从 fly.toml 读取 app 名称，请传入 -AppName。"
}

$FlyBin = Resolve-FlyBin
$TargetApp = Read-AppName

switch ($Action) {
  "check" {
    Write-Host "[fly-deploy] 检查 Fly.io 登录态与应用状态 ($TargetApp)..." -ForegroundColor Cyan
    & $FlyBin version
    & $FlyBin auth whoami
    & $FlyBin status -a $TargetApp
    & $FlyBin volumes list -a $TargetApp
  }

  "deploy" {
    Write-Host "[fly-deploy] 1/2 校验本地词库内容..." -ForegroundColor Yellow
    npm --prefix web run validate
    if ($LASTEXITCODE -ne 0) { throw "validate 未通过，已中止部署" }
    Write-Host "[fly-deploy] 2/2 执行 fly deploy ($TargetApp)..." -ForegroundColor Yellow
    if ($DryRun) {
      Write-Host "[DryRun] $FlyBin deploy --app $TargetApp" -ForegroundColor Gray
      exit 0
    }
    & $FlyBin deploy --app $TargetApp
    if ($LASTEXITCODE -ne 0) { throw "fly deploy 失败" }
    Write-Host "[fly-deploy] ✓ 部署完成，建议核验 https://$TargetApp.fly.dev/api/health" -ForegroundColor Green
  }

  "upload-db" {
    Write-Host "[fly-deploy] 1/4 使用 VACUUM INTO 导出干净单文件数据库..." -ForegroundColor Yellow
    node scripts/export-personal-db.mjs
    if ($LASTEXITCODE -ne 0) { throw "导出个人数据库失败" }

    $LocalDb = Join-Path $Root "backups\fly-migration\app.db"
    $RemoteBackup = "/data/backups/pre-upload-$(Get-Date -Format 'yyyyMMdd-HHmmss').db"

    if ($DryRun) {
      Write-Host "[DryRun] 将备份远端 /data/app.db -> $RemoteBackup 并上传 $LocalDb -> /data/app.db" -ForegroundColor Gray
      exit 0
    }

    Write-Host "[fly-deploy] 2/4 备份远端已有数据库 (如存在)..." -ForegroundColor Yellow
    & $FlyBin ssh console -a $TargetApp -C "sh -c 'mkdir -p /data/backups && if [ -f /data/app.db ]; then cp -f /data/app.db $RemoteBackup; fi && rm -f /data/app.db-wal /data/app.db-shm'"

    Write-Host "[fly-deploy] 3/4 通过 SFTP 上传 $LocalDb -> /data/app.db ..." -ForegroundColor Yellow
    $sftpScript = "put `"$($LocalDb -replace '\\','/')`" /data/app.db`nexit`n"
    $sftpScript | & $FlyBin ssh sftp shell -a $TargetApp
    if ($LASTEXITCODE -ne 0) { throw "SFTP 上传失败" }

    Write-Host "[fly-deploy] 4/4 重启机器以加载上传后的数据库..." -ForegroundColor Yellow
    & $FlyBin apps restart $TargetApp
    Write-Host "[fly-deploy] ✓ 数据库已迁移至 Fly Volume /data/app.db，请访问 /api/health 与前端核对进度。" -ForegroundColor Green
  }

  "backup-db" {
    $PullDir = Join-Path $Root "backups\fly-pull"
    New-Item -ItemType Directory -Force -Path $PullDir | Out-Null
    $Dest = Join-Path $PullDir "app-$(Get-Date -Format 'yyyyMMdd-HHmmss').db"
    if ($DryRun) {
      Write-Host "[DryRun] 将拉取 ${TargetApp}:/data/app.db -> $Dest" -ForegroundColor Gray
      exit 0
    }
    Write-Host "[fly-deploy] 从云端拉取热备到 $Dest ..." -ForegroundColor Yellow
    $SnapRemote = "/tmp/fly-backup-snap.db"
    & $FlyBin ssh console -a $TargetApp -C "node -e `"const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/data/app.db');d.exec('VACUUM INTO ''$SnapRemote''');d.close();`""
    & $FlyBin ssh sftp get -a $TargetApp $SnapRemote $Dest
    & $FlyBin ssh console -a $TargetApp -C "rm -f $SnapRemote"
    Write-Host "[fly-deploy] ✓ 已拉回完整单文件冷备: $Dest" -ForegroundColor Green
  }
}
