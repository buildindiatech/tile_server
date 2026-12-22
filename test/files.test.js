import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";

const binaryParser = (res, done) => {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

let ctx;
let active;
let inactive;

before(async () => {
  ctx = await setupContext();
  active = await ctx.seedTile();
  inactive = await ctx.seedTile({ status: "INACTIVE" });
});

after(async () => {
  await ctx?.cleanup();
});

describe("Raw MBTiles files are not public", () => {
  test("direct /uploads/mbtiles/<fileName> is 404 (ACTIVE and INACTIVE)", async () => {
    for (const tile of [active, inactive]) {
      const res = await request(ctx.app).get(`/uploads/mbtiles/${tile.fileName}`);

      assert.equal(res.status, 404);
      assert.notEqual(res.headers["content-type"], "application/octet-stream");
    }
  });

  test("encoding, case and traversal variants are 404 too", async () => {
    const name = active.fileName;
    const variants = [
      `/uploads/mbtiles/${name}`,
      `/UPLOADS/MBTILES/${name}`,
      `/uploads/MbTiles/${name}`,
      `/uploads/%6dbtiles/${name}`,
      `/uploads/mbtiles%2f${name}`,
      `/uploads/mbtiles%2F${name}`,
      `/uploads//mbtiles/${name}`,
      `/uploads/./mbtiles/${name}`,
      `/uploads/x/../mbtiles/${name}`,
      `/uploads/%2e%2e/uploads/mbtiles/${name}`,
      `/uploads/mbtiles/`,
      `/uploads/mbtiles`,
      `/uploads/`,
    ];

    for (const url of variants) {
      const res = await request(ctx.app).get(url);

      assert.equal(res.status, 404, `${url} returned ${res.status}`);
    }
  });

  test("an .mbtiles file placed in the upload root is still not served", async () => {
    fs.copyFileSync(ctx.fixtures.png, path.join(ctx.uploadRoot, "stray.mbtiles"));

    const res = await request(ctx.app).get("/uploads/stray.mbtiles");

    assert.equal(res.status, 404);
  });

  test("raw files stay blocked even with a valid admin token", async () => {
    const res = await request(ctx.app).get(`/uploads/mbtiles/${active.fileName}`).set(ctx.auth("admin"));

    assert.equal(res.status, 404);
  });
});

describe("Avatars keep working", () => {
  test("avatar upload returns /uploads/<file> and that file is publicly served", async () => {
    const imageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );

    const upload = await request(ctx.app)
      .post("/api/v1/users/me/avatar")
      .set(ctx.auth("user"))
      .attach("avatar", imageBytes, { filename: "me.png", contentType: "image/png" });

    assert.equal(upload.status, 200);
    assert.match(upload.body.data.avatar, /^\/uploads\/me-\d+-\d+\.png$/);

    const served = await request(ctx.app).get(upload.body.data.avatar).buffer(true).parse(binaryParser);

    assert.equal(served.status, 200);
    assert.equal(served.headers["content-type"], "image/png");
    assert.deepEqual(served.body, imageBytes);
  });
});

describe("Admin-only original file download", () => {
  test("admin downloads the exact original file with a safe name and no caching", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`).set(ctx.auth("admin")).buffer(true).parse(binaryParser);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, fs.readFileSync(active.filePath));
    assert.match(res.headers["content-disposition"], /attachment; filename="original-png\.mbtiles"/);
    assert.equal(res.headers["cache-control"], "private, no-store");
  });

  test("admin can download an INACTIVE tileset", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${inactive._id}/download`).set(ctx.auth("admin")).buffer(true).parse(binaryParser);

    assert.equal(res.status, 200);
  });

  test("anonymous is 401; moderator and user are 403", async () => {
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`)).status, 401);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`).set(ctx.auth("moderator"))).status, 403);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`).set(ctx.auth("user"))).status, 403);
  });

  test("download is not reachable from untrusted websites via CORS", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`).set("Origin", "https://evil.example").set(ctx.auth("admin"));

    assert.equal(res.headers["access-control-allow-origin"], undefined);
  });

  test("unknown tileset or missing file is 404", async () => {
    const missing = await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/download").set(ctx.auth("admin"));
    assert.equal(missing.status, 404);

    const orphan = await ctx.seedTile();
    fs.rmSync(orphan.filePath);

    const gone = await request(ctx.app).get(`/api/v1/tiles/${orphan._id}/download`).set(ctx.auth("admin"));
    assert.equal(gone.status, 404);
    assert.equal(gone.body.message, "Original file not found");
  });
});
