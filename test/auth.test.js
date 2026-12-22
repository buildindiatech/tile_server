import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { PASSWORD, setupContext, uniqueIp } from "./helpers/context.js";

let ctx;

before(async () => {
  ctx = await setupContext();
});

after(async () => {
  await ctx?.cleanup();
});

const login = (body, ip) => {
  const req = request(ctx.app).post("/api/v1/auth/login").send(body);
  return ip ? req.set("X-Forwarded-For", ip) : req;
};

describe("Public self-registration is disabled", () => {
  test("POST /auth/register is 403 and creates no account", async () => {
    const res = await request(ctx.app)
      .post("/api/v1/auth/register")
      .set("X-Forwarded-For", uniqueIp())
      .send({ name: "Stranger", email: "stranger@example.com", password: "Str0ngPassw0rd" });

    assert.equal(res.status, 403);
    assert.match(res.body.message, /registration is disabled/i);
    assert.equal(await ctx.User.countDocuments({ email: "stranger@example.com" }), 0);
  });

  test("administrators can still create users", async () => {
    const res = await request(ctx.app)
      .post("/api/v1/users")
      .set(ctx.auth("admin"))
      .send({ name: "New Staff", email: "staff@example.com", password: "Str0ngPassw0rd", role: "user" });

    assert.equal(res.status, 201);
  });
});

