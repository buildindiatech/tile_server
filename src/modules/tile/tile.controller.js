const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const tileService = require('./tile.service');

const uploadTile = asyncHandler(async (req, res) => {
  const tile = await tileService.uploadTile(req.body, req.file, req.user.id);
  new ApiResponse(201, tile, 'Tile uploaded successfully').send(res);
});

const getAllTiles = asyncHandler(async (req, res) => {
  const { tiles, meta } = await tileService.getAllTiles(req.query);
  new ApiResponse(200, { tiles, meta }, 'Tiles fetched successfully').send(res);
});

const getTileById = asyncHandler(async (req, res) => {
  const tile = await tileService.getTileById(req.params.id);
  new ApiResponse(200, tile, 'Tile fetched successfully').send(res);
});

const updateTile = asyncHandler(async (req, res) => {
  const tile = await tileService.updateTile(req.params.id, req.body, req.file);
  new ApiResponse(200, tile, 'Tile updated successfully').send(res);
});

const deleteTile = asyncHandler(async (req, res) => {
  await tileService.deleteTile(req.params.id);
  new ApiResponse(200, null, 'Tile deleted successfully').send(res);
});

/**
 * Tile-serving endpoint: GET /tiles/:id/:z/:x/:y.pbf
 * Streams the raw tile bytes with the correct content headers
 * (format + gzip encoding where applicable) instead of JSON.
 */
const serveTile = asyncHandler(async (req, res) => {
  const { id, z, x, y } = req.params;
  const { data, headers } = await tileService.getTileData(id, Number(z), Number(x), Number(y));

  if (headers) {
    Object.entries(headers).forEach(([key, value]) => res.setHeader(key, value));
  }

  res.status(200).send(data);
});

module.exports = { uploadTile, getAllTiles, getTileById, updateTile, deleteTile, serveTile };
