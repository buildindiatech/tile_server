/**
 * Configuration validation and CORS/proxy behaviour per environment. Each case
 * loads the configuration in a fresh Node process (it is read once at import),
 * from an empty folder so no .env file is picked up.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import express from "express";

const SRC = pathToFileURL(path.join(process.cwd(), "src")).href;
let emptyDir;

const PRODUCTION = {
  NODE_ENV: "production",
  PUBLIC_BASE_URL: "https://tile.thebi.tech",
  JWT_ACCESS_SECRET: "a".repeat(40),
  JWT_REFRESH_SECRET: "b".repeat(40),
  MONGO_URI: "mongodb://127.0.0.1:27017/tiles",
};

/** Runs `code` (an async function body) in a fresh process; returns { ok, out, error }. */
const runWith = (envVars, code) => {
  const script = `(async () => { ${code} })().then((out) => { process.stdout.write(JSON.stringify({ ok: true, out })); }, (err) => { process.stdout.write(JSON.stringify({ ok: false, error: err.message })); });`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: emptyDir,
    env: { PATH: process.env.PATH, LOG_TO_FILE: "false", ...envVars },
    encoding: "utf8",
  });

  try {
    return JSON.parse(result.stdout);
  } catch {
    return { ok: false, error: `${result.stdout}${result.stderr}` };
  }
};

const loadEnv = (envVars) => runWith(envVars, `const { default: env } = await import("${SRC}/config/env.js"); return { warnings: env.CONFIG_WARNINGS, port: env.PORT };`);

const trusted = (envVars, origins) =>
  runWith(envVars, `const { isTrustedOrigin } = await import("${SRC}/config/cors.js"); return ${JSON.stringify(origins)}.map((o) => isTrustedOrigin(o));`);

before(() => {
  emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "tile-server-config-"));
});

after(() => {
  fs.rmSync(emptyDir, { recursive: true, force: true });
});

describe("Production configuration validation", () => {
  test("a complete production configuration loads without warnings", () => {
    const result = loadEnv(PRODUCTION);

    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.out.warnings, []);
  });

  const failures = [
    ["missing PUBLIC_BASE_URL", { PUBLIC_BASE_URL: "" }, /Missing required environment variables: PUBLIC_BASE_URL/],
    ["missing JWT secrets", { JWT_ACCESS_SECRET: "", JWT_REFRESH_SECRET: "" }, /Missing required environment variables: JWT_ACCESS_SECRET, JWT_REFRESH_SECRET/],
    ["http PUBLIC_BASE_URL", { PUBLIC_BASE_URL: "http://tile.thebi.tech" }, /must use https:\/\/ in production/],
    ["PUBLIC_BASE_URL with a path", { PUBLIC_BASE_URL: "https://tile.thebi.tech/api" }, /must be an origin/],
    ["invalid MONGO_URI", { MONGO_URI: "postgres://db" }, /MONGO_URI must start with mongodb:\/\//],
    ["non-numeric PORT", { PORT: "abc" }, /PORT must be a positive integer/],
    ["negative upload limit", { MAX_MBTILES_UPLOAD_MB: "-5" }, /MAX_MBTILES_UPLOAD_MB must be a positive number/],
    ["invalid CORS origin", { CORS_ALLOWED_ORIGINS: "admin.example.com" }, /CORS_ALLOWED_ORIGINS contains an invalid origin/],
    ["invalid CORS domain", { CORS_ALLOWED_DOMAINS: "https://ravplot.com" }, /CORS_ALLOWED_DOMAINS contains an invalid domain/],
    ["WebP effort above 6", { WEBP_EFFORT: "9" }, /WEBP_EFFORT must be between 0 and 6/],
    ["negative WebP batch delay", { WEBP_BATCH_DELAY_MS: "-1" }, /WEBP_BATCH_DELAY_MS must be a whole number of 0 or more/],
    ["CDN purge enabled without a zone and token", { CLOUDFLARE_PURGE_ENABLED: "true" }, /CLOUDFLARE_ZONE_ID must be[\s\S]*CLOUDFLARE_API_TOKEN is required/],
    ["unknown CDN purge method", { CLOUDFLARE_PURGE_ENABLED: "true", CLOUDFLARE_ZONE_ID: "0123456789abcdef0123456789abcdef", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_PURGE_METHOD: "everything" }, /CLOUDFLARE_PURGE_METHOD must be prefix, tags or urls/],
    ["invalid CDN purge host", { CLOUDFLARE_PURGE_ENABLED: "true", CLOUDFLARE_ZONE_ID: "0123456789abcdef0123456789abcdef", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_PURGE_HOSTS: "https://tile.thebi.tech" }, /CLOUDFLARE_PURGE_HOSTS contains an invalid host name/],
    ["zero tile cache size", { TILE_CACHE_MAX_ENTRIES: "0" }, /TILE_CACHE_MAX_ENTRIES must be a positive integer/],
  ];

  for (const [name, overrides, pattern] of failures) {
    test(`refuses to start: ${name}`, () => {
      const result = loadEnv({ ...PRODUCTION, ...overrides });

      assert.equal(result.ok, false);
      assert.match(result.error, pattern);
    });
  }

  test("several problems are reported together", () => {
    const result = loadEnv({ ...PRODUCTION, PORT: "x", MONGO_URI: "mysql://x" });

    assert.match(result.error, /Invalid configuration:\n - PORT[\s\S]*\n - MONGO_URI/);
  });

  test("TRUST_PROXY=true is refused when the app loads", () => {
    const result = runWith({ ...PRODUCTION, TRUST_PROXY: "true" }, `await import("${SRC}/app.js");`);

    assert.equal(result.ok, false);
    assert.match(result.error, /TRUST_PROXY=true is unsafe/);
  });

  test("risky but legal settings start with warnings", () => {
    const result = loadEnv({ ...PRODUCTION, JWT_ACCESS_SECRET: "short", JWT_REFRESH_SECRET: "short", ALLOW_PUBLIC_REGISTRATION: "true", CORS_ALLOWED_ORIGINS: "http://localhost:5173" });

    assert.equal(result.ok, true, result.error);
    const text = result.out.warnings.join(" | ");
    assert.match(text, /identical/);
    assert.match(text, /shorter than 32 characters/);
    assert.match(text, /ALLOW_PUBLIC_REGISTRATION is enabled/);
    assert.match(text, /localhost origin in production/);
  });

  test("development needs no production settings", () => {
    const result = loadEnv({ NODE_ENV: "development" });

    assert.equal(result.ok, true, result.error);
  });
});

