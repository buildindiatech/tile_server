import express from "express";
import multer from "multer";
import path from "node:path";

import * as tileController from "./tile.controller.js";
import * as tileValidation from "./tile.validation.js";

import validate from "../../middlewares/validate.middleware.js";
import authenticate from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/rbac.middleware.js";

import { ROLES } from "../../constants/roles.js";
import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";

import { ensureDirExists, generateUniqueFileName, sanitizeFileName } from "../../utils/file.js";

const router = express.Router();

const MBTILES_DIR = path.join(process.cwd(), env.UPLOAD_DIR, "mbtiles");

ensureDirExists(MBTILES_DIR);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, MBTILES_DIR);
  },

  filename: (req, file, cb) => {
    const safeOriginal = sanitizeFileName(file.originalname);

    cb(null, generateUniqueFileName(safeOriginal));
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
    fileSize: (env.MAX_MBTILES_UPLOAD_MB || 500) * 1024 * 1024,
  },
});

// Public APIs
router.get("/", validate(tileValidation.listTilesQuery, "query"), tileController.getAllTiles);

router.get("/:id", validate(tileValidation.tileIdParam, "params"), tileController.getTileById);

router.get("/:id/tilejson.json", validate(tileValidation.tileIdParam, "params"), tileController.getTileJson);

router.get("/:id/:z/:x/:y.:format", validate(tileValidation.tileCoordsParam, "params"), tileController.serveTile);

// Protected APIs
router.post(
  "/",
  authenticate,
  authorize(ROLES.ADMIN, ROLES.MODERATOR),
  mbtilesUpload.single("file"),
  validate(tileValidation.uploadTile),
  tileController.uploadTile,
);

router.patch(
  "/:id",
  authenticate,
  authorize(ROLES.ADMIN, ROLES.MODERATOR),
  mbtilesUpload.single("file"),
  validate(tileValidation.tileIdParam, "params"),
  validate(tileValidation.updateTile),
  tileController.updateTile,
);

router.delete("/:id", authenticate, authorize(ROLES.ADMIN, ROLES.MODERATOR), validate(tileValidation.tileIdParam, "params"), tileController.deleteTile);

export default router;
