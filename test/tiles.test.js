import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { PNG_TILE_0_0_0, PNG_TILE_1_0_0, PBF_TILE_RAW, setupContext } from "./helpers/context.js";

const TILE_URL_TEMPLATE = /^\/api\/v1\/tiles\/([0-9a-f]{24})\/\{z\}\/\{x\}\/\{y\}\.png$/;
const INTERNAL_FIELDS = ["fileName", "filePath", "originalFileName", "uploadedBy", "__v"];

let ctx;
let active;
let inactive;
let vector;

before(async () => {
  ctx = await setupContext();
  active = await ctx.seedTile({ projectName: "Rajpath Enclave", tileName: "Phase (1) [north]" });
  inactive = await ctx.seedTile({ status: "INACTIVE", projectName: "Hidden Project", tileName: "Hidden Tile" });
  vector = await ctx.seedTile({ fixture: "pbf", projectName: "Vector Project", tileName: "Roads" });
});

after(async () => {
  await ctx?.cleanup();
});

describe("PNG tile URL contract", () => {
  test("upload returns the existing relative XYZ template and the tile is served from it", async () => {
    const res = await request(ctx.app)
      .post("/api/v1/tiles")
      .set(ctx.auth("moderator"))
      .field("projectName", "Contract Project")
      .field("tileName", "Contract Tile")
      .attach("file", ctx.fixtures.png, "contract.mbtiles");

    assert.equal(res.status, 201);

    const match = res.body.data.tileUrl.match(TILE_URL_TEMPLATE);
    assert.ok(match, `unexpected tileUrl ${res.body.data.tileUrl}`);
    assert.equal(match[1], res.body.data._id);
    assert.equal(res.body.data.format, "png");

    const tileRes = await request(ctx.app).get(res.body.data.tileUrl.replace("{z}/{x}/{y}", "1/0/0"));

    assert.equal(tileRes.status, 200);
    assert.deepEqual(tileRes.body, PNG_TILE_1_0_0);
  });

  test("XYZ coordinates: y is flipped to the MBTiles TMS row (1/0/0 exists, 1/0/1 is empty)", async () => {
    const hit = await request(ctx.app).get(`/api/v1/tiles/${active._id}/1/0/0.png`);
    const empty = await request(ctx.app).get(`/api/v1/tiles/${active._id}/1/0/1.png`);

    assert.equal(hit.status, 200);
    assert.deepEqual(hit.body, PNG_TILE_1_0_0);
    assert.equal(empty.status, 204);
  });

  test("successful PNG tile: content type, caching and validators are unchanged", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/0/0/0.png`);

    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["cache-control"], "public, max-age=3600");
    assert.ok(res.headers.etag);
    assert.ok(res.headers["last-modified"]);
    assert.deepEqual(res.body, PNG_TILE_0_0_0);
  });

  test("HEAD on a tile works", async () => {
    const res = await request(ctx.app).head(`/api/v1/tiles/${active._id}/0/0/0.png`);

    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/png");
  });

  test("vector tile keeps application/x-protobuf with gzip Content-Encoding", async () => {
    const res = await request(ctx.app)
      .get(`/api/v1/tiles/${vector._id}/0/0/0.pbf`)
      .buffer(true)
      .parse((response, done) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => done(null, Buffer.concat(chunks)));
      });

    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "application/x-protobuf");
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.deepEqual(res.body, PBF_TILE_RAW); // supertest transparently gunzips
  });

  test("empty tile returns 204 with no body", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/2/3/3.png`);

    assert.equal(res.status, 204);
    assert.equal(res.text, "");
  });

  test("wrong extension is still rejected with 400", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/0/0/0.jpg`);

    assert.equal(res.status, 400);
    assert.match(res.body.message, /served as \.png/);
  });

  test("INACTIVE tileset: tiles are 404", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${inactive._id}/0/0/0.png`);

    assert.equal(res.status, 404);
  });

  test("nonexistent tileset: tiles and TileJSON are 404", async () => {
    const missing = "0123456789abcdef01234567";

    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${missing}/0/0/0.png`)).status, 404);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${missing}/tilejson.json`)).status, 404);
  });

  test("invalid id and out-of-range zoom are 400", async () => {
    assert.equal((await request(ctx.app).get("/api/v1/tiles/not-an-id/0/0/0.png")).status, 400);
    assert.equal((await request(ctx.app).get(`/api/v1/tiles/${active._id}/25/0/0.png`)).status, 400);
  });
});

