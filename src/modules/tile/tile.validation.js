const Joi = require('joi');

const objectId = Joi.string()
  .regex(/^[0-9a-fA-F]{24}$/)
  .messages({ 'string.pattern.base': 'Invalid id format' });

const uploadTile = Joi.object({
  projectName: Joi.string().trim().max(150).required(),
  tileName: Joi.string().trim().max(150).required(),
});

const updateTile = Joi.object({
  projectName: Joi.string().trim().max(150),
  tileName: Joi.string().trim().max(150),
  status: Joi.string().valid('ACTIVE', 'INACTIVE'),
}).min(1);

const tileIdParam = Joi.object({
  id: objectId.required(),
});

const tileCoordsParam = Joi.object({
  id: objectId.required(),
  z: Joi.number().integer().min(0).max(24).required(),
  x: Joi.number().integer().min(0).required(),
  y: Joi.number().integer().min(0).required(),
});

const listTilesQuery = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  search: Joi.string().trim().allow(''),
  status: Joi.string().valid('ACTIVE', 'INACTIVE'),
});

module.exports = { uploadTile, updateTile, tileIdParam, tileCoordsParam, listTilesQuery };
