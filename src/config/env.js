import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

/**
 * Configuration problems found while reading the environment.
 * - errors:   the server must not start (thrown below, in every environment)
 * - warnings: the server starts; they are logged at startup (see src/server.js)
 */
const errors = [];
const warnings = [];

const raw = (name) => {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
};

const parseList = (value) =>
  (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const parseBoolean = (value, fallback) => {
  if (value === undefined || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
};

/** Positive number setting; an invalid value is a configuration error instead of a silent fallback. */
const parsePositive = (name, fallback, { integer = true } = {}) => {
  const value = raw(name);

  if (value === undefined) {
    return fallback;
  }

  const number = Number(value);

  if (!Number.isFinite(number) || number <= 0 || (integer && !Number.isInteger(number))) {
    errors.push(`${name} must be a positive ${integer ? "integer" : "number"} (got "${value}")`);
    return fallback;
  }

  return number;
};

/** Number >= 0 (integer); an invalid value is a configuration error. */
const parseNonNegative = (name, fallback) => {
  const value = raw(name);

  if (value === undefined) {
    return fallback;
  }

  const number = Number(value);

  if (!Number.isInteger(number) || number < 0) {
    errors.push(`${name} must be a whole number of 0 or more (got "${value}")`);
    return fallback;
  }

  return number;
};

const NODE_ENV = raw("NODE_ENV") || "development";
const UPLOAD_DIR = raw("UPLOAD_DIR") || "uploads";

const env = {
  NODE_ENV,
  PORT: parsePositive("PORT", 5000),
  CLIENT_URL: process.env.CLIENT_URL || "*",
  // Public origin used for absolute tile URLs in TileJSON, e.g. https://tile.thebi.tech
  PUBLIC_BASE_URL: (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, ""),

  MONGO_URI: raw("MONGO_URI") || "mongodb://127.0.0.1:27017/myapp_db",
  // How long startup waits for MongoDB before failing.
  MONGO_CONNECT_TIMEOUT_MS: parsePositive("MONGO_CONNECT_TIMEOUT_MS", 30000),

  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
  JWT_ACCESS_EXPIRES_IN: process.env.JWT_ACCESS_EXPIRES_IN || "15m",
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || "7d",

  MAX_FILE_UPLOAD_MB: parsePositive("MAX_FILE_UPLOAD_MB", 5, { integer: false }),
  MAX_MBTILES_UPLOAD_MB: parsePositive("MAX_MBTILES_UPLOAD_MB", 500, { integer: false }),
  UPLOAD_DIR,
  // Absolute upload root. path.resolve keeps relative UPLOAD_DIR values working as before.
  UPLOAD_ROOT: path.resolve(process.cwd(), UPLOAD_DIR),
  // URL prefix for public uploads (avatars): "/uploads" for the default UPLOAD_DIR, as before.
  UPLOAD_PUBLIC_PATH: path.isAbsolute(UPLOAD_DIR) ? "/uploads" : `/${UPLOAD_DIR.replace(/^\.?\/+|\/+$/g, "")}`,
  // Incomplete uploads left in the staging folder are removed after this age.
  STAGING_MAX_AGE_MS: parsePositive("STAGING_MAX_AGE_MS", 60 * 60 * 1000),

  RATE_LIMIT_WINDOW_MIN: parsePositive("RATE_LIMIT_WINDOW_MIN", 15),
  RATE_LIMIT_MAX_REQUESTS: parsePositive("RATE_LIMIT_MAX_REQUESTS", 100),

  // Authentication rate limits (per client IP).
  AUTH_RATE_LIMIT_WINDOW_MIN: parsePositive("AUTH_RATE_LIMIT_WINDOW_MIN", 15),
  LOGIN_RATE_LIMIT_MAX: parsePositive("LOGIN_RATE_LIMIT_MAX", 10),
  AUTH_RATE_LIMIT_MAX: parsePositive("AUTH_RATE_LIMIT_MAX", 30),

  // Self-registration is disabled unless explicitly enabled.
  ALLOW_PUBLIC_REGISTRATION: parseBoolean(process.env.ALLOW_PUBLIC_REGISTRATION, false),

  // Trusted origins for authentication, user and administrative APIs.
  // Empty means "use the defaults in src/config/cors.js" (localhost only outside production).
  CORS_ALLOWED_ORIGINS: parseList(process.env.CORS_ALLOWED_ORIGINS),
  CORS_ALLOWED_DOMAINS: parseList(process.env.CORS_ALLOWED_DOMAINS),

  // Reverse proxies whose X-Forwarded-* headers are trusted. See src/config/proxy.js.
  TRUST_PROXY: process.env.TRUST_PROXY || "loopback,cloudflare",

  // SQLite (MBTiles) connection pool.
  SQLITE_MAX_CONNECTIONS: parsePositive("SQLITE_MAX_CONNECTIONS", 64),
  SQLITE_IDLE_TIMEOUT_MS: parsePositive("SQLITE_IDLE_TIMEOUT_MS", 10 * 60 * 1000),
  // A replaced or deleted MBTiles file stays readable this long for requests already in flight.
  FILE_RETIRE_GRACE_MS: parsePositive("FILE_RETIRE_GRACE_MS", 30 * 1000),

  // Tileset metadata cache for tile serving (avoids one MongoDB query per tile).
  TILE_CACHE_MAX_ENTRIES: parsePositive("TILE_CACHE_MAX_ENTRIES", 1000),
  // Safety net only: every change made through the API invalidates the entry immediately.
  TILE_CACHE_TTL_MS: parsePositive("TILE_CACHE_TTL_MS", 60 * 1000),

  // WebP conversion worker (one job at a time).
  WEBP_WORKER_ENABLED: parseBoolean(process.env.WEBP_WORKER_ENABLED, true),
  // Free disk space required in addition to the estimated output size.
  WEBP_MIN_FREE_DISK_MB: parsePositive("WEBP_MIN_FREE_DISK_MB", 1024),
  // Tiles read/converted/written per batch (bounds memory), and an optional pause between batches (bounds CPU).
  WEBP_BATCH_SIZE: parsePositive("WEBP_BATCH_SIZE", 200),
  WEBP_BATCH_DELAY_MS: parseNonNegative("WEBP_BATCH_DELAY_MS", 0),
  // libwebp effort 0-6 (higher = smaller files, slower).
  WEBP_EFFORT: parseNonNegative("WEBP_EFFORT", 4),
  WEBP_POLL_INTERVAL_MS: parsePositive("WEBP_POLL_INTERVAL_MS", 5000),
  // A PROCESSING job whose heartbeat is older than this is considered abandoned and re-queued.
  WEBP_JOB_LEASE_MS: parsePositive("WEBP_JOB_LEASE_MS", 2 * 60 * 1000),

  // A replaced/deleted file that is being downloaded is deleted when the download ends,
  // or after this limit (an open download still completes on Linux/macOS).
  DOWNLOAD_RETIRE_MAX_WAIT_MS: parsePositive("DOWNLOAD_RETIRE_MAX_WAIT_MS", 60 * 60 * 1000),

  // Storage monitoring (File & Storage Management). Summaries are cached; a scan never
  // runs on the tile-serving path.
  STORAGE_SUMMARY_TTL_MS: parsePositive("STORAGE_SUMMARY_TTL_MS", 60 * 1000),
  STORAGE_WARNING_PERCENT: parsePositive("STORAGE_WARNING_PERCENT", 85, { integer: false }),
  STORAGE_CRITICAL_PERCENT: parsePositive("STORAGE_CRITICAL_PERCENT", 95, { integer: false }),
  // Unreferenced files younger than this are never offered for cleanup (protects files
  // between "moved into storage" and "registered in the database").
  CLEANUP_MIN_AGE_MS: parsePositive("CLEANUP_MIN_AGE_MS", 60 * 60 * 1000),

  // Cloudflare cache invalidation for changed tilesets (src/utils/cdnPurge.js). Off by default.
  CLOUDFLARE_PURGE_ENABLED: parseBoolean(process.env.CLOUDFLARE_PURGE_ENABLED, false),
  CLOUDFLARE_ZONE_ID: raw("CLOUDFLARE_ZONE_ID") || "",
  CLOUDFLARE_API_TOKEN: raw("CLOUDFLARE_API_TOKEN") || "",
  CLOUDFLARE_PURGE_METHOD: (raw("CLOUDFLARE_PURGE_METHOD") || "prefix").toLowerCase(),
  // Host names whose tile URLs are cached; empty = the host of PUBLIC_BASE_URL.
  CLOUDFLARE_PURGE_HOSTS: parseList(process.env.CLOUDFLARE_PURGE_HOSTS),
  CLOUDFLARE_PURGE_MAX_ATTEMPTS: parsePositive("CLOUDFLARE_PURGE_MAX_ATTEMPTS", 5),
  CLOUDFLARE_PURGE_RETRY_BASE_MS: parsePositive("CLOUDFLARE_PURGE_RETRY_BASE_MS", 2000),
  CLOUDFLARE_PURGE_TIMEOUT_MS: parsePositive("CLOUDFLARE_PURGE_TIMEOUT_MS", 10 * 1000),
  // Second purge after a change (0 = off), for copies cached by requests in flight during it.
  CLOUDFLARE_PURGE_REPEAT_AFTER_MS: parseNonNegative("CLOUDFLARE_PURGE_REPEAT_AFTER_MS", 35 * 1000),
  CLOUDFLARE_API_BASE_URL: (raw("CLOUDFLARE_API_BASE_URL") || "https://api.cloudflare.com/client/v4").replace(/\/+$/, ""),

  // Graceful shutdown: maximum time to finish in-flight requests and close connections.
  SHUTDOWN_TIMEOUT_MS: parsePositive("SHUTDOWN_TIMEOUT_MS", 20 * 1000),

  LOG_LEVEL: process.env.LOG_LEVEL || (NODE_ENV === "production" ? "info" : "debug"),
  LOG_TO_FILE: parseBoolean(process.env.LOG_TO_FILE, true),
  LOG_DIR: process.env.LOG_DIR || "logs",
  LOG_FILE_MAX_MB: parsePositive("LOG_FILE_MAX_MB", 10, { integer: false }),
  LOG_FILE_MAX_FILES: parsePositive("LOG_FILE_MAX_FILES", 5),
};

const isValidHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
};

if (env.PUBLIC_BASE_URL && !isValidHttpUrl(env.PUBLIC_BASE_URL)) {
  errors.push("PUBLIC_BASE_URL must be an origin such as https://tile.thebi.tech (no path, query or hash)");
}

if (!/^mongodb(\+srv)?:\/\//.test(env.MONGO_URI)) {
  errors.push("MONGO_URI must start with mongodb:// or mongodb+srv://");
}

for (const origin of env.CORS_ALLOWED_ORIGINS) {
  if (!isValidHttpUrl(origin)) {
    errors.push(`CORS_ALLOWED_ORIGINS contains an invalid origin: "${origin}" (expected e.g. https://admin.example.com)`);
  }
}

for (const domain of env.CORS_ALLOWED_DOMAINS) {
  if (domain.toLowerCase() !== "none" && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain.replace(/^\.+/, ""))) {
    errors.push(`CORS_ALLOWED_DOMAINS contains an invalid domain: "${domain}" (expected e.g. ravplot.com, or "none")`);
  }
}

