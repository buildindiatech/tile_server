import fsp from "node:fs/promises";
import path from "node:path";

import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";
import logger from "../../utils/logger.js";
import { escapeRegExp } from "../../utils/regex.js";
import { findOrphans } from "../../utils/orphans.js";
import { activeFileUses } from "../../utils/fileUsage.js";
import { openConnectionFiles, retiredPendingFiles } from "../../utils/mbtiles.js";
import { MBTILES_DIR, STAGING_DIR, isSafeFileName, isStagedActive, removeDatabaseFile, removeStagedFile } from "../../utils/storage.js";
import { activeConversionPath } from "../tile/webp.service.js";
import Tile from "../tile/tile.model.js";
import CleanupLog from "./cleanupLog.model.js";

/**
 * File & Storage Management (Phase 4, admin only).
 *
 * One inventory scan (the Phase 2 dry-run orphan report + a few extra checks) feeds
 * the storage summary, the file list and the cleanup review. Scans are cached for
 * STORAGE_SUMMARY_TTL_MS and concurrent requests share one scan, so dashboards never
 * cause repeated filesystem walks; tile serving never triggers a scan.
 *
 * Cleanup deletes only files the administrator selected, only inside uploads/mbtiles
 * and uploads/.staging, and only if a fresh check right before deletion still finds
 * them unreferenced, idle and old enough. Every cleanup is recorded.
 */

const SIDE_FILE = /-(journal|wal|shm)$/;
const WEBP_PARTIAL = /\.webp-(lossless|q90|q80)-[0-9a-f]{8}\.mbtiles$/;
const MIN_FORCED_REFRESH_MS = 5 * 1000;
const MAX_CLEANUP_FILES = 500;

/** Categories an administrator may select for cleanup (when eligible). */
export const DELETABLE_CATEGORIES = Object.freeze(["orphan-original", "orphan-webp", "orphan-side-file", "incomplete-upload", "conversion-partial"]);

const CATEGORY_INFO = Object.freeze({
  original: "Original MBTiles file of a tileset",
  webp: "Generated WebP MBTiles file of a tileset",
  "sqlite-side-file": "SQLite helper file that belongs to an existing database file",
  "retired-pending": "Replaced or deleted file; the server removes it automatically after a short grace period",
  "orphan-original": "MBTiles file that no tileset uses",
  "orphan-webp": "Generated WebP file that no tileset uses",
  "orphan-side-file": "SQLite helper file whose database file no longer exists",
  unclassified: "Not an MBTiles file; listed for information only and never deleted from here",
  "upload-in-progress": "Upload that is being received right now",
  "conversion-in-progress": "WebP conversion that is running right now",
  "incomplete-upload": "Upload that did not finish; removed automatically after the staging age limit",
  "conversion-partial": "Unfinished output of an interrupted WebP conversion",
});

const basenames = (paths) => new Set(paths.map((p) => path.basename(p)));

const age = (modifiedAt) => Date.now() - new Date(modifiedAt).getTime();

const volumeStats = async () => {
  try {
    const stats = await fsp.statfs(env.UPLOAD_ROOT);
    const totalBytes = stats.blocks * stats.bsize;
    const availableBytes = stats.bavail * stats.bsize;
    const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
    // Same convention as `df`: used / (used + available to unprivileged users).
    const usedPercent = usedBytes + availableBytes > 0 ? Math.round((usedBytes / (usedBytes + availableBytes)) * 1000) / 10 : 0;
    const level = usedPercent >= env.STORAGE_CRITICAL_PERCENT ? "critical" : usedPercent >= env.STORAGE_WARNING_PERCENT ? "warning" : "ok";

    return { available: true, totalBytes, usedBytes, availableBytes, usedPercent, level };
  } catch {
    return { available: false, totalBytes: 0, usedBytes: 0, availableBytes: 0, usedPercent: 0, level: "unknown" };
  }
};

