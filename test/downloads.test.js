/**
 * Phase 4: raw MBTiles downloads (original + generated WebP). Exact bytes, admin
 * only, no caching, resume, path-traversal safety, streaming memory bound, and
 * downloads that overlap a replacement or deletion.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";
import { buildMBTiles, defaultMetadata, realPng } from "./helpers/fixtures.js";

const GRACE_MS = 150;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ctx;
let webp;
let server;
let baseUrl;

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const fileHash = (filePath) => sha256(fs.readFileSync(filePath));

const binary = (res, done) => {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

const pngTileset = async (filePath, seed = 1) =>
  buildMBTiles(filePath, {
    schema: "table",
    metadata: defaultMetadata("png"),
    tiles: [
      { z: 0, x: 0, y: 0, data: await realPng(seed) },
      { z: 1, x: 0, y: 0, data: await realPng(seed + 1) },
    ],
  });

const upload = async (filePath, name = "Survey Plan.mbtiles") => {
  const res = await request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin")).field("projectName", "Downloads").field("tileName", "Pilot").attach("file", filePath, name);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
};

const storedPath = async (id) => (await ctx.Tile.findById(id).select("+filePath").lean()).filePath;

/** Streams a download through a real socket; `pauseAfterFirstChunk` keeps it open until resumed. */
const streamDownload = (urlPath, { pauseAfterFirstChunk = false } = {}) => {
  let resumeDownload;
  let firstChunk;
  const started = new Promise((resolve) => {
    firstChunk = resolve;
  });

  const done = new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${urlPath}`, { headers: ctx.auth("admin") }, (res) => {
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      let paused = false;

      res.on("data", (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;

        if (pauseAfterFirstChunk && !paused) {
          paused = true;
          res.pause();
          resumeDownload = () => res.resume();
          firstChunk();
        }
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes, sha256: hash.digest("hex") }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });

  return { started, done, resume: () => resumeDownload?.() };
};

before(async () => {
  ctx = await setupContext({ FILE_RETIRE_GRACE_MS: String(GRACE_MS) });
  webp = await import("../src/modules/tile/webp.service.js");
  server = http.createServer(ctx.app).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((resolve) => server?.close(resolve));
  await ctx?.cleanup();
});

describe("Generated WebP MBTiles download", () => {
  let tile;
  let webpPath;

  before(async () => {
    tile = await upload(await pngTileset(path.join(ctx.tempRoot, "webp-source.mbtiles")));
    assert.equal((await request(ctx.app).post(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("admin")).send({ quality: "lossless" })).status, 202);
    assert.equal(await webp.runNextWebpJob(), "ready");

    const record = await ctx.Tile.findById(tile._id).lean();
    webpPath = path.join(ctx.uploadRoot, "mbtiles", record.webp.fileName);
  });

  test("admin downloads the exact generated file with a clear name, private and never cached", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/webp/download`).set(ctx.auth("admin")).buffer(true).parse(binary);

    assert.equal(res.status, 200);
    assert.equal(sha256(res.body), fileHash(webpPath), "byte-identical to the stored WebP file");
    assert.equal(Number(res.headers["content-length"]), fs.statSync(webpPath).size);
    assert.match(res.headers["content-disposition"], /attachment; filename="Survey_Plan\.webp-lossless\.mbtiles"/);
    assert.equal(res.headers["cache-control"], "private, no-store");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
  });

  test("the downloaded WebP file is a valid MBTiles with WebP tiles", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/webp/download`).set(ctx.auth("admin")).buffer(true).parse(binary);
    const copy = path.join(ctx.tempRoot, "downloaded-webp.mbtiles");
    fs.writeFileSync(copy, res.body);

    const { validateMBTiles } = await import("../src/utils/mbtilesValidator.js");
    const result = await validateMBTiles(copy);
    assert.equal(result.metadata.format, "webp");
    assert.equal(result.stats.tileCount, 2);
  });

  test("original download is still the exact original upload", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/download`).set(ctx.auth("admin")).buffer(true).parse(binary);

    assert.equal(res.status, 200);
    assert.equal(sha256(res.body), fileHash(await storedPath(tile._id)));
    assert.match(res.headers["content-disposition"], /filename="Survey_Plan\.mbtiles"/);
  });

  test("anonymous 401; user and moderator 403; untrusted website gets no CORS access", async () => {
    const url = `/api/v1/tiles/${tile._id}/webp/download`;
    assert.equal((await request(ctx.app).get(url)).status, 401);
    assert.equal((await request(ctx.app).get(url).set(ctx.auth("user"))).status, 403);
    assert.equal((await request(ctx.app).get(url).set(ctx.auth("moderator"))).status, 403);

    const cross = await request(ctx.app).get(url).set("Origin", "https://evil.example").set(ctx.auth("admin"));
    assert.equal(cross.headers["access-control-allow-origin"], undefined);
  });

  test("not available: never converted, non-PNG, unknown id, or file missing on disk -> 404", async () => {
    const plain = await ctx.seedTile();
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${plain._id}/webp/download`).set(ctx.auth("admin"))).status, 404);

    const vector = await ctx.seedTile({ fixture: "pbf" });
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${vector._id}/webp/download`).set(ctx.auth("admin"))).status, 404);

    assert.equal((await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/webp/download").set(ctx.auth("admin"))).status, 404);

    const other = await upload(await pngTileset(path.join(ctx.tempRoot, "webp-missing.mbtiles"), 9));
    await request(ctx.app).post(`/api/v1/tiles/${other._id}/webp`).set(ctx.auth("admin")).send({});
    assert.equal(await webp.runNextWebpJob(), "ready");
    const record = await ctx.Tile.findById(other._id).lean();
    fs.rmSync(path.join(ctx.uploadRoot, "mbtiles", record.webp.fileName));

    const gone = await request(ctx.app).get(`/api/v1/tiles/${other._id}/webp/download`).set(ctx.auth("admin"));
    assert.equal(gone.status, 404);
    assert.equal(gone.body.message, "The WebP file was not found on the server.");
    assert.equal(gone.headers["cache-control"], "no-store");
  });

  test("interrupted downloads can resume with a Range request", async () => {
    const full = fs.readFileSync(webpPath);
    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/webp/download`).set(ctx.auth("admin")).set("Range", "bytes=100-").buffer(true).parse(binary);

    assert.equal(res.status, 206);
    assert.deepEqual(res.body, full.subarray(100));
  });
});

describe("Path traversal and unsafe stored paths", () => {
  test("a record whose stored path points outside storage never serves that file", async () => {
    const secretDir = path.join(ctx.tempRoot, "outside");
    fs.mkdirSync(secretDir, { recursive: true });
    const secret = path.join(secretDir, "secret.mbtiles");
    fs.writeFileSync(secret, "top secret");

    const tile = await ctx.seedTile();
    await ctx.Tile.updateOne({ _id: tile._id }, { filePath: secret, fileName: "../outside/secret.mbtiles" });

    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/download`).set(ctx.auth("admin"));
    assert.equal(res.status, 404);
    assert.ok(!String(res.text).includes("top secret"));

    await ctx.Tile.updateOne({ _id: tile._id }, { "webp.fileName": "../../outside/secret.mbtiles", "webp.sourceFileName": "../outside/secret.mbtiles" });
    const webpRes = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/webp/download`).set(ctx.auth("admin"));
    assert.equal(webpRes.status, 404);
  });

  test("traversal in the URL is rejected before any file lookup", async () => {
    for (const url of ["/api/v1/tiles/..%2F..%2Fetc%2Fpasswd/download", "/api/v1/tiles/%2e%2e/webp/download", "/api/v1/tiles/0123456789abcdef0123456/download"]) {
      const res = await request(ctx.app).get(url).set(ctx.auth("admin"));
      assert.ok([400, 404].includes(res.status), `${url} -> ${res.status}`);
      assert.equal(res.headers["content-disposition"], undefined);
    }
  });

  test("error responses never reveal server paths", async () => {
    const tile = await ctx.seedTile();
    fs.rmSync((await ctx.Tile.findById(tile._id).select("+filePath").lean()).filePath);

    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/download`).set(ctx.auth("admin"));
    assert.equal(res.status, 404);
    assert.ok(!JSON.stringify(res.body).includes(ctx.uploadRoot));
  });
});

