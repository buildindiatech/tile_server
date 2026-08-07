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

export const updateById = (id, updates) =>
  Tile.findByIdAndUpdate(id, updates, {
    new: true,
    runValidators: true,
  });

export const deleteById = (id) => Tile.findByIdAndDelete(id);
