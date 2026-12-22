import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { setupContext } from "./helpers/context.js";
import { buildValid, tileBytes } from "./helpers/fixtures.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ctx;
let pool;
let files;

/** Open file descriptors pointing at our test MBTiles files (/proc on Linux, lsof on macOS). */
const openFixtureHandles = () => {
  if (fs.existsSync("/proc/self/fd")) {
    return fs
      .readdirSync("/proc/self/fd")
      .map((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`);
        } catch {
          return "";
        }
      })
      .filter((target) => target.includes("pool-fixtures")).length;
  }

  const lsof = spawnSync("lsof", ["-n", "-P", "-p", String(process.pid), "-Fn"], { encoding: "utf8" });
  return lsof.stdout.split("\n").filter((line) => line.startsWith("n") && line.includes("pool-fixtures")).length;
};

before(async () => {
  ctx = await setupContext();
  pool = await import("../src/utils/mbtiles.js");

  const dir = fs.realpathSync(ctx.tempRoot);
  fs.mkdirSync(path.join(dir, "pool-fixtures"));
  files = [];

  for (let i = 0; i < 6; i += 1) {
    files.push(await buildValid(path.join(dir, "pool-fixtures", `set-${i}.mbtiles`), "png", { tag: `set${i}` }));
  }
});

after(async () => {
  await ctx?.cleanup();
});

describe("Bounded SQLite connection pool", () => {
  test("reads return the right tile and connections are reused", async () => {
    pool.configurePool({ maxConnections: 64, idleTimeoutMs: 60000 });

    const first = await pool.readTile(files[0], 1, 0, 0);
    const second = await pool.readTile(files[0], 1, 0, 0);

    assert.deepEqual(first.data, tileBytes.png("set0z1"));
    assert.deepEqual(second.data, first.data);
    assert.equal(await pool.readTile(files[0], 1, 1, 1), null, "missing tile -> null (204)");
    assert.equal(pool.getPoolStats().open, 1);
  });

  test("never more idle connections than the limit (least recently used are closed)", async () => {
    pool.configurePool({ maxConnections: 2 });

    for (const filePath of files) {
      await pool.readTile(filePath, 0, 0, 0);
      assert.ok(pool.getPoolStats().open <= 2, `open=${pool.getPoolStats().open}`);
    }
  });

  test("busy connections are never closed to enforce the limit", async () => {
    pool.configurePool({ maxConnections: 1 });

    await Promise.all(
      files.slice(0, 4).map((filePath) =>
        pool.withMBTiles(filePath, async (mbtiles) => {
          await sleep(30);
          return new Promise((resolve, reject) => mbtiles.getTile(0, 0, 0, (err, data) => (err ? reject(err) : resolve(data))));
        }),
      ),
    );

    await sleep(20);
    assert.ok(pool.getPoolStats().open <= 1, "back under the limit once idle");
    assert.equal(pool.getPoolStats().busy, 0);
  });

  test("idle connections are closed after the idle timeout", async () => {
    pool.configurePool({ maxConnections: 64, idleTimeoutMs: 50 });

    await Promise.all(files.map((filePath) => pool.readTile(filePath, 0, 0, 0)));
    assert.equal(pool.getPoolStats().open, files.length);

    await sleep(80);
    pool.evictIdleConnections();
    await sleep(20);

    assert.equal(pool.getPoolStats().open, 0);
  });

  test("a connection in use is not evicted as idle", async () => {
    pool.configurePool({ idleTimeoutMs: 1 });

    await pool.withMBTiles(files[1], async () => {
      await sleep(10);
      pool.evictIdleConnections();
      assert.equal(pool.getPoolStats().open, 1);
      assert.equal(pool.getPoolStats().busy, 1);
    });

    pool.configurePool({ idleTimeoutMs: 60000 });
  });

  test("failed opens leave nothing open (no leak) and can be retried", async () => {
    const missing = path.join(path.dirname(files[0]), "does-not-exist.mbtiles");
    const before = pool.getPoolStats().open;

    await assert.rejects(pool.readTile(missing, 0, 0, 0), (err) => pool.isMissingFileError(err));
    await sleep(10);

    assert.equal(pool.getPoolStats().open, before);
  });

  test("retiring a file waits for the reader using it, then closes and deletes it", async () => {
    const victim = path.join(path.dirname(files[0]), "retire-me.mbtiles");
    fs.copyFileSync(files[2], victim);

    let readerFinished = false;
    const reader = pool.withMBTiles(victim, async (mbtiles) => {
      await sleep(100);
      const data = await new Promise((resolve, reject) => mbtiles.getTile(1, 0, 0, (err, value) => (err ? reject(err) : resolve(value))));
      readerFinished = true;
      return data;
    });

    await sleep(10);
    const retired = pool.retireMBTiles(victim, { deleteFile: true, graceMs: 0 });

    assert.deepEqual(await reader, tileBytes.png("set2z1"), "the in-flight read completed normally");
    await retired;

    assert.ok(readerFinished);
    assert.ok(!fs.existsSync(victim), "deleted after the reader finished");
    assert.equal(pool.getPoolStats().retiredPending, 0);
    await assert.rejects(pool.readTile(victim, 1, 0, 0), (err) => pool.isMissingFileError(err));
  });

  test("file handles are released when connections close (no descriptor leak)", async () => {
    pool.configurePool({ maxConnections: 64, idleTimeoutMs: 1 });

    for (let round = 0; round < 3; round += 1) {
      await Promise.all(files.map((filePath) => pool.readTile(filePath, 0, 0, 0)));
      assert.ok(openFixtureHandles() >= files.length, "handles are open while connections are pooled");

      await sleep(10);
      pool.evictIdleConnections();
      await sleep(30);
      assert.equal(openFixtureHandles(), 0, `round ${round}: every handle released`);
    }

    pool.configurePool({ idleTimeoutMs: 60000 });
  });

  test("closeAllConnections (shutdown) closes everything and completes pending deletions", async () => {
    const pending = path.join(path.dirname(files[0]), "pending-delete.mbtiles");
    fs.copyFileSync(files[3], pending);

    await Promise.all(files.map((filePath) => pool.readTile(filePath, 0, 0, 0)));
    await pool.readTile(pending, 0, 0, 0);
    void pool.retireMBTiles(pending, { deleteFile: true, graceMs: 60 * 60 * 1000 });

    await pool.closeAllConnections({ timeoutMs: 1000 });

    const stats = pool.getPoolStats();
    assert.equal(stats.open, 0);
    assert.equal(stats.retiredPending, 0);
    assert.equal(stats.closed, true);
    assert.ok(!fs.existsSync(pending), "pending deletion finished at shutdown, not an hour later");
    assert.equal(openFixtureHandles(), 0);
    await assert.rejects(pool.readTile(files[0], 0, 0, 0), /shutting down/);

    pool.configurePool({});
  });
});
