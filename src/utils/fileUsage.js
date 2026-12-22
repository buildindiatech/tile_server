import path from "node:path";

/**
 * In-process registry of files that are being streamed to a client (raw MBTiles
 * downloads). Retirement after a replacement or deletion waits for these
 * downloads before deleting the file, and the storage cleanup never deletes a
 * file that is in use. Single process only, like the SQLite pool.
 *
 * Note: on Linux and macOS an open file stays readable after it is unlinked, so
 * a download that has started can always finish; the registry additionally keeps
 * the file on disk (and visible in storage reports) until the download ends.
 */
const uses = new Map(); // resolved path -> count
const waiters = new Map(); // resolved path -> [resolve]

const key = (filePath) => path.resolve(filePath);

/** Marks a file as in use. Returns a release function (safe to call more than once). */
export const acquireFileUse = (filePath) => {
  const k = key(filePath);
  uses.set(k, (uses.get(k) || 0) + 1);

  let released = false;

  return () => {
    if (released) return;
    released = true;

    const remaining = (uses.get(k) || 1) - 1;

    if (remaining > 0) {
      uses.set(k, remaining);
      return;
    }

    uses.delete(k);
    (waiters.get(k) || []).forEach((resolve) => resolve(true));
    waiters.delete(k);
  };
};

export const isFileInUse = (filePath) => uses.has(key(filePath));

export const activeFileUses = () => [...uses.entries()].map(([filePath, count]) => ({ filePath, count }));

/**
 * Resolves when no download uses the file any more (true) or after timeoutMs (false).
 */
export const waitForFileRelease = (filePath, { timeoutMs }) => {
  const k = key(filePath);

  if (!uses.has(k)) return Promise.resolve(true);

  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();

    const list = waiters.get(k) || [];
    list.push((value) => {
      clearTimeout(timer);
      resolve(value);
    });
    waiters.set(k, list);
  });
};

/** Shutdown: stop waiting for downloads (pending deletions then run immediately). */
export const abortFileWaits = () => {
  for (const list of waiters.values()) list.forEach((resolve) => resolve(false));
  waiters.clear();
};
