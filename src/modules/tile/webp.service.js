import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";
import logger from "../../utils/logger.js";
import { MBTILES_DIR, STAGING_DIR, promoteStagedFile, removeDatabaseFile, removeStagedFile } from "../../utils/storage.js";
import { retireMBTiles } from "../../utils/mbtiles.js";
import { validateMBTiles } from "../../utils/mbtilesValidator.js";
import { ConversionCancelledError, ConversionError, convertMBTilesToWebp, freeDiskBytes } from "../../utils/webpConverter.js";
import { invalidateTile } from "../../utils/tileCache.js";
import { purgeTileset } from "../../utils/cdnPurge.js";
import Tile from "./tile.model.js";

/**
 * Optional WebP versions of PNG tilesets (Phase 3).
 *
 * Queue: the tileset document itself (`webp` sub-document) is the persistent job.
 * NOT_GENERATED -> QUEUED -> PROCESSING -> READY | FAILED. One job runs at a time.
 * A job owns a random token while PROCESSING; it can only report progress and
 * publish while its token and the source file are still current, so a job
 * outlived by a replacement, deletion or removal discards its output.
 *
 * Serving: a WebP file is used only if it was made from the tileset's current
 * source file (`isWebpAvailable`). While a new version is being generated (e.g.
 * another quality), the previous one keeps serving.
 */

const { WEBP_STATUS } = Tile;
const MB = 1024 * 1024;
const PARTIAL_PATTERN = /\.webp-(lossless|q90|q80)-[0-9a-f]{8}\.mbtiles$/;

export const webpFilePath = (fileName) => path.join(MBTILES_DIR, path.basename(fileName));

/** True when a WebP file exists for the tileset's current source file. */
export const isWebpAvailable = (tile) => Boolean(tile?.webp?.fileName && tile.webp.sourceFileName && tile.webp.sourceFileName === tile.fileName);

/** A complete `webp` sub-document (used to reset or re-queue). */
export const webpState = ({ status = WEBP_STATUS.NOT_GENERATED, quality = "lossless", queuedAt = null } = {}) => ({
  status,
  quality,
  fileName: null,
  sourceFileName: null,
  jobToken: null,
  heartbeatAt: null,
  attempts: 0,
  progress: 0,
  processedTiles: 0,
  totalTiles: 0,
  originalBytes: 0,
  convertedBytes: 0,
  fileSize: 0,
  savingsPercent: 0,
  queuedAt,
  startedAt: null,
  completedAt: null,
  failedAt: null,
  durationMs: 0,
  error: null,
});

// ---------------------------------------------------------------- API operations

/** Queues a conversion (or a retry / regeneration with another quality). */
export const requestWebpConversion = async (id, quality = "lossless") => {
  const updated = await Tile.findOneAndUpdate(
    { _id: id, format: "png", "webp.status": { $nin: [WEBP_STATUS.QUEUED, WEBP_STATUS.PROCESSING] } },
    {
      $set: {
        "webp.status": WEBP_STATUS.QUEUED,
        "webp.quality": quality,
        "webp.queuedAt": new Date(),
        "webp.startedAt": null,
        "webp.failedAt": null,
        "webp.error": null,
        "webp.progress": 0,
        "webp.processedTiles": 0,
        "webp.totalTiles": 0,
        "webp.jobToken": null,
        "webp.heartbeatAt": null,
      },
    },
    { returnDocument: "after", runValidators: true },
  );

  if (!updated) {
    const tile = await Tile.findById(id);

    if (!tile) throw ApiError.notFound("Tile not found");
    if (tile.format !== "png") throw ApiError.badRequest(`Only PNG tilesets can be converted to WebP (this tileset is ${tile.format.toUpperCase()}).`);
    throw ApiError.conflict("A WebP conversion for this tileset is already queued or running.");
  }

  invalidateTile(id);
  wakeWebpWorker();
  logger.info("WebP conversion queued", { tileId: String(id), quality });

  return updated;
};

/** Removes the WebP version (and cancels a queued or running job). */
export const removeWebp = async (id) => {
  const previous = await Tile.findOneAndUpdate({ _id: id }, { $set: { webp: webpState() } }, { returnDocument: "before" });

  if (!previous) throw ApiError.notFound("Tile not found");

  invalidateTile(id);
  if (previous.webp?.fileName) purgeTileset(id, "webp-removed");

  if (previous.webp?.fileName) {
    void retireMBTiles(webpFilePath(previous.webp.fileName), { deleteFile: true });
  }

  return Tile.findById(id);
};

// ---------------------------------------------------------------- worker

const worker = { running: false, stopping: false, loop: null, wake: null, current: null, job: null };

export const wakeWebpWorker = () => worker.wake?.();

const idle = (ms) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      worker.wake = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    worker.wake = done;
  });

