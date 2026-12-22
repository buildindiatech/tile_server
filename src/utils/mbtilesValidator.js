import fsp from "node:fs/promises";
import sqlite3 from "sqlite3";

import { normalizeVectorLayers } from "./mbtiles.js";

/**
 * Validates an MBTiles file (read-only; the file is never modified).
 *
 * Rejected (MBTilesValidationError, with a plain-language message):
 *   empty / not SQLite / corrupted / no `tiles` table or view / no tile data /
 *   unsupported or unrecognised tile format / raster and vector tiles mixed /
 *   invalid zoom levels or coordinates / larger than the size limit.
 *
 * Accepted with warnings (recoverable metadata problems): missing metadata table,
 * missing or wrong `format`, missing or inconsistent zoom range, missing or invalid
 * bounds/center (derived from the tiles), invalid `json`, missing vector_layers,
 * mixed raster formats, some empty tile rows, zoom levels above the servable maximum.
 */

export const SUPPORTED_FORMATS = Object.freeze(["png", "jpg", "jpeg", "webp", "pbf"]);

/** Highest zoom the tile route accepts (see tile.validation.js). */
export const MAX_SERVABLE_ZOOM = 24;

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
const MAX_SPEC_ZOOM = 30;
const SAMPLES_PER_ZOOM = 3;
const MERCATOR_MAX_LAT = 85.0511287798066;

export class MBTilesValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MBTilesValidationError";
  }
}

const reject = (message) => {
  throw new MBTilesValidationError(message);
};

/** Same family = same tile bytes; jpg and jpeg are two spellings of one format. */
export const formatFamily = (format) => (format === "jpg" || format === "jpeg" ? "jpeg" : format);

const kindOf = (format) => (format === "pbf" ? "vector" : "raster");

/**
 * Detects a tile's real format from its bytes, matching what the server can
 * serve with correct headers (see @mapbox/tiletype).
 * Returns "png" | "jpg" | "webp" | "pbf" | "gif" | null.
 */
export const detectTileFormat = (data) => {
  if (!Buffer.isBuffer(data) || data.length < 2) return null;

  const b = data;

  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (b.length >= 6 && b.toString("latin1", 0, 3) === "GIF") return "gif";
  if (b[0] === 0x1f && b[1] === 0x8b) return "pbf"; // gzip-compressed vector tile
  if (b[0] === 0x78 && b[1] === 0x9c) return "pbf"; // zlib/deflate-compressed vector tile
  if (b[0] === 0x1a) return "pbf"; // uncompressed Mapbox Vector Tile (layers field)

  return null;
};

/** Normalizes a metadata `format` value. Returns null if not recognised. */
export const normalizeFormatName = (value) => {
  if (typeof value !== "string") return null;

  const name = value.trim().toLowerCase().replace(/^\./, "").replace(/^image\//, "");

  if (["png", "jpg", "jpeg", "webp"].includes(name)) return name;
  if (["pbf", "mvt", "application/x-protobuf", "application/vnd.mapbox-vector-tile", "x-protobuf"].includes(name)) return "pbf";

  return null;
};

// ---------------------------------------------------------------- SQLite helpers

const openReadOnly = (filePath) =>
  new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(db)));
  });

const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

const close = (db) => new Promise((resolve) => db.close(() => resolve()));

const isCorruption = (err) => /SQLITE_(CORRUPT|NOTADB)|malformed|not a database/i.test(`${err?.code} ${err?.message}`);

// ---------------------------------------------------------------- geometry helpers

const tileToLon = (x, z) => (x / 2 ** z) * 360 - 180;

const tileToLat = (y, z) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(Math.sinh(n));
};

const round6 = (value) => Math.round(value * 1e6) / 1e6;

/** Bounds covering the tiles stored at one zoom level (rows are TMS). */
const boundsFromTileRange = ({ z, minx, maxx, miny, maxy }) => {
  const topXyz = 2 ** z - 1 - maxy;
  const bottomXyz = 2 ** z - 1 - miny;

  return [round6(tileToLon(minx, z)), round6(tileToLat(bottomXyz + 1, z)), round6(tileToLon(maxx + 1, z)), round6(tileToLat(topXyz, z))];
};

const parseNumberList = (value, expected) => {
  if (typeof value !== "string") return null;

  const parts = value.split(",").map((part) => Number(part.trim()));

  return parts.length >= expected && parts.slice(0, expected).every(Number.isFinite) ? parts : null;
};

