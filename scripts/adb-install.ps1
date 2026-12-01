<#
.SYNOPSIS
  通过 ADB 将编译好的法语复习 .apk 安装到真机并自动拉起应用。
.EXAMPLE
  .\scripts\adb-install.ps1 -CheckDevice
  .\scripts\adb-install.ps1 -ApkPath "$env:USERPROFILE\Downloads\francais-review-v1.0.0.apk"
#>
param(
  [string]$ApkPath = "",
  [switch]$CheckDevice,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")

function Resolve-Adb {
  $cmd = Get-Command adb -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  if (Test-Path "D:\ADB\adb.exe") { return "D:\ADB\adb.exe" }
  throw "未找到 adb.exe，请将 D:\ADB 加入 PATH 或检查 D:\ADB\adb.exe。"
}

$AdbBin = Resolve-Adb
Write-Host "[adb-install] 使用 ADB: $AdbBin" -ForegroundColor Cyan

if ($DryRun) {
  Write-Host "[DryRun] $AdbBin devices && $AdbBin install -r <apk> && $AdbBin shell am start -n com.francais.review/.MainActivity" -ForegroundColor Gray
  exit 0
}

$DevOut = & $AdbBin devices
Write-Host $DevOut
$Online = $DevOut | Select-String -Pattern "\tdevice$"
if (-not $Online) {
  throw "未检测到已授权连接的 Android 设备！请在手机开启「开发者选项 → USB 调试」并插线授权后重试。"
}

if ($CheckDevice) {
  Write-Host "[adb-install] ✓ 设备已连接就绪。" -ForegroundColor Green
  exit 0
}

if (-not $ApkPath) {
  $Candidates = @(
    Get-ChildItem (Join-Path $Root "dist") -Filter "*.apk" -ErrorAction SilentlyContinue
    Get-ChildItem (Join-Path $env:USERPROFILE "Downloads") -Filter "francais-review-*.apk" -ErrorAction SilentlyContinue
    Get-ChildItem (Join-Path $Root "mobile\android\app\build\outputs\apk") -Recurse -Filter "*.apk" -ErrorAction SilentlyContinue
  ) | Sort-Object LastWriteTime -Descending
  if (-not $Candidates.Count) {
    throw "未找到 .apk 文件，请传入 -ApkPath `"C:\路径\francais-review-v1.0.0.apk`""
  }
  $ApkPath = $Candidates[0].FullName
}

if (-not (Test-Path $ApkPath)) {
  throw "APK 文件不存在: $ApkPath"
}

Write-Host "[adb-install] 正在安装 $ApkPath ..." -ForegroundColor Yellow
& $AdbBin install -r $ApkPath
if ($LASTEXITCODE -ne 0) { throw "adb install 失败" }

Write-Host "[adb-install] 正在启动 法语复习 (com.francais.review)..." -ForegroundColor Yellow
& $AdbBin shell am start -n com.francais.review/.MainActivity
Write-Host "[adb-install] ✓ 安装并启动完成！请按 docs/MOBILE_PORTING_PLAN.md 3.5 节逐项验收。" -ForegroundColor Green