/** Deletes partial conversion files older than the job lease (abandoned by a crashed job). */
export const cleanupAbandonedPartials = async (maxAgeMs = env.WEBP_JOB_LEASE_MS) => {
  let removed = 0;

  try {
    for (const name of await fsp.readdir(STAGING_DIR)) {
      if (!PARTIAL_PATTERN.test(name)) continue;

      const filePath = path.join(STAGING_DIR, name);
      const { mtimeMs } = await fsp.stat(filePath).catch(() => ({ mtimeMs: Date.now() }));

      if (Date.now() - mtimeMs >= maxAgeMs && (await removeStagedFile(filePath))) removed += 1;
    }
  } catch {
    // staging folder missing: nothing to clean
  }

  return removed;
};

const claimNextJob = async () => {
  const now = Date.now();
  const token = crypto.randomBytes(12).toString("hex");

  const job = await Tile.findOneAndUpdate(
    {
      format: "png",
      $or: [{ "webp.status": WEBP_STATUS.QUEUED }, { "webp.status": WEBP_STATUS.PROCESSING, "webp.heartbeatAt": { $lt: new Date(now - env.WEBP_JOB_LEASE_MS) } }],
    },
    {
      $set: {
        "webp.status": WEBP_STATUS.PROCESSING,
        "webp.jobToken": token,
        "webp.heartbeatAt": new Date(now),
        "webp.startedAt": new Date(now),
        "webp.progress": 0,
        "webp.processedTiles": 0,
        "webp.error": null,
      },
      $inc: { "webp.attempts": 1 },
    },
    { sort: { "webp.queuedAt": 1 }, returnDocument: "after" },
  ).select("+filePath");

  return job ? { job, token } : null;
};

const isStillCurrent = async (job, token, changes = {}) => {
  const result = await Tile.updateOne({ _id: job._id, "webp.jobToken": token, fileName: job.fileName }, { $set: { "webp.heartbeatAt": new Date(), ...changes } });
  return result.matchedCount === 1;
};

const mb = (bytes) => Math.ceil(bytes / MB);

