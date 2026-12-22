import Tile from "./tile.model.js";

export const create = (data) => Tile.create(data);

export const findAll = ({ filter = {}, skip = 0, limit = 10, sort = "-createdAt" } = {}) => Tile.find(filter).skip(skip).limit(limit).sort(sort);

export const countAll = (filter = {}) => Tile.countDocuments(filter);

export const findById = (id, { withFilePath = false } = {}) => {
  const query = Tile.findById(id);

  if (withFilePath) {
    query.select("+filePath");
  }

  return query;
};

/** Plain record with the fields needed to serve tiles (used by the metadata cache). */
export const findForServing = (id) => Tile.findById(id).select("+filePath").lean();

export const updateById = (id, updates) =>
  Tile.findByIdAndUpdate(id, updates, {
    returnDocument: "after",
    runValidators: true,
  });

/**
 * Atomically applies a file replacement and returns the document as it was
 * *before* the update (with filePath), so the caller retires exactly the file
 * that was replaced, even if two replacements race.
 */
export const replaceFileById = (id, updates) =>
  Tile.findByIdAndUpdate(id, updates, {
    returnDocument: "before",
    runValidators: true,
  }).select("+filePath");

export const deleteById = (id) => Tile.findByIdAndDelete(id);

/** Atomically deletes a tileset and returns the deleted document with its filePath. */
export const deleteByIdReturningFile = (id) => Tile.findByIdAndDelete(id).select("+filePath");
