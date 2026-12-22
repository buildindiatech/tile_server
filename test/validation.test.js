import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import request from "supertest";

import { setupContext } from "./helpers/context.js";
import { buildMBTiles, buildValid, corruptFile, defaultMetadata, tileBytes, VECTOR_LAYERS_JSON } from "./helpers/fixtures.js";

let ctx;
let validator;
let dir;
let counter = 0;

const file = (name = "f") => {
  counter += 1;
  return path.join(dir, `${name}-${counter}.mbtiles`);
};

const expectReject = async (filePath, pattern, options) => {
  await assert.rejects(validator.validateMBTiles(filePath, options), (err) => {
    assert.equal(err.name, "MBTilesValidationError");
    assert.match(err.message, pattern);
    return true;
  });
};

const stagingFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, ".staging"));
const storedFiles = () => fs.readdirSync(path.join(ctx.uploadRoot, "mbtiles"));

const upload = (filePath, name = "upload.mbtiles") =>
  request(ctx.app).post("/api/v1/tiles").set(ctx.auth("admin")).field("projectName", "Validation").field("tileName", "Upload").attach("file", filePath, name);

before(async () => {
  ctx = await setupContext();
  validator = await import("../src/utils/mbtilesValidator.js");
  dir = path.join(ctx.tempRoot, "validation-fixtures");
  fs.mkdirSync(dir, { recursive: true });
});

after(async () => {
  await ctx?.cleanup();
});

describe("Validator: valid tilesets", () => {
  for (const format of ["png", "jpg", "jpeg", "webp", "pbf"]) {
    for (const schema of ["table", "dedup"]) {
      test(`${format.toUpperCase()} (${schema} schema) is accepted without warnings`, async () => {
        const result = await validator.validateMBTiles(await buildValid(file(format), format, { schema }));

        assert.equal(result.metadata.format, format);
        assert.equal(result.metadata.minZoom, 0);
        assert.equal(result.metadata.maxZoom, 1);
        assert.deepEqual(result.metadata.bounds, [72.1, 22.1, 72.3, 22.3]);
        assert.deepEqual(result.metadata.center, [72.2, 22.2, 1]);
        assert.deepEqual(result.warnings, []);
        assert.equal(result.stats.tileCount, 2);
        assert.equal(result.stats.schema === "table", schema === "table");
        if (format === "pbf") assert.equal(result.metadata.vectorLayers[0].id, "roads");
      });
    }
  }

  test("the @mapbox/mbtiles writer's schema is accepted", async () => {
    const result = await validator.validateMBTiles(ctx.fixtures.png);

    assert.equal(result.metadata.format, "png");
  });

  test("uncompressed and deflate-compressed vector tiles are recognised as PBF", async () => {
    for (const make of [tileBytes.mvtRaw, tileBytes.pbfDeflate]) {
      const result = await validator.validateMBTiles(await buildMBTiles(file("pbf"), { metadata: defaultMetadata("pbf"), tiles: [{ z: 0, x: 0, y: 0, data: make() }, { z: 1, x: 1, y: 1, data: make() }] }));
      assert.equal(result.metadata.format, "pbf");
    }
  });

  test("format names are normalised (PNG, image/png, mvt)", async () => {
    const upper = await validator.validateMBTiles(await buildValid(file(), "png", { metadata: { ...defaultMetadata("png"), format: "PNG" } }));
    const mime = await validator.validateMBTiles(await buildValid(file(), "png", { metadata: { ...defaultMetadata("png"), format: "image/png" } }));
    const mvt = await validator.validateMBTiles(await buildValid(file(), "pbf", { metadata: { ...defaultMetadata("pbf"), format: "mvt" } }));

    assert.equal(upper.metadata.format, "png");
    assert.equal(mime.metadata.format, "png");
    assert.equal(mvt.metadata.format, "pbf");
    assert.deepEqual([...upper.warnings, ...mime.warnings, ...mvt.warnings], []);
  });

  const realFile = process.env.TEST_REAL_MBTILES;

  test("a copy of a real stored tileset is accepted (set TEST_REAL_MBTILES)", { skip: !realFile && "TEST_REAL_MBTILES not set" }, async () => {
    const copy = file("real");
    fs.copyFileSync(realFile, copy);

    const result = await validator.validateMBTiles(copy);

    assert.ok(["png", "jpg", "jpeg", "webp", "pbf"].includes(result.metadata.format));
    assert.ok(result.stats.tileCount > 0);
  });
});

