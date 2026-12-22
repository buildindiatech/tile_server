/**
 * Phase 4: File & Storage Management. Storage summary (cached), file list, file
 * verification and the administrator-controlled cleanup. Isolated temporary storage.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";

let ctx;
let storage;
let mbtiles;
let fileUsage;
let storageUtils;
let mbtilesDir;
let stagingDir;

const OLD = new Date(Date.now() - 3 * 60 * 60 * 1000);

/** Creates a file in managed storage; `old` makes it older than the cleanup minimum age. */
const put = (dir, name, { bytes = 1024, old = true } = {}) => {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 7));
  if (old) fs.utimesSync(filePath, OLD, OLD);
  return filePath;
};

const get = (url, role = "admin") => request(ctx.app).get(url).set(ctx.auth(role));
const verification = async () => (await get("/api/v1/storage/verification?refresh=true")).body.data;
const find = (report, fileName) => report.files.find((file) => file.fileName === fileName);
const cleanup = (files, role = "admin", confirm = true) => request(ctx.app).post("/api/v1/storage/cleanup").set(ctx.auth(role)).send({ confirm, files });

before(async () => {
  ctx = await setupContext({ CLEANUP_MIN_AGE_MS: "60000", STORAGE_SUMMARY_TTL_MS: "60000", STORAGE_WARNING_PERCENT: "1", STORAGE_CRITICAL_PERCENT: "99.99", FILE_RETIRE_GRACE_MS: "600000" });
  storage = await import("../src/modules/storage/storage.service.js");
  mbtiles = await import("../src/utils/mbtiles.js");
  fileUsage = await import("../src/utils/fileUsage.js");
  storageUtils = await import("../src/utils/storage.js");
  mbtilesDir = path.join(ctx.uploadRoot, "mbtiles");
  stagingDir = path.join(ctx.uploadRoot, ".staging");
  fs.mkdirSync(stagingDir, { recursive: true });
});

after(async () => {
  await ctx?.cleanup();
});

beforeEach(() => storage.resetInventoryCache());

describe("Permissions", () => {
  test("every storage endpoint is admin only", async () => {
    for (const url of ["/api/v1/storage/summary", "/api/v1/storage/files", "/api/v1/storage/verification", "/api/v1/storage/cleanup-history"]) {
      assert.equal((await request(ctx.app).get(url)).status, 401, url);
      assert.equal((await get(url, "user")).status, 403, url);
      assert.equal((await get(url, "moderator")).status, 403, url);
      const ok = await get(url, "admin");
      assert.equal(ok.status, 200, url);
      assert.equal(ok.headers["cache-control"], "private, no-store");
    }

    assert.equal((await request(ctx.app).post("/api/v1/storage/cleanup").send({ confirm: true, files: [] })).status, 401);
    assert.equal((await cleanup([{ fileName: "x.mbtiles", location: "storage" }], "moderator")).status, 403);
    assert.equal((await cleanup([{ fileName: "x.mbtiles", location: "storage" }], "user")).status, 403);
  });
});

describe("Storage summary", () => {
  test("volume, per-category usage, other usage on the disk and warnings", async () => {
    const tile = await ctx.seedTile();
    const tileFile = (await ctx.Tile.findById(tile._id).select("+filePath").lean()).filePath;
    put(ctx.uploadRoot, "avatar-summary.png", { bytes: 2048 });

    const res = await get("/api/v1/storage/summary?refresh=true");
    assert.equal(res.status, 200);
    const summary = res.body.data;

    assert.ok(summary.volume.available);
    assert.ok(summary.volume.totalBytes > 0 && summary.volume.usedBytes > 0 && summary.volume.availableBytes > 0);
    assert.ok(summary.volume.usedPercent > 0 && summary.volume.usedPercent <= 100);
    assert.equal(summary.volume.level, "warning", "STORAGE_WARNING_PERCENT=1 in this test");
    assert.ok(summary.warnings.some((warning) => warning.level === "warning" && /full/.test(warning.message)));

    assert.ok(summary.breakdown.originals.count >= 1);
    assert.ok(summary.breakdown.originals.bytes >= fs.statSync(tileFile).size);
    assert.ok(summary.breakdown.profilePictures.bytes >= 2048);
    assert.ok(summary.otherOnVolumeBytes >= 0);
    assert.equal(typeof summary.webpConversionSpace.enough, "boolean");

    // No internal paths in the response.
    assert.ok(!JSON.stringify(summary).includes(ctx.uploadRoot));
  });

  test("summaries are cached; a forced refresh is throttled; invalidation picks up changes", async () => {
    const first = (await get("/api/v1/storage/summary")).body.data;
    assert.equal(first.cached, false);

    const second = (await get("/api/v1/storage/summary")).body.data;
    assert.equal(second.cached, true);
    assert.equal(second.checkedAt, first.checkedAt);

    // A refresh within a few seconds of the last scan still uses the cache.
    assert.equal((await get("/api/v1/storage/summary?refresh=true")).body.data.cached, true);

    put(mbtilesDir, "1700000000000-cachecheck000000000000000.mbtiles");
    assert.equal((await get("/api/v1/storage/summary")).body.data.breakdown.orphans.count, first.breakdown.orphans.count, "cached until invalidated");

    storage.invalidateInventory();
    assert.equal((await get("/api/v1/storage/summary")).body.data.breakdown.orphans.count, first.breakdown.orphans.count + 1);
    fs.rmSync(path.join(mbtilesDir, "1700000000000-cachecheck000000000000000.mbtiles"));
  });

  test("concurrent requests share one scan", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => get("/api/v1/storage/summary")));
    const checkedAt = new Set(results.map((res) => res.body.data.checkedAt));
    assert.equal(checkedAt.size, 1);
  });
});