/** Files directly in the upload root (profile pictures). Never part of cleanup. */
const rootFiles = async () => {
  try {
    const entries = await fsp.readdir(env.UPLOAD_ROOT, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const stat = await fsp.stat(path.join(env.UPLOAD_ROOT, entry.name)).catch(() => null);
      if (stat) files.push({ fileName: entry.name, sizeBytes: stat.size });
    }

    return files;
  } catch {
    return [];
  }
};

/**
 * Classifies every managed file. Protection is evaluated at scan time; cleanup
 * re-evaluates it again immediately before deleting.
 */
const scan = async () => {
  const startedAt = Date.now();
  const [report, volume, avatars] = await Promise.all([findOrphans({ Tile, mbtilesDir: MBTILES_DIR, stagingDir: STAGING_DIR }), volumeStats(), rootFiles()]);

  const retired = basenames(retiredPendingFiles());
  const open = basenames(openConnectionFiles());
  const downloading = basenames(activeFileUses().map((use) => use.filePath));
  const conversion = activeConversionPath();
  const storageNames = new Set([...report.referencedFiles, ...report.unreferencedFiles, ...report.sqliteSideFiles].map((file) => file.fileName));

  const files = [];

  const add = (file, location, category, extra = {}) => {
    const deletableCategory = DELETABLE_CATEGORIES.includes(category);
    let protectedReason = null;

    if (deletableCategory) {
      if (downloading.has(file.fileName)) protectedReason = "Being downloaded right now";
      else if (open.has(file.fileName)) protectedReason = "Opened by the tile server right now";
      else if (age(file.modifiedAt) < env.CLEANUP_MIN_AGE_MS) protectedReason = `Changed less than ${Math.round(env.CLEANUP_MIN_AGE_MS / 60000)} minutes ago`;
    }

    files.push({
      fileName: file.fileName,
      location,
      category,
      description: CATEGORY_INFO[category],
      sizeBytes: file.sizeBytes,
      modifiedAt: file.modifiedAt,
      eligible: deletableCategory && !protectedReason,
      protectedReason: deletableCategory ? protectedReason : "Not deletable from the dashboard",
      ...extra,
    });
  };

  for (const file of report.referencedFiles) {
    add(file, "storage", file.kind === "webp" ? "webp" : "original", { tileId: file.tileId, projectName: file.projectName, tileName: file.tileName, tileStatus: file.status });
  }

  for (const file of report.unreferencedFiles) {
    if (retired.has(file.fileName)) add(file, "storage", "retired-pending");
    else if (!file.fileName.toLowerCase().endsWith(".mbtiles")) add(file, "storage", "unclassified");
    else add(file, "storage", file.kind === "webp" ? "orphan-webp" : "orphan-original");
  }

  for (const file of report.sqliteSideFiles) {
    const main = file.fileName.replace(SIDE_FILE, "");
    add(file, "storage", storageNames.has(main) ? "sqlite-side-file" : "orphan-side-file");
  }

  for (const file of report.stagingFiles) {
    const filePath = path.join(STAGING_DIR, file.fileName);
    const mainPath = filePath.replace(SIDE_FILE, "");

    if (isStagedActive(filePath) || isStagedActive(mainPath)) add(file, "temporary", "upload-in-progress");
    else if (conversion && (filePath === conversion || mainPath === conversion)) add(file, "temporary", "conversion-in-progress");
    else add(file, "temporary", WEBP_PARTIAL.test(file.fileName.replace(SIDE_FILE, "")) ? "conversion-partial" : "incomplete-upload");
  }

  const sum = (categories) => {
    const list = files.filter((file) => categories.includes(file.category));
    return { count: list.length, bytes: list.reduce((total, file) => total + file.sizeBytes, 0) };
  };

  const breakdown = {
    originals: sum(["original"]),
    webp: sum(["webp"]),
    temporary: sum(["upload-in-progress", "conversion-in-progress", "incomplete-upload", "conversion-partial"]),
    orphans: sum(["orphan-original", "orphan-webp", "orphan-side-file"]),
    retiredPending: sum(["retired-pending"]),
    sqliteSideFiles: sum(["sqlite-side-file"]),
    unclassified: sum(["unclassified"]),
    profilePictures: { count: avatars.length, bytes: avatars.reduce((total, file) => total + file.sizeBytes, 0) },
  };

  const appBytes = Object.values(breakdown).reduce((total, item) => total + item.bytes, 0);

  return {
    checkedAt: new Date().toISOString(),
    scanMs: Date.now() - startedAt,
    volume,
    breakdown,
    // Everything else on the same disk (operating system, other applications, logs...).
    otherOnVolumeBytes: volume.available ? Math.max(0, volume.usedBytes - appBytes) : null,
    files,
    missingFiles: report.missingFiles,
  };
};

