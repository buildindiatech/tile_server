const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Creates a directory (recursively) if it doesn't already exist.
 */
const ensureDirExists = (dirPath) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

/**
 * Generates a unique filename so uploaded files never collide or overwrite
 * each other, regardless of the original filename.
 * Combines a timestamp + random hex + Mongo-style ObjectId for extra entropy.
 */
const generateUniqueFileName = (originalName = '') => {
  const ext = path.extname(originalName).toLowerCase();
  const objectId = crypto.randomBytes(12).toString('hex'); // ObjectId-like, 24 hex chars
  const timestamp = Date.now();
  return `${timestamp}-${objectId}${ext}`;
};

/**
 * Strips characters that could enable directory traversal or unsafe paths
 * from a filename. Used before deriving generated names from user input.
 */
const sanitizeFileName = (fileName = '') => {
  return path
    .basename(fileName)
    .replace(/[^a-zA-Z0-9._-]/g, '_');
};

/**
 * Ensures a resolved path stays within an expected base directory,
 * guarding against directory traversal (e.g. "../../etc/passwd").
 */
const isPathInsideDirectory = (targetPath, baseDir) => {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
};

/**
 * Deletes a file if it exists. Never throws — returns false on failure
 * so callers (e.g. cleanup after a failed upload) don't need try/catch.
 */
const deleteFileIfExists = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  } catch (err) {
    return false;
  }
};

const getFileSizeInBytes = (filePath) => {
  const stats = fs.statSync(filePath);
  return stats.size;
};

module.exports = {
  ensureDirExists,
  generateUniqueFileName,
  sanitizeFileName,
  isPathInsideDirectory,
  deleteFileIfExists,
  getFileSizeInBytes,
};
