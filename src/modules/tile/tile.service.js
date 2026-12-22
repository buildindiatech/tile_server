import fs from "node:fs";

import mongoose from "mongoose";

import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";
import logger from "../../utils/logger.js";

import { getPagination, buildMeta } from "../../utils/pagination.js";

import { escapeRegExp } from "../../utils/regex.js";

import { sanitizeFileName } from "../../utils/file.js";

import { getCachedMetadata, normalizeMetadata, readTile, retireMBTiles, isMissingFileError } from "../../utils/mbtiles.js";
import { MBTilesValidationError, validateMBTiles, formatFamily } from "../../utils/mbtilesValidator.js";
import { promoteStagedFile, removeDatabaseFile, storedFilePath } from "../../utils/storage.js";
import { getCachedTile, invalidateTile } from "../../utils/tileCache.js";
import { purgeTileset } from "../../utils/cdnPurge.js";

import * as tileRepository from "./tile.repository.js";
import Tile from "./tile.model.js";
import { TILE_SORTS } from "./tile.validation.js";
import { isWebpAvailable, wakeWebpWorker, webpFilePath, webpState } from "./webp.service.js";

const buildTileUrl = (tileId, format) => `/api/v1/tiles/${tileId}/{z}/{x}/{y}.${format}`;

// Fields safe for anonymous callers. Internal file names, storage paths and the
// uploader are only returned to signed-in dashboard users.
const PUBLIC_TILE_FIELDS = Object.freeze([
  "_id",
  "projectName",
  "tileName",
  "tileUrl",
  "minZoom",
  "maxZoom",
  "bounds",
  "center",
  "format",
  "vectorLayers",
  "fileSize",
  "status",
  "createdAt",
  "updatedAt",
]);

export const toPublicTile = (tile) => {
  const json = typeof tile.toJSON === "function" ? tile.toJSON() : tile;

  return Object.fromEntries(PUBLIC_TILE_FIELDS.filter((field) => field in json).map((field) => [field, json[field]]));
};

/**
 * Validates a staged upload. Invalid files become a 400 with a plain-language
 * message; the staged file itself is removed by the route's cleanup middleware.
 */
const validateStagedUpload = async (file) => {
  try {
    return await validateMBTiles(file.path, { maxBytes: env.MAX_MBTILES_UPLOAD_MB * 1024 * 1024 });
  } catch (err) {
    if (err instanceof MBTilesValidationError) {
      throw ApiError.badRequest(err.message, [{ field: "file", message: err.message }]);
    }

    throw err;
  }
};

const metadataFields = (metadata) => ({
  minZoom: metadata.minZoom,
  maxZoom: metadata.maxZoom,
  bounds: metadata.bounds,
  center: metadata.center,
  vectorLayers: metadata.vectorLayers,
});

/**
 * Upload: staged file -> validate -> move into permanent storage -> one database
 * insert. If the insert fails, the moved file is deleted, so no orphan remains.
 */
export const uploadTile = async ({ projectName, tileName }, file, userId) => {
  if (!file) {
    throw ApiError.badRequest("An .mbtiles file is required");
  }

  const { metadata, warnings } = await validateStagedUpload(file);

  const _id = new mongoose.Types.ObjectId();
  const stored = await promoteStagedFile(file.path);

  try {
    const tile = await tileRepository.create({
      _id,
      projectName,
      tileName,
      originalFileName: file.originalname,
      fileName: stored.fileName,
      filePath: stored.filePath,
      tileUrl: buildTileUrl(_id, metadata.format),
      format: metadata.format,
      ...metadataFields(metadata),
      fileSize: stored.size,
      uploadedBy: userId,
      validationWarnings: warnings,
    });

    invalidateTile(_id);
    return { tile, warnings };
  } catch (err) {
    await removeDatabaseFile(stored.filePath);
    throw err;
  }
};

/**
 * @param {object} query - validated list query
 * @param {{ isPublic?: boolean }} options - public callers only see ACTIVE tilesets
 */
