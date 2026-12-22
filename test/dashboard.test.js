/**
 * Phase 4: dashboard overview, settings, System Health details, tile list filters
 * and sorting, user management (server-side pagination, filters, admin profile edit).
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { PASSWORD, setupContext } from "./helpers/context.js";

let ctx;
const ids = {};

const get = (url, role = "admin") => request(ctx.app).get(url).set(ctx.auth(role));

before(async () => {
  ctx = await setupContext();

  ids.pngReady = (await ctx.seedTile({ projectName: "Overview A", tileName: "Ready" }))._id;
  ids.pngQueued = (await ctx.seedTile({ projectName: "Overview B", tileName: "Queued" }))._id;
  ids.pngFailed = (await ctx.seedTile({ projectName: "Overview C", tileName: "Failed", status: "INACTIVE" }))._id;
  ids.pngLegacy = (await ctx.seedTile({ projectName: "Overview D", tileName: "Legacy" }))._id;
  ids.vector = (await ctx.seedTile({ fixture: "pbf", projectName: "Overview E", tileName: "Vector" }))._id;

  const ready = await ctx.Tile.findById(ids.pngReady);
  await ctx.Tile.updateOne(
    { _id: ids.pngReady },
    {
      webp: {
        status: "READY",
        quality: "lossless",
        fileName: "x.webp-lossless-00000000.mbtiles",
        sourceFileName: ready.fileName,
        fileSize: 300,
        originalBytes: 1000,
        convertedBytes: 740,
        savingsPercent: 26,
        queuedAt: new Date(Date.now() - 5000),
        completedAt: new Date(),
      },
    },
  );
  await ctx.Tile.updateOne({ _id: ids.pngQueued }, { "webp.status": "QUEUED", "webp.queuedAt": new Date() });
  await ctx.Tile.updateOne({ _id: ids.pngFailed }, { "webp.status": "FAILED", "webp.error": "Not enough free disk space", "webp.queuedAt": new Date(Date.now() - 1000), "webp.failedAt": new Date() });
  // A record created before Phase 3: no webp sub-document at all.
  await ctx.Tile.collection.updateOne({ _id: ids.pngLegacy }, { $unset: { webp: "" } });
});

after(async () => {
  await ctx?.cleanup();
});

describe("Overview", () => {
  test("counts come from real data; storage only for admins; never paths or secrets", async () => {
    const res = await get("/api/v1/dashboard/overview");
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "private, no-store");
    const data = res.body.data;

    assert.equal(data.tilesets.total, 5);
    assert.equal(data.tilesets.active, 4);
    assert.equal(data.tilesets.inactive, 1);
    assert.deepEqual(data.tilesets.byFormat, { png: 4, pbf: 1 });

    assert.deepEqual(data.webp.states, { NOT_GENERATED: 1, QUEUED: 1, PROCESSING: 0, READY: 1, FAILED: 1 });
    assert.equal(data.files.webpCount, 1);
    assert.equal(data.files.webpBytes, 300);
    assert.equal(data.webp.tileDataSavingsPercent, 26);
    assert.equal(data.webp.extraStorageBytes, 300, "WebP files add storage; they do not replace the originals");
    assert.equal(data.files.originalCount, 5);
    assert.ok(data.files.originalBytes > 0);

    assert.equal(data.recentUploads[0].projectName, "Overview E", "newest first");
    const activity = data.recentConversions.map((item) => new Date(item.lastActivity).getTime());
    assert.deepEqual(activity, [...activity].sort((x, y) => y - x), "latest activity first");
    assert.deepEqual(data.recentConversions.map((item) => item.projectName).sort(), ["Overview A", "Overview B", "Overview C"]);
    assert.deepEqual(data.health, { server: "ok", database: "ok", storage: "ok", webpWorker: "stopped" });

    assert.ok(data.storage.volume.totalBytes > 0);
    assert.ok(!JSON.stringify(data).includes(ctx.uploadRoot));
    assert.ok(!/mongodb:\/\/|secret/i.test(JSON.stringify(data)));
  });

  test("moderators and users get the overview without server storage details; anonymous is 401", async () => {
    for (const role of ["moderator", "user"]) {
      const res = await get("/api/v1/dashboard/overview", role);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.storage, null);
      assert.equal(res.body.data.tilesets.total, 5);
    }

    assert.equal((await request(ctx.app).get("/api/v1/dashboard/overview")).status, 401);
  });

  test("settings expose the upload limit and WebP qualities only", async () => {
    const res = await get("/api/v1/dashboard/settings", "moderator");
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.data).sort(), ["maxUploadMb", "webpQualities", "webpWorkerEnabled"]);
    assert.equal(res.body.data.maxUploadMb, 500);
  });
});

describe("System Health details", () => {
  test("admin only; states and counts without sensitive details", async () => {
    assert.equal((await request(ctx.app).get("/api/v1/health/details")).status, 401);
    assert.equal((await get("/api/v1/health/details", "moderator")).status, 403);
    assert.equal((await get("/api/v1/health/details", "user")).status, 403);

    const res = await get("/api/v1/health/details");
    assert.equal(res.status, 200);
    const body = res.body;

    assert.equal(body.server.status, "ok");
    assert.equal(body.database.status, "ok");
    assert.equal(body.storage.status, "ok");
    assert.equal(body.storage.writable, true);
    assert.equal(body.webpWorker.status, "stopped", "the worker is not started in tests");
    assert.deepEqual(body.conversions, { queued: 1, processing: 0, failed: 1, stalled: 0 });

    const text = JSON.stringify(body);
    for (const forbidden of [ctx.uploadRoot, ctx.tempRoot, "mongodb://", "test-access-secret", "test-refresh-secret", process.version]) {
      assert.ok(!text.includes(forbidden), `must not contain ${forbidden}`);
    }
  });

  test("a stalled running job (heartbeat older than the lease) is reported", async () => {
    await ctx.Tile.updateOne({ _id: ids.pngQueued }, { "webp.status": "PROCESSING", "webp.heartbeatAt": new Date(Date.now() - 60 * 60 * 1000) });
    const res = await get("/api/v1/health/details");
    assert.equal(res.body.conversions.processing, 1);
    assert.equal(res.body.conversions.stalled, 1);
    await ctx.Tile.updateOne({ _id: ids.pngQueued }, { "webp.status": "QUEUED", "webp.heartbeatAt": null });
  });

  test("the existing public readiness endpoint is unchanged", async () => {
    const res = await request(ctx.app).get("/api/v1/health/ready");
    assert.deepEqual(res.body, { status: "ok", checks: { app: "ok", database: "ok", storage: "ok" } });
  });
});

describe("Tile list filters and sorting", () => {
  const names = async (query, role = "admin") => (await get(`/api/v1/tiles?search=Overview&${query}`, role)).body.data.tiles.map((tile) => tile.tileName);

  test("filter by format, status and WebP state (records without a webp field count as not generated)", async () => {
    assert.deepEqual(await names("format=pbf"), ["Vector"]);
    assert.deepEqual((await names("format=png&sort=name")).sort(), ["Failed", "Legacy", "Queued", "Ready"]);
    assert.deepEqual(await names("webpStatus=NOT_GENERATED&format=png"), ["Legacy"]);
    assert.deepEqual(await names("webpStatus=READY"), ["Ready"]);
    assert.deepEqual(await names("webpStatus=ACTIVE_JOBS"), ["Queued"]);
    assert.deepEqual(await names("status=INACTIVE"), ["Failed"]);
  });

  test("sorting, stable pagination and validation", async () => {
    assert.deepEqual(await names("sort=name"), ["Failed", "Legacy", "Queued", "Ready", "Vector"]);
    assert.deepEqual(await names("sort=oldest"), ["Ready", "Queued", "Failed", "Legacy", "Vector"]);

    const page1 = await names("sort=name&limit=2&page=1");
    const page2 = await names("sort=name&limit=2&page=2");
    const page3 = await names("sort=name&limit=2&page=3");
    assert.deepEqual([...page1, ...page2, ...page3], ["Failed", "Legacy", "Queued", "Ready", "Vector"]);

    assert.equal((await get("/api/v1/tiles?sort=random")).status, 400);
    assert.equal((await get("/api/v1/tiles?webpStatus=DONE")).status, 400);
    assert.equal((await get("/api/v1/tiles?format=gif")).status, 400);
  });

  test("anonymous callers: WebP filter ignored, INACTIVE still hidden, public fields only", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles?search=Overview&webpStatus=READY&sort=name");
    assert.equal(res.status, 200);
    const tiles = res.body.data.tiles;
    assert.deepEqual(
      tiles.map((tile) => tile.tileName),
      ["Legacy", "Queued", "Ready", "Vector"],
    );
    for (const tile of tiles) {
      assert.equal("webp" in tile, false);
      assert.equal("fileName" in tile, false);
    }
  });
});

describe("User management", () => {
  before(async () => {
    for (let i = 1; i <= 14; i += 1) {
      await ctx.User.create({ name: `Listed ${String(i).padStart(2, "0")}`, email: `listed${i}@example.com`, password: PASSWORD, role: i % 3 ? "user" : "moderator", isActive: i % 5 !== 0 });
    }
  });

  test("server-side pagination returns every user across pages", async () => {
    const seen = new Set();
    let total;

    for (let page = 1; page <= 3; page += 1) {
      const res = await get(`/api/v1/users?search=Listed&limit=5&page=${page}&sort=name`);
      assert.equal(res.status, 200);
      total = res.body.data.meta.totalItems;
      res.body.data.users.forEach((user) => seen.add(user.email));
    }

    assert.equal(total, 14);
    assert.equal(seen.size, 14);
  });

  test("filters by role and status; sorts by name", async () => {
    const inactive = (await get("/api/v1/users?search=Listed&status=inactive&limit=100")).body.data.users;
    assert.deepEqual(inactive.map((user) => user.name).sort(), ["Listed 05", "Listed 10"]);

    const moderators = (await get("/api/v1/users?search=Listed&role=moderator&status=active&sort=name&limit=100")).body.data.users;
    assert.deepEqual(
      moderators.map((user) => user.name),
      ["Listed 03", "Listed 06", "Listed 09", "Listed 12"],
    );

    assert.equal((await get("/api/v1/users?status=maybe")).status, 400);
  });

  test("moderators can still list users (unchanged); only admins edit profiles", async () => {
    assert.equal((await get("/api/v1/users", "moderator")).status, 200);
    assert.equal((await get("/api/v1/users", "user")).status, 403);

    const target = await ctx.User.findOne({ email: "listed1@example.com" });
    const url = `/api/v1/users/${target._id}`;

    assert.equal((await request(ctx.app).patch(url).send({ name: "X" })).status, 401);
    assert.equal((await request(ctx.app).patch(url).set(ctx.auth("user")).send({ name: "X" })).status, 403);
    assert.equal((await request(ctx.app).patch(url).set(ctx.auth("moderator")).send({ name: "X" })).status, 403);

    const ok = await request(ctx.app).patch(url).set(ctx.auth("admin")).send({ name: "Renamed Person", email: "Renamed@Example.com" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.name, "Renamed Person");
    assert.equal(ok.body.data.email, "renamed@example.com");
    assert.equal(ok.body.data.role, target.role, "role unchanged");
    assert.equal("password" in ok.body.data, false);

    // Password unchanged: the user still signs in with the old one.
    const signIn = await request(ctx.app).post("/api/v1/auth/login").set("X-Forwarded-For", "198.51.100.77").send({ email: "renamed@example.com", password: PASSWORD });
    assert.equal(signIn.status, 200);
  });

  test("profile edit validation: duplicate email 409, empty body 400, unknown 404, role/password not editable here", async () => {
    const target = await ctx.User.findOne({ email: "listed2@example.com" });
    const url = `/api/v1/users/${target._id}`;

    assert.equal((await request(ctx.app).patch(url).set(ctx.auth("admin")).send({ email: "admin@example.com" })).status, 409);
    assert.equal((await request(ctx.app).patch(url).set(ctx.auth("admin")).send({})).status, 400);
    assert.equal((await request(ctx.app).patch("/api/v1/users/0123456789abcdef01234567").set(ctx.auth("admin")).send({ name: "Nobody" })).status, 404);

    const sneaky = await request(ctx.app).patch(url).set(ctx.auth("admin")).send({ name: "Still User", role: "admin", password: "Hacked123!" });
    assert.equal(sneaky.status, 200);
    const stored = await ctx.User.findById(target._id).select("+password");
    assert.equal(stored.role, target.role);
    assert.ok(await stored.comparePassword(PASSWORD));
  });

  test("PATCH /users/me still updates only the caller's own profile", async () => {
    const res = await request(ctx.app).patch("/api/v1/users/me").set(ctx.auth("user")).send({ name: "Self Edited" });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.email, "user@example.com");
  });
});