describe("Trusted admin origins per environment", () => {
  const origins = ["http://localhost:5173", "https://construction.ravplot.com", "https://tile.thebi.tech", "https://admin.example.com", "https://evil.example"];

  test("production default: localhost is NOT trusted; your domains are", () => {
    assert.deepEqual(trusted(PRODUCTION, origins).out, [false, true, true, false, false]);
  });

  test("development default: localhost is trusted for local dashboard work", () => {
    assert.deepEqual(trusted({ NODE_ENV: "development" }, origins).out, [true, true, true, false, false]);
  });

  test("production with explicit CORS_ALLOWED_ORIGINS (domain rule still applies)", () => {
    assert.deepEqual(trusted({ ...PRODUCTION, CORS_ALLOWED_ORIGINS: "https://admin.example.com" }, origins).out, [false, true, true, true, false]);
  });

  test("production with CORS_ALLOWED_DOMAINS=none: only the listed origins", () => {
    assert.deepEqual(trusted({ ...PRODUCTION, CORS_ALLOWED_ORIGINS: "https://tile.thebi.tech", CORS_ALLOWED_DOMAINS: "none" }, origins).out, [false, false, true, false, false]);
  });

  test("public map CORS (any website) is the same in production", () => {
    const result = runWith(
      PRODUCTION,
      `const { publicMapCors } = await import("${SRC}/config/cors.js");
       const headers = {};
       const req = { path: "/api/v1/tiles/0123456789abcdef01234567/1/0/0.png", method: "GET", get: () => undefined };
       const res = { setHeader: (k, v) => (headers[k] = v), vary: () => {} };
       publicMapCors(req, res, () => {});
       return headers;`,
    );

    assert.equal(result.out["Access-Control-Allow-Origin"], "*");
    assert.equal(result.out["Cross-Origin-Resource-Policy"], "cross-origin");
  });
});