describe("Login and rate limiting", () => {
  test("existing users can log in", async () => {
    const res = await login({ email: "admin@example.com", password: PASSWORD }, uniqueIp());

    assert.equal(res.status, 200);
    assert.ok(res.body.data.accessToken);
  });

  test("10 failed logins per IP are allowed, the 11th is 429; another IP is unaffected", async () => {
    const attacker = uniqueIp();

    for (let i = 0; i < 10; i += 1) {
      const res = await login({ email: "admin@example.com", password: "wrong-password" }, attacker);
      assert.equal(res.status, 401, `attempt ${i + 1}`);
    }

    const blocked = await login({ email: "admin@example.com", password: "wrong-password" }, attacker);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.success, false);
    assert.ok(blocked.body.requestId);
    assert.ok(blocked.headers["retry-after"] || blocked.headers.ratelimit || blocked.headers["ratelimit-reset"]);

    // Even the correct password is refused from the blocked IP until the window ends...
    const blockedGood = await login({ email: "admin@example.com", password: PASSWORD }, attacker);
    assert.equal(blockedGood.status, 429);

    // ...but other clients are not affected.
    const other = await login({ email: "admin@example.com", password: PASSWORD }, uniqueIp());
    assert.equal(other.status, 200);
  });

  test("successful logins do not count toward the limit", async () => {
    const ip = uniqueIp();

    for (let i = 0; i < 15; i += 1) {
      const res = await login({ email: "user@example.com", password: PASSWORD }, ip);
      assert.equal(res.status, 200, `login ${i + 1}`);
    }
  });

  test("Cloudflare: CF-Connecting-IP is used only when the request came through a Cloudflare edge", async () => {
    const cfEdge = "173.245.48.10";
    const realClient = "203.0.113.77";

    // Proxy overwrote X-Forwarded-For with the Cloudflare edge address.
    for (let i = 0; i < 10; i += 1) {
      await request(ctx.app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", cfEdge)
        .set("CF-Connecting-IP", realClient)
        .send({ email: "admin@example.com", password: "wrong-password" });
    }

    const blocked = await request(ctx.app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", cfEdge)
      .set("CF-Connecting-IP", realClient)
      .send({ email: "admin@example.com", password: "wrong-password" });
    assert.equal(blocked.status, 429, "the real client behind Cloudflare is limited");

    const otherViaSameEdge = await request(ctx.app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", cfEdge)
      .set("CF-Connecting-IP", "203.0.113.78")
      .send({ email: "admin@example.com", password: PASSWORD });
    assert.equal(otherViaSameEdge.status, 200, "other clients sharing the same edge are not limited");
  });

  test("a forged CF-Connecting-IP from a non-Cloudflare client cannot dodge the limit", async () => {
    const attacker = uniqueIp();

    for (let i = 0; i < 10; i += 1) {
      await request(ctx.app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", attacker)
        .set("CF-Connecting-IP", `192.0.2.${i + 1}`)
        .send({ email: "admin@example.com", password: "wrong-password" });
    }

    const res = await request(ctx.app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", attacker)
      .set("CF-Connecting-IP", "192.0.2.200")
      .send({ email: "admin@example.com", password: "wrong-password" });

    assert.equal(res.status, 429);
  });

  test("register/refresh-token share a separate limiter (30 per window)", async () => {
    const ip = uniqueIp();
    let last;

    for (let i = 0; i < 31; i += 1) {
      last = await request(ctx.app).post("/api/v1/auth/refresh-token").set("X-Forwarded-For", ip).send({ refreshToken: "bogus" });
    }

    assert.equal(last.status, 429);
  });
});

describe("Client IP detection", () => {
  let proxy;

  before(async () => {
    proxy = await import("../src/config/proxy.js");
  });

  const fakeReq = (ip, headers = {}) => ({
    ip,
    get: (name) => headers[name.toLowerCase()],
  });

  test("uses req.ip normally", () => {
    assert.equal(proxy.getClientIp(fakeReq("198.51.100.4")), "198.51.100.4");
  });

  test("uses CF-Connecting-IP only when req.ip is a Cloudflare edge", () => {
    assert.equal(proxy.getClientIp(fakeReq("162.158.1.1", { "cf-connecting-ip": "203.0.113.5" })), "203.0.113.5");
    assert.equal(proxy.getClientIp(fakeReq("2606:4700::1", { "cf-connecting-ip": "2001:db8::5" })), "2001:db8::5");
    assert.equal(proxy.getClientIp(fakeReq("198.51.100.4", { "cf-connecting-ip": "203.0.113.5" })), "198.51.100.4");
  });

  test("ignores an invalid CF-Connecting-IP and normalizes IPv4-mapped IPv6", () => {
    assert.equal(proxy.getClientIp(fakeReq("::ffff:162.158.1.1", { "cf-connecting-ip": "not-an-ip" })), "162.158.1.1");
  });

  test("TRUST_PROXY parsing rejects the unsafe 'true'", () => {
    assert.throws(() => proxy.parseTrustProxy("true"), /unsafe/);
    assert.equal(proxy.parseTrustProxy("false"), false);
    assert.equal(proxy.parseTrustProxy("1"), 1);
    assert.ok(proxy.parseTrustProxy("loopback,cloudflare").includes("173.245.48.0/20"));
    assert.ok(proxy.parseTrustProxy("loopback,cloudflare").includes("loopback"));
  });
});

describe("Safe, consistent error responses", () => {
  test("500s never expose stack traces or internal messages, even in development mode", async () => {
    const saved = ctx.env.NODE_ENV;
    ctx.env.NODE_ENV = "development";

    try {
      // A tileset whose file vanished makes the tile read fail internally.
      const broken = await ctx.seedTile();
      await ctx.Tile.updateOne({ _id: broken._id }, { filePath: "/nonexistent/dir/missing.mbtiles" });

      const res = await request(ctx.app).get(`/api/v1/tiles/${broken._id}/0/0/0.png`);

      assert.equal(res.status, 500);
      assert.deepEqual(Object.keys(res.body).sort(), ["errors", "message", "requestId", "success"]);
      assert.equal(res.body.message, "Internal server error");
      assert.doesNotMatch(JSON.stringify(res.body), /\/nonexistent|at |stack|SQLITE/i);
      assert.equal(res.headers["x-request-id"], res.body.requestId);
    } finally {
      ctx.env.NODE_ENV = saved;
    }
  });

  test("4xx errors keep their message, have no stack, include a requestId", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/0/0/0.png");

    assert.equal(res.status, 404);
    assert.equal(res.body.message, "Tile not found");
    assert.equal("stack" in res.body, false);
    assert.ok(res.body.requestId);
  });

  test("malformed JSON is a 400, not a 500", async () => {
    const res = await request(ctx.app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", uniqueIp())
      .set("Content-Type", "application/json")
      .send('{"email": ');

    assert.equal(res.status, 400);
    assert.equal(res.body.message, "Malformed JSON request body");
  });

  test("unknown routes are a JSON 404", async () => {
    const res = await request(ctx.app).get("/no/such/route");

    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
  });

  test("auth responses are never cacheable", async () => {
    const res = await login({ email: "user@example.com", password: PASSWORD }, uniqueIp());

    assert.equal(res.headers["cache-control"], "private, no-store");
  });
});
