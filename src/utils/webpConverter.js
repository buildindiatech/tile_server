import crypto from "node:crypto";
import fsp from "node:fs/promises";

import sharp from "sharp";
import sqlite3 from "sqlite3";

/**
 * Converts the raster tiles of an MBTiles file to WebP in a NEW file.
 * The source file is opened read-only and never modified.
 *
 * - Deduplicated sources (tiles view over map + images): each unique image is
 *   converted once and the map table is copied unchanged.
 * - Plain sources (tiles table, or any other view): every row is converted;
 *   identical tile bytes are converted only once (small in-memory cache).
 * - Coordinates, zoom levels, empty rows and all metadata are preserved;
 *   metadata `format` becomes "webp".
 * - Work happens in batches (bounded memory); libvips uses one thread
 *   (bounded CPU); an optional pause between batches lowers the load further.
 */

// One libvips thread and no operation cache: predictable CPU and memory use.
sharp.concurrency(1);
sharp.cache(false);

export const QUALITY_OPTIONS = Object.freeze({
  lossless: { lossless: true },
  q90: { quality: 90, alphaQuality: 100 },
  q80: { quality: 80, alphaQuality: 100 },
});

export class ConversionCancelledError extends Error {
  constructor(message = "Conversion cancelled") {
    super(message);
    this.name = "ConversionCancelledError";
  }
}

export class ConversionError extends Error {
  /** @param {string} safeMessage shown to users; details stay in the log */
  constructor(safeMessage, cause) {
    super(safeMessage);
    this.name = "ConversionError";
    this.safeMessage = safeMessage;
    this.cause = cause;
  }
}

// ---------------------------------------------------------------- sqlite helpers

const open = (filePath, mode) =>
  new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath, mode, (err) => (err ? reject(err) : resolve(db)));
  });
const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
const exec = (db, sql) => new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
const close = (db) => new Promise((resolve) => (db ? db.close(() => resolve()) : resolve()));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Detects the source layout. */
const detectSchema = async (db) => {
  const objects = await all(db, "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view')");
  const byName = new Map(objects.map((object) => [object.name.toLowerCase(), object]));
  const tiles = byName.get("tiles");

  if (!tiles) throw new ConversionError("The source file has no tiles table or view.");

  if (tiles.type === "view" && byName.get("map")?.type === "table" && byName.get("images")?.type === "table") {
    const mapColumns = new Set((await all(db, "PRAGMA table_info(map)")).map((c) => c.name));
    const imageColumns = new Set((await all(db, "PRAGMA table_info(images)")).map((c) => c.name));

    if (["zoom_level", "tile_column", "tile_row", "tile_id"].every((c) => mapColumns.has(c)) && ["tile_id", "tile_data"].every((c) => imageColumns.has(c))) {
      return { kind: "dedup", hasMetadata: byName.has("metadata") };
    }
  }

  return { kind: tiles.type === "table" ? "table" : "view", hasMetadata: byName.has("metadata") };
};

const OUTPUT_SCHEMA = {
  dedup: `
    CREATE TABLE metadata (name TEXT, value TEXT);
    CREATE TABLE map (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_id TEXT);
    CREATE TABLE images (tile_id TEXT, tile_data BLOB);
    CREATE VIEW tiles AS SELECT map.zoom_level AS zoom_level, map.tile_column AS tile_column, map.tile_row AS tile_row, images.tile_data AS tile_data
      FROM map JOIN images ON map.tile_id = images.tile_id;`,
  plain: `
    CREATE TABLE metadata (name TEXT, value TEXT);
    CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);`,
};

const OUTPUT_INDEXES = {
  dedup: `
    CREATE UNIQUE INDEX metadata_name ON metadata (name);
    CREATE UNIQUE INDEX map_index ON map (zoom_level, tile_column, tile_row);
    CREATE UNIQUE INDEX images_id ON images (tile_id);`,
  plain: `
    CREATE UNIQUE INDEX metadata_name ON metadata (name);
    CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);`,
};

const ZOOM_SUMMARY = "SELECT zoom_level AS z, COUNT(*) AS n, MIN(tile_column) AS minx, MAX(tile_column) AS maxx, MIN(tile_row) AS miny, MAX(tile_row) AS maxy FROM tiles GROUP BY zoom_level ORDER BY zoom_level";

