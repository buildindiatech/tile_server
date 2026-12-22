/**
 * Phase 3: WebP conversion, serving, queue, lifecycle and metadata cache.
 * Isolated in-memory MongoDB, temporary storage, generated PNG fixtures.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";
import sqlite3 from "sqlite3";

import { setupContext } from "./helpers/context.js";
import { buildMBTiles, buildValid, comparePixels, decodeRgba, defaultMetadata, realPng, tileBytes } from "./helpers/fixtures.js";

const GRACE_MS = 200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ctx;
let webp;
let converter;
let cache;
let dir;
let counter = 0;

const file = (name = "f") => {
  counter += 1;
  return path.join(dir, `${name}-${counter}.mbtiles`);
};

const binary = (res, done) => {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

const stagingFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, ".staging"));
const storedFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, "mbtiles")).sort();

const queryAll = (filePath, sql) =>
  new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath, sqlite3.OPEN_READONLY, (err) => {
      if (err) return reject(err);
      db.all(sql, (e, rows) => {
        db.close();
        return e ? reject(e) : resolve(rows);
      });
    });
  });

/**
 * PNG tileset: z0 (0,0), z1 (0,0), z1 (1,1), an empty row at z1 (0,1), and for the
 * deduplicated schema z1 (1,0) sharing the image of z1 (0,0).
 */
const buildPngTileset = async (filePath, { schema = "dedup", seed = 1, palette = false } = {}) => {
  const tiles = [
    { z: 0, x: 0, y: 0, data: await realPng(seed, { palette }) },
    { z: 1, x: 0, y: 0, data: await realPng(seed + 1, { palette }) },
    { z: 1, x: 1, y: 1, data: await realPng(seed + 2, { palette, transparent: false }) },
    { z: 1, x: 0, y: 1, data: null },
  ];

  return buildMBTiles(filePath, {
    schema,
    metadata: { ...defaultMetadata("png"), attribution: "Test attribution", description: "fixture" },
    tiles,
    afterSql: schema === "dedup" ? "INSERT INTO map (zoom_level, tile_column, tile_row, tile_id) VALUES (1, 1, 1, 't1');" : undefined,
  });
};

const upload = async (filePath, role = "admin") => {
  const res = await request(ctx.app).post("/api/v1/tiles").set(ctx.auth(role)).field("projectName", "WebP").field("tileName", "Pilot").attach("file", filePath, "pilot.mbtiles");
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
};

const replace = (id, filePath) => request(ctx.app).patch(`/api/v1/tiles/${id}`).set(ctx.auth("admin")).attach("file", filePath, "replacement.mbtiles");

const getTile = (tile, zxy = "1/0/0", ext = "png") => request(ctx.app).get(tile.tileUrl.replace("{z}/{x}/{y}.png", `${zxy}.${ext}`)).buffer(true).parse(binary);

const generate = (id, { role = "admin", quality } = {}) =>
  request(ctx.app)
    .post(`/api/v1/tiles/${id}/webp`)
    .set(ctx.auth(role))
    .send(quality ? { quality } : {});

const record = (id) => ctx.Tile.findById(id).lean();

/** Queues and runs one conversion directly (no background loop). */
const convertNow = async (tile, quality) => {
  assert.equal((await generate(tile._id, { quality })).status, 202);
  const outcome = await webp.runNextWebpJob();
  assert.equal(outcome, "ready");
  return record(tile._id);
};

const waitFor = async (predicate, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(20);
  }
};

const slowConversions = () => {
  ctx.env.WEBP_BATCH_SIZE = 1;
  ctx.env.WEBP_BATCH_DELAY_MS = 150;
};

const normalConversions = () => {
  ctx.env.WEBP_BATCH_SIZE = 200;
  ctx.env.WEBP_BATCH_DELAY_MS = 0;
};

