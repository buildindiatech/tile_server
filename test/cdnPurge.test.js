/**
 * Cloudflare cache invalidation (Phase 5A) against a local mock of the Cloudflare API:
 * which changes purge, what is sent, retries, failure handling and the off switch.
 * No request leaves the machine.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import request from "supertest";

import { setupContext } from "./helpers/context.js";
import { buildValid } from "./helpers/fixtures.js";

const ZONE = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-purge-token";

let ctx;
let mock;
let cdn;
let webp;
const calls = [];
const planned = []; // responses to send next: { status, body, headers }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForCalls = async (count, timeoutMs = 5000) => {
  const start = Date.now();
  while (calls.length < count && Date.now() - start < timeoutMs) await sleep(10);
  return calls.length;
};

before(async () => {
  mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(body || "{}") });
      const next = planned.shift() ?? { status: 200, body: { success: true, errors: [], result: { id: ZONE } } };
      res.writeHead(next.status, { "content-type": "application/json", ...next.headers });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));

  ctx = await setupContext({
    CLOUDFLARE_PURGE_ENABLED: "true",
    CLOUDFLARE_ZONE_ID: ZONE,
    CLOUDFLARE_API_TOKEN: TOKEN,
    CLOUDFLARE_PURGE_METHOD: "prefix",
    CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${mock.address().port}/client/v4`,
    CLOUDFLARE_PURGE_RETRY_BASE_MS: "20",
    CLOUDFLARE_PURGE_REPEAT_AFTER_MS: "0",
  });
  cdn = await import("../src/utils/cdnPurge.js");
  webp = await import("../src/modules/tile/webp.service.js");
});

after(async () => {
  await ctx.cleanup();
  await new Promise((resolve) => mock.close(resolve));
});

beforeEach(() => {
  calls.length = 0;
  planned.length = 0;
  Object.assign(ctx.env, { CLOUDFLARE_PURGE_ENABLED: true, CLOUDFLARE_PURGE_METHOD: "prefix", CLOUDFLARE_PURGE_REPEAT_AFTER_MS: 0 });
});

const prefixFor = (tile) => `tiles.test.example/api/v1/tiles/${tile._id}/`;
const patch = (tile, body) => request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).send(body);

describe("Which changes purge the tileset's public URLs", () => {
  test("deactivation and activation: one targeted prefix purge each, with the zone token", async () => {
    const tile = await ctx.seedTile();

    assert.equal((await patch(tile, { status: "INACTIVE" })).status, 200);
    assert.equal(await waitForCalls(1), 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, `/client/v4/zones/${ZONE}/purge_cache`);
    assert.equal(calls[0].authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(calls[0].body, { prefixes: [prefixFor(tile)] });

    assert.equal((await patch(tile, { status: "ACTIVE" })).status, 200);
    assert.equal(await waitForCalls(2), 2);
    assert.deepEqual(calls[1].body, { prefixes: [prefixFor(tile)] });
  });

  test("metadata change (TileJSON name), file replacement and deletion each purge", async () => {
    const tile = await ctx.seedTile();

    assert.equal((await patch(tile, { tileName: "Renamed" })).status, 200);
    assert.equal(await waitForCalls(1), 1);

    const replacement = await buildValid(`${ctx.tempRoot}/replacement-${Date.now()}.mbtiles`, "png");
    const replaced = await request(ctx.app).patch(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin")).attach("file", replacement, "replacement.mbtiles");
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(await waitForCalls(2), 2);

    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"))).status, 200);
    assert.equal(await waitForCalls(3), 3);
    assert.ok(calls.every((call) => JSON.stringify(call.body) === JSON.stringify({ prefixes: [prefixFor(tile)] })));
  });

  test("WebP ready and WebP removal purge; queueing a conversion does not", async () => {
    const tile = await ctx.seedTile();

    assert.equal((await request(ctx.app).post(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("admin")).send({})).status, 202);
    await sleep(100);
    assert.equal(calls.length, 0, "queued: nothing public changed yet");

    assert.equal(await webp.runNextWebpJob(), "ready");
    assert.equal(await waitForCalls(1), 1);

    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("admin"))).status, 200);
    assert.equal(await waitForCalls(2), 2);
    assert.deepEqual(calls[1].body, { prefixes: [prefixFor(tile)] });
  });

  test("uploads, reads and tile requests never purge", async () => {
    const tile = await ctx.seedTile();
    const upload = await request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin")).field("projectName", "P").field("tileName", "T").attach("file", ctx.fixtures.png, "new.mbtiles");
    assert.equal(upload.status, 201);
    await request(ctx.app).get(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"));
    await request(ctx.app).get(`/api/v1/tiles/${tile._id}/0/0/0.png`);
    await sleep(100);
    assert.equal(calls.length, 0);
  });

  test("the whole zone is never purged", () => {
    for (const method of ["prefix", "tags", "urls"]) {
      ctx.env.CLOUDFLARE_PURGE_METHOD = method;
      for (const body of cdn.purgeBodiesFor("0123456789abcdef01234567")) assert.equal(body.purge_everything, undefined);
    }
  });
});

describe("Delivery: merging, retries and failures", () => {
  test("purges requested together for one tileset are merged into one request", async () => {
    cdn.purgeTileset("0123456789abcdef01234567", "a");
    cdn.purgeTileset("0123456789abcdef01234567", "b");
    await waitForCalls(1);
    await sleep(100);
    assert.equal(calls.length, 1);
  });

  test("HTTP 5xx and 429 (Retry-After) are retried until success", async () => {
    planned.push({ status: 500, body: { success: false, errors: [{ code: 10000, message: "error" }] } });
    planned.push({ status: 429, body: { success: false, errors: [] }, headers: { "retry-after": "1" } });
    const succeededBefore = cdn.getCdnPurgeStatus().succeeded;

    const start = Date.now();
    cdn.purgeTileset("0123456789abcdef01234568", "test");
    assert.equal(await waitForCalls(3), 3);
    await sleep(50);
    assert.ok(Date.now() - start >= 1000, "waited for Retry-After");
    assert.equal(cdn.getCdnPurgeStatus().succeeded, succeededBefore + 1);
    assert.equal(cdn.getCdnPurgeStatus().status, "ok");
  });

  test("a rejected purge is not retried, is reported in System Health, and never fails the API change", async () => {
    planned.push({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } });
    const tile = await ctx.seedTile();

    assert.equal((await patch(tile, { status: "INACTIVE" })).status, 200);
    await waitForCalls(1);
    await sleep(100);
    assert.equal(calls.length, 1);

    const health = await request(ctx.app).get("/api/v1/health/details").set(ctx.auth("admin"));
    assert.equal(health.status, 200);
    assert.equal(health.body.cdnCache.status, "failing");
    assert.equal(health.body.cdnCache.lastError, "HTTP 403");
    assert.ok(!JSON.stringify(health.body).includes(TOKEN) && !JSON.stringify(health.body).includes(ZONE), "no secrets in health output");
  });

  test("a network failure is retried up to CLOUDFLARE_PURGE_MAX_ATTEMPTS, then logged as failed", async () => {
    const base = ctx.env.CLOUDFLARE_API_BASE_URL;
    ctx.env.CLOUDFLARE_API_BASE_URL = "http://127.0.0.1:9/client/v4"; // nothing listens on port 9
    const failedBefore = cdn.getCdnPurgeStatus().failed;
    try {
      cdn.purgeTileset("0123456789abcdef01234569", "test");
      const start = Date.now();
      while (cdn.getCdnPurgeStatus().failed === failedBefore && Date.now() - start < 5000) await sleep(20);
      assert.equal(cdn.getCdnPurgeStatus().failed, failedBefore + 1);
      assert.equal(cdn.getCdnPurgeStatus().lastError, "network");
    } finally {
      ctx.env.CLOUDFLARE_API_BASE_URL = base;
    }
  });

  test("an optional second purge follows after CLOUDFLARE_PURGE_REPEAT_AFTER_MS", async () => {
    ctx.env.CLOUDFLARE_PURGE_REPEAT_AFTER_MS = 100;
    cdn.purgeTileset("0123456789abcdef0123456a", "test");
    assert.equal(await waitForCalls(2), 2);
    await sleep(250);
    assert.equal(calls.length, 2, "repeated once, not in a loop");
  });

  test("disabled: nothing is sent", async () => {
    ctx.env.CLOUDFLARE_PURGE_ENABLED = false;
    const tile = await ctx.seedTile();
    assert.equal((await patch(tile, { status: "INACTIVE" })).status, 200);
    assert.equal((await request(ctx.app).delete(`/api/v1/tiles/${tile._id}`).set(ctx.auth("admin"))).status, 200);
    await sleep(100);
    assert.equal(calls.length, 0);
    assert.equal(cdn.getCdnPurgeStatus().status, "disabled");
  });
});

describe("Purge methods and public URL compatibility", () => {
  test("tags: tile and TileJSON responses carry Cache-Tag; the purge sends the tag", async () => {
    ctx.env.CLOUDFLARE_PURGE_METHOD = "tags";
    const tile = await ctx.seedTile();

    const res = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/0/0/0.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-tag"], `tileset-${tile._id}`);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${tile._id}/tilejson.json`)).headers["cache-tag"], `tileset-${tile._id}`);

    await patch(tile, { status: "INACTIVE" });
    await waitForCalls(1);
    assert.deepEqual(calls[0].body, { tags: [`tileset-${tile._id}`] });
  });

  test("urls: purges the TileJSON URLs (tiles expire by max-age)", () => {
    ctx.env.CLOUDFLARE_PURGE_METHOD = "urls";
    assert.deepEqual(cdn.purgeBodiesFor("0123456789abcdef01234567"), [
      {
        files: [
          "https://tiles.test.example/api/v1/tiles/0123456789abcdef01234567/tilejson.json",
          "https://tiles.test.example/api/v1/tiles/0123456789abcdef01234567/tilejson.json?format=webp",
        ],
      },
    ]);
  });

  test("PNG and WebP tile URLs and their cache headers are unchanged; no Cache-Tag unless the tags method is used", async () => {
    const tile = await ctx.seedTile();
    assert.equal(tile.tileUrl, `/api/v1/tiles/${tile._id}/{z}/{x}/{y}.png`);

    const png = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/0/0/0.png`);
    assert.equal(png.status, 200);
    assert.equal(png.headers["content-type"], "image/png");
    assert.equal(png.headers["cache-control"], "public, max-age=3600");
    assert.equal(png.headers["access-control-allow-origin"], "*");
    assert.equal(png.headers["cache-tag"], undefined);

    await request(ctx.app).post(`/api/v1/tiles/${tile._id}/webp`).set(ctx.auth("admin")).send({});
    assert.equal(await webp.runNextWebpJob(), "ready");
    const webpTile = await request(ctx.app).get(`/api/v1/tiles/${tile._id}/0/0/0.webp`);
    assert.equal(webpTile.status, 200);
    assert.equal(webpTile.headers["content-type"], "image/webp");
    assert.equal(webpTile.headers["cache-control"], "public, max-age=3600");

    const missing = await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/0/0/0.png");
    assert.equal(missing.status, 404);
    assert.match(missing.headers["cache-control"], /no-store/);
  });
});
