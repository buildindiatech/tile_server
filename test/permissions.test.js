import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { setupContext } from "./helpers/context.js";

let ctx;

before(async () => {
  ctx = await setupContext();
});

after(async () => {
  await ctx?.cleanup();
});

describe("Existing role permissions are preserved", () => {
  const matrix = [
    // [description, method, path builder, expected status per role {anon, user, moderator, admin}]
    ["list users", "get", () => "/api/v1/users", { anon: 401, user: 403, moderator: 200, admin: 200 }],
    ["get own profile", "get", () => "/api/v1/users/me", { anon: 401, user: 200, moderator: 200, admin: 200 }],
    ["get user by id", "get", () => `/api/v1/users/${ctx.users.user._id}`, { anon: 401, user: 403, moderator: 200, admin: 200 }],
    ["upload tile (no file)", "post", () => "/api/v1/tiles", { anon: 401, user: 403, moderator: 400, admin: 400 }],
    ["delete unknown tile", "delete", () => "/api/v1/tiles/0123456789abcdef01234567", { anon: 401, user: 403, moderator: 404, admin: 404 }],
    ["patch unknown tile", "patch", () => "/api/v1/tiles/0123456789abcdef01234567", { anon: 401, user: 403, moderator: 404, admin: 404 }],
    ["change user role", "patch", () => `/api/v1/users/${ctx.users.user._id}/role`, { anon: 401, user: 403, moderator: 403, admin: 400 }],
    ["toggle user", "patch", () => "/api/v1/users/0123456789abcdef01234567/toggle", { anon: 401, user: 403, moderator: 403, admin: 404 }],
    ["delete user", "delete", () => "/api/v1/users/0123456789abcdef01234567", { anon: 401, user: 403, moderator: 403, admin: 404 }],
    ["create user (invalid body)", "post", () => "/api/v1/users", { anon: 401, user: 403, moderator: 403, admin: 400 }],
  ];

  for (const [description, method, pathFor, expected] of matrix) {
    for (const [role, status] of Object.entries(expected)) {
      test(`${description}: ${role} -> ${status}`, async () => {
        let req = request(ctx.app)[method](pathFor());

        if (role !== "anon") {
          req = req.set(ctx.auth(role));
        }

        if (method === "patch" && description === "patch unknown tile") {
          req = req.send({ tileName: "x" });
        }

        const res = await req;
        assert.equal(res.status, status, JSON.stringify(res.body));
      });
    }
  }

  test("moderator can upload, rename and delete a tileset", async () => {
    const upload = await request(ctx.app)
      .post("/api/v1/tiles")
      .set(ctx.auth("moderator"))
      .field("projectName", "Mod Project")
      .field("tileName", "Mod Tile")
      .attach("file", ctx.fixtures.png, "mod.mbtiles");
    assert.equal(upload.status, 201);

    const rename = await request(ctx.app).patch(`/api/v1/tiles/${upload.body.data._id}`).set(ctx.auth("moderator")).send({ tileName: "Renamed" });
    assert.equal(rename.status, 200);
    assert.equal(rename.body.data.tileUrl, upload.body.data.tileUrl, "tile URL is stable after edits");

    const remove = await request(ctx.app).delete(`/api/v1/tiles/${upload.body.data._id}`).set(ctx.auth("moderator"));
    assert.equal(remove.status, 200);
  });
});
