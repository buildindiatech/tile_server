/**
 * Runs the real entry point (node src/server.js) as a child process against an
 * in-memory MongoDB and a temporary upload folder, then checks startup failures
 * and graceful shutdown from the outside, the way Docker would see them.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { buildValid } from "./helpers/fixtures.js";

const SECRET_A = "shutdown-test-access-secret-0123456789abcdef";
const SECRET_B = "shutdown-test-refresh-secret-0123456789abcdef";

let mongo;
let tempRoot;
const children = new Set();
let adminToken;
let fixture;

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const baseEnv = (overrides = {}) => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: "production",
  PUBLIC_BASE_URL: "https://tiles.test.example",
  JWT_ACCESS_SECRET: SECRET_A,
  JWT_REFRESH_SECRET: SECRET_B,
  MONGO_URI: mongo.getUri("tile_server_shutdown"),
  UPLOAD_DIR: path.join(tempRoot, "uploads"),
  LOG_TO_FILE: "false",
  SHUTDOWN_TIMEOUT_MS: "5000",
  ...overrides,
});

/** Starts the server; resolves once it logs that it is listening. */
const startServer = async (overrides = {}) => {
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.js"], { cwd: tempRoot, env: baseEnv({ PORT: String(port), ...overrides }) });
  children.add(child);
  child.on("exit", () => children.delete(child));
  const output = { text: "" };

  child.stdout.on("data", (chunk) => (output.text += chunk));
  child.stderr.on("data", (chunk) => (output.text += chunk));

  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output.text}`)), 20000);
    const check = setInterval(() => {
      if (output.text.includes("Server running")) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 25);
    exited.then(() => {
      clearInterval(check);
      clearTimeout(timer);
      reject(new Error(`server exited during startup:\n${output.text}`));
    });
  });

  return { child, port, output, exited };
};

/** Runs the server expecting it to fail during startup. */
const runToExit = (overrides = {}, cwd = tempRoot) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), "src/server.js")], { cwd, env: baseEnv(overrides) });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, text });
    });
  });

const get = (port, urlPath) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: urlPath, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      })
      .on("error", reject);
  });

/** Starts a multipart upload and sends only the first part, so the request stays in flight. */
const startSlowUpload = (port, filePath) => {
  const boundary = "----phase2boundary";
  const fileBytes = fs.readFileSync(filePath);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="projectName"\r\n\r\nSlow\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="tileName"\r\n\r\nUpload\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.mbtiles"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, fileBytes, tail]);
  const half = Math.floor(body.length / 2);

  const req = http.request({
    host: "127.0.0.1",
    port,
    path: "/api/v1/tiles",
    method: "POST",
    agent: false,
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
  });

  const response = new Promise((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
  });
  response.catch(() => {});

  req.write(body.subarray(0, half));

  return { finish: () => req.end(body.subarray(half)), response, abort: () => req.destroy() };
};

before(async () => {
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tile-server-shutdown-")));
  fs.cpSync(path.join(process.cwd(), "src"), path.join(tempRoot, "src"), { recursive: true });
  fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tempRoot, "node_modules"));
  fs.copyFileSync(path.join(process.cwd(), "package.json"), path.join(tempRoot, "package.json"));

  mongo = await MongoMemoryServer.create();

  // Seed an admin directly in the throwaway database.
  await mongoose.connect(mongo.getUri("tile_server_shutdown"));
  const { insertedId } = await mongoose.connection.collection("users").insertOne({
    name: "Shutdown Admin",
    email: "shutdown-admin@example.com",
    password: "not-used",
    role: "admin",
    isActive: true,
  });
  await mongoose.disconnect();

  adminToken = jwt.sign({ id: String(insertedId), role: "admin" }, SECRET_A, { expiresIn: "15m" });
  fixture = await buildValid(path.join(tempRoot, "fixture.mbtiles"), "png", { tag: "slow" });
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await mongo?.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("Graceful shutdown", () => {
  test("SIGTERM: readiness was 200, HTTP, SQLite and MongoDB close, exit code 0", async () => {
    const server = await startServer();

    assert.equal((await get(server.port, "/api/v1/health/ready")).status, 200);

    server.child.kill("SIGTERM");
    const { code } = await server.exited;

    assert.equal(code, 0, server.output.text);
    assert.match(server.output.text, /Shutdown started \(SIGTERM\)/);
    assert.match(server.output.text, /HTTP server closed/);
    assert.match(server.output.text, /SQLite connections closed/);
    assert.match(server.output.text, /MongoDB connection closed/);
    assert.match(server.output.text, /Shutdown complete/);
  });

  test("an upload in flight when SIGTERM arrives still completes (201) before the process exits", async () => {
    const server = await startServer();
    const upload = startSlowUpload(server.port, fixture);

    await new Promise((resolve) => setTimeout(resolve, 200));
    server.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal(server.child.exitCode, null, "still running while the request is in flight");
    await assert.rejects(get(server.port, "/api/v1/health/live"), /ECONNREFUSED|ECONNRESET/, "new connections are refused");

    upload.finish();
    const res = await upload.response;
    const { code } = await server.exited;

    assert.equal(res.status, 201, res.body);
    assert.equal(code, 0, server.output.text);
  });

  test("a request that never finishes is cut off after SHUTDOWN_TIMEOUT_MS (exit code 1)", async () => {
    const server = await startServer({ SHUTDOWN_TIMEOUT_MS: "1000" });
    const upload = startSlowUpload(server.port, fixture);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    server.child.kill("SIGTERM");
    const { code } = await server.exited;
    const elapsed = Date.now() - started;

    assert.equal(code, 1);
    assert.match(server.output.text, /Shutdown timed out after 1000 ms/);
    assert.ok(elapsed >= 900 && elapsed < 5000, `took ${elapsed} ms`);
    upload.abort();
  });

  test("pending file deletions are completed during shutdown", async () => {
    const server = await startServer({ FILE_RETIRE_GRACE_MS: String(60 * 60 * 1000) });

    const created = startSlowUpload(server.port, fixture);
    created.finish();
    const tile = JSON.parse((await created.response).body).data;
    const storedBefore = fs.readdirSync(path.join(tempRoot, "uploads", "mbtiles"));

    const deleted = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.port, path: `/api/v1/tiles/${tile._id}`, method: "DELETE", agent: false, headers: { Authorization: `Bearer ${adminToken}` } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });

    assert.equal(deleted, 200);
    assert.ok(storedBefore.includes(tile.fileName));
    assert.ok(fs.existsSync(path.join(tempRoot, "uploads", "mbtiles", tile.fileName)), "kept during the (1 hour) grace period");

    server.child.kill("SIGTERM");
    assert.equal((await server.exited).code, 0);
    assert.ok(!fs.existsSync(path.join(tempRoot, "uploads", "mbtiles", tile.fileName)), "deleted at shutdown");
  });
});

describe("Access log (production format)", () => {
  test("successful tiles, TileJSON and health checks are not logged; errors and other requests are", async () => {
    const server = await startServer();

    const created = startSlowUpload(server.port, fixture);
    created.finish();
    const tile = JSON.parse((await created.response).body).data;
    const tilePath = tile.tileUrl.replace("{z}/{x}/{y}", "1/0/0");

    assert.equal((await get(server.port, tilePath)).status, 200);
    assert.equal((await get(server.port, tile.tileUrl.replace("{z}/{x}/{y}", "2/3/3"))).status, 204);
    assert.equal((await get(server.port, `/api/v1/tiles/${tile._id}/tilejson.json`)).status, 200);
    assert.equal((await get(server.port, "/api/v1/health/ready")).status, 200);
    assert.equal((await get(server.port, "/api/v1/health/live")).status, 200);
    assert.equal((await get(server.port, "/api/v1/tiles/0123456789abcdef01234567/1/0/0.png")).status, 404);
    await new Promise((resolve) => setTimeout(resolve, 200));

    server.child.kill("SIGTERM");
    await server.exited;

    const log = server.output.text;
    assert.doesNotMatch(log, new RegExp(`GET ${tilePath.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} HTTP/1.1\\\\?" 200`), "successful tile not logged");
    assert.doesNotMatch(log, /GET \/api\/v1\/tiles\/[0-9a-f]{24}\/2\/3\/3\.png HTTP\/1\.1\\?" 204/, "empty tile not logged");
    assert.doesNotMatch(log, /tilejson\.json HTTP\/1\.1\\?" 200/, "TileJSON not logged");
    assert.doesNotMatch(log, /GET \/api\/v1\/health\/(ready|live) HTTP\/1\.1\\?" 200/, "health checks not logged");
    assert.match(log, /GET \/api\/v1\/tiles\/0123456789abcdef01234567\/1\/0\/0\.png HTTP\/1\.1\\?" 404/, "failed tile request is logged");
    assert.match(log, /POST \/api\/v1\/tiles HTTP\/1\.1\\?" 201/, "uploads are logged");
  });
});

describe("Startup failures exit with code 1 and a clear reason", () => {
  test("invalid production configuration", async () => {
    const { code, text } = await runToExit({ PUBLIC_BASE_URL: "" });

    assert.equal(code, 1);
    assert.match(text, /\[startup\] Invalid configuration: Missing required environment variables: PUBLIC_BASE_URL/);
  });

  test("MongoDB unreachable", async () => {
    const { code, text } = await runToExit({ MONGO_URI: "mongodb://127.0.0.1:1/unreachable", MONGO_CONNECT_TIMEOUT_MS: "500" });

    assert.equal(code, 1);
    assert.match(text, /cannot connect to MongoDB/);
  });

  test("upload storage not writable", async () => {
    const readOnly = path.join(tempRoot, "read-only");
    fs.mkdirSync(readOnly);
    fs.chmodSync(readOnly, 0o500);

    try {
      const { code, text } = await runToExit({ UPLOAD_DIR: path.join(readOnly, "uploads") });

      assert.equal(code, 1);
      assert.match(text, /storage is not available or not writable/);
    } finally {
      fs.chmodSync(readOnly, 0o755);
    }
  });

  test("port already in use", async () => {
    const blocker = net.createServer().listen(0);
    await new Promise((resolve) => blocker.once("listening", resolve));

    try {
      const { code, text } = await runToExit({ PORT: String(blocker.address().port) });

      assert.equal(code, 1);
      assert.match(text, /EADDRINUSE/);
    } finally {
      blocker.close();
    }
  });
});
