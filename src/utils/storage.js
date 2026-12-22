import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import env from "../config/env.js";

/**
 * MBTiles storage layout (all under UPLOAD_ROOT, on one filesystem so moves are atomic renames):
 *
 *   uploads/mbtiles/   permanent, validated tilesets referenced by MongoDB
 *   uploads/.staging/  incoming uploads while they are validated; never served
 */
export const MBTILES_DIR = path.join(env.UPLOAD_ROOT, "mbtiles");
export const STAGING_DIR = path.join(env.UPLOAD_ROOT, ".staging");

// Files SQLite may create next to a database.
const SQLITE_SIDECARS = ["-journal", "-wal", "-shm"];

const isInside = (filePath, dir) => {
  const relative = path.relative(dir, path.resolve(filePath));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

export const isStagedPath = (filePath) => Boolean(filePath) && isInside(filePath, STAGING_DIR);

export const isStoredPath = (filePath) => Boolean(filePath) && isInside(filePath, MBTILES_DIR);

/** A plain stored file name (no folders, no traversal, no hidden files). */
export const isSafeFileName = (name) =>
  typeof name === "string" && name.length > 0 && name.length <= 255 && name === path.basename(name) && !name.startsWith(".") && !/[\\/\0]/.test(name);

/**
 * Path of a file in permanent MBTiles storage, from a stored path or name. Only the
 * file name is used, so the result is always inside uploads/mbtiles (records made in
 * a container store /app/uploads/... paths). Returns null for unsafe names.
 */
export const storedFilePath = (pathOrName) => {
  const name = path.basename(String(pathOrName || ""));
  return isSafeFileName(name) ? path.join(MBTILES_DIR, name) : null;
};

// Staged uploads currently being received (never offered for cleanup).
const activeStaged = new Set();

export const markStagedActive = (filePath) => activeStaged.add(path.resolve(filePath));
export const markStagedInactive = (filePath) => activeStaged.delete(path.resolve(filePath));
export const isStagedActive = (filePath) => activeStaged.has(path.resolve(filePath));

/** Creates the storage folders and checks they are writable. Throws if not (startup must fail). */
export const prepareStorage = async () => {
  for (const dir of [env.UPLOAD_ROOT, MBTILES_DIR, STAGING_DIR]) {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.access(dir, fs.constants.R_OK | fs.constants.W_OK);
  }
};

/** Synchronous variant used when modules are loaded (multer needs the folder to exist). */
export const prepareStorageSync = () => {
  for (const dir of [env.UPLOAD_ROOT, MBTILES_DIR, STAGING_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
};

/** Readiness probe: are the storage folders present and writable? */
export const checkStorage = async () => {
  try {
    for (const dir of [MBTILES_DIR, STAGING_DIR]) {
      await fsp.access(dir, fs.constants.R_OK | fs.constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Write readiness: creates, writes and removes a tiny file in staging (the folder
 * uploads and conversions write to). Returns { ok, latencyMs }.
 */
export const probeStorageWrite = async () => {
  const started = Date.now();
  const probe = path.join(STAGING_DIR, `.write-probe-${process.pid}-${started}`);

  try {
    await fsp.writeFile(probe, "ok");
    await fsp.rm(probe, { force: true });
    return { ok: true, latencyMs: Date.now() - started };
  } catch {
    await fsp.rm(probe, { force: true }).catch(() => {});
    return { ok: false, latencyMs: Date.now() - started };
  }
};

/** Deletes a database file and any SQLite side files. Never throws; returns true if the main file was removed. */
export const removeDatabaseFile = async (filePath) => {
  if (!filePath) {
    return false;
  }

  let removed = false;

  try {
    await fsp.unlink(filePath);
    removed = true;
  } catch {
    // already gone
  }

  await Promise.all(SQLITE_SIDECARS.map((suffix) => fsp.rm(`${filePath}${suffix}`, { force: true }).catch(() => {})));

  return removed;
};

/** Removes a staged upload. Refuses to touch anything outside the staging folder. */
export const removeStagedFile = async (filePath) => {
  if (!isStagedPath(filePath)) {
    return false;
  }

  return removeDatabaseFile(filePath);
};

/**
 * Moves a validated staged upload into permanent storage (atomic rename, same filesystem).
 * The file keeps its unique generated name.
 */
export const promoteStagedFile = async (stagedPath) => {
  if (!isStagedPath(stagedPath)) {
    throw new Error("Only staged uploads can be promoted");
  }

  const fileName = path.basename(stagedPath);
  const filePath = path.join(MBTILES_DIR, fileName);

  await fsp.rename(stagedPath, filePath);

  // A read-only validation may have left SQLite side files; they are not part of the upload.
  await Promise.all(SQLITE_SIDECARS.map((suffix) => fsp.rm(`${stagedPath}${suffix}`, { force: true }).catch(() => {})));

  const { size } = await fsp.stat(filePath);

  return { fileName, filePath, size };
};

/** Deletes staged files older than maxAgeMs (incomplete or abandoned uploads). Returns the number removed. */
export const sweepStaging = async (maxAgeMs = env.STAGING_MAX_AGE_MS) => {
  let entries;

  try {
    entries = await fsp.readdir(STAGING_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }

  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const filePath = path.join(STAGING_DIR, entry.name);

    try {
      const { mtimeMs } = await fsp.stat(filePath);

      if (mtimeMs <= cutoff) {
        await fsp.unlink(filePath);
        removed += 1;
      }
    } catch {
      // removed concurrently
    }
  }

  return removed;
};
