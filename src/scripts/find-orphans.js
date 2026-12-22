#!/usr/bin/env node
/**
 * Dry-run orphan report: lists MBTiles files without a tileset record, records whose
 * file is missing, and leftover staged uploads. It NEVER deletes anything; remove
 * files manually after review.
 *
 *   npm run orphans:check            (human-readable)
 *   npm run orphans:check -- --json  (machine-readable)
 *   docker exec tile-server node src/scripts/find-orphans.js
 *
 * Uses the same .env / environment as the server (MONGO_URI, UPLOAD_DIR). Only reads
 * from MongoDB (automatic index creation is disabled for this connection).
 */
import mongoose from "mongoose";

const { default: env } = await import("../config/env.js");
const { default: Tile } = await import("../modules/tile/tile.model.js");
const { MBTILES_DIR, STAGING_DIR } = await import("../utils/storage.js");
const { findOrphans } = await import("../utils/orphans.js");

const asJson = process.argv.includes("--json");
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

try {
  await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });

  const report = await findOrphans({ Tile, mbtilesDir: MBTILES_DIR, stagingDir: STAGING_DIR });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const { totals } = report;
    console.log("MBTiles orphan report (dry run - nothing was deleted)");
    console.log(`  Tileset records:      ${totals.tilesetRecords}`);
    console.log(`  Files in storage:     ${totals.filesInStorage}`);
    console.log(`  Unreferenced files:   ${totals.unreferencedFiles} (${mb(totals.unreferencedBytes)}; ${totals.unreferencedWebpFiles} generated WebP)`);
    report.unreferencedFiles.forEach((file) => console.log(`    - [${file.kind}] ${file.fileName}  ${mb(file.sizeBytes)}  modified ${file.modifiedAt}`));
    console.log(`  Records missing file: ${totals.missingFiles}`);
    report.missingFiles.forEach((item) => console.log(`    - [${item.kind}] tile ${item.tileId} (${item.projectName} / ${item.tileName}) expects ${item.fileName}`));
    console.log(`  Staged uploads:       ${totals.stagingFiles}${totals.stagingFiles ? " (removed automatically after STAGING_MAX_AGE_MS)" : ""}`);
    if (report.sqliteSideFiles.length) console.log(`  SQLite side files:    ${report.sqliteSideFiles.map((file) => file.fileName).join(", ")}`);
  }
} catch (err) {
  console.error(`Orphan check failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect().catch(() => {});
}