describe("Validator: rejected files (clear messages)", () => {
  test("empty file", async () => {
    const filePath = file();
    fs.writeFileSync(filePath, "");
    await expectReject(filePath, /empty/);
  });

  test("not an SQLite database", async () => {
    const filePath = file();
    fs.writeFileSync(filePath, Buffer.alloc(8192, 0x41));
    await expectReject(filePath, /not an SQLite database/);
  });

  test("truncated SQLite file", async () => {
    const filePath = await buildValid(file(), "png");
    fs.truncateSync(filePath, 150);
    await expectReject(filePath, /corrupted|could not be opened|could not be read|damaged/i);
  });

  test("corrupted database structure (damaged page headers)", async () => {
    const filePath = await buildMBTiles(file(), {
      metadata: defaultMetadata("png"),
      tiles: Array.from({ length: 40 }, (_, i) => ({ z: 6, x: i, y: 5, data: tileBytes.png(`x${i}`.repeat(200)) })),
    });
    const pageSize = fs.readFileSync(filePath).readUInt16BE(16);
    // Damage pages 2 and 3 from their headers on (b-tree structure, not just image bytes).
    corruptFile(filePath, { offset: pageSize, length: pageSize * 2 });
    await expectReject(filePath, /corrupted|could not be read|damaged/i);
  });

  test("SQLite file without a tiles table", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [], afterSql: "DROP TABLE tiles" }), /no 'tiles' table or view/);
  });

  test("tiles table missing a required column", async () => {
    const filePath = await buildMBTiles(file(), { metadata: defaultMetadata("png"), afterSql: "DROP TABLE tiles; CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER)" });
    await expectReject(filePath, /missing required column\(s\): tile_data/);
  });

  test("broken deduplicated view (images table missing)", async () => {
    const filePath = await buildValid(file(), "png", { schema: "dedup" });
    await buildMBTiles(filePath, { schema: "dedup", metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.png() }], afterSql: "DROP TABLE images" });
    await expectReject(filePath, /view|could not be read/);
  });

  test("no tiles", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [] }), /contains no tiles/);
  });

  test("only empty tile rows", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: null }, { z: 1, x: 0, y: 0, data: Buffer.alloc(0) }] }), /no tile data/);
  });

  test("GIF tiles are unsupported", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.gif() }] }), /GIF tiles are not supported/);
  });

  test("unrecognised tile data", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.unknown() }] }), /unrecognised or unsupported format/);
  });

  test("raster and vector tiles mixed", async () => {
    await expectReject(
      await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.png() }, { z: 1, x: 0, y: 0, data: tileBytes.pbfGzip() }] }),
      /mixes image \(raster\) and vector/,
    );
  });

  test("invalid zoom levels", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: -1, x: 0, y: 0, row: 0, data: tileBytes.png() }] }), /invalid zoom level/);
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 31, x: 0, y: 0, row: 0, data: tileBytes.png() }] }), /invalid zoom level/);
  });

  test("tile coordinates outside the zoom's range", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 1, x: 2, y: 0, data: tileBytes.png() }] }), /outside the valid range for zoom 1/);
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 1, x: 0, y: 0, row: 5, data: tileBytes.png() }] }), /outside the valid range/);
  });

  test("only zoom levels above 24", async () => {
    await expectReject(await buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 25, x: 0, y: 0, data: tileBytes.png() }] }), /above zoom 24/);
  });

  test("file over the size limit", async () => {
    await expectReject(await buildValid(file(), "png"), /larger than the 0 MB upload limit/, { maxBytes: 1024 });
  });
});

