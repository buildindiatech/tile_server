const asyncHandler = require("../../utils/asyncHandler");
const ApiResponse = require("../../utils/ApiResponse");
const authService = require("./auth.service");

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict",
};

const register = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.register(req.body);
  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);
  new ApiResponse(201, { user, accessToken: tokens.accessToken }, "Registered successfully").send(res);
});

const login = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.login(req.body);
  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);
  new ApiResponse(200, { user, accessToken: tokens.accessToken }, "Logged in successfully").send(res);
});

const refresh = asyncHandler(async (req, res) => {
  const incomingToken = req.body.refreshToken || req.cookies.refreshToken;
  const tokens = await authService.refreshAccessToken(incomingToken);
  res.cookie("refreshToken", tokens.refreshToken, cookieOptions);
  new ApiResponse(200, { accessToken: tokens.accessToken }, "Token refreshed successfully").send(res);
});

const logout = asyncHandler(async (req, res) => {
  await authService.logout(req.user.id);
  res.clearCookie("refreshToken", cookieOptions);
  new ApiResponse(200, null, "Logged out successfully").send(res);
});

const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  await authService.changePassword(req.user.id, currentPassword, newPassword);
  new ApiResponse(200, null, "Password changed successfully").send(res);
});

module.exports = { register, login, refresh, logout, changePassword };