before(async () => {
  ctx = await setupContext({ FILE_RETIRE_GRACE_MS: String(GRACE_MS), WEBP_POLL_INTERVAL_MS: "50", WEBP_JOB_LEASE_MS: "1000" });
  webp = await import("../src/modules/tile/webp.service.js");
  converter = await import("../src/utils/webpConverter.js");
  cache = await import("../src/utils/tileCache.js");
  dir = path.join(ctx.tempRoot, "webp-fixtures");
  fs.mkdirSync(dir, { recursive: true });
});

after(async () => {
  await webp?.stopWebpWorker({ timeoutMs: 2000 });
  await ctx?.cleanup();
});

describe("Converter: structure, metadata and pixels", () => {
  for (const schema of ["dedup", "table"]) {
    test(`${schema} schema: same tiles, coordinates, metadata; lossless pixels and transparency identical`, async () => {
      const source = await buildPngTileset(file(`src-${schema}`), { schema, palette: schema === "table" });
      const sourceHash = fs.readFileSync(source);
      const output = file(`out-${schema}`);

      const stats = await converter.convertMBTilesToWebp({ sourcePath: source, outputPath: output, quality: "lossless" });

      assert.deepEqual(fs.readFileSync(source), sourceHash, "source file unchanged");
      assert.equal(stats.schema, schema);
      assert.equal(stats.totalTiles, schema === "dedup" ? 5 : 4);
      assert.equal(stats.convertedImages, 4, schema === "dedup" ? "shared image converted once" : "every row converted");

      // Same rows, coordinates and zoom levels
      const coords = "SELECT zoom_level, tile_column, tile_row, tile_data IS NULL AS empty FROM tiles ORDER BY 1, 2, 3";
      assert.deepEqual(await queryAll(output, coords), await queryAll(source, coords));

      if (schema === "dedup") {
        assert.deepEqual(await queryAll(output, "SELECT * FROM map ORDER BY rowid"), await queryAll(source, "SELECT * FROM map ORDER BY rowid"), "map table copied unchanged");
        assert.equal((await queryAll(output, "SELECT COUNT(*) AS n FROM images"))[0].n, 4);
      }

      // Metadata preserved, format webp
      const meta = Object.fromEntries((await queryAll(output, "SELECT name, value FROM metadata")).map((row) => [row.name, row.value]));
      assert.equal(meta.format, "webp");
      assert.equal(meta.webp_quality, "lossless");
      for (const key of ["name", "bounds", "center", "minzoom", "maxzoom", "attribution", "description"]) {
        assert.equal(meta[key], defaultMetadata("png")[key] ?? (key === "attribution" ? "Test attribution" : "fixture"), key);
      }

      // Every tile: WebP, same dimensions, identical visible pixels and alpha
      const pairs = "SELECT zoom_level z, tile_column x, tile_row y, tile_data d FROM tiles WHERE tile_data IS NOT NULL ORDER BY 1, 2, 3";
      const [src, dst] = await Promise.all([queryAll(source, pairs), queryAll(output, pairs)]);
      assert.equal(src.length, dst.length);

      for (let i = 0; i < src.length; i += 1) {
        const decoded = await decodeRgba(dst[i].d);
        assert.equal(decoded.format, "webp");
        assert.equal(decoded.width, 256);
        assert.equal(decoded.height, 256);

        const diff = await comparePixels(src[i].d, dst[i].d);
        assert.equal(diff.identical, true, `tile ${src[i].z}/${src[i].x}/${src[i].y}: ${JSON.stringify(diff)}`);
        assert.equal(diff.alphaMismatch, 0);
      }
    });
  }

  test("quality 90 and 80: valid WebP, same dimensions, exact transparency, small colour differences; q80 not larger than q90", async () => {
    const source = await buildPngTileset(file("src-lossy"), { schema: "table" });
    const sizes = {};

    for (const quality of ["lossless", "q90", "q80"]) {
      const output = file(`out-${quality}`);
      const stats = await converter.convertMBTilesToWebp({ sourcePath: source, outputPath: output, quality });
      sizes[quality] = stats.convertedBytes;

      const [srcTile] = await queryAll(source, "SELECT tile_data d FROM tiles WHERE zoom_level = 1 AND tile_column = 0 AND tile_row = 1");
      const [dstTile] = await queryAll(output, "SELECT tile_data d FROM tiles WHERE zoom_level = 1 AND tile_column = 0 AND tile_row = 1");
      const diff = await comparePixels(srcTile.d, dstTile.d);

      assert.equal(diff.width, 256);
      assert.equal(diff.alphaMismatch, 0, `${quality}: transparency preserved exactly`);
      if (quality === "lossless") assert.equal(diff.identical, true);
      // Synthetic worst case (high-frequency noise pattern); real-map quality is measured in the pilot.
      else assert.ok(diff.meanDiff < (quality === "q90" ? 12 : 20), `${quality}: mean colour difference ${diff.meanDiff}`);
    }

    // Lossy is NOT always smaller than lossless: on flat synthetic tiles lossless wins
    // (sizes depend on the image; real-map sizes are measured in the pilot comparison).
    assert.ok(sizes.q80 <= sizes.q90, JSON.stringify(sizes));
  });

  test("cancellation stops the conversion", async () => {
    const source = await buildPngTileset(file("src-cancel"), { schema: "table" });

    await assert.rejects(
      converter.convertMBTilesToWebp({ sourcePath: source, outputPath: file("out-cancel"), batchSize: 1, onProgress: async () => false }),
      (err) => err.name === "ConversionCancelledError",
    );
  });

  test("an undecodable tile fails with a safe message", async () => {
    const source = await buildMBTiles(file("src-bad"), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: Buffer.concat([tileBytes.png().subarray(0, 8), Buffer.alloc(64, 7)]) }] });

    await assert.rejects(converter.convertMBTilesToWebp({ sourcePath: source, outputPath: file("out-bad") }), (err) => {
      assert.equal(err.name, "ConversionError");
      assert.match(err.safeMessage, /could not be read as an image/);
      return true;
    });
  });
});