/** Runs one queued job if there is one. Returns "ready" | "failed" | "cancelled" | "discarded" | null (no job). */
export const runNextWebpJob = async () => {
  await cleanupAbandonedPartials();

  const claimed = await claimNextJob();
  if (!claimed) return null;

  const { job, token } = claimed;
  const tileId = String(job._id);
  const sourceFileName = job.fileName;
  const quality = job.webp?.quality || "lossless";
  const stagedPath = path.join(STAGING_DIR, `${path.parse(sourceFileName).name}.webp-${quality}-${token.slice(0, 8)}.mbtiles`);

  invalidateTile(tileId);
  logger.info("WebP conversion started", { tileId, quality, attempt: job.webp?.attempts });

  // Visible to health/storage reports; the partial file is never offered for cleanup.
  worker.job = { tileId, stagedPath, sourcePath: job.filePath, startedAt: new Date() };

  try {
    let sourceSize;

    try {
      ({ size: sourceSize } = await fsp.stat(job.filePath));
    } catch {
      if (!(await isStillCurrent(job, token))) throw new ConversionCancelledError();
      throw new ConversionError("The original MBTiles file is missing.");
    }

    // Disk space: the output is at most about the size of the source, plus a safety margin.
    const free = await freeDiskBytes(MBTILES_DIR);
    const needed = sourceSize + env.WEBP_MIN_FREE_DISK_MB * MB;

    if (free !== null && free < needed) {
      throw new ConversionError(`Not enough free disk space for the WebP conversion (about ${mb(needed)} MB needed, ${mb(free)} MB available).`);
    }

    const stats = await convertMBTilesToWebp({
      sourcePath: job.filePath,
      outputPath: stagedPath,
      quality,
      effort: env.WEBP_EFFORT,
      batchSize: env.WEBP_BATCH_SIZE,
      batchDelayMs: env.WEBP_BATCH_DELAY_MS,
      onProgress: async ({ processed, total }) => {
        if (worker.stopping) return false;

        return isStillCurrent(job, token, {
          "webp.processedTiles": processed,
          "webp.totalTiles": total,
          "webp.progress": total ? Math.min(99, Math.floor((processed / total) * 100)) : 0,
        });
      },
    });

    // Validate with the same checks as uploads before making it available.
    const validation = await validateMBTiles(stagedPath);

    if (validation.metadata.format !== "webp" || validation.stats.tileCount !== stats.totalTiles) {
      throw new ConversionError("The converted file failed validation.");
    }

    if (!(await isStillCurrent(job, token))) throw new ConversionCancelledError();

    const stored = await promoteStagedFile(stagedPath);
    const savingsPercent = stats.originalBytes ? Math.round((1 - stats.convertedBytes / stats.originalBytes) * 1000) / 10 : 0;

    // Publish only if this job is still the current one for the same source file.
    const previous = await Tile.findOneAndUpdate(
      { _id: job._id, format: "png", fileName: sourceFileName, "webp.jobToken": token },
      {
        $set: {
          "webp.status": WEBP_STATUS.READY,
          "webp.fileName": stored.fileName,
          "webp.sourceFileName": sourceFileName,
          "webp.jobToken": null,
          "webp.heartbeatAt": null,
          "webp.progress": 100,
          "webp.processedTiles": stats.convertedImages,
          "webp.totalTiles": stats.convertedImages,
          "webp.originalBytes": stats.originalBytes,
          "webp.convertedBytes": stats.convertedBytes,
          "webp.fileSize": stored.size,
          "webp.savingsPercent": savingsPercent,
          "webp.completedAt": new Date(),
          "webp.failedAt": null,
          "webp.durationMs": stats.durationMs,
          "webp.error": null,
        },
      },
      { returnDocument: "before" },
    );

    if (!previous) {
      await removeDatabaseFile(stored.filePath);
      logger.info("WebP conversion result discarded (tileset changed meanwhile)", { tileId });
      return "discarded";
    }

    invalidateTile(tileId);
    // A new or regenerated WebP version: .webp tiles and the WebP TileJSON change.
    purgeTileset(tileId, "webp-ready");

    if (previous.webp?.fileName && previous.webp.fileName !== stored.fileName) {
      void retireMBTiles(webpFilePath(previous.webp.fileName), { deleteFile: true });
    }

    logger.info("WebP conversion ready", { tileId, quality, ...stats, fileSize: stored.size, savingsPercent });
    return "ready";
  } catch (err) {
    await removeStagedFile(stagedPath);

    if (err instanceof ConversionCancelledError) {
      if (worker.stopping) {
        // Shutdown: put the job back so it resumes after the restart.
        await Tile.updateOne(
          { _id: job._id, "webp.jobToken": token },
          { $set: { "webp.status": WEBP_STATUS.QUEUED, "webp.jobToken": null, "webp.heartbeatAt": null, "webp.progress": 0 } },
        ).catch(() => {});
        logger.info("WebP conversion paused for shutdown; it will resume after restart", { tileId });
      } else {
        logger.info("WebP conversion cancelled (tileset replaced, deleted or WebP removed)", { tileId });
      }

      invalidateTile(tileId);
      return "cancelled";
    }

    const safeMessage = err instanceof ConversionError ? err.safeMessage : "The WebP conversion failed. Please retry; if it fails again, check the server log.";
    logger.error("WebP conversion failed", { tileId, error: err.message, cause: err.cause?.message, stack: err.stack });

    await Tile.updateOne(
      { _id: job._id, "webp.jobToken": token },
      { $set: { "webp.status": WEBP_STATUS.FAILED, "webp.error": safeMessage, "webp.failedAt": new Date(), "webp.jobToken": null, "webp.heartbeatAt": null } },
    ).catch(() => {});

    invalidateTile(tileId);
    return "failed";
  } finally {
    worker.job = null;
  }
};

/** Starts the background loop (one job at a time). Safe to call more than once. */
export const startWebpWorker = () => {
  if (worker.running) return;

  worker.running = true;
  worker.stopping = false;
  worker.loop = (async () => {
    while (!worker.stopping) {
      let outcome = null;

      try {
        worker.current = runNextWebpJob();
        outcome = await worker.current;
      } catch (err) {
        logger.error("WebP worker error", { error: err.message, stack: err.stack });
      } finally {
        worker.current = null;
      }

      if (!outcome && !worker.stopping) {
        await idle(env.WEBP_POLL_INTERVAL_MS);
      }
    }

    worker.running = false;
    // Reset so jobs run later in this process (or after start again) are not treated as shutting down.
    worker.stopping = false;
  })();

  logger.info("WebP conversion worker started");
};

/** Stops the loop; a running job is paused and re-queued (resumes after restart). */
export const stopWebpWorker = async ({ timeoutMs = 10 * 1000 } = {}) => {
  if (!worker.running) return;

  worker.stopping = true;
  worker.wake?.();

  const deadline = new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });

  await Promise.race([worker.loop, deadline]);
};

export const getWebpWorkerState = () => ({
  enabled: env.WEBP_WORKER_ENABLED,
  running: worker.running,
  stopping: worker.stopping,
  busy: Boolean(worker.current),
  currentTileId: worker.job?.tileId ?? null,
  currentSince: worker.job?.startedAt ?? null,
});

/** Staged output path of the conversion running in this process (null when idle). */
export const activeConversionPath = () => worker.job?.stagedPath ?? null;