describe("Validator: recoverable metadata issues are accepted with warnings", () => {
  const warningsFor = async (options) => (await validator.validateMBTiles(await buildMBTiles(file(), options))).warnings.join(" | ");
  const pngTiles = [
    { z: 0, x: 0, y: 0, data: tileBytes.png("a") },
    { z: 1, x: 1, y: 1, data: tileBytes.png("b") },
  ];

  test("no metadata table: everything derived from tiles", async () => {
    const result = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: null, tiles: pngTiles }));

    assert.equal(result.metadata.format, "png");
    assert.equal(result.metadata.minZoom, 0);
    assert.equal(result.metadata.maxZoom, 1);
    assert.equal(result.metadata.bounds.length, 4);
    assert.equal(result.metadata.center.length, 3);
    assert.match(result.warnings.join(), /no readable metadata table/);
  });

  test("missing format: detected from tiles", async () => {
    const { format, ...metadata } = defaultMetadata("png");
    void format;
    const result = await validator.validateMBTiles(await buildMBTiles(file(), { metadata, tiles: pngTiles }));

    assert.equal(result.metadata.format, "png");
    assert.match(result.warnings.join(), /no 'format'; detected PNG/);
  });

  test("format that contradicts the tiles: the real format wins", async () => {
    const result = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: { ...defaultMetadata("png"), format: "jpg" }, tiles: pngTiles }));

    assert.equal(result.metadata.format, "png");
    assert.match(result.warnings.join(), /says 'jpg' but the tiles are PNG/);
  });

  test("unrecognised format name", async () => {
    assert.match(await warningsFor({ metadata: { ...defaultMetadata("png"), format: "tiff" }, tiles: pngTiles }), /'tiff' is not recognised/);
  });

  test("zoom range missing or inconsistent: actual tile zooms are used", async () => {
    const { minzoom, maxzoom, ...rest } = defaultMetadata("png");
    void minzoom;
    void maxzoom;
    assert.match(await warningsFor({ metadata: rest, tiles: pngTiles }), /zoom range is missing/);

    const result = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: { ...defaultMetadata("png"), maxzoom: "18" }, tiles: pngTiles }));
    assert.equal(result.metadata.maxZoom, 1);
    assert.match(result.warnings.join(), /does not match the tiles \(0-1\)/);
  });

  test("invalid or missing bounds are derived from the tiles", async () => {
    const result = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: { ...defaultMetadata("png"), bounds: "200,10,5,abc" }, tiles: [{ z: 1, x: 1, y: 0, data: tileBytes.png() }] }));

    assert.deepEqual(result.metadata.bounds, [0, 0, 180, 85.051129]);
    assert.match(result.warnings.join(), /bounds are invalid/);
  });

  test("missing center uses the middle of the bounds; out-of-range center zoom is clamped", async () => {
    const { center, ...rest } = defaultMetadata("png");
    void center;
    const missing = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: rest, tiles: pngTiles }));
    assert.deepEqual(missing.metadata.center, [72.2, 22.2, 1]);
    assert.match(missing.warnings.join(), /no center/);

    const clamped = await validator.validateMBTiles(await buildMBTiles(file(), { metadata: { ...defaultMetadata("png"), center: "72.2,22.2,15" }, tiles: pngTiles }));
    assert.equal(clamped.metadata.center[2], 1);
  });

  test("invalid json metadata and missing vector_layers", async () => {
    const pbf = [{ z: 0, x: 0, y: 0, data: tileBytes.pbfGzip() }];
    assert.match(await warningsFor({ metadata: { ...defaultMetadata("pbf"), json: "{not json" }, tiles: pbf }), /'json' is not valid JSON.*vector_layers/);
  });

  test("mixed raster formats, empty rows, zoom above 24 and scheme xyz", async () => {
    const text = await warningsFor({
      metadata: { ...defaultMetadata("png"), scheme: "xyz", maxzoom: "25" },
      tiles: [
        { z: 0, x: 0, y: 0, data: tileBytes.png() },
        { z: 1, x: 0, y: 0, data: tileBytes.jpg() },
        { z: 1, x: 1, y: 1, data: null },
        { z: 25, x: 0, y: 0, data: tileBytes.png() },
      ],
    });

    assert.match(text, /mixed image formats \(png, jpg\)/);
    assert.match(text, /1 tile row\(s\) have no image/);
    assert.match(text, /Zoom levels 25-25 will not be served/);
    assert.match(text, /scheme 'xyz'/);
  });
});

