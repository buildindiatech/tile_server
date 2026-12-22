/**
 * Shared test context: an isolated in-memory MongoDB, a temporary upload
 * directory, generated MBTiles fixtures and seeded users. Nothing touches the
 * real database, uploads/ or logs/.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { MongoMemoryServer } from "mongodb-memory-server";
import MBTiles from "@mapbox/mbtiles";

// 1x1 PNG; extra bytes after IEND keep each fixture tile distinct but still detected as PNG.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

export const PNG_TILE_1_0_0 = Buffer.concat([PNG_1X1, Buffer.from("tile-1-0-0")]);
export const PNG_TILE_0_0_0 = Buffer.concat([PNG_1X1, Buffer.from("tile-0-0-0")]);
export const PBF_TILE_RAW = Buffer.from([0x1a, 0x05, 0x0a, 0x03, 0x72, 0x6f, 0x61]); // tiny MVT-like payload
export const PBF_TILE_GZIP = zlib.gzipSync(PBF_TILE_RAW);

export const PASSWORD = "Passw0rd!Test";

const promisify = (fn) => new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value))));

/** Writes an MBTiles file with the official @mapbox/mbtiles writer. Coordinates are XYZ. */
export const createMBTiles = async (filePath, { format, tiles }) => {
  const mbtiles = await promisify((cb) => new MBTiles(`${filePath}?mode=rwc`, cb));

  await promisify((cb) => mbtiles.startWriting(cb));
  await promisify((cb) =>
    mbtiles.putInfo(
      {
        name: `fixture-${format}`,
        format,
        minzoom: 0,
        maxzoom: 2,
        bounds: [72.1, 22.1, 72.3, 22.3],
        center: [72.2, 22.2, 1],
        ...(format === "pbf" && {
          vector_layers: [{ id: "roads", fields: { name: "String" }, minzoom: 0, maxzoom: 2 }],
        }),
      },
      cb,
    ),
  );

  for (const { z, x, y, data } of tiles) {
    await promisify((cb) => mbtiles.putTile(z, x, y, data, cb));
  }

  await promisify((cb) => mbtiles.stopWriting(cb));
  await promisify((cb) => mbtiles.close(cb));

  return filePath;
};

/**
 * Starts the isolated environment and imports the app. Must run before any
 * module under src/ is imported, because configuration is read at import time.
 */
export const setupContext = async (overrides = {}) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tile-server-test-"));
  const uploadRoot = path.join(tempRoot, "uploads");
  const fixtureDir = path.join(tempRoot, "fixtures");

  fs.mkdirSync(path.join(uploadRoot, "mbtiles"), { recursive: true });
  fs.mkdirSync(fixtureDir, { recursive: true });

  const mongo = await MongoMemoryServer.create();

  Object.assign(process.env, {
    NODE_ENV: "test",
    MONGO_URI: mongo.getUri("tile_server_test"),
    JWT_ACCESS_SECRET: "test-access-secret",
    JWT_REFRESH_SECRET: "test-refresh-secret",
    UPLOAD_DIR: uploadRoot,
    PUBLIC_BASE_URL: "https://tiles.test.example",
    TRUST_PROXY: "loopback,cloudflare",
    LOG_TO_FILE: "false",
    ...overrides,
  });

  const [{ default: mongoose }, { default: app }, { default: env }, { default: User }, { default: Tile }, tokens] = await Promise.all([
    import("mongoose"),
    import("../../src/app.js"),
    import("../../src/config/env.js"),
    import("../../src/modules/user/user.model.js"),
    import("../../src/modules/tile/tile.model.js"),
    import("../../src/utils/generateTokens.js"),
  ]);

  await mongoose.connect(process.env.MONGO_URI);

  const fixtures = {
    png: await createMBTiles(path.join(fixtureDir, "raster.mbtiles"), {
      format: "png",
      tiles: [
        { z: 0, x: 0, y: 0, data: PNG_TILE_0_0_0 },
        { z: 1, x: 0, y: 0, data: PNG_TILE_1_0_0 },
      ],
    }),
    pbf: await createMBTiles(path.join(fixtureDir, "vector.mbtiles"), {
      format: "pbf",
      tiles: [{ z: 0, x: 0, y: 0, data: PBF_TILE_GZIP }],
    }),
  };

  const users = {};
  const tokensByRole = {};

  for (const role of ["admin", "moderator", "user"]) {
    users[role] = await User.create({ name: `Test ${role}`, email: `${role}@example.com`, password: PASSWORD, role });
    tokensByRole[role] = tokens.generateAuthTokens(users[role]).accessToken;
  }

  /** Copies a fixture into the upload dir and creates its tileset record. */
  const seedTile = async ({ fixture = "png", status = "ACTIVE", projectName = "Seed Project", tileName = "Seed Tile" } = {}) => {
    const fileName = `${Date.now()}-${Math.random().toString(16).slice(2)}.mbtiles`;
    const filePath = path.join(uploadRoot, "mbtiles", fileName);

    fs.copyFileSync(fixtures[fixture], filePath);

    const tile = await Tile.create({
      projectName,
      tileName,
      originalFileName: `original-${fixture}.mbtiles`,
      fileName,
      filePath,
      tileUrl: "pending",
      format: fixture,
      minZoom: 0,
      maxZoom: 2,
      bounds: [72.1, 22.1, 72.3, 22.3],
      center: [72.2, 22.2, 1],
      fileSize: fs.statSync(filePath).size,
      uploadedBy: users.admin._id,
      status,
    });

    tile.tileUrl = `/api/v1/tiles/${tile._id}/{z}/{x}/{y}.${fixture}`;
    await tile.save();

    return tile;
  };

  const auth = (role) => ({ Authorization: `Bearer ${tokensByRole[role]}` });

  const cleanup = async () => {
    await mongoose.disconnect();
    await mongo.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };

  return { app, env, mongoose, User, Tile, users, tokens: tokensByRole, auth, fixtures, seedTile, uploadRoot, tempRoot, cleanup };
};

let ipCounter = 0;

/** A unique documentation-range client IP per call, so rate-limit tests never collide. */
export const uniqueIp = () => {
  ipCounter += 1;
  return `198.51.100.${(ipCounter % 250) + 1}`;
};