if (env.WEBP_EFFORT > 6) {
  errors.push(`WEBP_EFFORT must be between 0 and 6 (got ${env.WEBP_EFFORT})`);
}

if (env.STORAGE_WARNING_PERCENT >= 100 || env.STORAGE_CRITICAL_PERCENT > 100 || env.STORAGE_WARNING_PERCENT >= env.STORAGE_CRITICAL_PERCENT) {
  errors.push("STORAGE_WARNING_PERCENT must be below STORAGE_CRITICAL_PERCENT, and both at most 100");
}

if (env.CLOUDFLARE_PURGE_ENABLED) {
  if (!/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ZONE_ID)) {
    errors.push("CLOUDFLARE_ZONE_ID must be the zone's 32-character ID when CLOUDFLARE_PURGE_ENABLED=true");
  }

  if (!env.CLOUDFLARE_API_TOKEN) {
    errors.push("CLOUDFLARE_API_TOKEN is required when CLOUDFLARE_PURGE_ENABLED=true (a token with only the Zone > Cache Purge permission)");
  }

  if (!["prefix", "tags", "urls"].includes(env.CLOUDFLARE_PURGE_METHOD)) {
    errors.push(`CLOUDFLARE_PURGE_METHOD must be prefix, tags or urls (got "${env.CLOUDFLARE_PURGE_METHOD}")`);
  }

  if (!env.CLOUDFLARE_PURGE_HOSTS.length && !env.PUBLIC_BASE_URL) {
    errors.push("CLOUDFLARE_PURGE_HOSTS or PUBLIC_BASE_URL is required when CLOUDFLARE_PURGE_ENABLED=true");
  }

  for (const host of env.CLOUDFLARE_PURGE_HOSTS) {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(host)) {
      errors.push(`CLOUDFLARE_PURGE_HOSTS contains an invalid host name: "${host}" (expected e.g. tile.thebi.tech)`);
    }
  }
}

