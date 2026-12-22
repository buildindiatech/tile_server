import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";
import { buildMBTiles, buildValid, defaultMetadata, tileBytes } from "./helpers/fixtures.js";

const GRACE_MS = 300;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ctx;
let dir;
let counter = 0;

const file = (name = "f") => {
  counter += 1;
  return path.join(dir, `${name}-${counter}.mbtiles`);
};

const stagingDir = () => path.join(ctx.uploadRoot, ".staging");
const storageDir = () => path.join(ctx.uploadRoot, "mbtiles");
const stagingFiles = () => fs.readdirSync(stagingDir());
const storedFiles = () => fs.readdirSync(storageDir()).sort();

const binary = (res, done) => {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

const getTile = (tile, zxy = "1/0/0") => request(ctx.app).get(tile.tileUrl.replace("{z}/{x}/{y}", zxy)).buffer(true).parse(binary);

const uploadAs = (filePath, fields = { projectName: "Lifecycle", tileName: "Tile" }) => {
  let req = request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin"));
  for (const [key, value] of Object.entries(fields)) req = req.field(key, value);
  return req.attach("file", filePath, "upload.mbtiles");
};

const replace = (id, filePath, fields = {}) => {
  let req = request(ctx.app).patch(`/api/v1/tiles/${id}`).set(ctx.auth("moderator"));
  for (const [key, value] of Object.entries(fields)) req = req.field(key, value);
  return req.attach("file", filePath, "replacement.mbtiles");
};

/** Uploads a PNG tileset whose tiles carry `tag`, returning the created record. */
const createTileset = async (tag) => {
  const res = await uploadAs(await buildValid(file(tag), "png", { tag }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
};

const recordWithPath = (id) => ctx.Tile.findById(id).select("+filePath").lean();

const settleStaging = async () => {
  await sleep(50);
  assert.deepEqual(stagingFiles(), [], "staging must be empty");
};

before(async () => {
  ctx = await setupContext({ FILE_RETIRE_GRACE_MS: String(GRACE_MS) });
  dir = path.join(ctx.tempRoot, "lifecycle-fixtures");
  fs.mkdirSync(dir, { recursive: true });
});

after(async () => {
  await ctx?.cleanup();
});

describe("Failed uploads leave no files behind", () => {
  let snapshot;

  beforeEach(async () => {
    snapshot = { stored: storedFiles(), records: await ctx.Tile.countDocuments() };
  });

  const assertUnchanged = async () => {
    await settleStaging();
    assert.deepEqual(storedFiles(), snapshot.stored);
    assert.equal(await ctx.Tile.countDocuments(), snapshot.records);
  };

  test("missing required field (Joi) after a valid file was received", async () => {
    const res = await uploadAs(await buildValid(file(), "png"), { projectName: "Only project" });

    assert.equal(res.status, 400);
    await assertUnchanged();
  });

  test("wrong extension", async () => {
    const res = await request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin")).field("projectName", "P").field("tileName", "T").attach("file", Buffer.from("x"), "map.zip");

    assert.equal(res.status, 400);
    await assertUnchanged();
  });

  test("invalid MBTiles", async () => {
    const res = await uploadAs(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [] }));

    assert.equal(res.status, 400);
    await assertUnchanged();
  });

  test("database failure after the file was moved into storage", async () => {
    const original = ctx.Tile.create;
    ctx.Tile.create = async () => {
      throw new Error("simulated database outage");
    };

    try {
      const res = await uploadAs(await buildValid(file(), "png"));

      assert.equal(res.status, 500);
      assert.equal(res.body.message, "Internal server error");
    } finally {
      ctx.Tile.create = original;
    }

    await assertUnchanged();
  });

  test("replacement for an unknown tileset", async () => {
    const res = await replace("0123456789abcdef01234567", await buildValid(file(), "png"));

    assert.equal(res.status, 404);
    await assertUnchanged();
  });
});

describe("File replacement is failure-safe", () => {
  test("invalid replacement: 400, original file and record untouched, same tiles served", async () => {
    const tile = await createTileset("orig-a");
    const beforeRecord = await recordWithPath(tile._id);
    const beforeBytes = (await getTile(tile)).body;

    const res = await replace(tile._id, await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.unknown() }] }));

    assert.equal(res.status, 400);
    assert.deepEqual(await recordWithPath(tile._id), beforeRecord);
    assert.ok(fs.existsSync(beforeRecord.filePath));
    assert.deepEqual((await getTile(tile)).body, beforeBytes);
    await settleStaging();
  });

  test("database failure during replacement: new file removed, original kept and served", async () => {
    const tile = await createTileset("orig-b");
    const beforeRecord = await recordWithPath(tile._id);
    const storedBefore = storedFiles();

    const original = ctx.Tile.findByIdAndUpdate;
    ctx.Tile.findByIdAndUpdate = () => {
      throw new Error("simulated database outage");
    };

    try {
      const res = await replace(tile._id, await buildValid(file(), "png", { tag: "new-b" }));
      assert.equal(res.status, 500);
    } finally {
      ctx.Tile.findByIdAndUpdate = original;
    }

    assert.deepEqual(storedFiles(), storedBefore, "the new file was rolled back");
    assert.deepEqual(await recordWithPath(tile._id), beforeRecord);
    assert.deepEqual((await getTile(tile)).body, tileBytes.png("orig-bz1"));
    await settleStaging();
  });

  test("successful replacement: same id and URL, new tiles, old file deleted after the grace period", async () => {
    const tile = await createTileset("orig-c");
    const oldPath = (await recordWithPath(tile._id)).filePath;

    const res = await replace(tile._id, await buildValid(file(), "png", { tag: "new-c" }));

    assert.equal(res.status, 200);
    assert.equal(res.body.data._id, tile._id);
    assert.equal(res.body.data.tileUrl, tile.tileUrl);
    assert.deepEqual((await getTile(tile)).body, tileBytes.png("new-cz1"));

    assert.ok(fs.existsSync(oldPath), "old file is kept during the grace period");
    await sleep(GRACE_MS + 400);
    assert.ok(!fs.existsSync(oldPath), "old file is deleted after the grace period");
    assert.ok(fs.existsSync((await recordWithPath(tile._id)).filePath));
  });

  test("format change is refused (409) unless confirmed; the original keeps serving", async () => {
    const tile = await createTileset("orig-d");
    const beforeRecord = await recordWithPath(tile._id);

    const refused = await replace(tile._id, await buildValid(file(), "jpg"));

    assert.equal(refused.status, 409);
    assert.match(refused.body.message, /served as \.png.*JPG tiles.*break existing links/);
    assert.equal(refused.body.errors[0].code, "FORMAT_CHANGE");
    assert.equal(refused.body.errors[0].currentFormat, "png");
    assert.equal(refused.body.errors[0].newFormat, "jpg");
    assert.deepEqual(await recordWithPath(tile._id), beforeRecord);
    assert.equal((await getTile(tile)).status, 200);
    await settleStaging();

    const confirmed = await replace(tile._id, await buildValid(file(), "jpg"), { allowFormatChange: "true" });

    assert.equal(confirmed.status, 200);
    assert.match(confirmed.body.data.tileUrl, /\.jpg$/);
    assert.equal((await getTile(confirmed.body.data)).headers["content-type"], "image/jpeg");
    assert.equal((await getTile(tile)).status, 400, "the old .png URL no longer matches");
  });

  test("jpg and jpeg are the same format: the existing URL spelling is kept", async () => {
    const res = await uploadAs(await buildValid(file(), "jpeg"));
    const tile = res.body.data;
    assert.match(tile.tileUrl, /\.jpeg$/);

    const replaced = await replace(tile._id, await buildValid(file(), "jpg", { tag: "jpg-spelling" }));

    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.data.tileUrl, tile.tileUrl);
    assert.equal(replaced.body.data.format, "jpeg");
  });

  test("metadata-only edits never touch the file", async () => {
    const tile = await createTileset("orig-e");
    const beforeRecord = await recordWithPath(tile._id);

    const res = await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send({ tileName: "Renamed", status: "INACTIVE" });

    assert.equal(res.status, 200);
    assert.equal((await recordWithPath(tile._id)).filePath, beforeRecord.filePath);
    assert.ok(fs.existsSync(beforeRecord.filePath));
  });
});

