import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { setupContext } from "./helpers/context.js";

let ctx;
let active;

before(async () => {
  ctx = await setupContext();
  active = await ctx.seedTile();
});

after(async () => {
  await ctx?.cleanup();
});

const ANY_SITE = "https://any-third-party-site.example";
const TRUSTED = "https://construction.ravplot.com";

describe("Public map endpoints: open to any website, no credentials", () => {
  const paths = () => [`/api/v1/tiles/${active._id}/0/0/0.png`, `/api/v1/tiles/${active._id}/tilejson.json`];

  test("GET from any origin: ACAO *, no credentials, CORP cross-origin, no Vary: Origin", async () => {
    for (const url of paths()) {
      const res = await request(ctx.app).get(url).set("Origin", ANY_SITE);

      assert.equal(res.status, 200, url);
      assert.equal(res.headers["access-control-allow-origin"], "*");
      assert.equal(res.headers["access-control-allow-credentials"], undefined);
      assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
      assert.doesNotMatch(res.headers.vary || "", /Origin/i);
    }
  });

  test("GET without Origin (desktop GIS, <img>, curl) has the same shareable headers", async () => {
    const res = await request(ctx.app).get(paths()[0]);

    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
  });

  test("preflight from any origin succeeds (204) and allows the requested headers", async () => {
    const res = await request(ctx.app)
      .options(paths()[0])
      .set("Origin", ANY_SITE)
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "authorization, x-custom");

    assert.equal(res.status, 204);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.match(res.headers["access-control-allow-methods"], /GET/);
    assert.equal(res.headers["access-control-allow-headers"], "authorization, x-custom");
    assert.equal(res.headers["access-control-max-age"], "86400");
  });

  test("errors on public map endpoints (404 INACTIVE/unknown) are readable cross-origin", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles/0123456789abcdef01234567/0/0/0.png").set("Origin", ANY_SITE);

    assert.equal(res.status, 404);
    assert.equal(res.headers["access-control-allow-origin"], "*");
  });

  test("empty tile (204) also carries the public CORS headers", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/2/3/3.png`).set("Origin", ANY_SITE);

    assert.equal(res.status, 204);
    assert.equal(res.headers["access-control-allow-origin"], "*");
  });
});

describe("Administrative APIs: trusted origins only", () => {
  test("trusted origin gets its own origin echoed with credentials", async () => {
    const res = await request(ctx.app).get("/api/v1/users/me").set("Origin", TRUSTED).set(ctx.auth("admin"));

    assert.equal(res.status, 200);
    assert.equal(res.headers["access-control-allow-origin"], TRUSTED);
    assert.equal(res.headers["access-control-allow-credentials"], "true");
  });

  test("disallowed origin: no CORS headers and no HTTP 500 (GET and preflight)", async () => {
    const get = await request(ctx.app).get("/api/v1/tiles").set("Origin", ANY_SITE);
    const preflight = await request(ctx.app)
      .options("/api/v1/auth/login")
      .set("Origin", ANY_SITE)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type");

    assert.equal(get.status, 200);
    assert.equal(get.headers["access-control-allow-origin"], undefined);
    assert.ok(preflight.status < 500, `preflight returned ${preflight.status}`);
    assert.equal(preflight.headers["access-control-allow-origin"], undefined);
  });

  test("trusted preflight for login is allowed", async () => {
    const res = await request(ctx.app)
      .options("/api/v1/auth/login")
      .set("Origin", TRUSTED)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type");

    assert.equal(res.status, 204);
    assert.equal(res.headers["access-control-allow-origin"], TRUSTED);
  });

  test("tile list, upload and download are not opened to every website", async () => {
    const list = await request(ctx.app).get("/api/v1/tiles").set("Origin", ANY_SITE);
    const download = await request(ctx.app).get(`/api/v1/tiles/${active._id}/download`).set("Origin", ANY_SITE);

    assert.equal(list.headers["access-control-allow-origin"], undefined);
    assert.equal(download.headers["access-control-allow-origin"], undefined);
  });

  test("admin APIs keep helmet's same-origin CORP", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles");

    assert.equal(res.headers["cross-origin-resource-policy"], "same-origin");
  });
});

describe("Trusted-origin rules (preserved from the pre-existing src/app.js change)", () => {
  let corsModule;

  before(async () => {
    corsModule = await import("../src/config/cors.js");
  });

  const cases = [
    ["http://localhost:5173", true],
    ["http://localhost:5174", true],
    ["http://localhost:3000", true],
    ["https://tile.thebi.tech", true],
    ["https://testconst.thebi.tech", true],
    ["https://construction.ravplot.com", true],
    ["https://bi.ravplot.com", true],
    ["https://ravplot.com", true],
    ["https://app.ravgis.com", true],
    ["https://buildindiarealty.com", true],
    ["http://construction.ravplot.com", false],
    ["https://evilravplot.com", false],
    ["https://ravplot.com.evil.example", false],
    ["https://evil.example", false],
    ["http://localhost:9999", false],
    ["null", false],
    ["", false],
  ];

  for (const [origin, expected] of cases) {
    test(`${origin || "<empty>"} -> ${expected ? "trusted" : "not trusted"}`, () => {
      assert.equal(corsModule.isTrustedOrigin(origin), expected);
    });
  }

  test("CORS_ALLOWED_ORIGINS / CORS_ALLOWED_DOMAINS can replace the defaults", () => {
    const matcher = corsModule.createOriginMatcher({ origins: ["https://only.example"], domains: ["corp.example"] });

    assert.equal(matcher("https://only.example"), true);
    assert.equal(matcher("https://gis.corp.example"), true);
    assert.equal(matcher("https://construction.ravplot.com"), false);
  });
});
