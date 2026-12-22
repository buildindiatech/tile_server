import express from "express";

import env from "../../config/env.js";
import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";
import authenticate from "../../middlewares/auth.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";
import { ROLES } from "../../constants/roles.js";
import { checkStorage } from "../../utils/storage.js";
import Tile from "../tile/tile.model.js";
import { getWebpWorkerState } from "../tile/webp.service.js";
import { getStorageSummary } from "../storage/storage.service.js";

/**
 * Dashboard data for signed-in users (Phase 4). Counts come from one MongoDB
 * aggregation; storage figures (admins only) come from the cached storage scan.
 */
const router = express.Router();

router.use(noStore, authenticate);

const WEBP_STATES = ["NOT_GENERATED", "QUEUED", "PROCESSING", "READY", "FAILED"];

const tileCounts = async () => {
  const [result] = await Tile.aggregate([
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              active: { $sum: { $cond: [{ $eq: ["$status", "ACTIVE"] }, 1, 0] } },
              originalBytes: { $sum: { $ifNull: ["$fileSize", 0] } },
            },
          },
        ],
        formats: [{ $group: { _id: "$format", count: { $sum: 1 } } }],
        webpStates: [{ $match: { format: "png" } }, { $group: { _id: { $ifNull: ["$webp.status", "NOT_GENERATED"] }, count: { $sum: 1 } } }],
        // WebP files that are current (made from the tileset's present original).
        webpFiles: [
          { $match: { "webp.fileName": { $type: "string" }, $expr: { $eq: ["$webp.sourceFileName", "$fileName"] } } },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              fileBytes: { $sum: "$webp.fileSize" },
              sourceFileBytes: { $sum: "$fileSize" },
              originalTileBytes: { $sum: "$webp.originalBytes" },
              convertedTileBytes: { $sum: "$webp.convertedBytes" },
            },
          },
        ],
        recentUploads: [
          { $sort: { createdAt: -1, _id: -1 } },
          { $limit: 6 },
          { $project: { projectName: 1, tileName: 1, format: 1, fileSize: 1, status: 1, createdAt: 1, updatedAt: 1 } },
        ],
        recentConversions: [
          { $match: { "webp.queuedAt": { $ne: null } } },
          { $addFields: { lastActivity: { $max: ["$webp.queuedAt", "$webp.startedAt", "$webp.completedAt", "$webp.failedAt"] } } },
          { $sort: { lastActivity: -1, _id: -1 } },
          { $limit: 6 },
          {
            $project: {
              projectName: 1,
              tileName: 1,
              lastActivity: 1,
              "webp.status": 1,
              "webp.quality": 1,
              "webp.progress": 1,
              "webp.savingsPercent": 1,
              "webp.fileSize": 1,
              "webp.completedAt": 1,
              "webp.failedAt": 1,
              "webp.queuedAt": 1,
              "webp.error": 1,
            },
          },
        ],
      },
    },
  ]);

  const totals = result.totals[0] || { total: 0, active: 0, originalBytes: 0 };
  const webpFiles = result.webpFiles[0] || { count: 0, fileBytes: 0, sourceFileBytes: 0, originalTileBytes: 0, convertedTileBytes: 0 };
  const webpStates = Object.fromEntries(WEBP_STATES.map((state) => [state, 0]));
  for (const { _id, count } of result.webpStates) webpStates[_id] = count;

  return {
    tilesets: {
      total: totals.total,
      active: totals.active,
      inactive: totals.total - totals.active,
      byFormat: Object.fromEntries(result.formats.map(({ _id, count }) => [_id, count])),
    },
    files: {
      originalCount: totals.total,
      originalBytes: totals.originalBytes,
      webpCount: webpFiles.count,
      webpBytes: webpFiles.fileBytes,
    },
    webp: {
      states: webpStates,
      // Download saving: how much less tile data a client loads with the WebP URL.
      tileDataSavingsPercent: webpFiles.originalTileBytes ? Math.round((1 - webpFiles.convertedTileBytes / webpFiles.originalTileBytes) * 1000) / 10 : null,
      originalTileBytes: webpFiles.originalTileBytes,
      convertedTileBytes: webpFiles.convertedTileBytes,
      // Disk: WebP files are kept in addition to the originals.
      extraStorageBytes: webpFiles.fileBytes,
      convertedSourceBytes: webpFiles.sourceFileBytes,
    },
    recentUploads: result.recentUploads,
    recentConversions: result.recentConversions,
  };
};

router.get(
  "/overview",
  asyncHandler(async (req, res) => {
    const isAdmin = req.user.role === ROLES.ADMIN;
    const [counts, storageWritable, storage] = await Promise.all([tileCounts(), checkStorage(), isAdmin ? getStorageSummary() : null]);
    const worker = getWebpWorkerState();

    new ApiResponse(
      200,
      {
        generatedAt: new Date().toISOString(),
        ...counts,
        health: {
          server: "ok",
          // This response needed MongoDB, so the database answered.
          database: "ok",
          storage: storageWritable ? "ok" : "unavailable",
          webpWorker: !worker.enabled ? "disabled" : worker.running ? "ok" : "stopped",
        },
        // Server disk details are shown to administrators only.
        storage: storage && {
          checkedAt: storage.checkedAt,
          volume: storage.volume,
          breakdown: { originals: storage.breakdown.originals, webp: storage.breakdown.webp, temporary: storage.breakdown.temporary, orphans: storage.breakdown.orphans },
          warnings: storage.warnings,
        },
      },
      "Overview",
    ).send(res);
  }),
);

/** Limits and options the dashboard needs (no secrets, no paths). */
router.get("/settings", (req, res) => {
  new ApiResponse(
    200,
    {
      maxUploadMb: env.MAX_MBTILES_UPLOAD_MB,
      webpQualities: Tile.WEBP_QUALITY,
      webpWorkerEnabled: env.WEBP_WORKER_ENABLED,
    },
    "Settings",
  ).send(res);
});

export default router;
