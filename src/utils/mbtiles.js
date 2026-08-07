import MBTiles from "@mapbox/mbtiles";

export const openMBTiles = (filePath) => {
  return new Promise((resolve, reject) => {
    new MBTiles(`${filePath}?mode=ro`, (err, mbtiles) => {
      if (err) {
        return reject(err);
      }

      resolve(mbtiles);
    });
  });
};

export const getMBTilesMetadata = async (filePath) => {
  const mbtiles = await openMBTiles(filePath);

  return new Promise((resolve, reject) => {
    mbtiles.getInfo((err, info) => {
      if (err) {
        return reject(err);
      }

      resolve(info || {});
    });
  });
};

export const validateMBTilesFile = async (filePath) => {
  try {
    const info = await getMBTilesMetadata(filePath);
    return Boolean(info);
  } catch {
    return false;
  }
};

export const readTile = (filePath, z, x, y) => {
  return openMBTiles(filePath).then(
    (mbtiles) =>
      new Promise((resolve, reject) => {
        mbtiles.getTile(z, x, y, (err, data, headers) => {
          if (err) {
            return reject(err);
          }

          resolve({ data, headers });
        });
      }),
  );
};

export const normalizeMetadata = (info = {}) => ({
  minZoom: typeof info.minzoom === "number" ? info.minzoom : 0,
  maxZoom: typeof info.maxzoom === "number" ? info.maxzoom : 22,
  bounds: Array.isArray(info.bounds) ? info.bounds : [],
  center: Array.isArray(info.center) ? info.center : [],
  format: info.format || "pbf",
});
