const asyncHandler = require("../../utils/asyncHandler");
const ApiResponse = require("../../utils/ApiResponse");
const userService = require("./user.service");

const createUser = asyncHandler(async (req, res) => {
  const user = await userService.createUser(req.body);
  new ApiResponse(201, user, "User created successfully").send(res);
});

const getMe = asyncHandler(async (req, res) => {
  new ApiResponse(200, req.user, "Current user fetched successfully").send(res);
});

const getAllUsers = asyncHandler(async (req, res) => {
  const { users, meta } = await userService.getAllUsers(req.query);
  new ApiResponse(200, { users, meta }, "Users fetched successfully").send(res);
});

const getUserById = asyncHandler(async (req, res) => {
  const user = await userService.getUserById(req.params.id);
  new ApiResponse(200, user, "User fetched successfully").send(res);
});

const updateProfile = asyncHandler(async (req, res) => {
  const user = await userService.updateProfile(req.user.id, req.body);
  new ApiResponse(200, user, "Profile updated successfully").send(res);
});

const uploadAvatar = asyncHandler(async (req, res) => {
  if (!req.file) {
    return new ApiResponse(400, null, "No file uploaded").send(res);
  }
  const avatarPath = `/uploads/${req.file.filename}`;
  const user = await userService.updateAvatar(req.user.id, avatarPath);
  new ApiResponse(200, user, "Avatar uploaded successfully").send(res);
});

const updateUserRole = asyncHandler(async (req, res) => {
  const user = await userService.updateUserRole(req.params.id, req.body.role);
  new ApiResponse(200, user, "User role updated successfully").send(res);
});

const deactivateUser = asyncHandler(async (req, res) => {
  const user = await userService.deactivateUser(req.params.id);
  new ApiResponse(200, user, "User deactivated successfully").send(res);
});

const deleteUser = asyncHandler(async (req, res) => {
  await userService.deleteUser(req.params.id);
  new ApiResponse(200, null, "User deleted successfully").send(res);
});

module.exports = {
  createUser,
  getMe,
  getAllUsers,
  getUserById,
  updateProfile,
  uploadAvatar,
  updateUserRole,
  deactivateUser,
  deleteUser,
};