describe("Client IP detection across possible proxy setups (TRUST_PROXY=loopback,cloudflare)", () => {
  let proxy;
  let app;

  before(async () => {
    proxy = await import("../src/config/proxy.js");
    app = express();
    app.set("trust proxy", proxy.parseTrustProxy("loopback,cloudflare"));
  });

  /** Builds a real Express request object, as the router would see it. */
  const requestFrom = (socketAddress, headers = {}) => {
    const req = Object.create(app.request);
    req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    req.connection = req.socket = { remoteAddress: socketAddress, encrypted: false };
    return req;
  };

  const CLIENT = "203.0.113.5";
  const CF_EDGE = "162.158.1.1";

  const topologies = [
    ["Cloudflare -> nginx on the same host (appends X-Forwarded-For)", "127.0.0.1", { "X-Forwarded-For": `${CLIENT}, ${CF_EDGE}` }, CLIENT],
    ["Cloudflare -> nginx that overwrites X-Forwarded-For with the edge IP", "127.0.0.1", { "X-Forwarded-For": CF_EDGE, "CF-Connecting-IP": CLIENT }, CLIENT],
    ["Cloudflare Tunnel (cloudflared on the same host)", "127.0.0.1", { "X-Forwarded-For": CLIENT, "CF-Connecting-IP": CLIENT }, CLIENT],
    ["Cloudflare directly to the app (no reverse proxy)", CF_EDGE, { "X-Forwarded-For": CLIENT, "CF-Connecting-IP": CLIENT }, CLIENT],
    ["Attacker bypassing Cloudflare with forged headers", "198.51.100.9", { "X-Forwarded-For": "1.2.3.4", "CF-Connecting-IP": "5.6.7.8" }, "198.51.100.9"],
    ["Attacker through nginx forging a Cloudflare chain", "127.0.0.1", { "X-Forwarded-For": `5.6.7.8, ${CF_EDGE}, 198.51.100.9`, "CF-Connecting-IP": "5.6.7.8" }, "198.51.100.9"],
    ["Proxy on a Docker bridge (172.17.0.1) not in TRUST_PROXY: misconfiguration shows up as the bridge IP", "172.17.0.1", { "X-Forwarded-For": CLIENT }, "172.17.0.1"],
  ];

  for (const [name, socket, headers, expected] of topologies) {
    test(name, () => {
      assert.equal(proxy.getClientIp(requestFrom(socket, headers)), expected);
    });
  }

  test("the Docker-bridge setup works once its address is added to TRUST_PROXY", () => {
    app.set("trust proxy", proxy.parseTrustProxy("loopback,172.17.0.1,cloudflare"));

    try {
      assert.equal(proxy.getClientIp(requestFrom("172.17.0.1", { "X-Forwarded-For": `${CLIENT}, ${CF_EDGE}` })), CLIENT);
    } finally {
      app.set("trust proxy", proxy.parseTrustProxy("loopback,cloudflare"));
    }
  });

  test("X-Forwarded-Proto is honoured only from trusted proxies", () => {
    const trustedReq = requestFrom("127.0.0.1", { "X-Forwarded-Proto": "https" });
    const untrustedReq = requestFrom("198.51.100.9", { "X-Forwarded-Proto": "https" });

    assert.equal(trustedReq.protocol, "https");
    assert.equal(untrustedReq.protocol, "http");
  });
});

describe("Phase 4 storage and download settings", () => {
  test("defaults load; invalid or inconsistent values stop startup", () => {
    const defaults = runWith(PRODUCTION, `const { default: env } = await import("${SRC}/config/env.js"); return [env.STORAGE_WARNING_PERCENT, env.STORAGE_CRITICAL_PERCENT, env.STORAGE_SUMMARY_TTL_MS, env.CLEANUP_MIN_AGE_MS, env.DOWNLOAD_RETIRE_MAX_WAIT_MS];`);
    assert.equal(defaults.ok, true, defaults.error);
    assert.deepEqual(defaults.out, [85, 95, 60000, 3600000, 3600000]);

    for (const bad of [
      { STORAGE_WARNING_PERCENT: "96" },
      { STORAGE_CRITICAL_PERCENT: "150" },
      { STORAGE_WARNING_PERCENT: "abc" },
      { CLEANUP_MIN_AGE_MS: "-5" },
      { STORAGE_SUMMARY_TTL_MS: "0" },
    ]) {
      const result = loadEnv({ ...PRODUCTION, ...bad });
      assert.equal(result.ok, false, JSON.stringify(bad));
    }
  });
});
