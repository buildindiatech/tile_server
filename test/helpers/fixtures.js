/**
 * Builds MBTiles test files with plain SQL, so tests can create both valid
 * tilesets (plain or deduplicated schema) and deliberately broken ones.
 * Everything is written to temporary folders created by the tests.
 */
import fs from "node:fs";
import zlib from "node:zlib";

import sqlite3 from "sqlite3";

// ---------------------------------------------------------------- tile bytes

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

/** Distinct tile payloads per format (detection only looks at the signature). */
export const tileBytes = {
  png: (tag = "") => Buffer.concat([PNG_1X1, Buffer.from(tag)]),
  // JPEG: SOI + APP0 marker ... EOI (the server derives image/jpeg from SOI + EOI)
  jpg: (tag = "") => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from(`JFIF${tag}`), Buffer.from([0xff, 0xd9])]),
  webp: (tag = "") => {
    const body = Buffer.concat([Buffer.from("WEBPVP8L"), Buffer.from(tag || "x")]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return Buffer.concat([Buffer.from("RIFF"), size, body]);
  },
  gif: () => Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"),
  // Minimal valid Mapbox Vector Tile: layer "roads" with one point.
  mvtRaw: () => {
    const feature = Buffer.from([0x08, 0x01, 0x18, 0x01, 0x22, 0x05, 0x09, 0x80, 0x20, 0x80, 0x20]);
    const layer = Buffer.concat([Buffer.from([0x78, 0x02, 0x0a, 0x05]), Buffer.from("roads"), Buffer.from([0x12, feature.length]), feature, Buffer.from([0x28, 0x80, 0x20])]);
    return Buffer.concat([Buffer.from([0x1a, layer.length]), layer]);
  },
  pbfGzip: () => zlib.gzipSync(tileBytes.mvtRaw()),
  pbfDeflate: () => zlib.deflateSync(tileBytes.mvtRaw()),
  unknown: () => Buffer.from("this is not an image"),
};

export const VECTOR_LAYERS_JSON = JSON.stringify({ vector_layers: [{ id: "roads", fields: { name: "String" }, minzoom: 0, maxzoom: 2 }] });

// ---------------------------------------------------------------- SQL helpers

const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
const exec = (db, sql) => new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
const open = (filePath) =>
  new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath, (err) => (err ? reject(err) : resolve(db)));
  });
const close = (db) => new Promise((resolve, reject) => db.close((err) => (err ? reject(err) : resolve())));

/** XYZ y -> MBTiles (TMS) row. */
export const tmsRow = (z, y) => 2 ** z - 1 - y;

export const defaultMetadata = (format) => ({
  name: `fixture-${format}`,
  format,
  minzoom: "0",
  maxzoom: "1",
  bounds: "72.1,22.1,72.3,22.3",
  center: "72.2,22.2,1",
  ...(format === "pbf" && { json: VECTOR_LAYERS_JSON }),
});

/**
 * @param {string} filePath
 * @param {object} options
 * @param {"table"|"dedup"} [options.schema]
 * @param {object|null} [options.metadata]   null = no metadata table
 * @param {Array<{z:number,x:number,y:number,data:any,row?:number}>} options.tiles  (y is XYZ; `row` sets the raw TMS row)
 * @param {string} [options.afterSql]        extra SQL run at the end (to break things)
 */
export const buildMBTiles = async (filePath, { schema = "table", metadata = {}, tiles = [], afterSql } = {}) => {
  fs.rmSync(filePath, { force: true });
  const db = await open(filePath);

  try {
    if (metadata !== null) {
      await exec(db, "CREATE TABLE metadata (name TEXT, value TEXT)");
      for (const [name, value] of Object.entries(metadata)) {
        await run(db, "INSERT INTO metadata (name, value) VALUES (?, ?)", [name, value]);
      }
    }

    if (schema === "dedup") {
      await exec(
        db,
        `CREATE TABLE map (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_id TEXT);
         CREATE TABLE images (tile_id TEXT, tile_data BLOB);
         CREATE VIEW tiles AS SELECT map.zoom_level AS zoom_level, map.tile_column AS tile_column, map.tile_row AS tile_row, images.tile_data AS tile_data
           FROM map JOIN images ON map.tile_id = images.tile_id;`,
      );

      for (const [index, tile] of tiles.entries()) {
        const id = `t${index}`;
        await run(db, "INSERT INTO images (tile_id, tile_data) VALUES (?, ?)", [id, tile.data]);
        await run(db, "INSERT INTO map (zoom_level, tile_column, tile_row, tile_id) VALUES (?, ?, ?, ?)", [tile.z, tile.x, tile.row ?? tmsRow(tile.z, tile.y), id]);
      }
    } else {
      await exec(db, "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)");

      for (const tile of tiles) {
        await run(db, "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)", [tile.z, tile.x, tile.row ?? tmsRow(tile.z, tile.y), tile.data]);
      }
    }

    if (afterSql) {
      await exec(db, afterSql);
    }
  } finally {
    await close(db);
  }

  return filePath;
};

