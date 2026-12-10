# Humble Bundle ebook downloader: headless Playwright Firefox + curl. Built for Synology (x86-64) Container Manager; works on any Docker host (arm64 untested).
# The base image version must match the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.65.2-noble

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl python3 ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/ ./src/
RUN chmod +x src/run.sh

ENV DATA_DIR=/data \
    COOKIE_SOURCE=file \
    COOKIES_FILE=/data/_meta/.secrets/cookies.json \
    CONCURRENCY=4 \
    MIN_FREE_GB=20 \
    HOME=/tmp
VOLUME ["/data"]
ENTRYPOINT ["/app/src/run.sh"]
CMD ["1"]