describe("Concurrent tile requests during replacement and deletion", () => {
  test("during a replacement every request gets the old or the new tile, never an error", async () => {
    const tile = await createTileset("conc-old");
    const oldBytes = tileBytes.png("conc-oldz1");
    const newBytes = tileBytes.png("conc-newz1");
    const replacement = await buildValid(file(), "png", { tag: "conc-new" });

    const burst = () => Array.from({ length: 25 }, () => getTile(tile));
    const requests = [...burst()];
    const replacing = replace(tile._id, replacement);
    requests.push(...burst());

    const replaced = await replacing;
    requests.push(...burst());
    const responses = await Promise.all(requests);

    assert.equal(replaced.status, 200);

    for (const res of responses) {
      assert.equal(res.status, 200);
      assert.ok(res.body.equals(oldBytes) || res.body.equals(newBytes), "body is the old or the new tile");
    }

    assert.deepEqual((await getTile(tile)).body, newBytes, "after the replacement, the new tile is served");
  });

  test("requests that read the old path just before the switch still succeed", async () => {
    const tile = await createTileset("conc-slow");
    const oldPath = (await recordWithPath(tile._id)).filePath;
    const mbtiles = await import("../src/utils/mbtiles.js");

    // Simulate a request that looked up the old path, then the replacement lands, then it reads.
    const replaced = await replace(tile._id, await buildValid(file(), "png", { tag: "conc-slow-new" }));
    assert.equal(replaced.status, 200);

    const late = await mbtiles.readTile(oldPath, 1, 0, 0);
    assert.deepEqual(late.data, tileBytes.png("conc-slowz1"));
  });

  test("a request whose file vanished retries with the current record", async () => {
    const tile = await createTileset("conc-retry");
    const oldPath = (await recordWithPath(tile._id)).filePath;

    const replaced = await replace(tile._id, await buildValid(file(), "png", { tag: "conc-retry-new" }));
    assert.equal(replaced.status, 200);
    await sleep(GRACE_MS + 400);
    assert.ok(!fs.existsSync(oldPath));

    // Point the record back at the deleted file and immediately forward again, as a racing reader would see it.
    const current = (await recordWithPath(tile._id)).filePath;
    const original = ctx.Tile.findById;
    let calls = 0;
    ctx.Tile.findById = function patched(...args) {
      calls += 1;
      const query = original.apply(this, args);
      if (calls === 1) {
        const exec = query.exec.bind(query);
        query.exec = async () => {
          const doc = await exec();
          doc.filePath = oldPath;
          return doc;
        };
      }
      return query;
    };

    try {
      const res = await getTile(tile);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, tileBytes.png("conc-retry-newz1"));
      assert.equal(calls, 2, "looked up once more after the missing file");
    } finally {
      ctx.Tile.findById = original;
    }

    assert.ok(fs.existsSync(current));
  });

  test("during a deletion requests get the tile or 404, never an error; the file is removed afterwards", async () => {
    const tile = await createTileset("conc-del");
    const filePath = (await recordWithPath(tile._id)).filePath;

    const requests = Array.from({ length: 25 }, () => getTile(tile));
    const deleting = request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"));
    requests.push(...Array.from({ length: 25 }, () => getTile(tile)));

    assert.equal((await deleting).status, 200);
    const responses = await Promise.all(requests);

    for (const res of responses) {
      assert.ok([200, 404].includes(res.status), `unexpected ${res.status}`);
    }

    assert.equal((await getTile(tile)).status, 404);
    await sleep(GRACE_MS + 400);
    assert.ok(!fs.existsSync(filePath));
  });

  test("two simultaneous replacements: one wins, and neither leaves an orphan file", async () => {
    const tile = await createTileset("race");
    const { findOrphans } = await import("../src/utils/orphans.js");

    const [a, b] = await Promise.all([replace(tile._id, await buildValid(file(), "png", { tag: "race-a" })), replace(tile._id, await buildValid(file(), "png", { tag: "race-b" }))]);

    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    await sleep(GRACE_MS + 400);

    const report = await findOrphans({ Tile: ctx.Tile, mbtilesDir: storageDir(), stagingDir: stagingDir() });
    assert.equal(report.totals.unreferencedFiles, 0, JSON.stringify(report.unreferencedFiles));
    assert.equal(report.totals.missingFiles, 0);

    const served = (await getTile(tile)).body;
    assert.ok(served.equals(tileBytes.png("race-az1")) || served.equals(tileBytes.png("race-bz1")));
  });
});

