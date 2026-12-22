# Build stage: compiles native modules (sqlite3) with tools that stay out of the final image.
FROM node:22-bookworm-slim AS deps

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Runtime stage
FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV UPLOAD_DIR=uploads
# Containers log to stdout (rotated by Docker); set LOG_TO_FILE=true for bounded files in /app/logs.
ENV LOG_TO_FILE=false

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src

RUN mkdir -p /app/uploads/mbtiles /app/logs \
    && chown -R node:node /app/uploads /app/logs

USER node

EXPOSE 3000

# Readiness: MongoDB reachable and upload storage writable (see /api/v1/health/ready).
# Uses Node's built-in fetch, so no curl/wget is needed in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/health/ready').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Run node directly so SIGTERM reaches the app's graceful shutdown handler
# (it finishes in-flight requests, closes SQLite and MongoDB within SHUTDOWN_TIMEOUT_MS).
CMD ["node", "src/server.js"]