/**
 * @param {object} options
 * @param {string} options.sourcePath    existing MBTiles (read-only)
 * @param {string} options.outputPath    new file to create (must not exist)
 * @param {"lossless"|"q90"|"q80"} [options.quality]
 * @param {number} [options.effort]      libwebp effort 0-6
 * @param {number} [options.batchSize]
 * @param {number} [options.batchDelayMs]
 * @param {(progress: {processed:number,total:number,originalBytes:number,convertedBytes:number}) => Promise<boolean|void>} [options.onProgress]
 *        called after every batch; returning false cancels the conversion
 */
export const convertMBTilesToWebp = async ({ sourcePath, outputPath, quality = "lossless", effort = 4, batchSize = 200, batchDelayMs = 0, onProgress = async () => true }) => {
  const webpOptions = { ...QUALITY_OPTIONS[quality], effort };

  if (!QUALITY_OPTIONS[quality]) throw new ConversionError(`Unknown WebP quality "${quality}".`);

  const started = Date.now();
  const cpuStart = process.cpuUsage();
  let peakRss = process.memoryUsage().rss;
  const sampleMemory = () => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  };

  let source;
  let output;

  try {
    source = await open(sourcePath, sqlite3.OPEN_READONLY);
    output = await open(outputPath, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE);

    const schema = await detectSchema(source);
    const layout = schema.kind === "dedup" ? "dedup" : "plain";

    // Fast build settings for a private staging file; switched back to defaults at the end.
    await exec(output, "PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
    await exec(output, OUTPUT_SCHEMA[layout]);

    // Metadata: copied as is; format becomes webp; provenance added.
    if (schema.hasMetadata) {
      for (const { name, value } of await all(source, "SELECT name, value FROM metadata")) {
        if (typeof name === "string" && !["format", "webp_quality", "webp_source"].includes(name)) {
          await run(output, "INSERT INTO metadata (name, value) VALUES (?, ?)", [name, value]);
        }
      }
    }
    await run(output, "INSERT INTO metadata (name, value) VALUES ('format', 'webp')");
    await run(output, "INSERT INTO metadata (name, value) VALUES ('webp_quality', ?)", [quality]);

    const convert = async (data, where) => {
      if (data === null || data === undefined || (Buffer.isBuffer(data) && data.length === 0)) {
        return data; // empty rows stay empty (served as 204)
      }

      if (!Buffer.isBuffer(data)) {
        throw new ConversionError(`A tile at ${where} does not contain image data.`);
      }

      try {
        return await sharp(data).webp(webpOptions).toBuffer();
      } catch (err) {
        throw new ConversionError(`A tile at ${where} could not be read as an image.`, err);
      }
    };

    let total;
    let processed = 0;
    let originalBytes = 0;
    let convertedBytes = 0;

    const afterBatch = async () => {
      sampleMemory();
      const keepGoing = await onProgress({ processed, total, originalBytes, convertedBytes });
      if (keepGoing === false) throw new ConversionCancelledError();
      if (batchDelayMs > 0) await sleep(batchDelayMs);
    };

    if (layout === "dedup") {
      // 1) map rows copied unchanged (coordinates and sharing preserved)
      let lastRowId = 0;
      for (;;) {
        const rows = await all(source, "SELECT rowid AS rid, zoom_level, tile_column, tile_row, tile_id FROM map WHERE rowid > ? ORDER BY rowid LIMIT ?", [lastRowId, batchSize * 10]);
        if (!rows.length) break;
        await exec(output, "BEGIN");
        for (const row of rows) {
          await run(output, "INSERT INTO map (zoom_level, tile_column, tile_row, tile_id) VALUES (?, ?, ?, ?)", [row.zoom_level, row.tile_column, row.tile_row, row.tile_id]);
        }
        await exec(output, "COMMIT");
        lastRowId = rows[rows.length - 1].rid;
      }

      // 2) each unique image converted once
      total = (await all(source, "SELECT COUNT(*) AS n FROM images"))[0].n;
      lastRowId = 0;
      for (;;) {
        const rows = await all(source, "SELECT rowid AS rid, tile_id, tile_data FROM images WHERE rowid > ? ORDER BY rowid LIMIT ?", [lastRowId, batchSize]);
        if (!rows.length) break;
        await exec(output, "BEGIN");
        for (const row of rows) {
          const converted = await convert(row.tile_data, `image ${row.tile_id}`);
          originalBytes += row.tile_data?.length || 0;
          convertedBytes += converted?.length || 0;
          await run(output, "INSERT INTO images (tile_id, tile_data) VALUES (?, ?)", [row.tile_id, converted]);
          processed += 1;
        }
        await exec(output, "COMMIT");
        lastRowId = rows[rows.length - 1].rid;
        await afterBatch();
      }
    } else {
      total = (await all(source, "SELECT COUNT(*) AS n FROM tiles"))[0].n;
      const cache = new Map(); // sha1 of source bytes -> webp bytes (small, bounded)
      const useRowId = schema.kind === "table";
      let lastRowId = 0;
      let offset = 0;

      for (;;) {
        const rows = useRowId
          ? await all(source, "SELECT rowid AS rid, zoom_level, tile_column, tile_row, tile_data FROM tiles WHERE rowid > ? ORDER BY rowid LIMIT ?", [lastRowId, batchSize])
          : await all(source, "SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles ORDER BY zoom_level, tile_column, tile_row LIMIT ? OFFSET ?", [batchSize, offset]);
        if (!rows.length) break;
        await exec(output, "BEGIN");
        for (const row of rows) {
          let converted;
          const key = Buffer.isBuffer(row.tile_data) && row.tile_data.length <= 64 * 1024 ? crypto.createHash("sha1").update(row.tile_data).digest("hex") : null;

          if (key && cache.has(key)) {
            converted = cache.get(key);
          } else {
            converted = await convert(row.tile_data, `${row.zoom_level}/${row.tile_column}/${row.tile_row}`);
            if (key) {
              if (cache.size >= 256) cache.delete(cache.keys().next().value);
              cache.set(key, converted);
            }
          }

          originalBytes += row.tile_data?.length || 0;
          convertedBytes += converted?.length || 0;
          await run(output, "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)", [row.zoom_level, row.tile_column, row.tile_row, converted]);
          processed += 1;
        }
        await exec(output, "COMMIT");
        if (useRowId) lastRowId = rows[rows.length - 1].rid;
        offset += rows.length;
        await afterBatch();
      }
    }

    await exec(output, OUTPUT_INDEXES[layout]);
    await exec(output, "PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;");

    // Self-check: same zoom levels, tile counts and coordinate ranges as the source.
    const [sourceSummary, outputSummary] = await Promise.all([all(source, ZOOM_SUMMARY), all(output, ZOOM_SUMMARY)]);
    if (JSON.stringify(sourceSummary) !== JSON.stringify(outputSummary)) {
      throw new ConversionError("The converted file does not contain the same tiles as the original.");
    }

    // Self-check: sampled tiles keep their pixel dimensions (one per zoom level).
    for (const { z } of sourceSummary) {
      const [src] = await all(source, "SELECT tile_column AS x, tile_row AS y, tile_data AS d FROM tiles WHERE zoom_level = ? AND tile_data IS NOT NULL AND length(tile_data) > 0 LIMIT 1", [z]);
      if (!src) continue;
      const [dst] = await all(output, "SELECT tile_data AS d FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?", [z, src.x, src.y]);
      const [a, b] = await Promise.all([sharp(src.d).metadata(), sharp(dst.d).metadata()]);
      if (b.format !== "webp" || a.width !== b.width || a.height !== b.height) {
        throw new ConversionError("The converted tiles do not match the original tile dimensions.");
      }
    }

    sampleMemory();
    const cpu = process.cpuUsage(cpuStart);

    return {
      schema: schema.kind,
      quality,
      totalTiles: (await all(source, "SELECT COUNT(*) AS n FROM tiles"))[0].n,
      convertedImages: processed,
      originalBytes,
      convertedBytes,
      durationMs: Date.now() - started,
      cpuUserMs: Math.round(cpu.user / 1000),
      cpuSystemMs: Math.round(cpu.system / 1000),
      peakRssBytes: peakRss,
    };
  } catch (err) {
    if (output) {
      await exec(output, "ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    await close(source);
    await close(output);
  }
};

/** Free bytes on the filesystem holding `dir` (null if unknown). */
export const freeDiskBytes = async (dir) => {
  try {
    const stats = await fsp.statfs(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
};
