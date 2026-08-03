const Tile = require("./tile.model");

const create = (data) => Tile.create(data);

const findAll = ({ filter = {}, skip = 0, limit = 10, sort = "-createdAt" } = {}) => Tile.find(filter).skip(skip).limit(limit).sort(sort);

const countAll = (filter = {}) => Tile.countDocuments(filter);

const findById = (id, { withFilePath = false } = {}) => {
  const query = Tile.findById(id);
  if (withFilePath) query.select("+filePath");
  return query;
};

const updateById = (id, updates) => Tile.findByIdAndUpdate(id, updates, { new: true, runValidators: true });

const deleteById = (id) => Tile.findByIdAndDelete(id);

module.exports = { create, findAll, countAll, findById, updateById, deleteById };
