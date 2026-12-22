import express from "express";
import multer from "multer";
import path from "node:path";

import * as tileController from "./tile.controller.js";
import * as tileValidation from "./tile.validation.js";

import validate from "../../middlewares/validate.middleware.js";
import authenticate, { optionalAuthenticate } from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/rbac.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";

import { ROLES } from "../../constants/roles.js";
import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";

import { generateUniqueFileName, sanitizeFileName } from "../../utils/file.js";
import { STAGING_DIR, markStagedActive, markStagedInactive, prepareStorageSync, removeStagedFile } from "../../utils/storage.js";

const router = express.Router();

prepareStorageSync();

// Uploads land in the staging folder; only validated files are moved into permanent storage.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, STAGING_DIR);
  },

  filename: (req, file, cb) => {
    const safeOriginal = sanitizeFileName(file.originalname);
    const fileName = generateUniqueFileName(safeOriginal);

    // Remember every staged path, even if the upload fails midway. While the request
    // is open the file is an active upload and never offered for storage cleanup.
    const stagedPath = path.join(STAGING_DIR, fileName);
    req.stagedUploads?.push(stagedPath);
    markStagedActive(stagedPath);
    cb(null, fileName);
  },
});

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();

  if (ext !== ".mbtiles") {
    return cb(ApiError.badRequest("Only .mbtiles files are allowed"), false);
  }

  cb(null, true);
};

const mbtilesUpload = multer({
  storage,
  fileFilter,
  limits: {
    // Whole bytes: busboy only signals the limit when the byte count equals it exactly.
    fileSize: Math.floor(env.MAX_MBTILES_UPLOAD_MB * 1024 * 1024),
    files: 1,
  },
});

/**
 * Receives the MBTiles upload into staging. Whatever happens next (validation
 * error, database error, client disconnect, success), any file still in staging
 * when the response ends is deleted, so failed uploads never leave files behind.
 */
const receiveMbtiles = (req, res, next) => {
  req.stagedUploads = [];

  res.on("close", () => {
    for (const stagedPath of req.stagedUploads) {
      markStagedInactive(stagedPath);
      void removeStagedFile(stagedPath);
    }
  });

  mbtilesUpload.single("file")(req, res, (err) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      return next(new ApiError(413, `The file is larger than the ${env.MAX_MBTILES_UPLOAD_MB} MB upload limit.`));
    }

    return next(err);
  });
};

// Metadata: public callers see ACTIVE tilesets with public fields only; a signed-in
// dashboard user (Authorization header) sees every tileset with full details.
router.get("/", noStore, optionalAuthenticate, validate(tileValidation.listTilesQuery, "query"), tileController.getAllTiles);

router.get("/:id", noStore, optionalAuthenticate, validate(tileValidation.tileIdParam, "params"), tileController.getTileById);

// Public map APIs (CORS open to any website, see src/config/cors.js)
router.get("/:id/tilejson.json", validate(tileValidation.tileIdParam, "params"), validate(tileValidation.tileJsonQuery, "query"), tileController.getTileJson);

router.get("/:id/:z/:x/:y.:format", validate(tileValidation.tileCoordsParam, "params"), tileController.serveTile);

// Admin-only download of the original MBTiles file
router.get(
  "/:id/download",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN),
  validate(tileValidation.tileIdParam, "params"),
  tileController.downloadTile,
);

// Admin-only download of the generated WebP MBTiles file (Phase 4)
router.get(
  "/:id/webp/download",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN),
  validate(tileValidation.tileIdParam, "params"),
  tileController.downloadWebp,
);

// Admin-only WebP conversion of PNG tilesets (Phase 3)
router.post(
  "/:id/webp",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN),
  validate(tileValidation.tileIdParam, "params"),
  validate(tileValidation.webpConversionBody),
  tileController.generateWebp,
);

router.delete("/:id/webp", noStore, authenticate, authorize(ROLES.ADMIN), validate(tileValidation.tileIdParam, "params"), tileController.removeWebp);

// Protected APIs
router.post(
  "/",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN, ROLES.MODERATOR),
  receiveMbtiles,
  validate(tileValidation.uploadTile),
  tileController.uploadTile,
);

router.patch(
  "/:id",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN, ROLES.MODERATOR),
  receiveMbtiles,
  validate(tileValidation.tileIdParam, "params"),
  validate(tileValidation.updateTile),
  tileController.updateTile,
);

router.delete(
  "/:id",
  noStore,
  authenticate,
  authorize(ROLES.ADMIN, ROLES.MODERATOR),
  validate(tileValidation.tileIdParam, "params"),
  tileController.deleteTile,
);

export default router;