describe("WebP requests, permissions and serving", () => {
  let tile;
  let pngBefore;

  before(async () => {
    tile = await upload(await buildPngTileset(file("serve"), { seed: 40 }));
    pngBefore = (await getTile(tile)).body;
  });

  test("only admins can generate or remove WebP; existing roles unchanged", async () => {
    assert.equal((await request(ctx.app).post(`/api/v1/tiles/${tile._id}/webp`)).status, 401);
    assert.equal((await generate(tile._id, { role: "user" })).status, 403);
    assert.equal((await generate(tile._id, { role: "moderator" })).status, 403);
    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("moderator"))).status, 403);
    assert.equal((await generate("0123456789abcdef01234567")).status, 404);
    assert.equal((await generate(tile._id, { quality: "q50" })).status, 400);
  });

  test("before conversion: .webp is a non-cacheable 404; PNG keeps working", async () => {
    const res = await getTile(tile, "1/0/0", "webp");

    assert.equal(res.status, 404);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.match(JSON.parse(res.body).message, /WebP version of this tileset is not available/);
    assert.equal((await getTile(tile)).status, 200);
  });

  test("duplicate jobs are refused; concurrent requests create exactly one job", async () => {
    const results = await Promise.all([generate(tile._id), generate(tile._id), generate(tile._id)]);
    const statuses = results.map((res) => res.status).sort();

    assert.deepEqual(statuses, [202, 409, 409]);
    assert.match(results.find((res) => res.status === 409).body.message, /already queued or running/);
    assert.equal((await record(tile._id)).webp.status, "QUEUED");

    // Still 404 while queued: never PNG bytes from a .webp URL.
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404);
  });

  test("the job completes: READY with progress, sizes and savings; internal fields hidden", async () => {
    assert.equal(await webp.runNextWebpJob(), "ready");

    const stored = await record(tile._id);
    assert.equal(stored.webp.status, "READY");
    assert.equal(stored.webp.progress, 100);
    assert.equal(stored.webp.processedTiles, 4);
    assert.equal(stored.webp.totalTiles, 4);
    assert.ok(stored.webp.originalBytes > 0 && stored.webp.convertedBytes > 0 && stored.webp.fileSize > 0);
    assert.ok(stored.webp.completedAt && stored.webp.durationMs >= 0);
    assert.equal(typeof stored.webp.savingsPercent, "number");

    const dashboard = await request(ctx.app).get(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"));
    assert.equal(dashboard.body.data.webp.status, "READY");
    assert.equal(dashboard.body.data.webp.available, true);
    for (const hidden of ["fileName", "sourceFileName", "jobToken", "heartbeatAt"]) assert.equal(hidden in dashboard.body.data.webp, false, hidden);

    const publicView = await request(ctx.app).get(`/api/v1/tiles/${tile._id}`);
    assert.equal("webp" in publicView.body.data, false, "WebP state is not public");
  });

  test(".webp URL: image/webp, same caching and CORS headers, identical pixels; 204 for empty tiles", async () => {
    const res = await getTile(tile, "1/0/0", "webp");

    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/webp");
    assert.equal(res.headers["cache-control"], "public, max-age=3600");
    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
    assert.ok(res.headers.etag);
    assert.equal((await comparePixels(pngBefore, res.body)).identical, true);

    assert.equal((await getTile(tile, "1/0/1", "webp")).status, 204, "empty row stays empty");
    assert.equal((await getTile(tile, "1/1/1", "webp")).status, 200, "shared dedup image served at both positions");
    assert.equal((await getTile(tile, "2/3/3", "webp")).status, 204, "missing tile 204");
  });

  test("PNG URL keeps returning the identical original bytes", async () => {
    const res = await getTile(tile);

    assert.equal(res.headers["content-type"], "image/png");
    assert.deepEqual(res.body, pngBefore);
    assert.match(tile.tileUrl, /\.png$/, "stored tile URL unchanged");
  });

  test("TileJSON: default stays PNG; ?format=webp gives the WebP URL", async () => {
    const png = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/tilejson.json`);
    const wp = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/tilejson.json?format=webp`);

    assert.equal(png.body.format, "png");
    assert.match(png.body.tiles[0], /\{y\}\.png$/);
    assert.equal(wp.status, 200);
    assert.equal(wp.body.format, "webp");
    assert.match(wp.body.tiles[0], /\{y\}\.webp$/);
    assert.deepEqual(wp.body.bounds, png.body.bounds);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${tile._id}/tilejson.json?format=jpg`)).status, 400);
  });

  test("INACTIVE tileset: .webp is 404 immediately; unknown tileset 404", async () => {
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 200);
    await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send({ status: "INACTIVE" });

    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${tile._id}/tilejson.json?format=webp`)).status, 404);

    await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send({ status: "ACTIVE" });
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 200);
    assert.equal((await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/1/0/0.webp")).status, 404);
  });

  test("native JPG, WebP and PBF tilesets behave as before", async () => {
    const jpg = await upload(await buildValid(file("jpg"), "jpg"));
    const native = await upload(await buildValid(file("native"), "webp"));
    const pbf = await upload(await buildValid(file("pbf"), "pbf"));

    assert.equal((await generate(jpg._id)).status, 400);
    assert.equal((await generate(pbf._id)).status, 400);
    assert.match((await generate(native._id)).body.message, /Only PNG tilesets/);

    const jpgAsWebp = await request(ctx.app).get(jpg.tileUrl.replace("{z}/{x}/{y}.jpg", "1/0/0.webp"));
    assert.equal(jpgAsWebp.status, 400, "a JPG tileset has no .webp URL");
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${jpg._id}/tilejson.json?format=webp`)).status, 400);

    const nativeTile = await request(ctx.app).get(native.tileUrl.replace("{z}/{x}/{y}", "1/0/0"));
    assert.equal(nativeTile.status, 200);
    assert.equal(nativeTile.headers["content-type"], "image/webp");
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${native._id}/tilejson.json?format=webp`)).body.format, "webp");
  });
});