describe("Upload API with validation", () => {
  const formats = [
    ["png", "image/png", undefined],
    ["jpg", "image/jpeg", undefined],
    ["jpeg", "image/jpeg", undefined],
    ["webp", "image/webp", undefined],
    ["pbf", "application/x-protobuf", "gzip"],
  ];

  for (const [format, contentType, encoding] of formats) {
    test(`${format.toUpperCase()} upload: ${format} URL and ${contentType} tiles`, async () => {
      const res = await upload(await buildValid(file(format), format, { tag: format }));

      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.match(res.body.data.tileUrl, new RegExp(`/\\{z\\}/\\{x\\}/\\{y\\}\\.${format}$`));
      assert.deepEqual(res.body.data.warnings, []);

      const tile = await request(ctx.app).get(res.body.data.tileUrl.replace("{z}/{x}/{y}", "1/0/0"));
      assert.equal(tile.status, 200);
      assert.equal(tile.headers["content-type"], contentType);
      assert.equal(tile.headers["content-encoding"], encoding);
    });
  }

  test("accepted file with metadata issues returns 201 with warnings (also stored for the dashboard)", async () => {
    const res = await upload(await buildMBTiles(file(), { metadata: null, tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.png() }] }));

    assert.equal(res.status, 201);
    assert.ok(res.body.data.warnings.length > 0);
    assert.deepEqual(res.body.data.validationWarnings, res.body.data.warnings);

    const publicView = await request(ctx.app).get(`/api/v1/tiles/${res.body.data._id}`);
    assert.equal("validationWarnings" in publicView.body.data, false, "warnings are not public");
  });

  const invalidCases = [
    ["empty file", async () => { const p = file(); fs.writeFileSync(p, ""); return p; }, /empty/],
    ["not SQLite", async () => { const p = file(); fs.writeFileSync(p, Buffer.alloc(4096, 1)); return p; }, /not an SQLite database/],
    ["no tiles", () => buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [] }), /no tiles/],
    ["GIF tiles", () => buildMBTiles(file(), { metadata: defaultMetadata("png"), tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.gif() }] }), /GIF/],
  ];

  for (const [name, make, pattern] of invalidCases) {
    test(`invalid upload (${name}) is a 400 with a clear message and leaves nothing behind`, async () => {
      const before = { stored: storedFiles().length, records: await ctx.Tile.countDocuments() };

      const res = await upload(await make());

      assert.equal(res.status, 400);
      assert.match(res.body.message, pattern);
      assert.equal(res.body.errors[0].field, "file");
      assert.equal(storedFiles().length, before.stored);
      assert.equal(await ctx.Tile.countDocuments(), before.records);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(stagingFiles(), []);
    });
  }

  test("TileJSON uses the corrected zoom range and derived bounds, not the wrong metadata", async () => {
    const res = await upload(await buildMBTiles(file(), { metadata: { ...defaultMetadata("png"), maxzoom: "18", bounds: "bad" }, tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.png() }, { z: 1, x: 1, y: 1, data: tileBytes.png() }] }));
    const tileJson = await request(ctx.app).get(`/api/v1/tiles/${res.body.data._id}/tilejson.json`);

    assert.equal(res.status, 201);
    assert.equal(tileJson.body.maxzoom, 1);
    assert.deepEqual(tileJson.body.bounds, res.body.data.bounds);
    assert.deepEqual(tileJson.body.center, res.body.data.center);
  });

  test("vector_layers from metadata are stored and exposed in TileJSON", async () => {
    const res = await upload(await buildMBTiles(file(), { metadata: { ...defaultMetadata("pbf"), json: VECTOR_LAYERS_JSON }, tiles: [{ z: 0, x: 0, y: 0, data: tileBytes.pbfGzip() }] }));
    const tileJson = await request(ctx.app).get(`/api/v1/tiles/${res.body.data._id}/tilejson.json`);

    assert.equal(res.body.data.vectorLayers[0].id, "roads");
    assert.equal(tileJson.body.vector_layers[0].id, "roads");
  });
});
