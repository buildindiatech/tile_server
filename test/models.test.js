/**
 * Regression tests for behaviour that depends on Mongoose / the MongoDB driver:
 * save middleware (password hashing), find-and-update return values, error
 * mapping (validation, cast, duplicate key) and the absence of deprecation
 * warnings. Written before the Mongoose 8 -> 9 upgrade (Phase 2.1).
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import request from "supertest";

import { PASSWORD, setupContext, uniqueIp } from "./helpers/context.js";

let ctx;
let errors;

const login = (email, password) => request(ctx.app).post("/api/v1/auth/login").set("X-Forwarded-For", uniqueIp()).send({ email, password });

/** Captures Mongoose/driver deprecation warnings emitted while fn runs. */
const captureWarnings = async (fn) => {
  const captured = [];
  const onWarning = (warning) => captured.push(String(warning?.message || warning));
  const originalWarn = console.warn;

  process.on("warning", onWarning);
  console.warn = (...args) => captured.push(args.join(" "));

  try {
    await fn();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("warning", onWarning);
    console.warn = originalWarn;
  }

  return captured.filter((message) => /mongoose|mongodb|deprecat/i.test(message));
};

before(async () => {
  ctx = await setupContext();
  errors = await import("../src/middlewares/error.middleware.js");
});

after(async () => {
  await ctx?.cleanup();
});

describe("User save middleware (password hashing)", () => {
  test("a new user's password is stored as a bcrypt hash and verifies", async () => {
    const user = await ctx.User.findOne({ email: "admin@example.com" }).select("+password");

    assert.match(user.password, /^\$2[aby]\$12\$/);
    assert.notEqual(user.password, PASSWORD);
    assert.equal(await user.comparePassword(PASSWORD), true);
    assert.equal(await user.comparePassword("wrong"), false);
  });

  test("users created through the admin API are hashed and can log in", async () => {
    const created = await request(ctx.app)
      .post("/api/v1/users")
      .set(ctx.auth("admin"))
      .send({ name: "Hash Check", email: "hash-check@example.com", password: "Str0ngPassw0rd", role: "user" });

    assert.equal(created.status, 201);
    assert.equal("password" in created.body.data, false);
    assert.equal((await login("hash-check@example.com", "Str0ngPassw0rd")).status, 200);
  });

  test("saving without a password change does not re-hash (toggle status keeps login working)", async () => {
    const before = (await ctx.User.findOne({ email: "hash-check@example.com" }).select("+password")).password;
    const target = await ctx.User.findOne({ email: "hash-check@example.com" });

    assert.equal((await request(ctx.app).patch(`/api/v1/users/${target._id}/toggle`).set(ctx.auth("admin"))).status, 200);
    assert.equal((await request(ctx.app).patch(`/api/v1/users/${target._id}/toggle`).set(ctx.auth("admin"))).status, 200);

    const after = (await ctx.User.findOne({ email: "hash-check@example.com" }).select("+password")).password;
    assert.equal(after, before);
    assert.equal((await login("hash-check@example.com", "Str0ngPassw0rd")).status, 200);
  });

  test("change-password re-hashes, sets passwordChangedAt and revokes the refresh token", async () => {
    const signIn = await login("hash-check@example.com", "Str0ngPassw0rd");
    const token = signIn.body.data.accessToken;

    const changed = await request(ctx.app)
      .patch("/api/v1/auth/change-password")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", uniqueIp())
      .send({ currentPassword: "Str0ngPassw0rd", newPassword: "N3wPassw0rdX" });

    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const stored = await ctx.User.findOne({ email: "hash-check@example.com" }).select("+password +passwordChangedAt +refreshToken");
    assert.match(stored.password, /^\$2[aby]\$12\$/);
    assert.ok(stored.passwordChangedAt instanceof Date);
    assert.equal(stored.refreshToken, null);

    assert.equal((await login("hash-check@example.com", "Str0ngPassw0rd")).status, 401);
    assert.equal((await login("hash-check@example.com", "N3wPassw0rdX")).status, 200);
  });
});

