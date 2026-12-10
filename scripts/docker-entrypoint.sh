#!/bin/sh
set -eu

DATA_DIR="${APP_DATA_DIR:-/data}"
SEED_DIR="/app/web/data-seed"

mkdir -p "$DATA_DIR" "$DATA_DIR/logs" "$DATA_DIR/audio_cache" "$DATA_DIR/audio_cache/sentences" "$DATA_DIR/audio_cache/dictee" "$DATA_DIR/backups"

# 同步只读 JSON 词库/句库种子到持久化目录，绝不覆盖 app.db / .master.key / audio_cache / backups
if [ -d "$SEED_DIR" ]; then
  for f in "$SEED_DIR"/*.json; do
    [ -e "$f" ] || continue
    cp -f "$f" "$DATA_DIR/$(basename "$f")"
  done
fi

cd /app/web
exec node server/index.mjs