describe("TileJSON", () => {
  test("uses PUBLIC_BASE_URL for absolute https tile URLs", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${active._id}/tilejson.json`);

    assert.equal(res.status, 200);
    assert.equal(res.body.tilejson, "3.0.0");
    assert.deepEqual(res.body.tiles, [`https://tiles.test.example/api/v1/tiles/${active._id}/{z}/{x}/{y}.png`]);
  });

  test("without PUBLIC_BASE_URL, the scheme comes from the trusted proxy's X-Forwarded-Proto", async () => {
    const saved = ctx.env.PUBLIC_BASE_URL;
    ctx.env.PUBLIC_BASE_URL = "";

    try {
      const res = await request(ctx.app)
        .get(`/api/v1/tiles/${active._id}/tilejson.json`)
        .set("Host", "tile.example.org")
        .set("X-Forwarded-Proto", "https");

      assert.equal(res.status, 200);
      assert.equal(res.body.tiles[0], `https://tile.example.org/api/v1/tiles/${active._id}/{z}/{x}/{y}.png`);
    } finally {
      ctx.env.PUBLIC_BASE_URL = saved;
    }
  });

  test("vector TileJSON includes vector_layers", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${vector._id}/tilejson.json`);

    assert.equal(res.status, 200);
    assert.equal(res.body.vector_layers[0].id, "roads");
  });

  test("INACTIVE tileset TileJSON is 404", async () => {
    const res = await request(ctx.app).get(`/api/v1/tiles/${inactive._id}/tilejson.json`);

    assert.equal(res.status, 404);
  });
});

describe("Tile metadata: public vs dashboard", () => {
  test("public list excludes INACTIVE tilesets and internal fields", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles?limit=100");

    assert.equal(res.status, 200);
    const ids = res.body.data.tiles.map((tile) => tile._id);

    assert.ok(ids.includes(String(active._id)));
    assert.ok(!ids.includes(String(inactive._id)));

    for (const tile of res.body.data.tiles) {
      for (const field of INTERNAL_FIELDS) {
        assert.equal(field in tile, false, `public list leaked ${field}`);
      }
      assert.equal(tile.status, "ACTIVE");
    }
  });

  test("public list ignores status=INACTIVE", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles?status=INACTIVE");

    assert.equal(res.status, 200);
    assert.ok(res.body.data.tiles.every((tile) => tile.status === "ACTIVE"));
  });

  test("public detail hides internal fields and treats INACTIVE as not found", async () => {
    const ok = await request(ctx.app).get(`/api/v1/tiles/${active._id}`);
    const hidden = await request(ctx.app).get(`/api/v1/tiles/${inactive._id}`);

    assert.equal(ok.status, 200);
    for (const field of INTERNAL_FIELDS) {
      assert.equal(field in ok.body.data, false, `public detail leaked ${field}`);
    }
    assert.equal(hidden.status, 404);
  });

  test("metadata responses are never cacheable", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles");

    assert.equal(res.headers["cache-control"], "private, no-store");
    assert.match(res.headers.vary, /Authorization/);
  });

  for (const role of ["admin", "moderator", "user"]) {
    test(`signed-in ${role} (dashboard) still sees INACTIVE tilesets with full details`, async () => {
      const list = await request(ctx.app).get("/api/v1/tiles?limit=100").set(ctx.auth(role));
      const detail = await request(ctx.app).get(`/api/v1/tiles/${inactive._id}`).set(ctx.auth(role));

      assert.equal(list.status, 200);
      assert.ok(list.body.data.tiles.some((tile) => tile._id === String(inactive._id)));
      assert.equal(detail.status, 200);
      assert.equal(detail.body.data.originalFileName, "original-png.mbtiles");
      assert.equal("filePath" in detail.body.data, false);
    });
  }

  test("dashboard can still filter by status", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles?status=INACTIVE").set(ctx.auth("admin"));

    assert.equal(res.status, 200);
    assert.ok(res.body.data.tiles.length >= 1);
    assert.ok(res.body.data.tiles.every((tile) => tile.status === "INACTIVE"));
  });

  test("an invalid or expired token on metadata is 401, not a silent public view", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles").set("Authorization", "Bearer not-a-token");

    assert.equal(res.status, 401);
  });
});

describe("Search input", () => {
  const specials = ["(", ")", "[", "*", "+", "?", "\\", "a.c", "^$", "(a+)+$", "{1,2}", "|", "%", "' OR 1=1"];

  for (const term of specials) {
    test(`tile search with ${JSON.stringify(term)} does not error`, async () => {
      const res = await request(ctx.app).get("/api/v1/tiles").query({ search: term });

      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
  }

  test("special characters match literally", async () => {
    const literal = await request(ctx.app).get("/api/v1/tiles").query({ search: "Phase (1) [north]" });
    const pattern = await request(ctx.app).get("/api/v1/tiles").query({ search: "R.jpath" });

    assert.equal(literal.body.data.tiles.length, 1);
    assert.equal(literal.body.data.tiles[0]._id, String(active._id));
    assert.equal(pattern.body.data.tiles.length, 0, "'.' must not act as a wildcard");
  });

  test("search longer than 100 characters is rejected with 400", async () => {
    const res = await request(ctx.app).get("/api/v1/tiles").query({ search: "x".repeat(101) });

    assert.equal(res.status, 400);
  });

  test("user search escapes special characters and is length-limited", async () => {
    const special = await request(ctx.app).get("/api/v1/users").query({ search: "(" }).set(ctx.auth("admin"));
    const literal = await request(ctx.app).get("/api/v1/users").query({ search: "admin@example.com" }).set(ctx.auth("admin"));
    const tooLong = await request(ctx.app).get("/api/v1/users").query({ search: "y".repeat(101) }).set(ctx.auth("admin"));

    assert.equal(special.status, 200);
    assert.equal(literal.status, 200);
    assert.equal(literal.body.data.users.length, 1);
    assert.equal(tooLong.status, 400);
  });
});