export const getAllTiles = async (query, { isPublic = false } = {}) => {
  const { page, limit, skip } = getPagination(query);

  const filter = {};
  const and = [];

  if (isPublic) {
    filter.status = Tile.STATUS.ACTIVE;
  } else if (query.status) {
    filter.status = query.status;
  }

  if (query.format) {
    // jpg and jpeg are the same family; a filter on either finds both spellings.
    filter.format = ["jpg", "jpeg"].includes(query.format) ? { $in: ["jpg", "jpeg"] } : query.format;
  }

  // WebP state is internal to the dashboard: ignored for anonymous callers.
  if (!isPublic && query.webpStatus) {
    if (query.webpStatus === "NOT_GENERATED") {
      // Records created before Phase 3 have no webp sub-document.
      and.push({ $or: [{ "webp.status": "NOT_GENERATED" }, { "webp.status": { $exists: false } }] });
    } else if (query.webpStatus === "ACTIVE_JOBS") {
      filter["webp.status"] = { $in: ["QUEUED", "PROCESSING"] };
    } else {
      filter["webp.status"] = query.webpStatus;
    }
  }

  if (query.search) {
    // Escaped: search text is matched literally, never interpreted as a pattern.
    const pattern = escapeRegExp(query.search);

    and.push({ $or: [
      {
        projectName: {
          $regex: pattern,
          $options: "i",
        },
      },
      {
        tileName: {
          $regex: pattern,
          $options: "i",
        },
      },
    ] });
  }

  if (and.length) filter.$and = and;

  const [tiles, total] = await Promise.all([
    tileRepository.findAll({
      filter,
      skip,
      limit,
      // Stable order: _id breaks ties so pages never repeat or skip records.
      sort: `${TILE_SORTS[query.sort] || TILE_SORTS.newest} -_id`,
    }),
    tileRepository.countAll(filter),
  ]);

  return {
    tiles: isPublic ? tiles.map(toPublicTile) : tiles,
    meta: buildMeta(total, page, limit),
  };
};

export const getTileById = async (id, { isPublic = false } = {}) => {
  const tile = await tileRepository.findById(id);

  // INACTIVE tilesets are hidden from public callers as if they did not exist.
  if (!tile || (isPublic && tile.status !== Tile.STATUS.ACTIVE)) {
    throw ApiError.notFound("Tile not found");
  }

  return isPublic ? toPublicTile(tile) : tile;
};

/**
 * Decides the stored format for a replacement file. Same format family keeps the
 * existing format (so jpg/jpeg spelling and the URL never change). A different
 * format would change the tile URL extension and break existing links, so it
 * needs an explicit allowFormatChange.
 */
const resolveReplacementFormat = (currentFormat, newFormat, allowFormatChange) => {
  if (formatFamily(currentFormat) === formatFamily(newFormat)) {
    return currentFormat;
  }

  if (!allowFormatChange) {
    throw new ApiError(
      409,
      `This tileset is served as .${currentFormat}, but the new file contains ${newFormat.toUpperCase()} tiles. ` +
        `Replacing it would change the tile URL and break existing links. Upload a ${currentFormat.toUpperCase()} file, or confirm the format change.`,
      [{ field: "file", code: "FORMAT_CHANGE", currentFormat, newFormat }],
    );
  }

  return newFormat;
};

/**
 * Edit metadata and/or replace the file. A replacement is failure-safe:
 * the original file keeps serving until the new file is validated, moved into
 * storage and registered in the database; if any step fails, the original stays
 * in place and the new file is removed. The tile id and URL are preserved.
 */
