import express from "express";

import asyncHandler from "../../utils/asyncHandler.js";
import authenticate from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/rbac.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";
import { ROLES } from "../../constants/roles.js";
import { checkDatabase } from "../../config/db.js";
import { getClientIp, isCloudflareIp, normalizeIp } from "../../config/proxy.js";
import { checkStorage, probeStorageWrite } from "../../utils/storage.js";
import { getPoolStats } from "../../utils/mbtiles.js";
import { getTileCacheStats } from "../../utils/tileCache.js";
import { getCdnPurgeStatus } from "../../utils/cdnPurge.js";
import env from "../../config/env.js";
import Tile from "../tile/tile.model.js";
import { getWebpWorkerState } from "../tile/webp.service.js";
import { getStorageSummary } from "../storage/storage.service.js";
import { isShuttingDown } from "../../utils/lifecycle.js";

const router = express.Router();

router.use(noStore);

/**
 * Liveness: the process is running and can answer HTTP. No dependencies are
 * checked, so a MongoDB outage does not make an orchestrator restart the app.
 */
router.get("/live", (req, res) => {
  res.status(200).json({ status: "ok" });
});

/**
 * Readiness: the app can serve traffic (MongoDB reachable, storage writable, not
 * shutting down). 200 when ready, 503 otherwise. Only "ok"/"unavailable" per check
 * is returned: no host names, paths, versions or error messages.
 */
router.get(
  "/ready",
  asyncHandler(async (req, res) => {
    if (isShuttingDown()) {
      return res.status(503).json({ status: "unavailable", checks: { app: "shutting_down" } });
    }

    const [database, storage] = await Promise.all([checkDatabase(), checkStorage()]);
    const ready = database && storage;

    return res.status(ready ? 200 : 503).json({
      status: ready ? "ok" : "unavailable",
      checks: {
        app: "ok",
        database: database ? "ok" : "unavailable",
        storage: storage ? "ok" : "unavailable",
      },
    });
  }),
);

/**
 * Admin-only System Health details (Phase 4). Only states, counts and timings:
 * no host names, paths, versions, environment values or error texts.
 */
router.get(
  "/details",
  authenticate,
  authorize(ROLES.ADMIN),
  asyncHandler(async (req, res) => {
    const dbStarted = Date.now();
    const database = await checkDatabase();
    const databaseLatencyMs = Date.now() - dbStarted;

    const [write, storage, jobs] = await Promise.all([
      probeStorageWrite(),
      getStorageSummary().catch(() => null),
      database
        ? Tile.aggregate([
            { $match: { "webp.status": { $in: ["QUEUED", "PROCESSING", "FAILED"] } } },
            {
              $group: {
                _id: "$webp.status",
                count: { $sum: 1 },
                // A running job whose heartbeat stopped (crashed worker); it is resumed after the lease.
                stalled: { $sum: { $cond: [{ $lt: ["$webp.heartbeatAt", new Date(Date.now() - env.WEBP_JOB_LEASE_MS)] }, 1, 0] } },
              },
            },
          ])
        : [],
    ]);

    const count = (status) => jobs.find((job) => job._id === status)?.count ?? 0;
    const worker = getWebpWorkerState();
    const pool = getPoolStats();
    const cache = getTileCacheStats();

    res.status(200).json({
      checkedAt: new Date().toISOString(),
      server: { status: isShuttingDown() ? "shutting_down" : "ok", uptimeSeconds: Math.round(process.uptime()), startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() },
      database: { status: database ? "ok" : "unavailable", latencyMs: databaseLatencyMs },
      storage: {
        status: write.ok ? "ok" : "unavailable",
        writable: write.ok,
        writeLatencyMs: write.latencyMs,
        level: storage?.volume.level ?? "unknown",
        usedPercent: storage?.volume.usedPercent ?? null,
        availableBytes: storage?.volume.availableBytes ?? null,
        totalBytes: storage?.volume.totalBytes ?? null,
      },
      webpWorker: {
        status: !worker.enabled ? "disabled" : worker.stopping ? "stopping" : worker.running ? "ok" : "stopped",
        busy: worker.busy,
        currentTileId: worker.currentTileId,
        currentSince: worker.currentSince,
      },
      conversions: {
        queued: count("QUEUED"),
        processing: count("PROCESSING"),
        failed: count("FAILED"),
        stalled: jobs.find((job) => job._id === "PROCESSING")?.stalled ?? 0,
      },
      tileServing: {
        openFiles: pool.open,
        busyFiles: pool.busy,
        maxOpenFiles: pool.maxConnections,
        cacheHitRatio: cache.hits + cache.misses ? Math.round((cache.hits / (cache.hits + cache.misses)) * 1000) / 10 : null,
      },
      // Cloudflare cache invalidation (Phase 5A): "disabled" until configured.
      cdnCache: getCdnPurgeStatus(),
    });
  }),
);

/**
 * Admin-only diagnostic to verify the trusted-proxy setup in a real deployment:
 * shows how the server sees the caller. Compare clientIp with your own public IP.
 */
router.get("/proxy-check", authenticate, authorize(ROLES.ADMIN), (req, res) => {
  const resolvedIp = normalizeIp(req.ip);

  res.status(200).json({
    clientIp: getClientIp(req),
    resolvedProxyChainIp: resolvedIp,
    viaCloudflare: isCloudflareIp(resolvedIp),
    forwardedForHopsTrusted: req.ips.length,
    protocol: req.protocol,
    hint: "clientIp should be your public IP and protocol should be https. If clientIp is 127.0.0.1, a private address or a Cloudflare address, adjust TRUST_PROXY.",
  });
});

export default router;