describe("Large files and concurrent lifecycle changes", () => {
  test("a 300 MB file streams without loading it into memory", async () => {
    const tile = await ctx.seedTile();
    const filePath = await storedPath(tile._id);
    const size = 300 * 1024 * 1024;

    // Real bytes (not a sparse file), written in chunks.
    const fd = fs.openSync(filePath, "w");
    const chunk = crypto.randomBytes(4 * 1024 * 1024);
    for (let written = 0; written < size; written += chunk.length) fs.writeSync(fd, chunk);
    fs.closeSync(fd);

    global.gc?.();
    const baseline = process.memoryUsage();
    let peakRss = baseline.rss;
    const sampler = setInterval(() => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 20);

    const { done } = streamDownload(`/api/v1/tiles/${tile._id}/download`);
    const result = await done;
    clearInterval(sampler);

    assert.equal(result.status, 200);
    assert.equal(result.bytes, size);
    assert.equal(result.sha256, fileHash(filePath));
    // Server and client share this process; streaming keeps growth far below the file size.
    const growthMb = (peakRss - baseline.rss) / 1048576;
    assert.ok(growthMb < 120, `RSS grew by ${growthMb.toFixed(1)} MB for a 300 MB download`);
  });

  test("replacing a tileset during a download: the download completes with the old file; the old file is removed afterwards", async () => {
    const tile = await upload(await pngTileset(path.join(ctx.tempRoot, "replace-a.mbtiles"), 20));
    const oldPath = await storedPath(tile._id);
    const oldHash = fileHash(oldPath);

    // Large enough to need several chunks.
    const pad = fs.openSync(oldPath, "a");
    fs.writeSync(pad, crypto.randomBytes(2 * 1024 * 1024));
    fs.closeSync(pad);
    const paddedHash = fileHash(oldPath);
    assert.notEqual(paddedHash, oldHash);

    const download = streamDownload(`/api/v1/tiles/${tile._id}/download`, { pauseAfterFirstChunk: true });
    await download.started;

    const replaced = await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).attach("file", await pngTileset(path.join(ctx.tempRoot, "replace-b.mbtiles"), 40), "new.mbtiles");
    assert.equal(replaced.status, 200);

    // Well past the retirement grace period: the file being downloaded must still exist.
    await sleep(GRACE_MS * 4);
    assert.ok(fs.existsSync(oldPath), "the old file is kept while it is being downloaded");

    download.resume();
    const result = await download.done;
    assert.equal(result.status, 200);
    assert.equal(result.sha256, paddedHash, "the client received the complete old file");

    for (let i = 0; i < 50 && fs.existsSync(oldPath); i += 1) await sleep(20);
    assert.ok(!fs.existsSync(oldPath), "the old file is deleted once the download finished");
  });

  test("deleting a tileset during a download behaves the same way", async () => {
    const tile = await upload(await pngTileset(path.join(ctx.tempRoot, "delete-a.mbtiles"), 60));
    const filePath = await storedPath(tile._id);
    const pad = fs.openSync(filePath, "a");
    fs.writeSync(pad, crypto.randomBytes(2 * 1024 * 1024));
    fs.closeSync(pad);
    const hash = fileHash(filePath);

    const download = streamDownload(`/api/v1/tiles/${tile._id}/download`, { pauseAfterFirstChunk: true });
    await download.started;

    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"))).status, 200);
    await sleep(GRACE_MS * 4);
    assert.ok(fs.existsSync(filePath));

    download.resume();
    assert.equal((await download.done).sha256, hash);

    for (let i = 0; i < 50 && fs.existsSync(filePath); i += 1) await sleep(20);
    assert.ok(!fs.existsSync(filePath));
  });

  test("a client that aborts a download releases the file (deletion is not blocked)", async () => {
    const tile = await upload(await pngTileset(path.join(ctx.tempRoot, "abort-a.mbtiles"), 80));
    const filePath = await storedPath(tile._id);
    const pad = fs.openSync(filePath, "a");
    fs.writeSync(pad, crypto.randomBytes(2 * 1024 * 1024));
    fs.closeSync(pad);

    const { isFileInUse } = await import("../src/utils/fileUsage.js");

    await new Promise((resolve) => {
      const req = http.get(`${baseUrl}/api/v1/tiles/${tile._id}/download`, { headers: ctx.auth("admin") }, (res) => {
        res.once("data", () => {
          assert.ok(isFileInUse(filePath));
          req.destroy();
          resolve();
        });
      });
    });

    for (let i = 0; i < 50 && isFileInUse(filePath); i += 1) await sleep(20);
    assert.equal(isFileInUse(filePath), false);

    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"))).status, 200);
    for (let i = 0; i < 50 && fs.existsSync(filePath); i += 1) await sleep(20);
    assert.ok(!fs.existsSync(filePath));
  });
});