describe("Staging sweep and dry-run orphan report", () => {
  test("abandoned staged uploads older than the limit are removed; recent ones are kept", async () => {
    const storage = await import("../src/utils/storage.js");
    const oldStaged = path.join(stagingDir(), "abandoned.mbtiles");
    const freshStaged = path.join(stagingDir(), "in-progress.mbtiles");

    fs.writeFileSync(oldStaged, "x");
    fs.writeFileSync(freshStaged, "x");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldStaged, twoHoursAgo, twoHoursAgo);

    assert.equal(await storage.sweepStaging(60 * 60 * 1000), 1);
    assert.ok(!fs.existsSync(oldStaged));
    assert.ok(fs.existsSync(freshStaged));
    fs.rmSync(freshStaged);
  });

  test("orphan report lists unreferenced files, missing files and staged leftovers, and deletes nothing", async () => {
    const stray = path.join(storageDir(), "1700000000000-deadbeefdeadbeefdeadbeef.mbtiles");
    const staged = path.join(stagingDir(), "leftover.mbtiles");
    fs.copyFileSync(ctx.fixtures.png, stray);
    fs.writeFileSync(staged, "partial");
    const ghost = await ctx.seedTile({ projectName: "Ghost" });
    fs.rmSync(ghost.filePath);

    const before = storedFiles();
    const script = spawnSync(process.execPath, ["src/scripts/find-orphans.js", "--json"], { env: process.env, encoding: "utf8" });

    assert.equal(script.status, 0, script.stderr);
    const report = JSON.parse(script.stdout);

    assert.deepEqual(
      report.unreferencedFiles.map((item) => item.fileName),
      [path.basename(stray)],
    );
    assert.deepEqual(
      report.missingFiles.map((item) => item.tileId),
      [String(ghost._id)],
    );
    assert.ok(report.stagingFiles.some((item) => item.fileName === "leftover.mbtiles"));

    assert.deepEqual(storedFiles(), before, "dry run: nothing deleted");
    assert.ok(fs.existsSync(stray));
    assert.ok(fs.existsSync(staged));

    const text = spawnSync(process.execPath, ["src/scripts/find-orphans.js"], { env: process.env, encoding: "utf8" });
    assert.match(text.stdout, /dry run - nothing was deleted/);
    assert.match(text.stdout, /Unreferenced files:\s+1/);

    fs.rmSync(stray);
    fs.rmSync(staged);
    await ctx.Tile.deleteOne({ _id: ghost._id });
  });
});
