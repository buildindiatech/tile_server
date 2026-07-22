const MBTiles = require('@mapbox/mbtiles');

/**
 * Opens an MBTiles (SQLite) file in read-only mode.
 * Rejects if the file isn't a valid SQLite/MBTiles database.
 */
const openMBTiles = (filePath) => {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line new-cap
    new MBTiles(`${filePath}?mode=ro`, (err, mbtiles) => {
      if (err) return reject(err);
      resolve(mbtiles);
    });
  });
};

/**
 * Reads the `metadata` table from an MBTiles file.
 * node-mbtiles already parses bounds/center/minzoom/maxzoom into
 * the correct types, so we don't have to touch SQL directly.
 */
const getMBTilesMetadata = async (filePath) => {
  const mbtiles = await openMBTiles(filePath);
  return new Promise((resolve, reject) => {
    mbtiles.getInfo((err, info) => {
      if (err) return reject(err);
      resolve(info || {});
    });
  });
};

/**
 * Confirms the uploaded file is actually a readable MBTiles database
 * (as opposed to a random file that was merely renamed to .mbtiles).
 */
const validateMBTilesFile = async (filePath) => {
  try {
    const info = await getMBTilesMetadata(filePath);
    return Boolean(info);
  } catch (err) {
    return false;
  }
};

/**
 * Reads a single tile (z/x/y). node-mbtiles handles the TMS <-> XYZ
 * row flip internally, and returns the correct Content-Type / Content-Encoding
 * headers for the tile's format (pbf/png/jpg), including gzip when applicable.
 */
const readTile = (filePath, z, x, y) => {
  return openMBTiles(filePath).then(
    (mbtiles) =>
      new Promise((resolve, reject) => {
        mbtiles.getTile(z, x, y, (err, data, headers) => {
          if (err) return reject(err);
          resolve({ data, headers });
        });
      })
  );
};

/**
 * Normalizes raw MBTiles metadata into the shape stored in MongoDB,
 * so we never have to reopen the file just to answer basic queries.
 */
const normalizeMetadata = (info = {}) => ({
  minZoom: typeof info.minzoom === 'number' ? info.minzoom : 0,
  maxZoom: typeof info.maxzoom === 'number' ? info.maxzoom : 22,
  bounds: Array.isArray(info.bounds) ? info.bounds : [],
  center: Array.isArray(info.center) ? info.center : [],
  format: info.format || 'pbf',
});

module.exports = {
  openMBTiles,
  getMBTilesMetadata,
  validateMBTilesFile,
  readTile,
  normalizeMetadata,
};
