# syntax=docker/dockerfile:1
FROM node:22-slim

WORKDIR /app

# 安装 Python + edge-tts 以保持在线单语法语 Edge Neural TTS（严格使用 node:22-slim 内置 node:sqlite）
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
  && python3 -m venv /opt/tts-venv \
  && /opt/tts-venv/bin/pip install --no-cache-dir --upgrade pip edge-tts \
  && rm -rf /var/lib/apt/lists/*

COPY web/package.json /app/web/package.json
COPY web/server /app/web/server
COPY web/public /app/web/public
COPY web/scripts /app/web/scripts

# 只读课程种子放在 /app/web/data-seed，防止被 Fly Volume /data 挂载遮蔽
RUN mkdir -p /app/web/data-seed /data
COPY web/data/*.json /app/web/data-seed/

COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production \
    APP_HOST=0.0.0.0 \
    ALLOW_LAN=1 \
    APP_PORT=8123 \
    APP_DATA_DIR=/data \
    APP_DB=/data/app.db \
    APP_LOG_DIR=/data/logs \
    TTS_PYTHON=/opt/tts-venv/bin/python \
    APP_TIMEZONE=Asia/Shanghai

EXPOSE 8123

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
