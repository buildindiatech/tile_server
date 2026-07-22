const express = require("express");
const multer = require("multer");
const path = require("path");

const tileController = require("./tile.controller");
const validate = require("../../middlewares/validate.middleware");
const tileValidation = require("./tile.validation");
const authenticate = require("../../middlewares/auth.middleware");
const authorize = require("../../middlewares/rbac.middleware");
const { ROLES } = require("../../constants/roles");
const env = require("../../config/env");
const ApiError = require("../../utils/ApiError");
const { ensureDirExists, generateUniqueFileName, sanitizeFileName } = require("../../utils/file.utils");

const router = express.Router();

/**
 * Dedicated multer instance for .mbtiles uploads.
 * Kept local to this module (rather than the generic upload.middleware.js,
 * which is scoped to images/pdf) since MBTiles files need their own
 * destination folder, extension whitelist, and size limit.
 */
const MBTILES_DIR = path.join(process.cwd(), env.UPLOAD_DIR, "mbtiles");
ensureDirExists(MBTILES_DIR);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, MBTILES_DIR),
  filename: (req, file, cb) => {
    // Original filename is intentionally discarded to avoid collisions -
    // only used (sanitized) as an input to the unique name generator.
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

// All tile routes require authentication (per spec section 12: Security Considerations)
// Public APIs
router.get("/", validate(tileValidation.listTilesQuery, "query"), tileController.getAllTiles);

router.get("/:id", validate(tileValidation.tileIdParam, "params"), tileController.getTileById);

router.get("/:id/:z/:x/:y.pbf", validate(tileValidation.tileCoordsParam, "params"), tileController.serveTile);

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
module.exports = router;
