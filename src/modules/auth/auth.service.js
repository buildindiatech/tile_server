const User = require("../user/user.model");
const ApiError = require("../../utils/ApiError");
const { generateAuthTokens, verifyRefreshToken } = require("../../utils/generateTokens");
const { ROLES } = require("../../constants/roles");

const register = async ({ name, email, password }) => {
  const existingUser = await User.findOne({ email });

  if (existingUser) {
    throw ApiError.conflict("An account with this email already exists");
  }

  const user = await User.create({
    name,
    email,
    password,
    role: ROLES.USER,
  });

  const tokens = generateAuthTokens(user);

  user.refreshToken = tokens.refreshToken;
  await user.save({ validateBeforeSave: false });

  return { user, tokens };
};

const login = async ({ email, password }) => {
  const user = await User.findOne({ email }).select("+password");
  if (!user || !(await user.comparePassword(password))) {
    throw ApiError.unauthorized("Invalid email or password");
  }

  if (!user.isActive) {
    throw ApiError.forbidden("Your account has been deactivated");
  }

  const tokens = generateAuthTokens(user);
  user.refreshToken = tokens.refreshToken;
  await user.save({ validateBeforeSave: false });

  return { user, tokens };
};

const refreshAccessToken = async (incomingToken) => {
  let decoded;
  try {
    decoded = verifyRefreshToken(incomingToken);
  } catch (err) {
    throw ApiError.unauthorized("Invalid or expired refresh token");
  }

  const user = await User.findById(decoded.id).select("+refreshToken");
  if (!user || user.refreshToken !== incomingToken) {
    throw ApiError.unauthorized("Refresh token is invalid or has been revoked");
  }

  const tokens = generateAuthTokens(user);
  user.refreshToken = tokens.refreshToken;
  await user.save({ validateBeforeSave: false });

  return tokens;
};

const logout = async (userId) => {
  await User.findByIdAndUpdate(userId, { refreshToken: null });
};

const changePassword = async (userId, currentPassword, newPassword) => {
  const user = await User.findById(userId).select("+password");
  if (!user || !(await user.comparePassword(currentPassword))) {
    throw ApiError.badRequest("Current password is incorrect");
  }

  user.password = newPassword;
  user.refreshToken = null; // force re-login on other devices
  await user.save();
};

module.exports = { register, login, refreshAccessToken, logout, changePassword };
