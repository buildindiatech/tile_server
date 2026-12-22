import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";
import { buildMBTiles, defaultMetadata, tileBytes } from "./helpers/fixtures.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ctx;
let server;
let bigFile;

const stagingFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, ".staging"));
const storedFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, "mbtiles"));

before(async () => {
  // 0.05 MB upload limit for this file only.
  ctx = await setupContext({ MAX_MBTILES_UPLOAD_MB: "0.05" });
  server = ctx.app.listen(0);

  bigFile = await buildMBTiles(path.join(ctx.tempRoot, "big.mbtiles"), {
    metadata: defaultMetadata("png"),
    tiles: Array.from({ length: 30 }, (_, i) => ({ z: 6, x: i, y: 1, data: tileBytes.png("x".repeat(4000) + i) })),
  });
  assert.ok(fs.statSync(bigFile).size > 0.05 * 1048576, "fixture is above the limit");
});

after(async () => {
  server?.close();
  await ctx?.cleanup();
});

describe("Upload size limit and aborted uploads", () => {
  test("a file over MAX_MBTILES_UPLOAD_MB is rejected with 413 and a clear message; nothing is kept", async () => {
    const res = await request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin")).field("projectName", "Big").field("tileName", "Big").attach("file", bigFile, "big.mbtiles");

    assert.equal(res.status, 413);
    assert.equal(res.body.message, "The file is larger than the 0.05 MB upload limit.");
    await sleep(100);
    assert.deepEqual(stagingFiles(), []);
    assert.deepEqual(storedFiles(), []);
  });

  test("an upload aborted by the client mid-transfer leaves nothing in staging or storage", async () => {
    const boundary = "----abortboundary";
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="partial.mbtiles"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const partial = fs.readFileSync(bigFile).subarray(0, 20000);

    const req = http.request({
      host: "127.0.0.1",
      port: server.address().port,
      path: "/api/v1/tiles",
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.tokens.admin}`, "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": head.length + partial.length + 50000 },
    });
    req.on("error", () => {});
    req.write(head);
    req.write(partial);
    await sleep(200);
    assert.equal(stagingFiles().length, 1, "the partial upload was being written to staging");

    req.destroy();
    await sleep(300);

    assert.deepEqual(stagingFiles(), [], "partial upload removed");
    assert.deepEqual(storedFiles(), []);
  });
});
