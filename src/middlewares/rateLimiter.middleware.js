import rateLimit from "express-rate-limit";

import env from "../config/env.js";
import { getClientIp } from "../config/proxy.js";
import ApiError from "../utils/ApiError.js";

const minutes = (value) => value * 60 * 1000;

// Route the limit response through the central error handler for a consistent body.
const rejectWith = (message) => (req, res, next) => next(new ApiError(429, message));

// General API limiter. Not mounted: public tile traffic must never be rate limited here.
export const apiLimiter = rateLimit({
  windowMs: minutes(env.RATE_LIMIT_WINDOW_MIN),
  limit: env.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getClientIp,
  handler: rejectWith("Too many requests, please try again later."),
});

// Login: only failed attempts count, so normal sign-ins are never blocked.
export const loginLimiter = rateLimit({
  windowMs: minutes(env.AUTH_RATE_LIMIT_WINDOW_MIN),
  limit: env.LOGIN_RATE_LIMIT_MAX,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getClientIp,
  handler: rejectWith("Too many failed login attempts, please try again later."),
});

// Other sensitive auth routes (register, refresh-token, change-password): all requests count.
export const authLimiter = rateLimit({
  windowMs: minutes(env.AUTH_RATE_LIMIT_WINDOW_MIN),
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getClientIp,
  handler: rejectWith("Too many auth attempts, please try again later."),
});