export const updateTile = async (id, updates, file) => {
  const tile = await tileRepository.findById(id, {
    withFilePath: true,
  });

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  const { allowFormatChange = false, ...fieldUpdates } = updates || {};
  const hasBodyUpdates = Object.keys(fieldUpdates).length > 0;

  if (!hasBodyUpdates && !file) {
    throw ApiError.badRequest("No update data provided");
  }

  if (!file) {
    const updated = await tileRepository.updateById(id, fieldUpdates);
    invalidateTile(id);
    // Status (activation/deactivation) and names change what public tile URLs and TileJSON return.
    if (updated) purgeTileset(id, "updated");
    return { tile: updated, warnings: [] };
  }

  const { metadata, warnings } = await validateStagedUpload(file);
  const format = resolveReplacementFormat(tile.format, metadata.format, allowFormatChange);

  const stored = await promoteStagedFile(file.path);

  // A WebP version made from the old file is stale. If WebP was in use (ready, queued
  // or running), a new conversion of the new file is queued with the same quality;
  // otherwise the WebP state is simply reset.
  const webpInUse = [Tile.WEBP_STATUS.READY, Tile.WEBP_STATUS.QUEUED, Tile.WEBP_STATUS.PROCESSING].includes(tile.webp?.status);
  const requeueWebp = format === "png" && webpInUse;
  const quality = tile.webp?.quality || "lossless";

  let previous;

  try {
    previous = await tileRepository.replaceFileById(id, {
      webp: requeueWebp ? webpState({ status: Tile.WEBP_STATUS.QUEUED, quality, queuedAt: new Date() }) : webpState({ quality }),
      ...fieldUpdates,
      originalFileName: file.originalname,
      fileName: stored.fileName,
      filePath: stored.filePath,
      format,
      tileUrl: buildTileUrl(id, format),
      ...metadataFields(metadata),
      fileSize: stored.size,
      validationWarnings: warnings,
    });
  } catch (err) {
    await removeDatabaseFile(stored.filePath);
    throw err;
  }

  if (!previous) {
    // Deleted by someone else meanwhile.
    await removeDatabaseFile(stored.filePath);
    throw ApiError.notFound("Tile not found");
  }

  invalidateTile(id);
  purgeTileset(id, "replaced");

  // The old files stay readable for in-flight requests, then are closed and deleted.
  void retireMBTiles(previous.filePath, { deleteFile: true });

  if (previous.webp?.fileName) {
    void retireMBTiles(webpFilePath(previous.webp.fileName), { deleteFile: true });
  }

  if (requeueWebp) {
    wakeWebpWorker();
  }

  if (format !== previous.format) {
    logger.warn("Tileset format changed; its tile URL extension changed", { tileId: String(id), from: previous.format, to: format });
  }

  return { tile: await tileRepository.findById(id), warnings };
};

export const deleteTile = async (id) => {
  const tile = await tileRepository.deleteByIdReturningFile(id);

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  invalidateTile(id);
  purgeTileset(id, "deleted");

  // New requests already get 404; requests in flight finish, then the files are removed.
  void retireMBTiles(tile.filePath, { deleteFile: true });

  if (tile.webp?.fileName) {
    void retireMBTiles(webpFilePath(tile.webp.fileName), { deleteFile: true });
  }

  return tile;
};

/** Tileset fields needed to serve tiles, from the bounded metadata cache (one MongoDB query per miss). */
const loadServingRecord = (id) => getCachedTile(id, () => tileRepository.findForServing(id));

/**
 * Loads the tileset and runs reader(tile). If the file disappeared between the
 * lookup and the read (a replacement or deletion just finished), the cached
 * record is dropped and the lookup is repeated once, so the request uses the
 * current file (or gets a 404).
 */
const withCurrentTileFile = async (id, reader) => {
  for (let attempt = 1; ; attempt += 1) {
    const tile = await loadServingRecord(id);

    if (!tile) {
      throw ApiError.notFound("Tile not found");
    }

    try {
      return await reader(tile);
    } catch (err) {
      if (attempt === 1 && isMissingFileError(err)) {
        invalidateTile(id);
        continue;
      }

      throw err;
    }
  }
};

const webpUnavailable = () => ApiError.notFound("A WebP version of this tileset is not available.");

export const getTileData = (id, z, x, y, format) =>
  withCurrentTileFile(id, (tile) => {
    if (tile.status !== Tile.STATUS.ACTIVE) {
      throw ApiError.notFound("Tile is not available");
    }

    // Generated WebP of a PNG tileset: served from its own file, never PNG bytes.
    if (format === "webp" && tile.format === "png") {
      if (!isWebpAvailable(tile)) {
        throw webpUnavailable();
      }

      return readTile(webpFilePath(tile.webp.fileName), z, x, y);
    }

    if (tile.format !== format) {
      throw ApiError.badRequest(`Invalid extension: this tile is served as .${tile.format}`);
    }

    // Resolves null for tiles missing from the database.
    return readTile(tile.filePath, z, x, y);
  });

