#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js。请先安装 Node.js 22.5 或更高版本。"
  exit 1
fi

node -e "const v=process.versions.node.split('.').map(Number); if (v[0] < 22 || (v[0] === 22 && v[1] < 5)) { console.error('需要 Node.js >= 22.5，当前 ' + process.version); process.exit(1); }"

echo "法语复习启动中…… http://127.0.0.1:8123"
exec node server/index.mjs
