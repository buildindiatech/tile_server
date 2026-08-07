import multer from "multer";
import path from "node:path";
import fs from "node:fs";

import env from "../config/env.js";
import ApiError from "../utils/ApiError.js";

const uploadDir = path.join(process.cwd(), env.UPLOAD_DIR);

// Ensure upload directory exists
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },

  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const ext = path.extname(file.originalname);
    const safeName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9]/g, "_");

    cb(null, `${safeName}-${uniqueSuffix}${ext}`);
  },
});

const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"];

const fileFilter = (req, file, cb) => {
  if (allowedMimeTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`), false);
  }
};

export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.MAX_FILE_UPLOAD_MB * 1024 * 1024,
  },
});

/**
 * Exported helpers:
 * uploadSingle("avatar")
 * uploadMultiple("images", 5)
 * uploadFields([
 *   { name: "avatar", maxCount: 1 },
 *   { name: "docs", maxCount: 3 },
 * ])
 */
export const uploadSingle = (fieldName) => upload.single(fieldName);

export const uploadMultiple = (fieldName, maxCount = 5) => upload.array(fieldName, maxCount);

export const uploadFields = (fields) => upload.fields(fields);
