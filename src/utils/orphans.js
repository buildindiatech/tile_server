import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Compares the MBTiles files on disk with the tileset records in MongoDB.
 * READ-ONLY: never deletes, moves or changes anything.
 *
 * @param {{ Tile: import("mongoose").Model, mbtilesDir: string, stagingDir: string }} options
 */
export const findOrphans = async ({ Tile, mbtilesDir, stagingDir }) => {
  const listFiles = async (dir) => {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const files = [];

      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;

        const stat = await fsp.stat(path.join(dir, entry.name));
        files.push({ fileName: entry.name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() });
      }

      return files;
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
  };

  const records = await Tile.find({}, { filePath: 1, fileName: 1, status: 1, projectName: 1, tileName: 1, "webp.fileName": 1 }).select("+filePath").lean();

  const describe = (record) => ({ tileId: String(record._id), status: record.status, projectName: record.projectName, tileName: record.tileName });

  // Compare by file name: stored paths may be container paths (/app/uploads/...).
  const referenced = new Map();

  for (const record of records) {
    const name = path.basename(record.filePath || record.fileName || "");
    if (name) referenced.set(name, record);

    // Generated WebP version (Phase 3)
    if (record.webp?.fileName) referenced.set(path.basename(record.webp.fileName), { ...record, kind: "webp" });
  }

  const kindOf = (fileName) => (/\.webp-(lossless|q90|q80)-[0-9a-f]{8}\.mbtiles$/.test(fileName) ? "webp" : "original");

  const files = await listFiles(mbtilesDir);
  const onDisk = new Set(files.map((file) => file.fileName));

  const unreferencedFiles = files
    .filter((file) => !referenced.has(file.fileName) && !/-(journal|wal|shm)$/.test(file.fileName))
    .map((file) => ({ ...file, kind: kindOf(file.fileName) }));
  const sqliteSideFiles = files.filter((file) => /-(journal|wal|shm)$/.test(file.fileName));

  // Files that belong to a tileset (Phase 4 storage summary; additive field).
  const referencedFiles = files
    .filter((file) => referenced.has(file.fileName))
    .map((file) => {
      const record = referenced.get(file.fileName);
      return { ...file, kind: record.kind || "original", ...describe(record) };
    });

  const missingFiles = [...referenced.entries()]
    .filter(([name]) => !onDisk.has(name))
    .map(([name, record]) => ({ tileId: String(record._id), fileName: name, kind: record.kind || "original", status: record.status, projectName: record.projectName, tileName: record.tileName }));

  const stagingFiles = (await listFiles(stagingDir)).map((file) => ({ ...file, kind: kindOf(file.fileName) === "webp" ? "webp-partial" : "upload" }));
  const sum = (list) => list.reduce((total, file) => total + file.sizeBytes, 0);

  return {
    checkedAt: new Date().toISOString(),
    totals: {
      tilesetRecords: records.length,
      filesInStorage: files.length,
      unreferencedFiles: unreferencedFiles.length,
      unreferencedWebpFiles: unreferencedFiles.filter((file) => file.kind === "webp").length,
      unreferencedBytes: sum(unreferencedFiles),
      missingFiles: missingFiles.length,
      stagingFiles: stagingFiles.length,
    },
    unreferencedFiles,
    referencedFiles,
    missingFiles,
    sqliteSideFiles,
    stagingFiles,
  };
};
