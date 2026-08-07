import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Creates a directory (recursively) if it doesn't already exist.
 */
export const ensureDirExists = (dirPath) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

/**
 * Generates a unique filename so uploaded files never collide or overwrite
 * each other, regardless of the original filename.
 * Combines a timestamp + random hex + Mongo-style ObjectId for extra entropy.
 */
export const generateUniqueFileName = (originalName = "") => {
  const ext = path.extname(originalName).toLowerCase();
  const objectId = crypto.randomBytes(12).toString("hex");
  const timestamp = Date.now();

  return `${timestamp}-${objectId}${ext}`;
};

/**
 * Strips characters that could enable directory traversal or unsafe paths
 * from a filename. Used before deriving generated names from user input.
 */
export const sanitizeFileName = (fileName = "") => {
  return path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
};

/**
 * Ensures a resolved path stays within an expected base directory,
 * guarding against directory traversal (e.g. "../../etc/passwd").
 */
export const isPathInsideDirectory = (targetPath, baseDir) => {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);

  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
};

/**
 * Deletes a file if it exists. Never throws — returns false on failure
 * so callers (e.g. cleanup after a failed upload) don't need try/catch.
 */
export const deleteFileIfExists = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }

    return false;
  } catch {
    return false;
  }
};

export const getFileSizeInBytes = (filePath) => {
  const stats = fs.statSync(filePath);
  return stats.size;
};
