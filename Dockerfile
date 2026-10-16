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

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src

RUN mkdir -p /app/uploads/mbtiles /app/logs \
    && chown -R node:node /app/uploads /app/logs

USER node

EXPOSE 3000

# Run node directly so SIGTERM reaches the app's graceful shutdown handler.
CMD ["node", "src/server.js"]
