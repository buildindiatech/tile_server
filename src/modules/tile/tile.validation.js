import Joi from "joi";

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

export const listTilesQuery = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  search: Joi.string().trim().allow(""),
  status: Joi.string().valid("ACTIVE", "INACTIVE"),
});
