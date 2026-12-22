import MBTiles from "@mapbox/mbtiles";

import env from "../config/env.js";
import logger from "./logger.js";
import { removeDatabaseFile } from "./storage.js";
import { abortFileWaits, isFileInUse, waitForFileRelease } from "./fileUsage.js";

/**
 * Bounded pool of read-only MBTiles (SQLite) connections, keyed by file path.
 *
 * - Reference counted: a connection is only closed when no request is using it.
 * - Bounded: above SQLITE_MAX_CONNECTIONS, the least recently used idle
 *   connections are closed (busy ones are never interrupted).
 * - Idle eviction: connections unused for SQLITE_IDLE_TIMEOUT_MS are closed.
 * - Retirement: a replaced or deleted file stays readable for FILE_RETIRE_GRACE_MS
 *   (requests that already looked up the old path finish normally), then its
 *   connection is closed and, if requested, the file is deleted.
 * - closeAllConnections() closes everything for graceful shutdown.
 */

const settings = {
  maxConnections: env.SQLITE_MAX_CONNECTIONS,
  idleTimeoutMs: env.SQLITE_IDLE_TIMEOUT_MS,
  retireGraceMs: env.FILE_RETIRE_GRACE_MS,
  // A retired file that is being downloaded is deleted when the download ends (bounded wait).
  downloadWaitMs: env.DOWNLOAD_RETIRE_MAX_WAIT_MS,
};

const pool = new Map(); // filePath -> entry
const retired = new Map(); // filePath -> { deleteFile, timer, finalizing }
let sweeper = null;
let closed = false;

const openMBTiles = (filePath) =>
  new Promise((resolve, reject) => {
    new MBTiles(`${filePath}?mode=ro`, (err, mbtiles) => (err ? reject(err) : resolve(mbtiles)));
  });

const closeMBTilesInstance = (mbtiles) =>
  new Promise((resolve) => {
    try {
      mbtiles.close(() => resolve());
    } catch {
      resolve();
    }
  });

const createEntry = (filePath) => {
  const entry = {
    filePath,
    refs: 0,
    lastUsed: Date.now(),
    retired: retired.has(filePath),
    closing: null,
    idleWaiters: [],
    opening: openMBTiles(filePath),
  };

  // Failed opens leave nothing behind; the next request retries.
  entry.opening.catch(() => {
    if (pool.get(filePath) === entry) {
      pool.delete(filePath);
    }
  });

  return entry;
};

const closeEntry = (entry) => {
  if (entry.closing) {
    return entry.closing;
  }

  if (pool.get(entry.filePath) === entry) {
    pool.delete(entry.filePath);
  }

  entry.closing = entry.opening.then(closeMBTilesInstance, () => {});

  return entry.closing;
};

const waitUntilIdle = (entry) => (entry.refs === 0 ? Promise.resolve() : new Promise((resolve) => entry.idleWaiters.push(resolve)));

/** Closes least recently used idle connections while the pool is above its limit. */
const enforceLimit = () => {
  if (pool.size <= settings.maxConnections) {
    return;
  }

  const idle = [...pool.values()].filter((entry) => entry.refs === 0 && !entry.closing).sort((a, b) => a.lastUsed - b.lastUsed);

  for (const entry of idle) {
    if (pool.size <= settings.maxConnections) break;
    void closeEntry(entry);
  }
};

const acquire = async (filePath) => {
  if (closed) {
    throw Object.assign(new Error("MBTiles connections are closed (server shutting down)"), { code: "POOL_CLOSED" });
  }

  let entry = pool.get(filePath);

  if (!entry || entry.closing) {
    entry = createEntry(filePath);
    pool.set(filePath, entry);
  }

  entry.refs += 1;
  entry.lastUsed = Date.now();

  try {
    const mbtiles = await entry.opening;
    return { entry, mbtiles };
  } catch (err) {
    release(entry);
    throw err;
  }
};

function release(entry) {
  entry.refs -= 1;
  entry.lastUsed = Date.now();

  if (entry.refs > 0) {
    return;
  }

  entry.idleWaiters.splice(0).forEach((resolve) => resolve());

  if (entry.retired) {
    void closeEntry(entry);
  } else {
    enforceLimit();
  }
}

/** Runs fn with a pooled connection to filePath; the connection cannot be closed while fn runs. */
export const withMBTiles = async (filePath, fn) => {
  const { entry, mbtiles } = await acquire(filePath);

  try {
    return await fn(mbtiles);
  } finally {
    release(entry);
  }
};

const finalizeRetired = async (filePath) => {
  const record = retired.get(filePath);

  if (!record || record.finalizing) {
    return record?.finalizing;
  }

  clearTimeout(record.timer);

  record.finalizing = (async () => {
    // Wait for requests still reading this file, then close every connection to it.
    let entry = pool.get(filePath);

    while (entry) {
      entry.retired = true;
      await waitUntilIdle(entry);
      await closeEntry(entry);
      entry = pool.get(filePath);
    }

    // Raw-file downloads in progress: delete when they finish (not while shutting down;
    // an already-open download can still complete after the file is unlinked).
    if (record.deleteFile && !closed && isFileInUse(filePath)) {
      const released = await waitForFileRelease(filePath, { timeoutMs: settings.downloadWaitMs });
      if (!released) logger.warn("Retired file still being downloaded after the wait limit; deleting it now", { file: filePath.split(/[\\/]/).pop() });
    }

    if (record.deleteFile) {
      const removed = await removeDatabaseFile(filePath);
      logger.info(removed ? "Retired MBTiles file deleted" : "Retired MBTiles file was already gone", { file: filePath.split(/[\\/]/).pop() });
    }

    retired.delete(filePath);
    record.resolveDone();
  })();

  return record.finalizing;
};

