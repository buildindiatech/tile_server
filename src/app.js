import express from "express";
import helmet from "helmet";
import compression from "compression";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import mongoSanitize from "express-mongo-sanitize";
import xss from "xss-clean";
import path from "node:path";

import env from "./config/env.js";
import { parseTrustProxy } from "./config/proxy.js";
import { isPublicMapPath, publicMapCors, restrictedCors } from "./config/cors.js";
import logger from "./utils/logger.js";
import routes from "./routes/index.js";
import requestId from "./middlewares/requestId.middleware.js";
import { isShuttingDown } from "./utils/lifecycle.js";
import notFound from "./middlewares/notFound.middleware.js";
import { errorConverter, errorHandler } from "./middlewares/error.middleware.js";

const app = express();

// Only the configured reverse proxies (default: loopback + Cloudflare) may set X-Forwarded-*.
app.set("trust proxy", parseTrustProxy(env.TRUST_PROXY));

app.use(helmet());
app.use(requestId);

// While shutting down, ask clients not to reuse keep-alive connections.
app.use((req, res, next) => {
  if (isShuttingDown()) {
    res.setHeader("Connection", "close");
  }
  next();
});

// CORS: public tiles/TileJSON open to any website (no credentials); everything else
// only for trusted origins (see src/config/cors.js). Disallowed origins never cause a 500.
app.use(publicMapCors);
app.use(restrictedCors);

app.use(express.json({ limit: "10kb" }));
app.use(express.urlencoded({ extended: true, limit: "10kb" }));
app.use(cookieParser());

app.use(mongoSanitize());
app.use(xss());

// Raw MBTiles downloads are sent as-is: a known Content-Length lets clients show progress
// and resume, and re-compressing large SQLite files would cost CPU for little gain.
app.use(compression({ filter: (req, res) => !res.locals.skipCompression && compression.filter(req, res) }));

if (env.NODE_ENV !== "test") {
  app.use(
    morgan(env.NODE_ENV === "development" ? "dev" : "combined", {
      // Successful tile/TileJSON requests, health checks and CORS preflights are not
      // logged one by one (Cloudflare analytics covers traffic volume); errors still are.
      // Uses originalUrl: inside a router, req.path no longer contains the /api/v1 prefix.
      skip: (req, res) => {
        if (res.statusCode >= 400) return false;
        const fullPath = req.originalUrl.split("?")[0];
        return req.method === "OPTIONS" || isPublicMapPath(fullPath) || /^\/api\/v1\/health\//i.test(fullPath);
      },
      stream: {
        write: (message) => logger.info(message.trim()),
      },
    }),
  );
}

// Uploaded files: only avatar images in the upload root are public. MBTiles databases
// (uploads/mbtiles/...) and anything in a subfolder are never served here; admins
// download originals through GET /api/v1/tiles/:id/download.
const PUBLIC_UPLOAD_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".pdf"]);

const isPublicUploadPath = (requestPath) => {
  let fileName;

  try {
    fileName = decodeURIComponent(requestPath).replace(/^\/+/, "");
  } catch {
    return false;
  }

  return (
    fileName.length > 0 &&
    !fileName.includes("/") &&
    !fileName.includes("\\") &&
    !fileName.startsWith(".") &&
    PUBLIC_UPLOAD_EXTENSIONS.has(path.extname(fileName).toLowerCase())
  );
};

const serveUploads = express.static(env.UPLOAD_ROOT, { index: false, redirect: false, dotfiles: "ignore" });

app.use(env.UPLOAD_PUBLIC_PATH, (req, res, next) => (isPublicUploadPath(req.path) ? serveUploads(req, res, next) : next()));

app.use("/api/v1", routes);

app.use(notFound);

app.use(errorConverter);
app.use(errorHandler);

export default app;
