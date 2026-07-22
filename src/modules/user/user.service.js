const User = require("./user.model");
const ApiError = require("../../utils/ApiError");
const { getPagination, buildMeta } = require("../../utils/pagination");

const createUser = async (payload) => {
  const existingUser = await User.findOne({
    email: payload.email,
  });

  if (existingUser) {
    throw ApiError.conflict("Email already exists");
  }

  const user = await User.create(payload);

  return user;
};

const getAllUsers = async (query) => {
  const { page, limit, skip } = getPagination(query);
  const filter = {};

  if (query.role) filter.role = query.role;
  if (query.search) {
    filter.$or = [{ name: { $regex: query.search, $options: "i" } }, { email: { $regex: query.search, $options: "i" } }];
  }

  const [users, total] = await Promise.all([User.find(filter).skip(skip).limit(limit).sort("-createdAt"), User.countDocuments(filter)]);

  return { users, meta: buildMeta(total, page, limit) };
};

const getUserById = async (id) => {
  const user = await User.findById(id);
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

const updateProfile = async (userId, updates) => {
  const user = await User.findByIdAndUpdate(userId, updates, {
    new: true,
    runValidators: true,
  });
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

const updateAvatar = async (userId, avatarPath) => {
  const user = await User.findByIdAndUpdate(userId, { avatar: avatarPath }, { new: true, runValidators: true });
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

const updateUserRole = async (id, role) => {
  const user = await User.findByIdAndUpdate(id, { role }, { new: true, runValidators: true });
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

const deactivateUser = async (id) => {
  const user = await User.findByIdAndUpdate(id, { isActive: false }, { new: true });
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

const deleteUser = async (id) => {
  const user = await User.findByIdAndDelete(id);
  if (!user) throw ApiError.notFound("User not found");
  return user;
};

module.exports = {
  createUser,
  getAllUsers,
  getUserById,
  updateProfile,
  updateAvatar,
  updateUserRole,
  deactivateUser,
  deleteUser,
};
