import Joi from "joi";

import { SEARCH_MAX_LENGTH } from "../../utils/regex.js";

const objectId = Joi.string()
  .regex(/^[0-9a-fA-F]{24}$/)
  .messages({
    "string.pattern.base": "Invalid id format",
  });

export const uploadTile = Joi.object({
  projectName: Joi.string().trim().max(150).required(),
  tileName: Joi.string().trim().max(150).required(),
});

export const updateTile = Joi.object({
  projectName: Joi.string().trim().max(150),
  tileName: Joi.string().trim().max(150),
  status: Joi.string().valid("ACTIVE", "INACTIVE"),
  // Explicit confirmation that a replacement file may change the tile format (and URL extension).
  allowFormatChange: Joi.boolean(),
});

export const tileIdParam = Joi.object({
  id: objectId.required(),
});

const TILE_FORMATS = ["pbf", "png", "jpg", "jpeg", "webp"];

export const tileCoordsParam = Joi.object({
  id: objectId.required(),
  z: Joi.number().integer().min(0).max(24).required(),
  x: Joi.number().integer().min(0).required(),
  y: Joi.number().integer().min(0).required(),
  format: Joi.string()
    .valid(...TILE_FORMATS)
    .required(),
});

export const TILE_SORTS = Object.freeze({
  newest: "-createdAt",
  oldest: "createdAt",
  updated: "-updatedAt",
  project: "projectName tileName",
  name: "tileName",
  largest: "-fileSize",
  smallest: "fileSize",
  // Conversions view: most recent WebP activity first.
  webpActivity: "-webp.queuedAt",
});

export const listTilesQuery = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  search: Joi.string().trim().max(SEARCH_MAX_LENGTH).allow(""),
  status: Joi.string().valid("ACTIVE", "INACTIVE"),
  // Phase 4 filters (dashboard). Anonymous callers may use format and sort only.
  format: Joi.string().valid(...TILE_FORMATS),
  webpStatus: Joi.string().valid("NOT_GENERATED", "QUEUED", "PROCESSING", "READY", "FAILED", "ACTIVE_JOBS"),
  sort: Joi.string()
    .valid(...Object.keys(TILE_SORTS))
    .default("newest"),
});

export const webpConversionBody = Joi.object({
  quality: Joi.string().valid("lossless", "q90", "q80").default("lossless"),
});

export const tileJsonQuery = Joi.object({
  // Explicit WebP TileJSON for PNG tilesets that have a generated WebP version.
  format: Joi.string().valid("webp"),
});
