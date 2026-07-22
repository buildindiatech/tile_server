const ApiError = require("../../utils/ApiError");
const { getPagination, buildMeta } = require("../../utils/pagination");
const { deleteFileIfExists, getFileSizeInBytes } = require("../../utils/file.utils");
const { getMBTilesMetadata, validateMBTilesFile, normalizeMetadata, readTile } = require("../../utils/tile.utils");
const tileRepository = require("./tile.repository");
const Tile = require("./tile.model");

const buildTileUrl = (tileId) => `/api/v1/tiles/${tileId}/{z}/{x}/{y}`;

/**
 * Reads + validates an uploaded MBTiles file, extracting metadata.
 * Deletes the file from disk and throws if it's not a valid MBTiles database.
 */
const readAndValidateMBTiles = async (file) => {
  const isValid = await validateMBTilesFile(file.path);
  if (!isValid) {
    deleteFileIfExists(file.path);
    throw ApiError.badRequest("Uploaded file is not a valid MBTiles database");
  }

  try {
    const info = await getMBTilesMetadata(file.path);
    return normalizeMetadata(info);
  } catch (err) {
    deleteFileIfExists(file.path);
    throw ApiError.badRequest("Unable to read MBTiles metadata");
  }
};

const uploadTile = async ({ projectName, tileName }, file, userId) => {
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
    tileUrl: "pending", // filled in below once we have the generated _id
    minZoom: meta.minZoom,
    maxZoom: meta.maxZoom,
    bounds: meta.bounds,
    center: meta.center,
    format: meta.format,
    fileSize: getFileSizeInBytes(file.path),
    uploadedBy: userId,
  });

  tile.tileUrl = buildTileUrl(tile._id);
  await tile.save();

  return tile;
};

const getAllTiles = async (query) => {
  const { page, limit, skip } = getPagination(query);
  const filter = {};

  if (query.status) filter.status = query.status;
  if (query.search) {
    filter.$or = [{ projectName: { $regex: query.search, $options: "i" } }, { tileName: { $regex: query.search, $options: "i" } }];
  }

  const [tiles, total] = await Promise.all([tileRepository.findAll({ filter, skip, limit }), tileRepository.countAll(filter)]);

  return { tiles, meta: buildMeta(total, page, limit) };
};

const getTileById = async (id) => {
  const tile = await tileRepository.findById(id);
  if (!tile) throw ApiError.notFound("Tile not found");
  return tile;
};

/**
 * Update flow:
 *  - Text-only update: patch metadata fields, existing tile metadata preserved.
 *  - With a replacement file: validate new file first, update the DB record,
 *    and only delete the old file once the DB update has succeeded.
 */
const updateTile = async (id, updates, file) => {
  const tile = await tileRepository.findById(id, { withFilePath: true });
  if (!tile) throw ApiError.notFound("Tile not found");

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
  });

  const updated = await tileRepository.updateById(id, changes);
  deleteFileIfExists(oldFilePath);

  return updated;
};

const deleteTile = async (id) => {
  const tile = await tileRepository.findById(id, { withFilePath: true });
  if (!tile) throw ApiError.notFound("Tile not found");

  await tileRepository.deleteById(id);
  deleteFileIfExists(tile.filePath);

  return tile;
};

/**
 * Reads a single z/x/y tile from the underlying MBTiles file for the
 * tile-serving endpoint. Clients never touch the .mbtiles file directly.
 */
const getTileData = async (id, z, x, y) => {
  const tile = await tileRepository.findById(id, { withFilePath: true });
  if (!tile) throw ApiError.notFound("Tile not found");
  if (tile.status !== Tile.STATUS.ACTIVE) {
    throw ApiError.notFound("Tile is not available");
  }

  try {
    return await readTile(tile.filePath, z, x, y);
  } catch (err) {
    throw ApiError.notFound("Requested tile not found");
  }
};

module.exports = {
  uploadTile,
  getAllTiles,
  getTileById,
  updateTile,
  deleteTile,
  getTileData,
};
