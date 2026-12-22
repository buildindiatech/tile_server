import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";

let ctx;

const SENSITIVE = /mongodb|127\.0\.0\.1|localhost|\/tmp|\/var|\/Users|uploads|ECONN|Error|stack|version/i;

before(async () => {
  ctx = await setupContext();
});

after(async () => {
  await ctx?.cleanup();
});

describe("Liveness and readiness", () => {
  test("GET /health/live is 200 and minimal", async () => {
    const res = await request(ctx.app).get("/api/v1/health/live");

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "ok" });
    assert.equal(res.headers["cache-control"], "private, no-store");
  });

  test("GET /health/ready is 200 when MongoDB and storage are available", async () => {
    const res = await request(ctx.app).get("/api/v1/health/ready");

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "ok", checks: { app: "ok", database: "ok", storage: "ok" } });
    assert.doesNotMatch(JSON.stringify(res.body), SENSITIVE);
  });

  test("readiness is 503 when storage is not writable (no paths revealed)", async () => {
    const dir = path.join(ctx.uploadRoot, "mbtiles");
    fs.chmodSync(dir, 0o500);

    try {
      const res = await request(ctx.app).get("/api/v1/health/ready");

      assert.equal(res.status, 503);
      assert.equal(res.body.status, "unavailable");
      assert.equal(res.body.checks.storage, "unavailable");
      assert.equal(res.body.checks.database, "ok");
      assert.doesNotMatch(JSON.stringify(res.body), SENSITIVE);
    } finally {
      fs.chmodSync(dir, 0o755);
    }

    assert.equal((await request(ctx.app).get("/api/v1/health/ready")).status, 200);
  });

  test("readiness is 503 when MongoDB is unreachable, liveness stays 200", async () => {
    await ctx.mongoose.disconnect();

    try {
      const ready = await request(ctx.app).get("/api/v1/health/ready");
      const live = await request(ctx.app).get("/api/v1/health/live");

      assert.equal(ready.status, 503);
      assert.equal(ready.body.checks.database, "unavailable");
      assert.doesNotMatch(JSON.stringify(ready.body), SENSITIVE);
      assert.equal(live.status, 200);
    } finally {
      await ctx.mongoose.connect(process.env.MONGO_URI);
    }

    assert.equal((await request(ctx.app).get("/api/v1/health/ready")).status, 200);
  });

  test("readiness is 503 while shutting down", async () => {
    const lifecycle = await import("../src/utils/lifecycle.js");
    const app = ctx.app;

    // Shutdown is one-way, so check it last in this file through a throwaway flag flip.
    lifecycle.markShuttingDown();
    const res = await request(app).get("/api/v1/health/ready");

    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { status: "unavailable", checks: { app: "shutting_down" } });
    assert.equal(res.headers.connection, "close", "clients are asked not to reuse the connection");
  });
});

describe("Existing health endpoint and trusted-proxy diagnostic", () => {
  test("legacy GET /api/v1 health check is unchanged", async () => {
    const res = await request(ctx.app).get("/api/v1");

    assert.equal(res.status, 200);
    assert.equal(res.body.message, "API is healthy");
  });

  test("proxy-check is admin-only and reports how the server sees the caller", async () => {
    assert.equal((await request(ctx.app).get("/api/v1/health/proxy-check")).status, 401);
    assert.equal((await request(ctx.app).get("/api/v1/health/proxy-check").set(ctx.auth("moderator"))).status, 403);

    const res = await request(ctx.app)
      .get("/api/v1/health/proxy-check")
      .set(ctx.auth("admin"))
      .set("X-Forwarded-For", "203.0.113.50, 162.158.10.10")
      .set("X-Forwarded-Proto", "https");

    assert.equal(res.status, 200);
    assert.equal(res.body.clientIp, "203.0.113.50");
    assert.equal(res.body.viaCloudflare, false);
    assert.equal(res.body.protocol, "https");
    assert.equal(res.headers["cache-control"], "private, no-store");
  });
});