if (env.FILE_RETIRE_GRACE_MS >= env.SHUTDOWN_TIMEOUT_MS * 10) {
  warnings.push("FILE_RETIRE_GRACE_MS is much longer than SHUTDOWN_TIMEOUT_MS; files waiting for deletion are removed at shutdown anyway");
}

// Production: fail fast on anything that would serve wrong URLs or weaken security.
if (env.NODE_ENV === "production") {
  const required = ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "MONGO_URI", "PUBLIC_BASE_URL"];

  const missing = required.filter((key) => !env[key]);

  if (missing.length) {
    errors.unshift(`Missing required environment variables: ${missing.join(", ")}`);
  } else if (!env.PUBLIC_BASE_URL.startsWith("https://")) {
    errors.push("PUBLIC_BASE_URL must use https:// in production");
  }

  if (env.JWT_ACCESS_SECRET && env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
    warnings.push("JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are identical; use two different random values");
  }

  for (const key of ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"]) {
    if (env[key] && env[key].length < 32) {
      warnings.push(`${key} is shorter than 32 characters; use a long random value`);
    }
  }

  if (env.ALLOW_PUBLIC_REGISTRATION) {
    warnings.push("ALLOW_PUBLIC_REGISTRATION is enabled: anyone can create an account");
  }

  if (env.CORS_ALLOWED_ORIGINS.some((origin) => /^http:\/\/(localhost|127\.0\.0\.1)/i.test(origin))) {
    warnings.push("CORS_ALLOWED_ORIGINS includes a localhost origin in production");
  }
}

if (errors.length) {
  throw new Error(errors.length === 1 ? errors[0] : `Invalid configuration:\n - ${errors.join("\n - ")}`);
}

/** Non-fatal configuration warnings, logged once at startup. */
env.CONFIG_WARNINGS = Object.freeze(warnings);

export default env;