const cache = { value: null, at: 0, pending: null };

/** Cached inventory. `refresh` forces a new scan unless one finished in the last few seconds. */
export const getInventory = async ({ refresh = false } = {}) => {
  const ageMs = Date.now() - cache.at;

  if (cache.value && ageMs < (refresh ? MIN_FORCED_REFRESH_MS : env.STORAGE_SUMMARY_TTL_MS)) {
    return { ...cache.value, cached: true };
  }

  if (!cache.pending) {
    cache.pending = scan()
      .then((value) => {
        cache.value = value;
        cache.at = Date.now();
        return value;
      })
      .finally(() => {
        cache.pending = null;
      });
  }

  return { ...(await cache.pending), cached: false };
};

export const invalidateInventory = () => {
  cache.at = 0;
};

/** Test helper. */
export const resetInventoryCache = () => {
  cache.value = null;
  cache.at = 0;
  cache.pending = null;
};

/** Storage summary: volume, usage per category, warnings. No file list. */
export const getStorageSummary = async ({ refresh = false } = {}) => {
  const inventory = await getInventory({ refresh });
  const { volume, breakdown } = inventory;
  const warnings = [];

  const largestOriginal = inventory.files.filter((file) => file.category === "original").reduce((max, file) => Math.max(max, file.sizeBytes), 0);
  const webpReserveBytes = env.WEBP_MIN_FREE_DISK_MB * 1024 * 1024;

  if (!volume.available) {
    warnings.push({ level: "warning", message: "Disk usage could not be read on this server." });
  } else {
    if (volume.level === "critical") {
      warnings.push({ level: "critical", message: `The disk is ${volume.usedPercent}% full. Uploads and WebP conversions may fail. Free up space as soon as possible.` });
    } else if (volume.level === "warning") {
      warnings.push({ level: "warning", message: `The disk is ${volume.usedPercent}% full. Plan to free up space or add storage.` });
    }

    if (largestOriginal && volume.availableBytes < largestOriginal + webpReserveBytes) {
      warnings.push({
        level: "warning",
        message: "There is not enough free space to convert the largest tileset to WebP; such conversions will be refused until space is freed.",
      });
    }
  }

  if (breakdown.orphans.count) {
    warnings.push({ level: "info", message: `${breakdown.orphans.count} unused file(s) can be reviewed in File verification & cleanup.` });
  }

  if (inventory.missingFiles.length) {
    warnings.push({ level: "warning", message: `${inventory.missingFiles.length} tileset file(s) are missing on disk. See File verification & cleanup.` });
  }

  return {
    checkedAt: inventory.checkedAt,
    cached: inventory.cached,
    volume,
    breakdown,
    otherOnVolumeBytes: inventory.otherOnVolumeBytes,
    thresholds: { warningPercent: env.STORAGE_WARNING_PERCENT, criticalPercent: env.STORAGE_CRITICAL_PERCENT, webpMinFreeMb: env.WEBP_MIN_FREE_DISK_MB },
    webpConversionSpace: { largestOriginalBytes: largestOriginal, requiredFreeBytes: largestOriginal + webpReserveBytes, enough: !volume.available || volume.availableBytes >= largestOriginal + webpReserveBytes },
    warnings,
  };
};

