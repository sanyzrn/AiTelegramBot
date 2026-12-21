# Nexa video downloader worker: Node 22 (also the JS runtime yt-dlp needs) + yt-dlp + ffmpeg.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m pip install --no-cache-dir --break-system-packages "yt-dlp[default]" \
 && yt-dlp --version

WORKDIR /app
COPY server.mjs ./

ENV PORT=8080 \
    MAX_CONCURRENT=2 \
    MAX_BYTES=48234496 \
    JOB_TIMEOUT_MS=65000

EXPOSE 8080
USER node
CMD ["node", "server.mjs"]
