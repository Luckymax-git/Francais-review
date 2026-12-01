@echo off
rem ASCII-only + CRLF: cmd parses batch files in the system codepage (GBK on zh-CN),
rem so non-ASCII text here breaks into garbage "commands".
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22.5+ from https://nodejs.org/
  pause
  exit /b 1
)

node -e "const v=process.versions.node.split('.').map(Number); if (v[0] < 22 || (v[0] === 22 && v[1] < 5)) { console.error('[ERROR] Node.js >= 22.5 required, current ' + process.version); process.exit(1); }"
if errorlevel 1 (
  pause
  exit /b 1
)

echo Starting... http://127.0.0.1:8123  (admin: http://127.0.0.1:8123/admin)
echo Press Ctrl+C to stop.
start "" http://127.0.0.1:8123
node server\index.mjs
pause
