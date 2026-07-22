/**
 * Builds pagination options from req.query and a standard response meta object.
 * Usage:
 *   const { skip, limit, page } = getPagination(req.query);
 *   const [items, total] = await Promise.all([
 *     Model.find(filter).skip(skip).limit(limit),
 *     Model.countDocuments(filter),
 *   ]);
 *   res.json(new ApiResponse(200, { items, meta: buildMeta(total, page, limit) }));
 */
const getPagination = (query) => {
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 100);
  const skip = (page - 1) * limit;
  return { page, limit, skip };
};

const buildMeta = (totalItems, page, limit) => ({
  totalItems,
  currentPage: page,
  totalPages: Math.ceil(totalItems / limit) || 1,
  pageSize: limit,
});

module.exports = { getPagination, buildMeta };