describe("File list", () => {
  test("original and WebP files grouped by tileset, with availability, filters, sort and pagination", async () => {
    const a = await ctx.seedTile({ projectName: "Alpha Files", tileName: "Layout" });
    const b = await ctx.seedTile({ projectName: "Beta Files", tileName: "Drone", status: "INACTIVE" });
    const vector = await ctx.seedTile({ fixture: "pbf", projectName: "Gamma Files", tileName: "Roads" });

    // Simulate a READY WebP for a (a real WebP file is produced in downloads/webp tests).
    const webpName = `${a.fileName.replace(/\.mbtiles$/, "")}.webp-lossless-0123abcd.mbtiles`;
    put(mbtilesDir, webpName, { bytes: 500 });
    await ctx.Tile.updateOne({ _id: a._id }, { webp: { status: "READY", quality: "lossless", fileName: webpName, sourceFileName: a.fileName, fileSize: 500, completedAt: new Date() } });

    // b's original is missing on disk.
    fs.rmSync((await ctx.Tile.findById(b._id).select("+filePath").lean()).filePath);

    const all = (await get("/api/v1/storage/files?search=Files&sort=name")).body.data;
    assert.deepEqual(
      all.files.map((row) => row.projectName),
      ["Alpha Files", "Beta Files", "Gamma Files"],
    );

    const alpha = all.files[0];
    assert.equal(alpha.original.available, true);
    assert.equal(alpha.original.fileName, "original-png.mbtiles");
    assert.equal(alpha.webp.available, true);
    assert.equal(alpha.webp.sizeBytes, 500);
    assert.equal(all.files[2].webp, null, "no WebP section for vector tilesets");
    assert.ok(!JSON.stringify(all).includes(ctx.uploadRoot));

    const missing = (await get("/api/v1/storage/files?search=Files&availability=missing")).body.data.files;
    assert.deepEqual(
      missing.map((row) => row.tileId),
      [String(b._id)],
    );

    const webpOnly = (await get("/api/v1/storage/files?search=Files&kind=webp")).body.data.files;
    assert.deepEqual(
      webpOnly.map((row) => row.tileId),
      [String(a._id)],
    );

    assert.equal((await get("/api/v1/storage/files?search=Files&format=pbf")).body.data.files[0].tileId, String(vector._id));
    assert.equal((await get("/api/v1/storage/files?search=Files&tileStatus=INACTIVE")).body.data.files[0].tileId, String(b._id));

    const page2 = (await get("/api/v1/storage/files?search=Files&sort=name&limit=2&page=2")).body.data;
    assert.equal(page2.meta.totalItems, 3);
    assert.equal(page2.meta.totalPages, 2);
    assert.deepEqual(
      page2.files.map((row) => row.projectName),
      ["Gamma Files"],
    );

    assert.equal((await get("/api/v1/storage/files?sort=bogus")).status, 400);
  });
});