describe("Refresh token persistence (document save + select)", () => {
  test("login stores the refresh token; refresh rotates it; logout clears it", async () => {
    const signIn = await login("user@example.com", PASSWORD);
    const firstRefresh = signIn.headers["set-cookie"].find((cookie) => cookie.startsWith("refreshToken=")).split(";")[0].split("=")[1];

    const stored = await ctx.User.findOne({ email: "user@example.com" }).select("+refreshToken");
    assert.equal(stored.refreshToken, firstRefresh);

    // JWTs have 1-second resolution: wait so the rotated token differs from the first one.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const refreshed = await request(ctx.app).post("/api/v1/auth/refresh-token").set("X-Forwarded-For", uniqueIp()).send({ refreshToken: firstRefresh });
    assert.equal(refreshed.status, 200);
    assert.ok(refreshed.body.data.accessToken);

    const reuse = await request(ctx.app).post("/api/v1/auth/refresh-token").set("X-Forwarded-For", uniqueIp()).send({ refreshToken: firstRefresh });
    assert.equal(reuse.status, 401, "the old refresh token is revoked after rotation");

    const logout = await request(ctx.app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${refreshed.body.data.accessToken}`);
    assert.equal(logout.status, 200);
    assert.equal((await ctx.User.findOne({ email: "user@example.com" }).select("+refreshToken")).refreshToken, null);
  });

  test("serialized users never contain password or refresh token", async () => {
    const res = await request(ctx.app).get("/api/v1/users").set(ctx.auth("admin"));

    for (const user of res.body.data.users) {
      assert.equal("password" in user, false);
      assert.equal("refreshToken" in user, false);
      assert.equal("__v" in user, false);
    }
  });
});

describe("Find-and-update return values", () => {
  test("profile update returns the updated document", async () => {
    const res = await request(ctx.app).patch("/api/v1/users/me").set(ctx.auth("moderator")).send({ name: "Renamed Moderator" });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, "Renamed Moderator");
  });

  test("role update returns the updated document", async () => {
    const target = await ctx.User.create({ name: "Role Target", email: "role-target@example.com", password: "Str0ngPassw0rd", role: "user" });
    const res = await request(ctx.app).patch(`/api/v1/users/${target._id}/role`).set(ctx.auth("admin")).send({ role: "moderator" });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.role, "moderator");
  });

  test("tile metadata update returns the updated document; file replacement returns the previous one", async () => {
    const repository = await import("../src/modules/tile/tile.repository.js");
    const tile = await ctx.seedTile({ tileName: "Before" });

    const updated = await repository.updateById(tile._id, { tileName: "After" });
    assert.equal(updated.tileName, "After");

    const previous = await repository.replaceFileById(tile._id, { tileName: "After again" });
    assert.equal(previous.tileName, "After", "returns the document as it was before the update");
    assert.ok(previous.filePath, "includes the hidden filePath");
    assert.equal((await ctx.Tile.findById(tile._id)).tileName, "After again");
  });

  test("update validators still run on find-and-update", async () => {
    const repository = await import("../src/modules/tile/tile.repository.js");
    const tile = await ctx.seedTile();

    await assert.rejects(repository.updateById(tile._id, { status: "ARCHIVED" }), (err) => err.name === "ValidationError");
  });

  test("no Mongoose/driver deprecation warnings during normal operations", async () => {
    const warnings = await captureWarnings(async () => {
      const repository = await import("../src/modules/tile/tile.repository.js");
      const tile = await ctx.seedTile();
      await repository.updateById(tile._id, { tileName: "Quiet" });
      await repository.replaceFileById(tile._id, { tileName: "Quiet 2" });
      await repository.deleteByIdReturningFile(tile._id);
      await request(ctx.app).patch("/api/v1/users/me").set(ctx.auth("user")).send({ name: "Quiet User" });
      await request(ctx.app).get("/api/v1/tiles").query({ search: "Quiet" });
    });

    assert.deepEqual(warnings, []);
  });
});

describe("Database error mapping", () => {
  const convert = (err) =>
    new Promise((resolve) => {
      errors.errorConverter(err, {}, {}, resolve);
    });

  test("duplicate key (unique email) becomes 409 'email already exists'", async () => {
    const res = await request(ctx.app).patch("/api/v1/users/me").set(ctx.auth("user")).send({ email: "admin@example.com" });

    assert.equal(res.status, 409);
    assert.equal(res.body.message, "email already exists");
  });

  test("schema validation error becomes 400 with the field message", async () => {
    let caught;
    try {
      await ctx.User.create({ name: "x", email: "not-an-email", password: "Str0ngPassw0rd" });
    } catch (err) {
      caught = err;
    }

    const converted = await convert(caught);
    assert.equal(converted.statusCode, 400);
    assert.match(converted.message, /valid email/);
  });

  test("invalid ObjectId becomes 400", async () => {
    let caught;
    try {
      await ctx.Tile.findById("not-an-object-id");
    } catch (err) {
      caught = err;
    }

    const converted = await convert(caught);
    assert.equal(converted.statusCode, 400);
    assert.match(converted.message, /Invalid value for field: _id/);
  });

  test("text index and generated ObjectIds work", async () => {
    const indexes = await ctx.Tile.collection.indexes();
    assert.ok(indexes.some((index) => index.key._fts === "text"), "text index on projectName/tileName exists");

    const mongoose = ctx.mongoose;
    const id = new mongoose.Types.ObjectId();
    assert.equal(mongoose.isValidObjectId(id), true);
    assert.equal(String(id).length, 24);
  });
});