describe("Failure, retry, disk space and restart recovery", () => {
  test("a failed conversion is FAILED with a safe message, PNG keeps serving, retry succeeds", async () => {
    const tile = await upload(await buildPngTileset(file("fail"), { seed: 60 }));
    const sourcePath = (await ctx.Tile.findById(tile._id).select("+filePath")).filePath;

    fs.chmodSync(sourcePath, 0o000);
    try {
      assert.equal((await generate(tile._id)).status, 202);
      assert.equal(await webp.runNextWebpJob(), "failed");
    } finally {
      fs.chmodSync(sourcePath, 0o644);
    }

    const failed = await record(tile._id);
    assert.equal(failed.webp.status, "FAILED");
    assert.ok(failed.webp.failedAt);
    assert.doesNotMatch(failed.webp.error, /\/|SQLITE|EACCES/, "no paths or internal errors");
    assert.deepEqual(stagingFiles(), []);
    assert.equal((await getTile(tile)).status, 200, "PNG unaffected");
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404);

    assert.equal((await generate(tile._id)).status, 202, "retry allowed after failure");
    assert.equal(await webp.runNextWebpJob(), "ready");
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 200);
  });

  test("not enough free disk space: FAILED before converting, nothing written", async () => {
    const tile = await upload(await buildPngTileset(file("disk"), { seed: 70 }));
    const stored = storedFiles();
    const saved = ctx.env.WEBP_MIN_FREE_DISK_MB;
    ctx.env.WEBP_MIN_FREE_DISK_MB = 1e9;

    try {
      await generate(tile._id);
      assert.equal(await webp.runNextWebpJob(), "failed");
    } finally {
      ctx.env.WEBP_MIN_FREE_DISK_MB = saved;
    }

    assert.match((await record(tile._id)).webp.error, /Not enough free disk space/);
    assert.deepEqual(storedFiles(), stored);
    assert.deepEqual(stagingFiles(), []);
  });

  test("restart recovery: an abandoned PROCESSING job is resumed and its partial file removed; a live one is not taken", async () => {
    const tile = await upload(await buildPngTileset(file("recover"), { seed: 80 }));
    const partial = path.join(ctx.uploadRoot, ".staging", "crashed.webp-lossless-0badf00d.mbtiles");
    fs.writeFileSync(partial, "partial");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(partial, old, old);

    // A job that is still alive (fresh heartbeat) must not be claimed by another worker.
    await ctx.Tile.updateOne({ _id: tile._id }, { $set: { "webp.status": "PROCESSING", "webp.jobToken": "live", "webp.heartbeatAt": new Date(), "webp.queuedAt": new Date() } });
    assert.equal(await webp.runNextWebpJob(), null);

    // The process died: heartbeat older than the lease.
    await ctx.Tile.updateOne({ _id: tile._id }, { $set: { "webp.heartbeatAt": new Date(Date.now() - 5000) } });
    assert.equal(await webp.runNextWebpJob(), "ready");
    assert.ok(!fs.existsSync(partial), "abandoned partial removed");
    assert.equal((await record(tile._id)).webp.status, "READY");
  });

  test("shutdown pauses a running job and re-queues it; it completes after restart", async () => {
    const tile = await upload(await buildPngTileset(file("pause"), { seed: 90 }));
    slowConversions();

    try {
      webp.startWebpWorker();
      await generate(tile._id);
      await waitFor(async () => (await record(tile._id)).webp.processedTiles >= 1);
      await webp.stopWebpWorker({ timeoutMs: 5000 });

      const paused = await record(tile._id);
      assert.equal(paused.webp.status, "QUEUED");
      assert.equal(paused.webp.jobToken, null);
      await sleep(50);
      assert.deepEqual(stagingFiles(), [], "partial removed");
    } finally {
      normalConversions();
    }

    webp.startWebpWorker();
    await waitFor(async () => (await record(tile._id)).webp.status === "READY");
    await webp.stopWebpWorker({ timeoutMs: 5000 });
  });
});

