import MBTiles from "@mapbox/mbtiles";

// Read-only connections reused across tile requests, keyed by file path.
const connections = new Map();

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

const closeConnection = (mbtiles) => {
  return new Promise((resolve) => {
    mbtiles.close(() => resolve());
  });
};

const getConnection = (filePath) => {
  if (!connections.has(filePath)) {
    const connection = openMBTiles(filePath);

    connections.set(filePath, connection);

    // Drop failed opens so the next request can retry.
    connection.catch(() => {
      if (connections.get(filePath) === connection) {
        connections.delete(filePath);
      }
    });
  }

  return connections.get(filePath);
};

/**
 * Closes the cached connection for a file. Call before deleting or
 * replacing an MBTiles file.
 */
export const closeMBTiles = async (filePath) => {
  const connection = connections.get(filePath);

  if (!connection) {
    return;
  }

  connections.delete(filePath);

  try {
    await closeConnection(await connection);
  } catch {
    // The open failed, so there is nothing to close.
  }
};

const readInfo = (mbtiles) => {
  return new Promise((resolve, reject) => {
    mbtiles.getInfo((err, info) => {
      if (err) {
        return reject(err);
      }

      resolve(info || {});
    });
  });
};

// Uses a short-lived connection so rejected uploads never leave a handle open.
export const getMBTilesMetadata = async (filePath) => {
  const mbtiles = await openMBTiles(filePath);

  try {
    return await readInfo(mbtiles);
  } finally {
    await closeConnection(mbtiles);
  }
};

export const getCachedMetadata = async (filePath) => {
  return readInfo(await getConnection(filePath));
};

export const validateMBTilesFile = async (filePath) => {
  try {
    const info = await getMBTilesMetadata(filePath);
    return Boolean(info);
  } catch {
    return false;
  }
};

/**
 * Resolves `{ data, headers }`, or `null` when the tile is not in the
 * database (normal for sparse vector tilesets).
 */
export const readTile = async (filePath, z, x, y) => {
  const mbtiles = await getConnection(filePath);

  return new Promise((resolve, reject) => {
    mbtiles.getTile(z, x, y, (err, data, headers) => {
      if (err) {
        if (err.message === "Tile does not exist") {
          return resolve(null);
        }

        return reject(err);
      }

      resolve({ data, headers });
    });
  });
};

const normalizeVectorLayers = (layers) => {
  if (!Array.isArray(layers)) {
    return [];
  }

  return layers
    .filter((layer) => layer && typeof layer.id === "string")
    .map(({ id, description, minzoom, maxzoom, fields }) => ({
      id,
      description: description || "",
      ...(typeof minzoom === "number" && { minzoom }),
      ...(typeof maxzoom === "number" && { maxzoom }),
      fields: fields && typeof fields === "object" ? fields : {},
    }));
};

export const normalizeMetadata = (info = {}) => ({
  name: info.name || "",
  attribution: info.attribution || "",
  minZoom: typeof info.minzoom === "number" ? info.minzoom : 0,
  maxZoom: typeof info.maxzoom === "number" ? info.maxzoom : 22,
  bounds: Array.isArray(info.bounds) ? info.bounds : [],
  center: Array.isArray(info.center) ? info.center : [],
  format: info.format || "pbf",
  vectorLayers: normalizeVectorLayers(info.vector_layers),
});