/**
 * TileJSON. Default: the tileset's own format (unchanged). `format=webp` asks for
 * the generated WebP version of a PNG tileset (404 until it is available).
 */
export const getTileJson = (id, baseUrl, { format } = {}) =>
  withCurrentTileFile(id, async (tile) => {
    // TileJSON is a public map endpoint: INACTIVE tilesets are not exposed.
    if (tile.status !== Tile.STATUS.ACTIVE) {
      throw ApiError.notFound("Tile not found");
    }

    let servedFormat = tile.format;
    let tileUrl = tile.tileUrl;

    if (format === "webp" && tile.format !== "webp") {
      if (tile.format !== "png") {
        throw ApiError.badRequest(`WebP is only available for PNG tilesets (this tileset is ${tile.format.toUpperCase()}).`);
      }

      if (!isWebpAvailable(tile)) {
        throw webpUnavailable();
      }

      servedFormat = "webp";
      tileUrl = tile.tileUrl.replace(/\.png$/, ".webp");
    }

    // Zoom range, bounds and center come from the stored record (validated and, since
    // Phase 2, corrected from the tile data; for older uploads they were copied from this
    // same file metadata). The file is still read for attribution and for vector_layers
    // of tilesets uploaded before vectorLayers was stored.
    const meta = normalizeMetadata(await getCachedMetadata(tile.filePath));
    const minzoom = Number.isInteger(tile.minZoom) ? tile.minZoom : meta.minZoom;
    const maxzoom = Number.isInteger(tile.maxZoom) ? tile.maxZoom : meta.maxZoom;
    const bounds = tile.bounds?.length === 4 ? tile.bounds : meta.bounds;
    const center = tile.center?.length >= 2 ? tile.center : meta.center;

    return {
      tilejson: "3.0.0",
      name: tile.tileName,
      attribution: meta.attribution,
      scheme: "xyz",
      format: servedFormat,
      tiles: [`${baseUrl}${tileUrl}`],
      minzoom,
      maxzoom,
      ...(bounds.length === 4 && { bounds: [...bounds] }),
      ...(center.length >= 2 && { center: [...center] }),
      ...(tile.format === "pbf" && { vector_layers: meta.vectorLayers.length ? meta.vectorLayers : tile.vectorLayers || [] }),
    };
  });

const withMbtilesExtension = (name) => (name.toLowerCase().endsWith(".mbtiles") ? name : `${name}.mbtiles`);

/** Resolves the stored file of a tileset for the admin-only original download. */
export const getTileFileForDownload = async (id) => {
  const tile = await tileRepository.findById(id, {
    withFilePath: true,
  });

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  // Always inside uploads/mbtiles: only the stored file name is used, never a client value.
  const filePath = storedFilePath(tile.filePath || tile.fileName);

  if (!filePath || !fs.existsSync(filePath)) {
    throw ApiError.notFound("Original file not found");
  }

  const downloadName = sanitizeFileName(tile.originalFileName || tile.fileName || `${tile._id}.mbtiles`);

  return {
    filePath,
    downloadName: withMbtilesExtension(downloadName),
  };
};

/**
 * Resolves the generated WebP MBTiles file for the admin-only download. Only a
 * completed WebP version made from the current source file is downloadable.
 */
export const getWebpFileForDownload = async (id) => {
  const tile = await tileRepository.findById(id);

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  if (!isWebpAvailable(tile)) {
    throw ApiError.notFound("A WebP version of this tileset is not available.");
  }

  const filePath = storedFilePath(tile.webp.fileName);

  if (!filePath || !fs.existsSync(filePath)) {
    throw ApiError.notFound("The WebP file was not found on the server.");
  }

  // e.g. "Rajpath.mbtiles" -> "Rajpath.webp-lossless.mbtiles"
  const base = sanitizeFileName(tile.originalFileName || tile.fileName || String(tile._id)).replace(/\.mbtiles$/i, "");

  return {
    filePath,
    downloadName: `${base}.webp-${tile.webp.quality || "lossless"}.mbtiles`,
  };
};