const validBounds = (bounds) => {
  if (!bounds || bounds.length !== 4) return false;

  const [west, south, east, north] = bounds;

  return west >= -180 && east <= 180 && west < east && south >= -90 && north <= 90 && south < north;
};

const hasValue = (value) => value !== undefined && value !== null && String(value).trim() !== "";

const parseZoom = (value) => {
  if (value === undefined || value === null || String(value).trim() === "") return null;

  const zoom = Number(value);

  return Number.isInteger(zoom) ? zoom : NaN;
};

// ---------------------------------------------------------------- main

/**
 * @param {string} filePath
 * @param {{ maxBytes?: number }} options
 * @returns {Promise<{ metadata: object, warnings: string[], stats: object }>}
 */
export const validateMBTiles = async (filePath, { maxBytes } = {}) => {
  const warnings = [];

  // 1. File size and SQLite signature
  const { size } = await fsp.stat(filePath);

  if (size === 0) reject("The uploaded file is empty.");
  if (maxBytes && size > maxBytes) reject(`The file is larger than the ${Math.round(maxBytes / 1048576)} MB upload limit.`);

  const handle = await fsp.open(filePath, "r");
  const header = Buffer.alloc(100);

  try {
    await handle.read(header, 0, 100, 0);
  } finally {
    await handle.close();
  }

  if (size < 100 || !header.subarray(0, 16).equals(SQLITE_HEADER)) {
    reject("The file is not an SQLite database, so it is not a valid MBTiles file.");
  }

  // 2. Open read-only
  let db;

  try {
    db = await openReadOnly(filePath);
  } catch {
    reject("The file could not be opened as an SQLite database. It may be damaged or incomplete.");
  }

  try {
    // 3. Integrity
    let integrity;

    try {
      integrity = await all(db, "PRAGMA quick_check");
    } catch (err) {
      reject(isCorruption(err) ? "The database is corrupted (integrity check failed)." : "The database integrity could not be checked.");
    }

    if (!integrity.length || Object.values(integrity[0])[0] !== "ok") {
      reject("The database is corrupted (integrity check failed). Please re-export the MBTiles file.");
    }

    // 4. Schema: a `tiles` table or view (plain or deduplicated MBTiles)
    let objects;

    try {
      objects = await all(db, "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')");
    } catch {
      reject("The database schema could not be read. The file may be damaged.");
    }

    const byName = new Map(objects.map((object) => [object.name.toLowerCase(), object.type]));
    const tilesType = byName.get("tiles");

    if (!tilesType) {
      reject("This SQLite file is not an MBTiles tileset: it has no 'tiles' table or view.");
    }

    let columns;

    try {
      columns = new Set((await all(db, "PRAGMA table_info(tiles)")).map((column) => column.name.toLowerCase()));
    } catch {
      reject("The 'tiles' view could not be read; it may reference missing tables.");
    }

    const requiredColumns = ["zoom_level", "tile_column", "tile_row", "tile_data"];
    const missingColumns = requiredColumns.filter((column) => !columns.has(column));

    if (missingColumns.length) {
      reject(`The 'tiles' ${tilesType} is missing required column(s): ${missingColumns.join(", ")}.`);
    }

    const schema = tilesType === "view" ? (byName.has("map") && byName.has("images") ? "deduplicated (map + images)" : "view") : "table";

    // 5. Tile statistics per zoom level (also proves a view is queryable)
    let zoomRows;

    try {
      zoomRows = await all(
        db,
        `SELECT zoom_level AS z, COUNT(*) AS n,
                MIN(tile_column) AS minx, MAX(tile_column) AS maxx,
                MIN(tile_row) AS miny, MAX(tile_row) AS maxy,
                SUM(CASE WHEN tile_data IS NULL OR length(tile_data) = 0 THEN 1 ELSE 0 END) AS empty
           FROM tiles GROUP BY zoom_level ORDER BY zoom_level`,
      );
    } catch (err) {
      reject(isCorruption(err) ? "The database is corrupted (tile data could not be read)." : "The 'tiles' data could not be read; the tiles view may reference missing tables.");
    }

    if (!zoomRows.length) {
      reject("The tileset contains no tiles.");
    }

    let tileCount = 0;
    let emptyCount = 0;

    for (const row of zoomRows) {
      if (!Number.isInteger(row.z) || row.z < 0 || row.z > MAX_SPEC_ZOOM) {
        reject(`The tileset contains an invalid zoom level (${row.z}). Zoom levels must be whole numbers from 0 to ${MAX_SPEC_ZOOM}.`);
      }

      const limit = 2 ** row.z - 1;
      const coordinates = [row.minx, row.maxx, row.miny, row.maxy];

      if (!coordinates.every(Number.isInteger) || row.minx < 0 || row.miny < 0 || row.maxx > limit || row.maxy > limit) {
        reject(`The tileset contains tile coordinates outside the valid range for zoom ${row.z} (0 to ${limit}).`);
      }

      tileCount += row.n;
      emptyCount += row.empty;
    }

    if (emptyCount === tileCount) {
      reject("The tileset contains no tile data (every tile is empty).");
    }

    if (emptyCount > 0) {
      warnings.push(`${emptyCount} tile row(s) have no image/vector data; those tiles will be served as empty (204).`);
    }

    const dataZooms = zoomRows.filter((row) => row.empty < row.n);
    const actualMinZoom = dataZooms[0].z;
    const actualMaxZoom = dataZooms[dataZooms.length - 1].z;

    if (actualMinZoom > MAX_SERVABLE_ZOOM) {
      reject(`All tiles are above zoom ${MAX_SERVABLE_ZOOM}, which this server cannot serve.`);
    }

    if (actualMaxZoom > MAX_SERVABLE_ZOOM) {
      warnings.push(`Zoom levels ${MAX_SERVABLE_ZOOM + 1}-${actualMaxZoom} will not be served (maximum is ${MAX_SERVABLE_ZOOM}).`);
    }

    // 6. Real tile format from sampled tiles (a few per zoom level)
    const detected = new Map(); // format -> count

    for (const { z } of dataZooms) {
      const samples = await all(db, "SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_data IS NOT NULL AND length(tile_data) > 0 LIMIT ?", [z, SAMPLES_PER_ZOOM]);

      for (const { tile_data: data } of samples) {
        const format = detectTileFormat(data);

        if (format === "gif") {
          reject("GIF tiles are not supported. Supported tile formats: PNG, JPG, WebP and PBF (vector).");
        }

        if (!format) {
          reject(`Tiles at zoom ${z} are in an unrecognised or unsupported format. Supported tile formats: PNG, JPG, WebP and PBF (vector).`);
        }

        detected.set(format, (detected.get(format) || 0) + 1);
      }
    }

    const detectedFormats = [...detected.keys()];
    const kinds = new Set(detectedFormats.map(kindOf));

    if (kinds.size > 1) {
      reject("The tileset mixes image (raster) and vector tiles, which is not supported.");
    }

    const dominantFormat = [...detected.entries()].sort((a, b) => b[1] - a[1])[0][0];

    if (detectedFormats.length > 1) {
      warnings.push(`Tiles use mixed image formats (${detectedFormats.join(", ")}); each tile is served with its own content type.`);
    }

    // 7. Metadata (optional pieces are recovered from the tiles)
    const metadata = {};
    let hasMetadataTable = byName.has("metadata");

    if (hasMetadataTable) {
      try {
        for (const row of await all(db, "SELECT name, value FROM metadata")) {
          if (typeof row.name === "string" && !(row.name in metadata)) {
            metadata[row.name] = row.value;
          }
        }
      } catch {
        hasMetadataTable = false;
      }
    }

    if (!hasMetadataTable) {
      warnings.push("The file has no readable metadata table; format, zoom range, bounds and center were derived from the tile data.");
    }

    // Format
    let format;
    const declared = metadata.format;
    const declaredFormat = normalizeFormatName(declared);

    if (declared === undefined || declared === null || String(declared).trim() === "") {
      format = dominantFormat;
      if (hasMetadataTable) warnings.push(`Metadata has no 'format'; detected ${format.toUpperCase()} from the tile data.`);
    } else if (!declaredFormat) {
      format = dominantFormat;
      warnings.push(`Metadata format '${declared}' is not recognised; using ${format.toUpperCase()} detected from the tile data.`);
    } else if (!detectedFormats.some((value) => formatFamily(value) === formatFamily(declaredFormat))) {
      format = dominantFormat;
      warnings.push(`Metadata says '${declared}' but the tiles are ${dominantFormat.toUpperCase()}; using ${dominantFormat.toUpperCase()}.`);
    } else {
      // Keep the declared spelling (e.g. "jpeg"), as earlier versions did.
      format = declaredFormat;
    }

    // Zoom range
    const declaredMin = parseZoom(metadata.minzoom);
    const declaredMax = parseZoom(metadata.maxzoom);
    const servableMax = Math.min(actualMaxZoom, MAX_SERVABLE_ZOOM);

    if (hasMetadataTable && (declaredMin === null || declaredMax === null || Number.isNaN(declaredMin) || Number.isNaN(declaredMax))) {
      warnings.push(`Metadata zoom range is missing or invalid; using zoom ${actualMinZoom}-${servableMax} from the tile data.`);
    } else if (hasMetadataTable && (declaredMin !== actualMinZoom || declaredMax !== actualMaxZoom)) {
      warnings.push(`Metadata zoom range ${declaredMin}-${declaredMax} does not match the tiles (${actualMinZoom}-${actualMaxZoom}); using ${actualMinZoom}-${servableMax}.`);
    }

    const minZoom = actualMinZoom;
    const maxZoom = servableMax;

    // Bounds
    let bounds = parseNumberList(metadata.bounds, 4)?.slice(0, 4) || null;

    if (!validBounds(bounds)) {
      if (hasMetadataTable) {
        warnings.push(hasValue(metadata.bounds) ? "Metadata bounds are invalid; bounds were derived from the tile data." : "Metadata has no bounds; bounds were derived from the tile data.");
      }

      const top = dataZooms[dataZooms.length - 1];
      bounds = boundsFromTileRange(top);
      bounds[1] = round6(Math.max(bounds[1], -MERCATOR_MAX_LAT));
      bounds[3] = round6(Math.min(bounds[3], MERCATOR_MAX_LAT));
    }

    // Center [lng, lat, zoom]
    const range = maxZoom - minZoom;
    const defaultCenterZoom = range <= 1 ? maxZoom : Math.floor(range * 0.5) + minZoom;
    let center = parseNumberList(metadata.center, 2);

    if (center && center[0] >= -180 && center[0] <= 180 && center[1] >= -90 && center[1] <= 90) {
      let zoom = center.length >= 3 && Number.isFinite(center[2]) ? Math.round(center[2]) : null;

      if (zoom === null) {
        zoom = defaultCenterZoom;
      } else if (zoom < minZoom || zoom > maxZoom) {
        warnings.push(`Metadata center zoom ${zoom} is outside the zoom range; using ${Math.min(Math.max(zoom, minZoom), maxZoom)}.`);
        zoom = Math.min(Math.max(zoom, minZoom), maxZoom);
      }

      center = [center[0], center[1], zoom];
    } else {
      if (hasMetadataTable) {
        warnings.push(hasValue(metadata.center) ? "Metadata center is invalid; the center of the bounds is used." : "Metadata has no center; the center of the bounds is used.");
      }

      center = [round6((bounds[0] + bounds[2]) / 2), round6((bounds[1] + bounds[3]) / 2), defaultCenterZoom];
    }

    // Vector layers (from the `json` metadata row)
    let vectorLayers = [];

    if (typeof metadata.json === "string" && metadata.json.trim()) {
      try {
        vectorLayers = normalizeVectorLayers(JSON.parse(metadata.json).vector_layers);
      } catch {
        warnings.push("Metadata 'json' is not valid JSON and was ignored.");
      }
    }

    if (format === "pbf" && vectorLayers.length === 0) {
      warnings.push("Vector tileset has no vector_layers metadata; map clients must know the layer names (the dashboard detects them automatically).");
    }

    if (typeof metadata.scheme === "string" && metadata.scheme.trim().toLowerCase() === "xyz") {
      warnings.push("Metadata declares scheme 'xyz'. MBTiles rows are read as TMS (standard), as before; check the map if tiles appear upside down.");
    }

    return {
      metadata: {
        name: typeof metadata.name === "string" ? metadata.name : "",
        attribution: typeof metadata.attribution === "string" ? metadata.attribution : "",
        format,
        minZoom,
        maxZoom,
        bounds,
        center,
        vectorLayers,
      },
      warnings,
      stats: {
        schema,
        tileCount,
        emptyTiles: emptyCount,
        zoomLevels: dataZooms.map((row) => row.z),
        detectedFormats,
        sizeBytes: size,
      },
    };
  } finally {
    await close(db);
  }
};
