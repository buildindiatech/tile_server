import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";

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

  const { data, headers } = await tileService.getTileData(id, Number(z), Number(x), Number(y), format);

  if (headers) {
    Object.entries(headers).forEach(([key, value]) => {
      res.setHeader(key, value);
    });
  }

  res.status(200).send(data);
});
