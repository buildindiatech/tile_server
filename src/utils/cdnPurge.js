import env from "../config/env.js";
import logger from "./logger.js";

/**
 * Cloudflare cache invalidation for one tileset's public URLs (its tiles and TileJSON),
 * after a replacement, deletion, status or name change, or a WebP version becoming
 * ready or being removed.
 *
 * - Off unless CLOUDFLARE_PURGE_ENABLED=true. Never purges the whole zone.
 * - Runs in the background: an API change never waits for Cloudflare and never fails
 *   because of it. Purges for the same tileset that are still waiting are merged.
 * - Network errors, HTTP 429 and 5xx are retried with exponential backoff (429 honours
 *   Retry-After); other errors are not. A final failure is logged as an error and shown
 *   in the admin System Health details. Tiles then expire by their own max-age.
 * - Optionally purges once more after CLOUDFLARE_PURGE_REPEAT_AFTER_MS, to drop a stale
 *   copy cached by a request that was already in flight during the change.
 *
 * Methods (which ones a zone supports depends on the Cloudflare plan):
 * - prefix: "<host>/api/v1/tiles/<id>/" covers every tile URL and the TileJSON.
 * - tags:   Cache-Tag "tileset-<id>"; tile and TileJSON responses carry that header.
 * - urls:   only the TileJSON URLs; tile URLs cannot be listed, they expire by max-age.
 */

const PURGE_BATCH = 30; // conservative per-request limit for prefixes/tags/files

const stats = { queued: 0, succeeded: 0, failed: 0, lastSuccessAt: null, lastFailureAt: null, lastError: null };
const pending = new Map(); // tileId -> { reasons: Set, repeat: boolean }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

export const cacheTagFor = (tileId) => `tileset-${tileId}`;

/** Cache-Tag header for public tile and TileJSON responses (only used by the "tags" method). */
export const cacheTagHeader = (tileId) => (env.CLOUDFLARE_PURGE_ENABLED && env.CLOUDFLARE_PURGE_METHOD === "tags" ? cacheTagFor(tileId) : null);

const hosts = () => env.CLOUDFLARE_PURGE_HOSTS.length ? env.CLOUDFLARE_PURGE_HOSTS : [new URL(env.PUBLIC_BASE_URL).host];

/** The purge request bodies for one tileset (exported for tests). */
export const purgeBodiesFor = (tileId) => {
  let key;
  let values;

  if (env.CLOUDFLARE_PURGE_METHOD === "tags") {
    key = "tags";
    values = [cacheTagFor(tileId)];
  } else if (env.CLOUDFLARE_PURGE_METHOD === "urls") {
    key = "files";
    values = hosts().flatMap((host) => [`https://${host}/api/v1/tiles/${tileId}/tilejson.json`, `https://${host}/api/v1/tiles/${tileId}/tilejson.json?format=webp`]);
  } else {
    key = "prefixes";
    values = hosts().map((host) => `${host}/api/v1/tiles/${tileId}/`);
  }

  const bodies = [];
  for (let i = 0; i < values.length; i += PURGE_BATCH) bodies.push({ [key]: values.slice(i, i + PURGE_BATCH) });
  return bodies;
};

class PurgeError extends Error {
  constructor(message, { status = null, retryable = false, retryAfterMs = null, codes = [] } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.codes = codes;
  }
}

const sendPurge = async (body) => {
  let response;

  try {
    response = await fetch(`${env.CLOUDFLARE_API_BASE_URL}/zones/${env.CLOUDFLARE_ZONE_ID}/purge_cache`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(env.CLOUDFLARE_PURGE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PurgeError(`Cloudflare request failed: ${err.name === "TimeoutError" ? "timeout" : err.message}`, { retryable: true });
  }

  const result = await response.json().catch(() => null);

  if (response.ok && result?.success !== false) return;

  const codes = (result?.errors ?? []).map((e) => e.code).filter(Boolean);
  const retryAfter = Number(response.headers.get("retry-after"));

  throw new PurgeError(`Cloudflare purge rejected: HTTP ${response.status}${codes.length ? ` (codes ${codes.join(", ")})` : ""}`, {
    status: response.status,
    codes,
    retryable: response.status === 429 || response.status >= 500,
    retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
  });
};

const run = async (tileId) => {
  const job = pending.get(tileId);
  pending.delete(tileId);
  const reasons = [...job.reasons];
  const meta = { tileId, reasons, method: env.CLOUDFLARE_PURGE_METHOD, repeat: job.repeat };

  for (let attempt = 1; ; attempt += 1) {
    try {
      for (const body of purgeBodiesFor(tileId)) await sendPurge(body);

      stats.succeeded += 1;
      stats.lastSuccessAt = new Date().toISOString();
      logger.info("CDN cache purged", { ...meta, attempts: attempt });

      if (!job.repeat && env.CLOUDFLARE_PURGE_REPEAT_AFTER_MS > 0) {
        setTimeout(() => schedule(tileId, "repeat", { repeat: true }), env.CLOUDFLARE_PURGE_REPEAT_AFTER_MS).unref?.();
      }
      return;
    } catch (err) {
      const lastAttempt = !err.retryable || attempt >= env.CLOUDFLARE_PURGE_MAX_ATTEMPTS;

      if (lastAttempt) {
        stats.failed += 1;
        stats.lastFailureAt = new Date().toISOString();
        stats.lastError = err.status ? `HTTP ${err.status}` : "network";
        logger.error("CDN cache purge failed; cached copies expire by their max-age", { ...meta, attempts: attempt, error: err.message, status: err.status, codes: err.codes });
        return;
      }

      const delay = err.retryAfterMs ?? Math.min(env.CLOUDFLARE_PURGE_RETRY_BASE_MS * 2 ** (attempt - 1), 60 * 1000);
      logger.warn("CDN cache purge failed; retrying", { ...meta, attempt, retryInMs: delay, error: err.message });
      await sleep(delay);
    }
  }
};

const schedule = (tileId, reason, { repeat = false } = {}) => {
  const existing = pending.get(tileId);

  if (existing) {
    existing.reasons.add(reason);
    existing.repeat &&= repeat;
    return;
  }

  pending.set(tileId, { reasons: new Set([reason]), repeat });
  stats.queued += 1;
  // Next tick: several changes made by one request are merged into one purge.
  setImmediate(() => void run(tileId).catch((err) => logger.error("CDN cache purge crashed", { tileId, error: err.message })));
};

/** Purges a tileset's public URLs from the CDN cache (no-op while disabled). */
export const purgeTileset = (tileId, reason) => {
  if (!env.CLOUDFLARE_PURGE_ENABLED) return;
  schedule(String(tileId), reason);
};

/** For admin System Health: states and counts only, never the zone or token. */
export const getCdnPurgeStatus = () => ({
  status: !env.CLOUDFLARE_PURGE_ENABLED ? "disabled" : stats.lastFailureAt && (!stats.lastSuccessAt || stats.lastFailureAt > stats.lastSuccessAt) ? "failing" : "ok",
  method: env.CLOUDFLARE_PURGE_ENABLED ? env.CLOUDFLARE_PURGE_METHOD : null,
  pending: pending.size,
  succeeded: stats.succeeded,
  failed: stats.failed,
  lastSuccessAt: stats.lastSuccessAt,
  lastFailureAt: stats.lastFailureAt,
  lastError: stats.lastError,
});
