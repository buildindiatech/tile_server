import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";
import env from "../../config/env.js";

import * as tileService from "./tile.service.js";

export const uploadTile = asyncHandler(async (req, res) => {
  const tile = await tileService.uploadTile(req.body, req.file, req.user.id);

  new ApiResponse(201, tile, "Tile uploaded successfully").send(res);
});

export const getAllTiles = asyncHandler(async (req, res) => {
  const { tiles, meta } = await tileService.getAllTiles(req.query);

  new ApiResponse(
    200,
    {
      tiles,
      meta,
    },
    "Tiles fetched successfully",
  ).send(res);
});

export const getTileById = asyncHandler(async (req, res) => {
  const tile = await tileService.getTileById(req.params.id);

  new ApiResponse(200, tile, "Tile fetched successfully").send(res);
});

export const updateTile = asyncHandler(async (req, res) => {
  const tile = await tileService.updateTile(req.params.id, req.body, req.file);

  new ApiResponse(200, tile, "Tile updated successfully").send(res);
});

export const deleteTile = asyncHandler(async (req, res) => {
  await tileService.deleteTile(req.params.id);

  new ApiResponse(200, null, "Tile deleted successfully").send(res);
});

export const serveTile = asyncHandler(async (req, res) => {
  const { id, z, x, y, format } = req.params;

  const tile = await tileService.getTileData(id, Number(z), Number(x), Number(y), format);

  // Empty tiles are omitted from sparse tilesets; 204 lets map clients skip them quietly.
  if (!tile) {
    return res.status(204).end();
  }

  const { data, headers } = tile;

  if (headers) {
    Object.entries(headers).forEach(([key, value]) => {
      res.setHeader(key, value);
    });
  }

  res.setHeader("Cache-Control", "public, max-age=3600");

  res.status(200).send(data);
});

// Returns bare TileJSON (not wrapped in ApiResponse) so map clients can use it as a source `url`.
export const getTileJson = asyncHandler(async (req, res) => {
  const baseUrl = env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;

  const tileJson = await tileService.getTileJson(req.params.id, baseUrl);

  res.status(200).json(tileJson);
});