/** A small valid tileset of one format: tiles at z0 (0,0) and z1 (0,0). */
export const buildValid = (filePath, format, { schema = "table", tag = "", metadata } = {}) => {
  const make = format === "pbf" ? () => tileBytes.pbfGzip() : (suffix) => tileBytes[format === "jpeg" ? "jpg" : format](`${tag}${suffix}`);

  return buildMBTiles(filePath, {
    schema,
    metadata: metadata === undefined ? defaultMetadata(format) : metadata,
    tiles: [
      { z: 0, x: 0, y: 0, data: make("z0") },
      { z: 1, x: 0, y: 0, data: make("z1") },
    ],
  });
};

/** Overwrites bytes in the middle of a file (simulates disk/transfer corruption). */
export const corruptFile = (filePath, { offset = 4096 + 100, length = 2048 } = {}) => {
  const fd = fs.openSync(filePath, "r+");
  try {
    fs.writeSync(fd, Buffer.alloc(length, 0xab), 0, length, offset);
  } finally {
    fs.closeSync(fd);
  }
};

// ---------------------------------------------------------------- real raster tiles (Phase 3)

/**
 * A real 256x256 PNG tile: colour gradients, 1 px "plot boundary" grid lines,
 * a fully transparent band (left) and a semi-transparent band (top).
 * `palette: true` produces an 8-bit palette PNG like MapTiler output.
 */
export const realPng = async (seed = 0, { size = 256, palette = false, transparent = true } = {}) => {
  const { default: sharp } = await import("sharp");
  const raw = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4;
      const line = x % 32 === 0 || y % 32 === 0;
      raw[i] = line ? 20 : (x * 3 + seed * 17) & 255;
      raw[i + 1] = line ? 20 : (y * 5 + seed * 31) & 255;
      raw[i + 2] = line ? 20 : ((x ^ y) + seed * 7) & 255;
      raw[i + 3] = !transparent ? 255 : x < 24 ? 0 : y < 24 ? 128 : 255;
    }
  }

  return sharp(raw, { raw: { width: size, height: size, channels: 4 } })
    .png(palette ? { palette: true, colours: 64, dither: 0 } : {})
    .toBuffer();
};

/** Decodes any image to RGBA pixels. */
export const decodeRgba = async (buffer) => {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, format: (await sharp(buffer).metadata()).format };
};

/**
 * Pixel comparison. Alpha must match everywhere; colour must match wherever the
 * pixel is visible (alpha > 0). Returns { identical, maxDiff, meanDiff, differentPixels }.
 */
export const comparePixels = async (a, b) => {
  const [pa, pb] = await Promise.all([decodeRgba(a), decodeRgba(b)]);
  if (pa.width !== pb.width || pa.height !== pb.height) return { identical: false, sizeMismatch: true };

  let maxDiff = 0;
  let sum = 0;
  let differentPixels = 0;
  let alphaMismatch = 0;

  for (let i = 0; i < pa.data.length; i += 4) {
    if (pa.data[i + 3] !== pb.data[i + 3]) alphaMismatch += 1;
    const visible = pa.data[i + 3] > 0;
    let pixelDiff = Math.abs(pa.data[i + 3] - pb.data[i + 3]);
    if (visible) {
      for (let c = 0; c < 3; c += 1) pixelDiff = Math.max(pixelDiff, Math.abs(pa.data[i + c] - pb.data[i + c]));
    }
    if (pixelDiff > 0) differentPixels += 1;
    maxDiff = Math.max(maxDiff, pixelDiff);
    sum += pixelDiff;
  }

  return { identical: differentPixels === 0, maxDiff, meanDiff: sum / (pa.data.length / 4), differentPixels, alphaMismatch, width: pa.width, height: pa.height };
};
