import express from "express";
import Joi from "joi";

import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";
import validate from "../../middlewares/validate.middleware.js";
import authenticate from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/rbac.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";
import { ROLES } from "../../constants/roles.js";
import { SEARCH_MAX_LENGTH } from "../../utils/regex.js";
import * as storageService from "./storage.service.js";

/** File & Storage Management: admin only (Phase 4). */
const router = express.Router();

router.use(noStore, authenticate, authorize(ROLES.ADMIN));

const refreshQuery = Joi.object({ refresh: Joi.boolean().default(false) });

const filesQuery = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().trim().max(SEARCH_MAX_LENGTH).allow(""),
  kind: Joi.string().valid("all", "webp").default("all"),
  format: Joi.string().valid("png", "jpg", "jpeg", "webp", "pbf"),
  tileStatus: Joi.string().valid("ACTIVE", "INACTIVE"),
  webpStatus: Joi.string().valid("NOT_GENERATED", "QUEUED", "PROCESSING", "READY", "FAILED"),
  availability: Joi.string().valid("available", "missing"),
  sort: Joi.string().valid("newest", "oldest", "largest", "smallest", "name").default("newest"),
});

const cleanupBody = Joi.object({
  // Explicit confirmation from the review dialog.
  confirm: Joi.boolean().valid(true).required().messages({ "any.only": "Cleanup must be confirmed" }),
  files: Joi.array()
    .items(
      Joi.object({
        // Plain file names only; folders and traversal are rejected again in the service.
        fileName: Joi.string()
          .max(255)
          .pattern(/^[^\\/\0]+$/)
          .required(),
        location: Joi.string().valid("storage", "temporary").required(),
      }),
    )
    .min(1)
    .max(500)
    .required(),
});

const historyQuery = Joi.object({ limit: Joi.number().integer().min(1).max(100).default(20) });

router.get(
  "/summary",
  validate(refreshQuery, "query"),
  asyncHandler(async (req, res) => {
    new ApiResponse(200, await storageService.getStorageSummary({ refresh: req.query.refresh }), "Storage summary").send(res);
  }),
);

router.get(
  "/files",
  validate(filesQuery, "query"),
  asyncHandler(async (req, res) => {
    new ApiResponse(200, await storageService.listFiles(req.query), "Files fetched").send(res);
  }),
);

router.get(
  "/verification",
  validate(refreshQuery, "query"),
  asyncHandler(async (req, res) => {
    new ApiResponse(200, await storageService.getVerificationReport({ refresh: req.query.refresh }), "Verification report").send(res);
  }),
);

router.post(
  "/cleanup",
  validate(cleanupBody),
  asyncHandler(async (req, res) => {
    const log = await storageService.cleanupFiles(req.body.files, req.user);
    new ApiResponse(200, log, `${log.deleted.length} file(s) deleted, ${log.skipped.length} skipped`).send(res);
  }),
);

router.get(
  "/cleanup-history",
  validate(historyQuery, "query"),
  asyncHandler(async (req, res) => {
    new ApiResponse(200, await storageService.listCleanupHistory(req.query), "Cleanup history").send(res);
  }),
);

export default router;