describe("Lifecycle: replacement, deletion, removal and orphans", () => {
  test("replacing the source during a conversion: the outdated result is never published; the new source is converted", async () => {
    const tile = await upload(await buildPngTileset(file("rep-src"), { seed: 100 }));
    slowConversions();

    let outcome;
    try {
      await generate(tile._id);
      const running = webp.runNextWebpJob();
      await waitFor(async () => (await record(tile._id)).webp.processedTiles >= 1);

      const newSource = await buildPngTileset(file("rep-new"), { seed: 150 });
      assert.equal((await replace(tile._id, newSource)).status, 200);
      outcome = await running;
    } finally {
      normalConversions();
    }

    assert.ok(["cancelled", "discarded"].includes(outcome), outcome);
    assert.equal((await record(tile._id)).webp.status, "QUEUED", "re-queued for the new source");
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404, "nothing stale is served");

    assert.equal(await webp.runNextWebpJob(), "ready");
    const png = (await getTile(tile)).body;
    const wp = (await getTile(tile, "1/0/0", "webp")).body;
    assert.equal((await comparePixels(png, wp)).identical, true, "WebP matches the NEW source");
    assert.equal((await comparePixels(await realPng(151), wp)).identical, true);
  });

  test("replacing a READY tileset: WebP unavailable at once, old WebP file retired, regenerated for the new file", async () => {
    const tile = await upload(await buildPngTileset(file("ready-src"), { seed: 200 }));
    const ready = await convertNow(tile);
    const oldWebp = path.join(ctx.uploadRoot, "mbtiles", ready.webp.fileName);

    assert.equal((await replace(tile._id, await buildPngTileset(file("ready-new"), { seed: 210 }))).status, 200);
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404);

    await sleep(GRACE_MS + 300);
    assert.ok(!fs.existsSync(oldWebp), "old WebP deleted after the grace period");

    assert.equal(await webp.runNextWebpJob(), "ready");
    assert.equal((await comparePixels(await realPng(211), (await getTile(tile, "1/0/0", "webp")).body)).identical, true);
  });

  test("regenerating with another quality keeps the previous WebP serving until the new one is ready", async () => {
    const tile = await upload(await buildPngTileset(file("regen"), { seed: 300 }));
    const first = await convertNow(tile, "lossless");

    assert.equal((await generate(tile._id, { quality: "q80" })).status, 202);
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 200, "previous WebP still served while queued");

    assert.equal(await webp.runNextWebpJob(), "ready");
    const second = await record(tile._id);
    assert.equal(second.webp.quality, "q80");
    assert.notEqual(second.webp.fileName, first.webp.fileName);

    await sleep(GRACE_MS + 300);
    assert.ok(!fs.existsSync(path.join(ctx.uploadRoot, "mbtiles", first.webp.fileName)), "previous WebP retired");
  });

  test("deleting the tileset during a conversion leaves no files", async () => {
    const tile = await upload(await buildPngTileset(file("del"), { seed: 400 }));
    const before = new Set(storedFiles());
    slowConversions();

    let outcome;
    try {
      await generate(tile._id);
      const running = webp.runNextWebpJob();
      await waitFor(async () => (await record(tile._id)).webp.processedTiles >= 1);
      assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"))).status, 200);
      outcome = await running;
    } finally {
      normalConversions();
    }

    assert.ok(["cancelled", "discarded"].includes(outcome), outcome);
    await sleep(GRACE_MS + 300);
    assert.deepEqual(stagingFiles(), []);
    assert.ok(storedFiles().every((name) => before.has(name)), "no new files left behind");
    assert.ok(storedFiles().length < before.size, "the deleted tileset's file was removed");
  });

  test("removing the WebP version: .webp 404 immediately, file deleted, PNG unchanged", async () => {
    const tile = await upload(await buildPngTileset(file("remove"), { seed: 500 }));
    const ready = await convertNow(tile);

    const res = await request(ctx.app).delete(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("admin"));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.webp.status, "NOT_GENERATED");
    assert.equal((await getTile(tile, "1/0/0", "webp")).status, 404);
    assert.equal((await getTile(tile)).status, 200);

    await sleep(GRACE_MS + 300);
    assert.ok(!fs.existsSync(path.join(ctx.uploadRoot, "mbtiles", ready.webp.fileName)));
  });

  test("dry-run orphan report: WebP files are referenced; stray WebP files are listed as kind 'webp'", async () => {
    const { findOrphans } = await import("../src/utils/orphans.js");
    const stray = path.join(ctx.uploadRoot, "mbtiles", "1700000000000-cafecafecafecafecafecafe.webp-lossless-deadbeef.mbtiles");
    fs.writeFileSync(stray, "x");

    const report = await findOrphans({ Tile: ctx.Tile, mbtilesDir: path.join(ctx.uploadRoot, "mbtiles"), stagingDir: path.join(ctx.uploadRoot, ".staging") });

    assert.deepEqual(
      report.unreferencedFiles.map((item) => [item.fileName, item.kind]),
      [[path.basename(stray), "webp"]],
    );
    assert.equal(report.totals.unreferencedWebpFiles, 1);
    assert.equal(report.totals.missingFiles, 0);
    assert.ok(fs.existsSync(stray), "dry run");
    fs.rmSync(stray);
  });
});