/** Verification report: every non-tileset file, missing files and what may be cleaned up. */
export const getVerificationReport = async ({ refresh = false } = {}) => {
  const inventory = await getInventory({ refresh });
  const issues = inventory.files.filter((file) => !["original", "webp"].includes(file.category));

  return {
    checkedAt: inventory.checkedAt,
    cached: inventory.cached,
    minAgeMinutes: Math.round(env.CLEANUP_MIN_AGE_MS / 60000),
    files: issues,
    missingFiles: inventory.missingFiles,
    totals: {
      files: issues.length,
      eligible: issues.filter((file) => file.eligible).length,
      eligibleBytes: issues.filter((file) => file.eligible).reduce((total, file) => total + file.sizeBytes, 0),
      missingFiles: inventory.missingFiles.length,
    },
  };
};

// ------------------------------------------------------------------ file list

const FILE_SORTS = {
  newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
  oldest: (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
  largest: (a, b) => b.totalBytes - a.totalBytes,
  smallest: (a, b) => a.totalBytes - b.totalBytes,
  name: (a, b) => `${a.projectName} ${a.tileName}`.localeCompare(`${b.projectName} ${b.tileName}`),
};

/**
 * Original and generated files grouped by tileset, with on-disk availability.
 * Filtering happens after the join with the (cached) disk scan; the number of
 * tilesets is small (tens to a few thousand), so this stays cheap.
 */
export const listFiles = async (query) => {
  const inventory = await getInventory();
  const onDisk = new Map(inventory.files.filter((file) => file.location === "storage").map((file) => [file.fileName, file]));

  const filter = {};
  if (query.format) filter.format = ["jpg", "jpeg"].includes(query.format) ? { $in: ["jpg", "jpeg"] } : query.format;
  if (query.tileStatus) filter.status = query.tileStatus;
  if (query.search) {
    const pattern = escapeRegExp(query.search);
    filter.$or = ["projectName", "tileName", "originalFileName"].map((field) => ({ [field]: { $regex: pattern, $options: "i" } }));
  }

  const records = await Tile.find(filter, {
    projectName: 1,
    tileName: 1,
    originalFileName: 1,
    fileName: 1,
    format: 1,
    fileSize: 1,
    status: 1,
    createdAt: 1,
    updatedAt: 1,
    webp: 1,
  }).lean();

  let rows = records.map((tile) => {
    const original = onDisk.get(tile.fileName);
    const webp = tile.webp || {};
    const webpCurrent = Boolean(webp.fileName && webp.sourceFileName === tile.fileName);
    const webpFile = webp.fileName ? onDisk.get(webp.fileName) : null;

    return {
      tileId: String(tile._id),
      projectName: tile.projectName,
      tileName: tile.tileName,
      tileStatus: tile.status,
      format: tile.format,
      createdAt: tile.createdAt,
      original: {
        fileName: tile.originalFileName || tile.fileName,
        sizeBytes: original?.sizeBytes ?? tile.fileSize,
        uploadedAt: tile.createdAt,
        replacedAt: tile.updatedAt,
        available: Boolean(original),
      },
      webp:
        tile.format === "png"
          ? {
              status: webp.status || "NOT_GENERATED",
              quality: webp.quality || "lossless",
              progress: webp.progress || 0,
              sizeBytes: webpFile?.sizeBytes ?? (webp.fileSize || 0),
              generatedAt: webp.completedAt || null,
              savingsPercent: webp.savingsPercent || 0,
              // A downloadable, servable file made from the current original.
              available: webpCurrent && Boolean(webpFile),
              fileMissing: webpCurrent && !webpFile,
            }
          : null,
      totalBytes: (original?.sizeBytes ?? tile.fileSize ?? 0) + (webpCurrent && webpFile ? webpFile.sizeBytes : 0),
    };
  });

  if (query.kind === "webp") rows = rows.filter((row) => row.webp?.available || row.webp?.fileMissing);
  if (query.webpStatus) rows = rows.filter((row) => (row.webp?.status || "NOT_GENERATED") === query.webpStatus);
  if (query.availability === "missing") rows = rows.filter((row) => !row.original.available || row.webp?.fileMissing);
  if (query.availability === "available") rows = rows.filter((row) => row.original.available && !row.webp?.fileMissing);

  rows.sort(FILE_SORTS[query.sort] || FILE_SORTS.newest);

  const page = query.page || 1;
  const limit = query.limit || 20;
  const totalItems = rows.length;

  return {
    files: rows.slice((page - 1) * limit, page * limit),
    meta: { totalItems, currentPage: page, totalPages: Math.ceil(totalItems / limit) || 1, pageSize: limit },
    checkedAt: inventory.checkedAt,
  };
};

// ------------------------------------------------------------------ cleanup

let cleanupRunning = null;

/** Final check for one file, run right before deleting it. Returns null when safe, else the reason. */
const revalidate = async (item, fresh) => {
  if (!isSafeFileName(item.fileName)) return "Invalid file name";

  const current = fresh.get(`${item.location}/${item.fileName}`);
  if (!current) return "The file no longer exists";
  if (!current.eligible) return current.protectedReason || "The file is not eligible for cleanup";

  // A direct database check, independent of the scan.
  const name = item.fileName.replace(SIDE_FILE, "");
  const referenced = await Tile.exists({ $or: [{ fileName: name }, { "webp.fileName": name }, { filePath: { $regex: `[\\\\/]${escapeRegExp(name)}$` } }] });
  if (referenced) return "The file is used by a tileset";

  return null;
};

/**
 * Deletes administrator-selected files after re-checking each one. Runs one cleanup
 * at a time. Returns and records what was deleted, what was skipped and why.
 */
export const cleanupFiles = async (items, user) => {
  if (!Array.isArray(items) || !items.length) throw ApiError.badRequest("Select at least one file to clean up");
  if (items.length > MAX_CLEANUP_FILES) throw ApiError.badRequest(`At most ${MAX_CLEANUP_FILES} files can be cleaned up at once`);
  if (cleanupRunning) throw ApiError.conflict("Another cleanup is running. Please wait for it to finish.");

  cleanupRunning = (async () => {
    // Fresh scan, never the cache: eligibility must be current.
    resetInventoryCache();
    const inventory = await getInventory();
    const fresh = new Map(inventory.files.map((file) => [`${file.location}/${file.fileName}`, file]));

    const deleted = [];
    const skipped = [];
    const seen = new Set();

    for (const item of items) {
      const key = `${item.location}/${item.fileName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const reason = await revalidate(item, fresh);
      const file = fresh.get(key);
      const result = { fileName: String(item.fileName).slice(0, 255), location: item.location, category: file?.category ?? null, sizeBytes: file?.sizeBytes ?? 0 };

      if (reason) {
        skipped.push({ ...result, reason });
        continue;
      }

      const dir = item.location === "temporary" ? STAGING_DIR : MBTILES_DIR;
      const filePath = path.join(dir, item.fileName);
      let removed;

      if (SIDE_FILE.test(item.fileName)) {
        removed = await fsp.rm(filePath).then(
          () => true,
          () => false,
        );
      } else {
        removed = item.location === "temporary" ? await removeStagedFile(filePath) : await removeDatabaseFile(filePath);
      }

      if (removed) deleted.push(result);
      else skipped.push({ ...result, reason: "The file could not be deleted (already removed?)" });
    }

    const reclaimedBytes = deleted.reduce((total, file) => total + file.sizeBytes, 0);

    const log = await CleanupLog.create({
      performedBy: user._id || user.id,
      performedByName: user.name || "",
      requestedCount: seen.size,
      deleted,
      skipped,
      reclaimedBytes,
    });

    logger.info("Storage cleanup completed", { userId: String(user._id || user.id), deleted: deleted.length, skipped: skipped.length, reclaimedBytes });

    resetInventoryCache();
    return log;
  })();

  try {
    return await cleanupRunning;
  } finally {
    cleanupRunning = null;
  }
};

export const listCleanupHistory = async ({ limit = 20 } = {}) => CleanupLog.find().sort({ createdAt: -1 }).limit(limit);
