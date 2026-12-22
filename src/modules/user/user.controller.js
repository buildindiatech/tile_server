import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";

import * as userService from "./user.service.js";

export const createUser = asyncHandler(async (req, res) => {
  const user = await userService.createUser(req.body);

  new ApiResponse(201, user, "User created successfully").send(res);
});

export const getMe = asyncHandler(async (req, res) => {
  new ApiResponse(200, req.user, "Current user fetched successfully").send(res);
});

export const getAllUsers = asyncHandler(async (req, res) => {
  const { users, meta } = await userService.getAllUsers(req.query);

  new ApiResponse(200, { users, meta }, "Users fetched successfully").send(res);
});

export const getUserById = asyncHandler(async (req, res) => {
  const user = await userService.getUserById(req.params.id);

  new ApiResponse(200, user, "User fetched successfully").send(res);
});

export const updateProfile = asyncHandler(async (req, res) => {
  const user = await userService.updateProfile(req.user.id, req.body);

  new ApiResponse(200, user, "Profile updated successfully").send(res);
});

export const uploadAvatar = asyncHandler(async (req, res) => {
  if (!req.file) {
    return new ApiResponse(400, null, "No file uploaded").send(res);
  }

  const avatarPath = `/uploads/${req.file.filename}`;

  const user = await userService.updateAvatar(req.user.id, avatarPath);

  new ApiResponse(200, user, "Avatar uploaded successfully").send(res);
});

export const updateUserProfile = asyncHandler(async (req, res) => {
  const user = await userService.updateUserProfile(req.params.id, req.body);

  new ApiResponse(200, user, "User updated successfully").send(res);
});

export const updateUserRole = asyncHandler(async (req, res) => {
  const user = await userService.updateUserRole(req.params.id, req.body.role);

  new ApiResponse(200, user, "User role updated successfully").send(res);
});

export const toggleUserStatus = asyncHandler(async (req, res) => {
  const user = await userService.toggleUserStatus(req.params.id);

  new ApiResponse(200, user, `User ${user.isActive ? "activated" : "deactivated"} successfully`).send(res);
});

export const deleteUser = asyncHandler(async (req, res) => {
  await userService.deleteUser(req.params.id);

  new ApiResponse(200, null, "User deleted successfully").send(res);
});