describe("Metadata cache", () => {
  let tile;

  before(async () => {
    tile = await upload(await buildPngTileset(file("cache"), { seed: 600 }));
  });

  test("repeated tile requests do not query MongoDB", async () => {
    await getTile(tile);
    let queries = 0;
    ctx.mongoose.set("debug", () => (queries += 1));

    try {
      for (let i = 0; i < 20; i += 1) assert.equal((await getTile(tile)).status, 200);
    } finally {
      ctx.mongoose.set("debug", false);
    }

    assert.equal(queries, 0);
    assert.ok(cache.getTileCacheStats().hits >= 20);
  });

  test("invalidated immediately on status change, replacement and deletion", async () => {
    await getTile(tile);

    await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send({ status: "INACTIVE" });
    assert.equal((await getTile(tile)).status, 404, "INACTIVE takes effect at once");
    await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send({ status: "ACTIVE" });
    assert.equal((await getTile(tile)).status, 200);

    await replace(tile._id, await buildPngTileset(file("cache-new"), { seed: 650 }));
    assert.equal((await comparePixels(await realPng(651), (await getTile(tile)).body)).identical, true, "new bytes at once");

    await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"));
    assert.equal((await getTile(tile)).status, 404, "deletion takes effect at once");
  });

  test("changes made outside the API are picked up after the TTL", async () => {
    const other = await upload(await buildPngTileset(file("cache-ttl"), { seed: 700 }));
    cache.configureTileCache({ ttlMs: 100, negativeTtlMs: 100 });

    try {
      assert.equal((await getTile(other)).status, 200);
      await ctx.Tile.updateOne({ _id: other._id }, { status: "INACTIVE" });
      assert.equal((await getTile(other)).status, 200, "still cached");
      await sleep(150);
      assert.equal((await getTile(other)).status, 404, "refreshed after the TTL");
    } finally {
      cache.configureTileCache({ ttlMs: 60000, negativeTtlMs: 10000 });
    }
  });
});
