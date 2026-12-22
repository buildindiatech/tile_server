import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { verifyAccessToken } from "../utils/generateTokens.js";
import User from "../modules/user/user.model.js";

/**
 * Verifies the JWT access token from the Authorization header (Bearer)
 * and attaches the authenticated user to req.user.
 */
const authenticate = asyncHandler(async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw ApiError.unauthorized("Authentication token missing");
  }

  const token = authHeader.split(" ")[1];

  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch (err) {
    throw ApiError.unauthorized("Invalid or expired token");
  }

  const user = await User.findById(decoded.id).select("-password -refreshToken");

  if (!user) {
    throw ApiError.unauthorized("User belonging to this token no longer exists");
  }

  if (!user.isActive) {
    throw ApiError.forbidden("Your account has been deactivated");
  }

  req.user = user;
  next();
});

/**
 * For endpoints that are public but return more to signed-in users (the
 * dashboard). No Authorization header: continue as an anonymous request.
 * A header that is present but invalid is still rejected with 401, so an
 * expired dashboard session is noticed instead of silently seeing public data.
 */
export const optionalAuthenticate = (req, res, next) => {
  if (!req.headers.authorization) {
    return next();
  }

  return authenticate(req, res, next);
};

export default authenticate;
