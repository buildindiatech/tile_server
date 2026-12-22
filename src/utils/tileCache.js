import env from "../config/env.js";

/**
 * Bounded in-memory cache of the tileset fields needed to serve tiles, so a tile
 * request does not need a MongoDB query. Every change made through the API
 * calls invalidate(id) immediately; the TTL is only a safety net for changes
 * made outside the API. Single process only (as is the SQLite pool).
 *
 * - LRU: at most `maxEntries` tilesets.
 * - Unknown ids are cached briefly too (deleted tilesets still requested by
 *   external apps would otherwise hit MongoDB on every tile).
 * - Concurrent misses for the same id share one database query.
 */
const settings = {
  maxEntries: env.TILE_CACHE_MAX_ENTRIES,
  ttlMs: env.TILE_CACHE_TTL_MS,
  negativeTtlMs: Math.min(10 * 1000, env.TILE_CACHE_TTL_MS),
};

const entries = new Map(); // id -> { value, expiresAt }
const pending = new Map(); // id -> Promise
const stats = { hits: 0, misses: 0, invalidations: 0 };
let generation = 0; // bumps on every invalidation, so in-flight loads cannot store stale data

export const getCachedTile = async (id, loader) => {
  const key = String(id);
  const entry = entries.get(key);

  if (entry && entry.expiresAt > Date.now()) {
    // Refresh LRU position.
    entries.delete(key);
    entries.set(key, entry);
    stats.hits += 1;
    return entry.value;
  }

  stats.misses += 1;

  if (pending.has(key)) {
    return pending.get(key);
  }

  const startedAt = generation;
  const load = (async () => {
    try {
      const value = await loader(key);

      // Do not store a result that may predate an invalidation that happened meanwhile.
      if (startedAt === generation) {
        entries.delete(key);
        entries.set(key, { value, expiresAt: Date.now() + (value ? settings.ttlMs : settings.negativeTtlMs) });

        while (entries.size > settings.maxEntries) {
          entries.delete(entries.keys().next().value);
        }
      }

      return value;
    } finally {
      pending.delete(key);
    }
  })();

  pending.set(key, load);
  return load;
};

export const invalidateTile = (id) => {
  generation += 1;
  stats.invalidations += 1;
  entries.delete(String(id));
  pending.delete(String(id));
};

export const clearTileCache = () => {
  generation += 1;
  entries.clear();
  pending.clear();
};

export const getTileCacheStats = () => ({ ...stats, size: entries.size, maxEntries: settings.maxEntries, ttlMs: settings.ttlMs });

/** Test helper. */
export const configureTileCache = (overrides = {}) => {
  Object.assign(settings, overrides);
  clearTileCache();
};
