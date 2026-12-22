/**
 * Phase 4: session handling. Unique refresh-token rotation (jti), refresh from the
 * httpOnly cookie, backward compatibility with tokens issued before Phase 4.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import jwt from "jsonwebtoken";
import request from "supertest";

import { PASSWORD, setupContext, uniqueIp } from "./helpers/context.js";

let ctx;

before(async () => {
  ctx = await setupContext();
});

after(async () => {
  await ctx?.cleanup();
});

const login = (email = "moderator@example.com") =>
  request(ctx.app).post("/api/v1/auth/login").set("X-Forwarded-For", uniqueIp()).send({ email, password: PASSWORD });

const cookieValue = (res, name = "refreshToken") => {
  const cookie = (res.headers["set-cookie"] || []).find((value) => value.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.split(";")[0].slice(name.length + 1)) : null;
};

const refresh = ({ body, cookie } = {}) => {
  const req = request(ctx.app).post("/api/v1/auth/refresh-token").set("X-Forwarded-For", uniqueIp());
  if (cookie) req.set("Cookie", `refreshToken=${encodeURIComponent(cookie)}`);
  return req.send(body ?? {});
};

describe("Refresh-token rotation", () => {
  test("every refresh token has a unique jti, even when issued in the same second", async () => {
    const [a, b] = await Promise.all([login(), login()]);
    const tokenA = cookieValue(a);
    const tokenB = cookieValue(b);

    assert.ok(jwt.decode(tokenA).jti, "jti present");
    assert.notEqual(tokenA, tokenB);
    assert.notEqual(jwt.decode(tokenA).jti, jwt.decode(tokenB).jti);
  });

  test("an old refresh token is rejected immediately after rotation (no 1-second window)", async () => {
    const first = cookieValue(await login("user@example.com"));

    const rotated = await refresh({ body: { refreshToken: first } });
    assert.equal(rotated.status, 200);

    const second = cookieValue(rotated);
    assert.ok(second);
    assert.notEqual(second, first, "rotation issues a different token at once");

    const reuse = await refresh({ body: { refreshToken: first } });
    assert.equal(reuse.status, 401);

    const next = await refresh({ body: { refreshToken: second } });
    assert.equal(next.status, 200);
  });

  test("two simultaneous refreshes with the same token: the stored token is always one that was issued", async () => {
    const token = cookieValue(await login("user@example.com"));
    const results = await Promise.all([refresh({ body: { refreshToken: token } }), refresh({ body: { refreshToken: token } })]);
    const ok = results.filter((res) => res.status === 200);

    assert.ok(ok.length >= 1);
    // Whatever happened, exactly one stored token remains and it is the latest issued one.
    const stored = await ctx.User.findOne({ email: "user@example.com" }).select("+refreshToken");
    assert.ok(ok.map((res) => cookieValue(res)).includes(stored.refreshToken));
  });
});

describe("Refresh from the httpOnly cookie", () => {
  test("refresh works with only the cookie (the dashboard cannot read it) and rotates the cookie", async () => {
    const signIn = await login();
    const cookie = cookieValue(signIn);

    const res = await refresh({ cookie });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.accessToken);
    assert.equal(res.headers["cache-control"], "private, no-store");

    const setCookie = res.headers["set-cookie"].find((value) => value.startsWith("refreshToken="));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.notEqual(cookieValue(res), cookie);

    const access = res.body.data.accessToken;
    const me = await request(ctx.app).get("/api/v1/users/me").set("Authorization", `Bearer ${access}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.data.email, "moderator@example.com");
  });

  test("the body token still works (older clients) and takes precedence over the cookie", async () => {
    const token = cookieValue(await login());
    const res = await refresh({ body: { refreshToken: token }, cookie: "garbage" });
    assert.equal(res.status, 200);
  });

  test("no token at all is a clean 401", async () => {
    const res = await refresh();
    assert.equal(res.status, 401);
    assert.equal(res.body.message, "Refresh token missing");
  });

  test("after logout the cookie no longer refreshes", async () => {
    const signIn = await login();
    const cookie = cookieValue(signIn);

    const logout = await request(ctx.app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${signIn.body.data.accessToken}`);
    assert.equal(logout.status, 200);

    assert.equal((await refresh({ cookie })).status, 401);
  });

  test("after a password change the old refresh token is revoked", async () => {
    await ctx.User.create({ name: "Changer", email: "changer@example.com", password: PASSWORD, role: "user" });
    const signIn = await login("changer@example.com");
    const cookie = cookieValue(signIn);

    const change = await request(ctx.app)
      .patch("/api/v1/auth/change-password")
      .set("X-Forwarded-For", uniqueIp())
      .set("Authorization", `Bearer ${signIn.body.data.accessToken}`)
      .send({ currentPassword: PASSWORD, newPassword: "N3wPassword!x" });
    assert.equal(change.status, 200);

    assert.equal((await refresh({ cookie })).status, 401);
  });
});

describe("Backward compatibility with sessions issued before Phase 4", () => {
  test("a stored legacy refresh token without jti still refreshes, and an old access token still works", async () => {
    const user = await ctx.User.findOne({ email: "admin@example.com" });
    const payload = { id: user._id, role: user.role };

    // Exactly how tokens were signed before Phase 4 (no jwtid).
    const legacyRefresh = jwt.sign(payload, ctx.env.JWT_REFRESH_SECRET, { expiresIn: "7d" });
    const legacyAccess = jwt.sign(payload, ctx.env.JWT_ACCESS_SECRET, { expiresIn: "15m" });
    assert.equal(jwt.decode(legacyRefresh).jti, undefined);

    await ctx.User.updateOne({ _id: user._id }, { refreshToken: legacyRefresh });

    const me = await request(ctx.app).get("/api/v1/users/me").set("Authorization", `Bearer ${legacyAccess}`);
    assert.equal(me.status, 200);

    const res = await refresh({ body: { refreshToken: legacyRefresh } });
    assert.equal(res.status, 200);
    assert.ok(jwt.decode(cookieValue(res)).jti, "the rotated token gets a jti");
  });

  test("expired access token is 401 (the dashboard then refreshes once)", async () => {
    const user = await ctx.User.findOne({ email: "admin@example.com" });
    const expired = jwt.sign({ id: user._id, role: user.role, exp: Math.floor(Date.now() / 1000) - 10 }, ctx.env.JWT_ACCESS_SECRET);

    const res = await request(ctx.app).get("/api/v1/users/me").set("Authorization", `Bearer ${expired}`);
    assert.equal(res.status, 401);
  });
});
