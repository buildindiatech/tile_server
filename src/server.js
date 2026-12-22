/**
 * Process entry point: validated startup and graceful shutdown.
 *
 * Startup: configuration -> storage folders -> MongoDB -> HTTP. Any failure is
 * logged with a clear reason and the process exits with code 1 (Docker's restart
 * policy then retries).
 *
 * Shutdown (SIGTERM/SIGINT, or a fatal error): readiness turns 503, the HTTP
 * server stops accepting connections and finishes in-flight requests, SQLite
 * connections are closed (pending file deletions completed), then MongoDB is
 * disconnected. If this takes longer than SHUTDOWN_TIMEOUT_MS, remaining
 * connections are dropped and the process exits with code 1.
 */
const fail = (message) => {
  // The logger may not be available yet (e.g. invalid configuration).
  console.error(`[startup] ${message}`);
  process.exit(1);
};

let env;
let logger;

try {
  ({ default: env } = await import("./config/env.js"));
  ({ default: logger } = await import("./utils/logger.js"));
} catch (err) {
  fail(`Invalid configuration: ${err.message}`);
}

// Storage is checked before the app is loaded (upload middleware creates folders on import).
const storage = await import("./utils/storage.js");

try {
  await storage.prepareStorage();
} catch (err) {
  fail(`Upload storage is not available or not writable (${err.code || err.message}). Check UPLOAD_DIR and volume permissions.`);
}

const [{ default: app }, { default: connectDB, disconnectDB }, mbtiles, lifecycle, webp] = await Promise.all([
  import("./app.js"),
  import("./config/db.js"),
  import("./utils/mbtiles.js"),
  import("./utils/lifecycle.js"),
  import("./modules/tile/webp.service.js"),
]);

let server;
let stagingSweeper;

const shutdown = async (reason, exitCode = 0) => {
  if (lifecycle.isShuttingDown()) {
    return;
  }

  lifecycle.markShuttingDown();
  logger.info(`Shutdown started (${reason})`);

  const forceTimer = setTimeout(() => {
    logger.error(`Shutdown timed out after ${env.SHUTDOWN_TIMEOUT_MS} ms; closing remaining connections`);
    server?.closeAllConnections?.();
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref();

  try {
    clearInterval(stagingSweeper);

    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      logger.info("HTTP server closed");
    }

    // A running WebP conversion is paused and re-queued (it resumes after restart).
    await webp.stopWebpWorker({ timeoutMs: Math.floor(env.SHUTDOWN_TIMEOUT_MS / 2) });

    await mbtiles.closeAllConnections({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
    logger.info("SQLite connections closed");

    await disconnectDB();

    clearTimeout(forceTimer);
    logger.info("Shutdown complete");
    process.exit(exitCode);
  } catch (err) {
    logger.error("Shutdown failed", { error: err.message, stack: err.stack });
    process.exit(1);
  }
};

const start = async () => {
  for (const warning of env.CONFIG_WARNINGS) {
    logger.warn(`Configuration: ${warning}`);
  }

  try {
    await connectDB();
  } catch (err) {
    logger.error(`Startup failed: cannot connect to MongoDB (${err.message})`);
    process.exit(1);
  }

  const removed = await storage.sweepStaging();
  if (removed) logger.info(`Removed ${removed} abandoned upload(s) from staging`);

  stagingSweeper = setInterval(() => void storage.sweepStaging(), Math.min(env.STAGING_MAX_AGE_MS, 60 * 60 * 1000));
  stagingSweeper.unref();
  mbtiles.startIdleSweeper();

  if (env.WEBP_WORKER_ENABLED) {
    // Also resumes jobs interrupted by a previous crash/restart (after their lease expires).
    webp.startWebpWorker();
  }

  server = app.listen(env.PORT);

  server.on("listening", () => {
    logger.info(`Server running in ${env.NODE_ENV} mode on port ${env.PORT}`);
  });

  server.on("error", (err) => {
    logger.error(`HTTP server error: ${err.code || err.message}`);
    if (!server.listening) process.exit(1);
  });
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

process.on("uncaughtException", (error) => {
  logger.error("Uncaught exception", { error: error.message, stack: error.stack });
  void shutdown("uncaught exception", 1);
});

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { error: reason?.message || String(reason), stack: reason?.stack });
  void shutdown("unhandled rejection", 1);
});

await start();
