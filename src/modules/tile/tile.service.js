import ApiError from "../../utils/ApiError.js";

import { getPagination, buildMeta } from "../../utils/pagination.js";

import { deleteFileIfExists, getFileSizeInBytes } from "../../utils/file.js";

import { getMBTilesMetadata, validateMBTilesFile, normalizeMetadata, readTile } from "../../utils/mbtiles.js";

import * as tileRepository from "./tile.repository.js";
import Tile from "./tile.model.js";

const buildTileUrl = (tileId, format) => `/api/v1/tiles/${tileId}/{z}/{x}/{y}.${format}`;

const readAndValidateMBTiles = async (file) => {
  const isValid = await validateMBTilesFile(file.path);

  if (!isValid) {
    deleteFileIfExists(file.path);
    throw ApiError.badRequest("Uploaded file is not a valid MBTiles database");
  }

  try {
    const info = await getMBTilesMetadata(file.path);
    return normalizeMetadata(info);
  } catch {
    deleteFileIfExists(file.path);
    throw ApiError.badRequest("Unable to read MBTiles metadata");
  }
};

export const uploadTile = async ({ projectName, tileName }, file, userId) => {
  if (!file) {
    throw ApiError.badRequest("An .mbtiles file is required");
  }

  const meta = await readAndValidateMBTiles(file);

  const tile = await tileRepository.create({
    projectName,
    tileName,
    originalFileName: file.originalname,
    fileName: file.filename,
    filePath: file.path,
    tileUrl: "pending",
    minZoom: meta.minZoom,
    maxZoom: meta.maxZoom,
    bounds: meta.bounds,
    center: meta.center,
    format: meta.format,
    fileSize: getFileSizeInBytes(file.path),
    uploadedBy: userId,
  });

  tile.tileUrl = buildTileUrl(tile._id, tile.format);

  await tile.save();

  return tile;
};

export const getAllTiles = async (query) => {
  const { page, limit, skip } = getPagination(query);

  const filter = {};

  if (query.status) {
    filter.status = query.status;
  }

  if (query.search) {
    filter.$or = [
      {
        projectName: {
          $regex: query.search,
          $options: "i",
        },
      },
      {
        tileName: {
          $regex: query.search,
          $options: "i",
        },
      },
    ];
  }

  const [tiles, total] = await Promise.all([
    tileRepository.findAll({
      filter,
      skip,
      limit,
    }),
    tileRepository.countAll(filter),
  ]);

  return {
    tiles,
    meta: buildMeta(total, page, limit),
  };
};

export const getTileById = async (id) => {
  const tile = await tileRepository.findById(id);

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  return tile;
};

export const updateTile = async (id, updates, file) => {
  const tile = await tileRepository.findById(id, {
    withFilePath: true,
  });

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  const hasBodyUpdates = updates && Object.keys(updates).length > 0;

  if (!hasBodyUpdates && !file) {
    throw ApiError.badRequest("No update data provided");
  }

  const changes = { ...updates };

  if (!file) {
    return tileRepository.updateById(id, changes);
  }

  const meta = await readAndValidateMBTiles(file);

  const oldFilePath = tile.filePath;

  Object.assign(changes, {
    originalFileName: file.originalname,
    fileName: file.filename,
    filePath: file.path,
    minZoom: meta.minZoom,
    maxZoom: meta.maxZoom,
    bounds: meta.bounds,
    center: meta.center,
    format: meta.format,
    fileSize: getFileSizeInBytes(file.path),
    tileUrl: buildTileUrl(id, meta.format),
  });

  const updated = await tileRepository.updateById(id, changes);

  deleteFileIfExists(oldFilePath);

  return updated;
};

export const deleteTile = async (id) => {
  const tile = await tileRepository.findById(id, {
    withFilePath: true,
  });

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  await tileRepository.deleteById(id);

  deleteFileIfExists(tile.filePath);

  return tile;
};

export const getTileData = async (id, z, x, y, format) => {
  const tile = await tileRepository.findById(id, {
    withFilePath: true,
  });

  if (!tile) {
    throw ApiError.notFound("Tile not found");
  }

  if (tile.status !== Tile.STATUS.ACTIVE) {
    throw ApiError.notFound("Tile is not available");
  }

  if (tile.format !== format) {
    throw ApiError.badRequest(`Invalid extension: this tile is served as .${tile.format}`);
  }

  try {
    return await readTile(tile.filePath, z, x, y);
  } catch {
    throw ApiError.notFound("Requested tile not found");
  }
};
