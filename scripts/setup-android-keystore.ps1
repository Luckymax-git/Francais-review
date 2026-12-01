<#
.SYNOPSIS
  在仓库外（默认 D:\Secrets\francais-release.keystore）生成 Android APK 正式签名证书，
  并将 Base64 复制到剪贴板以配置到 GitHub Actions Secrets。
.EXAMPLE
  .\scripts\setup-android-keystore.ps1 -DryRun
  .\scripts\setup-android-keystore.ps1
#>
param(
  [string]$OutPath = "D:\Secrets\francais-release.keystore",
  [string]$Alias = "francais",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command keytool -ErrorAction SilentlyContinue)) {
  throw "未检测到 keytool（请确认已安装 JDK 17 且加入 PATH）。"
}

Write-Host "[setup-android-keystore] 证书目标路径（仓库外）: $OutPath" -ForegroundColor Cyan

if ($DryRun) {
  Write-Host "[DryRun] 将执行 keytool -genkey -v -keystore $OutPath -alias $Alias -keyalg RSA -keysize 2048 -validity 10000" -ForegroundColor Gray
  Write-Host "[DryRun] 并复制 Base64 至剪贴板用于设置 GitHub Repository Secrets。" -ForegroundColor Gray
  exit 0
}

$Dir = Split-Path -Parent $OutPath
New-Item -ItemType Directory -Force -Path $Dir | Out-Null

function Convert-SecureToPlain([Security.SecureString]$sec) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

if (-not (Test-Path $OutPath)) {
  Write-Host "注意：Java 证书密码至少需要 6 个字符；输入时终端会显示 * 号：" -ForegroundColor Yellow
  $sec1 = Read-Host -Prompt "请输入证书密码 (至少 6 位)" -AsSecureString
  $sec2 = Read-Host -Prompt "请再次输入证书密码确认" -AsSecureString
  $pass1 = Convert-SecureToPlain $sec1
  $pass2 = Convert-SecureToPlain $sec2
  if ($pass1.Length -lt 6) { throw "证书密码至少需要 6 个字符。" }
  if ($pass1 -ne $pass2) { throw "两次输入的密码不一致，请重试。" }

  & keytool -genkeypair -v `
    -keystore $OutPath `
    -alias $Alias `
    -keyalg RSA -keysize 2048 -validity 10000 `
    -storepass $pass1 -keypass $pass1 `
    -dname "CN=Francais Review, OU=Mobile, O=Personal, L=Local, ST=Local, C=CN"
  if ($LASTEXITCODE -ne 0) { throw "keytool 生成失败" }
} else {
  Write-Host "检测到已有证书文件 $OutPath，直接导出 Base64。" -ForegroundColor Green
}

$B64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($OutPath))
$B64 | Set-Clipboard

Write-Host ""
Write-Host "✓ Base64 已复制到剪贴板！请打开 GitHub Secrets 页面：" -ForegroundColor Green
Write-Host "  https://github.com/Luckymax-git/Francais-review/settings/secrets/actions" -ForegroundColor Cyan
Write-Host "添加以下 4 个 Repository secrets：" -ForegroundColor Yellow
Write-Host "  1. ANDROID_KEYSTORE_BASE64   -> 直接粘贴（Ctrl+V）"
Write-Host "  2. ANDROID_KEYSTORE_PASSWORD -> 你刚才设置的密码"
Write-Host "  3. ANDROID_KEY_ALIAS         -> $Alias"
Write-Host "  4. ANDROID_KEY_PASSWORD      -> 你刚才设置的密码"