/**
 * Marks a file as no longer referenced (after replacement or deletion). Requests
 * already using it finish; after the grace period its connections are closed and,
 * with deleteFile, the file is removed. Returns a promise for when that is done.
 */
export const retireMBTiles = (filePath, { deleteFile = false, graceMs = settings.retireGraceMs } = {}) => {
  if (!filePath) {
    return Promise.resolve();
  }

  const existing = retired.get(filePath);

  if (existing) {
    existing.deleteFile = existing.deleteFile || deleteFile;
    return existing.done;
  }

  const record = { deleteFile, timer: null, finalizing: null, done: null, resolveDone: null };
  record.done = new Promise((resolve) => {
    record.resolveDone = resolve;
  });
  retired.set(filePath, record);

  const entry = pool.get(filePath);

  if (entry) {
    entry.retired = true;

    if (entry.refs === 0) {
      void closeEntry(entry);
    }
  }

  record.timer = setTimeout(() => {
    finalizeRetired(filePath).catch((err) => {
      logger.error("Failed to finalize a retired MBTiles file", { error: err.message });
      record.resolveDone();
    });
  }, graceMs);
  record.timer.unref?.();

  return record.done;
};

/** Closes idle connections unused for longer than the idle timeout. Returns how many were closed. */
export const evictIdleConnections = (now = Date.now()) => {
  let evicted = 0;

  for (const entry of [...pool.values()]) {
    if (entry.refs === 0 && !entry.closing && now - entry.lastUsed >= settings.idleTimeoutMs) {
      void closeEntry(entry);
      evicted += 1;
    }
  }

  return evicted;
};

export const startIdleSweeper = () => {
  if (sweeper) return;

  sweeper = setInterval(() => evictIdleConnections(), Math.min(settings.idleTimeoutMs, 60 * 1000));
  sweeper.unref?.();
};

/**
 * Graceful shutdown: refuse new work, wait (up to timeoutMs) for in-flight reads,
 * close every connection and complete pending file deletions.
 */
export const closeAllConnections = async ({ timeoutMs = 10 * 1000 } = {}) => {
  closed = true;
  abortFileWaits();

  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }

  const busy = [...pool.values()].filter((entry) => entry.refs > 0);
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });

  await Promise.race([Promise.all(busy.map(waitUntilIdle)), deadline]);

  await Promise.all([...pool.values()].map(closeEntry));
  await Promise.all([...retired.keys()].map(finalizeRetired));
};

/** Pool statistics (tests, diagnostics). */
/** True while a replaced/deleted file waits for its grace period before deletion. */
export const isRetiredPending = (filePath) => retired.has(filePath);

export const retiredPendingFiles = () => [...retired.keys()];

/** Paths with an open pooled SQLite connection (busy or idle). */
export const openConnectionFiles = () => [...pool.keys()];

export const getPoolStats = () => ({
  open: pool.size,
  busy: [...pool.values()].filter((entry) => entry.refs > 0).length,
  retiredPending: retired.size,
  maxConnections: settings.maxConnections,
  closed,
});

/** Test helper: reconfigure limits and reopen a closed pool. Not used by the application. */
export const configurePool = (overrides = {}) => {
  Object.assign(settings, overrides);
  closed = false;
};

const readInfo = (mbtiles) =>
  new Promise((resolve, reject) => {
    mbtiles.getInfo((err, info) => (err ? reject(err) : resolve(info || {})));
  });

/** Library metadata (getInfo) through the pool; cached per connection by @mapbox/mbtiles. */
export const getCachedMetadata = (filePath) => withMBTiles(filePath, readInfo);

/**
 * Resolves `{ data, headers }`, or `null` when the tile is not in the database
 * (normal for sparse tilesets) or the stored row has no usable tile data.
 */
export const readTile = (filePath, z, x, y) =>
  withMBTiles(
    filePath,
    (mbtiles) =>
      new Promise((resolve, reject) => {
        mbtiles.getTile(z, x, y, (err, data, headers) => {
          if (err) {
            if (err.message === "Tile does not exist" || err.code === "EINVALIDTILE") {
              return resolve(null);
            }

            return reject(err);
          }

          resolve({ data, headers });
        });
      }),
  );

/** True when an error means the MBTiles file itself is missing (e.g. deleted after a replacement). */
export const isMissingFileError = (err) => Boolean(err) && (err.code === "SQLITE_CANTOPEN" || err.code === "ENOENT" || /SQLITE_CANTOPEN/.test(err.message || ""));

export const normalizeVectorLayers = (layers) => {
  if (!Array.isArray(layers)) {
    return [];
  }

  return layers
    .filter((layer) => layer && typeof layer.id === "string")
    .map(({ id, description, minzoom, maxzoom, fields }) => ({
      id,
      description: description || "",
      ...(typeof minzoom === "number" && { minzoom }),
      ...(typeof maxzoom === "number" && { maxzoom }),
      fields: fields && typeof fields === "object" ? fields : {},
    }));
};

export const normalizeMetadata = (info = {}) => ({
  name: info.name || "",
  attribution: info.attribution || "",
  minZoom: typeof info.minzoom === "number" ? info.minzoom : 0,
  maxZoom: typeof info.maxzoom === "number" ? info.maxzoom : 22,
  bounds: Array.isArray(info.bounds) ? info.bounds : [],
  center: Array.isArray(info.center) ? info.center : [],
  format: info.format || "pbf",
  vectorLayers: normalizeVectorLayers(info.vector_layers),
});