describe("Verification report", () => {
  test("classifies every file and protects anything in use, recent, referenced or unknown", async () => {
    const tile = await ctx.seedTile({ projectName: "Verify" });
    const referenced = (await ctx.Tile.findById(tile._id).select("+filePath").lean()).filePath;

    put(mbtilesDir, "1700000000001-orphanoriginal0000000000.mbtiles");
    put(mbtilesDir, "1700000000002-abc.webp-q90-0badc0de.mbtiles");
    put(mbtilesDir, "1700000000003-recent00000000000000000.mbtiles", { old: false });
    put(mbtilesDir, "notes.txt");
    put(mbtilesDir, `${path.basename(referenced)}-journal`);
    put(mbtilesDir, "1700000000004-gone.mbtiles-wal");
    put(stagingDir, "1700000000005-abandoned.mbtiles");
    put(stagingDir, "1700000000006-x.webp-lossless-12345678.mbtiles");
    const active = put(stagingDir, "1700000000007-uploading.mbtiles");
    storageUtils.markStagedActive(active);

    const downloading = put(mbtilesDir, "1700000000008-downloading00000000000.mbtiles");
    const releaseDownload = fileUsage.acquireFileUse(downloading);

    const retired = put(mbtilesDir, "1700000000009-retired0000000000000000.mbtiles");
    void mbtiles.retireMBTiles(retired, { deleteFile: true, graceMs: 600000 });

    const report = await verification();

    const expectations = {
      "1700000000001-orphanoriginal0000000000.mbtiles": ["orphan-original", true],
      "1700000000002-abc.webp-q90-0badc0de.mbtiles": ["orphan-webp", true],
      "1700000000003-recent00000000000000000.mbtiles": ["orphan-original", false],
      "notes.txt": ["unclassified", false],
      [`${path.basename(referenced)}-journal`]: ["sqlite-side-file", false],
      "1700000000004-gone.mbtiles-wal": ["orphan-side-file", true],
      "1700000000005-abandoned.mbtiles": ["incomplete-upload", true],
      "1700000000006-x.webp-lossless-12345678.mbtiles": ["conversion-partial", true],
      "1700000000007-uploading.mbtiles": ["upload-in-progress", false],
      "1700000000008-downloading00000000000.mbtiles": ["orphan-original", false],
      "1700000000009-retired0000000000000000.mbtiles": ["retired-pending", false],
    };

    for (const [fileName, [category, eligible]] of Object.entries(expectations)) {
      const file = find(report, fileName);
      assert.ok(file, `${fileName} listed`);
      assert.equal(file.category, category, fileName);
      assert.equal(file.eligible, eligible, `${fileName} eligible`);
      if (!eligible) assert.ok(file.protectedReason, `${fileName} has a reason`);
    }

    assert.match(find(report, "1700000000008-downloading00000000000.mbtiles").protectedReason, /downloaded/);
    assert.match(find(report, "1700000000003-recent00000000000000000.mbtiles").protectedReason, /less than/);
    assert.equal(find(report, path.basename(referenced)), undefined, "referenced tileset files are not in the issue list");

    releaseDownload();
    storageUtils.markStagedInactive(active);
  });

  test("records whose files are missing are reported (never deletable)", async () => {
    const tile = await ctx.seedTile({ projectName: "Missing" });
    fs.rmSync((await ctx.Tile.findById(tile._id).select("+filePath").lean()).filePath);

    const report = await verification();
    const missing = report.missingFiles.find((item) => item.tileId === String(tile._id));
    assert.ok(missing);
    assert.equal(missing.kind, "original");
  });
});

