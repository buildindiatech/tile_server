import asyncHandler from "../../utils/asyncHandler.js";
import ApiResponse from "../../utils/ApiResponse.js";
import ApiError from "../../utils/ApiError.js";

import * as authService from "./auth.service.js";

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict",
};

export const register = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.register(req.body);

  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);

  new ApiResponse(
    201,
    {
      user,
      accessToken: tokens.accessToken,
    },
    "Registered successfully",
  ).send(res);
});

export const login = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.login(req.body);

  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);

  new ApiResponse(
    200,
    {
      user,
      accessToken: tokens.accessToken,
    },
    "Logged in successfully",
  ).send(res);
});

export const refresh = asyncHandler(async (req, res) => {
  const incomingToken = req.body?.refreshToken || req.cookies?.refreshToken;

  if (!incomingToken) {
    throw ApiError.unauthorized("Refresh token missing");
  }

  const tokens = await authService.refreshAccessToken(incomingToken);

  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);

  new ApiResponse(200, { accessToken: tokens.accessToken }, "Token refreshed successfully").send(res);
});

export const logout = asyncHandler(async (req, res) => {
  await authService.logout(req.user.id);

  res.clearCookie("refreshToken", cookieOptions);

  new ApiResponse(200, null, "Logged out successfully").send(res);
});

export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  await authService.changePassword(req.user.id, currentPassword, newPassword);

  new ApiResponse(200, null, "Password changed successfully").send(res);
});
