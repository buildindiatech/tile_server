import crypto from "node:crypto";

import jwt from "jsonwebtoken";

import env from "../config/env.js";

/**
 * @param {Object} payload - typically { id, role }
 */
export const generateAccessToken = (payload) => {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN,
  });
};

/**
 * Refresh tokens carry a random unique id (jti). JWT timestamps have 1-second
 * resolution, so without it two tokens issued for the same user within the
 * same second were identical and an "old" token stayed valid after rotation.
 * Tokens issued before this change (no jti) still verify and rotate normally.
 */
export const generateRefreshToken = (payload) => {
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
    jwtid: crypto.randomUUID(),
  });
};

export const verifyAccessToken = (token) => jwt.verify(token, env.JWT_ACCESS_SECRET);

export const verifyRefreshToken = (token) => jwt.verify(token, env.JWT_REFRESH_SECRET);

export const generateAuthTokens = (user) => {
  const payload = {
    id: user._id,
    role: user.role,
  };

  return {
    accessToken: generateAccessToken(payload),
    refreshToken: generateRefreshToken(payload),
  };
};