describe("Cleanup", () => {
  test("requires explicit confirmation and well-formed plain file names", async () => {
    assert.equal((await cleanup([{ fileName: "a.mbtiles", location: "storage" }], "admin", false)).status, 400);
    assert.equal((await request(ctx.app).post("/api/v1/storage/cleanup").set(ctx.auth("admin")).send({ files: [{ fileName: "a.mbtiles", location: "storage" }] })).status, 400);

    for (const fileName of ["../uploads/x.mbtiles", "/etc/passwd", "a\\b.mbtiles", "sub/a.mbtiles"]) {
      assert.equal((await cleanup([{ fileName, location: "storage" }])).status, 400, fileName);
    }

    assert.equal((await cleanup([{ fileName: "a.mbtiles", location: "elsewhere" }])).status, 400);
    assert.equal((await cleanup([])).status, 400);
  });

  test("deletes only selected eligible files; skips protected ones with reasons; records the result", async () => {
    const tile = await ctx.seedTile({ projectName: "Cleanup" });
    const referenced = (await ctx.Tile.findById(tile._id).select("+filePath").lean()).filePath;

    const orphan = put(mbtilesDir, "1700000000101-cleanmeorphan000000000.mbtiles", { bytes: 4096 });
    put(mbtilesDir, "1700000000101-cleanmeorphan000000000.mbtiles-journal", { bytes: 100 });
    const partial = put(stagingDir, "1700000000102-y.webp-q80-87654321.mbtiles", { bytes: 2048 });
    const unselected = put(mbtilesDir, "1700000000103-notselected00000000000.mbtiles");
    const recent = put(mbtilesDir, "1700000000104-recentcleanup000000000.mbtiles", { old: false });
    const unknown = put(mbtilesDir, "readme.txt");
    const outside = put(ctx.tempRoot, "1700000000101-cleanmeorphan000000000.mbtiles");
    const avatar = put(ctx.uploadRoot, "profile.png");

    const res = await cleanup([
      { fileName: path.basename(orphan), location: "storage" },
      { fileName: path.basename(partial), location: "temporary" },
      { fileName: path.basename(referenced), location: "storage" },
      { fileName: path.basename(recent), location: "storage" },
      { fileName: "readme.txt", location: "storage" },
      { fileName: "profile.png", location: "storage" },
      { fileName: "..", location: "storage" },
      { fileName: "does-not-exist.mbtiles", location: "storage" },
      { fileName: path.basename(orphan), location: "storage" },
    ]);

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const log = res.body.data;

    assert.deepEqual(log.deleted.map((file) => file.fileName).sort(), [path.basename(orphan), path.basename(partial)].sort());
    assert.equal(log.reclaimedBytes, 4096 + 2048);
    assert.equal(log.requestedCount, 8, "duplicates counted once");
    assert.equal(log.skipped.length, 6);
    for (const skipped of log.skipped) assert.ok(skipped.reason, skipped.fileName);

    assert.ok(!fs.existsSync(orphan));
    assert.ok(!fs.existsSync(`${orphan}-journal`), "the orphan's own SQLite side file goes with it");
    assert.ok(!fs.existsSync(partial));
    for (const kept of [referenced, unselected, recent, unknown, outside, avatar]) assert.ok(fs.existsSync(kept), `${kept} kept`);

    // Tiles of the referenced tileset still serve.
    const tileRes = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/0/0/0.png`);
    assert.equal(tileRes.status, 200);

    const history = (await get("/api/v1/storage/cleanup-history")).body.data;
    assert.equal(history[0]._id, log._id);
    assert.equal(history[0].performedByName, "Test admin");
  });

  test("a file that becomes referenced after the review is not deleted (revalidated right before deletion)", async () => {
    const name = "1700000000201-latereference000000000.mbtiles";
    put(mbtilesDir, name);

    const report = await verification();
    assert.equal(find(report, name).eligible, true);

    const tile = await ctx.seedTile({ projectName: "Late" });
    await ctx.Tile.updateOne({ _id: tile._id }, { fileName: name, filePath: path.join(mbtilesDir, name) });

    const res = await cleanup([{ fileName: name, location: "storage" }]);
    assert.equal(res.body.data.deleted.length, 0);
    assert.ok(fs.existsSync(path.join(mbtilesDir, name)));
  });

  test("files that start being downloaded or uploaded after the review are not deleted", async () => {
    const downloading = put(mbtilesDir, "1700000000301-latedownload0000000000.mbtiles");
    const uploading = put(stagingDir, "1700000000302-lateupload.mbtiles");

    const report = await verification();
    assert.equal(find(report, path.basename(downloading)).eligible, true);
    assert.equal(find(report, path.basename(uploading)).eligible, true);

    const release = fileUsage.acquireFileUse(downloading);
    storageUtils.markStagedActive(uploading);

    const res = await cleanup([
      { fileName: path.basename(downloading), location: "storage" },
      { fileName: path.basename(uploading), location: "temporary" },
    ]);
    assert.equal(res.body.data.deleted.length, 0);
    assert.ok(fs.existsSync(downloading) && fs.existsSync(uploading));

    release();
    storageUtils.markStagedInactive(uploading);
  });

  test("only one cleanup runs at a time", async () => {
    const names = Array.from({ length: 30 }, (_, i) => path.basename(put(mbtilesDir, `1700000000400-parallel${String(i).padStart(4, "0")}.mbtiles`)));
    const files = names.map((fileName) => ({ fileName, location: "storage" }));

    const [a, b] = await Promise.all([cleanup(files), cleanup(files)]);
    const statuses = [a.status, b.status].sort();
    assert.ok(statuses[0] === 200 && [200, 409].includes(statuses[1]), statuses.join(","));

    const deleted = [a, b].filter((res) => res.status === 200).reduce((total, res) => total + res.body.data.deleted.length, 0);
    assert.equal(deleted, 30, "each file is deleted exactly once");
  });

  test("nothing is ever deleted automatically: a scan alone leaves all files in place", async () => {
    const name = put(mbtilesDir, "1700000000501-staysput000000000000.mbtiles");
    await verification();
    await get("/api/v1/storage/summary?refresh=true");
    assert.ok(fs.existsSync(name));
  });
});
