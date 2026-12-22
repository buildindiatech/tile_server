import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";
import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";
import { acquireFileUse } from "../../utils/fileUsage.js";
import { cacheTagHeader } from "../../utils/cdnPurge.js";

import * as tileService from "./tile.service.js";
import * as webpService from "./webp.service.js";

// Validation warnings (recoverable metadata issues) are returned with the tileset.
const withWarnings = (tile, warnings = []) => ({ ...tile.toJSON(), warnings });

export const uploadTile = asyncHandler(async (req, res) => {
  const { tile, warnings } = await tileService.uploadTile(req.body, req.file, req.user.id);

  new ApiResponse(201, withWarnings(tile, warnings), "Tile uploaded successfully").send(res);
});

export const getAllTiles = asyncHandler(async (req, res) => {
  // Anonymous callers get the public view; signed-in dashboard users get every tileset.
  const { tiles, meta } = await tileService.getAllTiles(req.query, { isPublic: !req.user });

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
  const tile = await tileService.getTileById(req.params.id, { isPublic: !req.user });

  new ApiResponse(200, tile, "Tile fetched successfully").send(res);
});

export const updateTile = asyncHandler(async (req, res) => {
  const { tile, warnings } = await tileService.updateTile(req.params.id, req.body, req.file);

  new ApiResponse(200, withWarnings(tile, warnings), "Tile updated successfully").send(res);
});

export const deleteTile = asyncHandler(async (req, res) => {
  await tileService.deleteTile(req.params.id);

  new ApiResponse(200, null, "Tile deleted successfully").send(res);
});

// Cloudflare cache tag for purging by tag (set only when CLOUDFLARE_PURGE_METHOD=tags; Cloudflare strips it before visitors).
const setCacheTag = (res, id) => {
  const tag = cacheTagHeader(id);
  if (tag) res.setHeader("Cache-Tag", tag);
};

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
  setCacheTag(res, id);

  res.status(200).send(data);
});

// Returns bare TileJSON (not wrapped in ApiResponse) so map clients can use it as a source `url`.
export const getTileJson = asyncHandler(async (req, res) => {
  const baseUrl = env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;

  const tileJson = await tileService.getTileJson(req.params.id, baseUrl, { format: req.query.format });

  setCacheTag(res, req.params.id);
  res.status(200).json(tileJson);
});

/**
 * Streams a stored MBTiles file as an attachment (exact bytes, Range/resume supported,
 * never cached). While it streams, the file is registered as in use, so retirement
 * after a replacement or deletion and the storage cleanup leave it in place.
 */
const sendStoredFile = (res, next, { filePath, downloadName }) => {
  const release = acquireFileUse(filePath);
  res.on("close", release);
  res.locals.skipCompression = true;

  res.download(filePath, downloadName, { dotfiles: "allow", cacheControl: false }, (err) => {
    release();

    if (err && !res.headersSent) {
      next(err.code === "ENOENT" ? ApiError.notFound("The file is no longer available.") : err);
    }
  });
};

// Admin-only download of the original MBTiles file (never cached by browsers or Cloudflare).
export const downloadTile = asyncHandler(async (req, res, next) => {
  sendStoredFile(res, next, await tileService.getTileFileForDownload(req.params.id));
});

// Admin-only download of the generated WebP MBTiles file.
export const downloadWebp = asyncHandler(async (req, res, next) => {
  sendStoredFile(res, next, await tileService.getWebpFileForDownload(req.params.id));
});

// Admin: queue a WebP conversion (also retry after failure, or regenerate with another quality).
export const generateWebp = asyncHandler(async (req, res) => {
  const tile = await webpService.requestWebpConversion(req.params.id, req.body.quality);

  new ApiResponse(202, tile, "WebP conversion queued").send(res);
});

// Admin: remove the WebP version (cancels a queued or running conversion).
export const removeWebp = asyncHandler(async (req, res) => {
  const tile = await webpService.removeWebp(req.params.id);

  new ApiResponse(200, tile, "WebP version removed").send(res);
});
