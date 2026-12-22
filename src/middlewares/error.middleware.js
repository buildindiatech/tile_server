import ApiError from "../utils/ApiError.js";
import logger from "../utils/logger.js";
import { getClientIp } from "../config/proxy.js";

const INTERNAL_ERROR_MESSAGE = "Internal server error";

/**
 * Normalizes known error types (Mongoose, JWT, Multer, body-parser, etc.) into
 * ApiError before the final error handler sends the response. Unknown errors
 * become a generic 500 so internal details never reach the client; the
 * original error is kept as `cause` for the server log.
 */
export const errorConverter = (err, req, res, next) => {
  if (err instanceof ApiError) {
    return next(err);
  }

  let statusCode = 500;
  let message = INTERNAL_ERROR_MESSAGE;

  if (err.name === "ValidationError" && err.errors) {
    // Mongoose validation error
    statusCode = 400;
    message = Object.values(err.errors)
      .map((e) => e.message)
      .join(", ");
  } else if (err.code === 11000) {
    // Mongoose duplicate key error
    statusCode = 409;
    const field = Object.keys(err.keyValue || {})[0];
    message = `${field} already exists`;
  } else if (err.name === "CastError") {
    // Mongoose invalid ObjectId
    statusCode = 400;
    message = `Invalid value for field: ${err.path}`;
  } else if (err.name === "JsonWebTokenError") {
    statusCode = 401;
    message = "Invalid token";
  } else if (err.name === "TokenExpiredError") {
    statusCode = 401;
    message = "Token expired";
  } else if (err.name === "MulterError") {
    statusCode = 400;
    message = err.message;
  } else if (err.type === "entity.parse.failed") {
    // body-parser: malformed JSON
    statusCode = 400;
    message = "Malformed JSON request body";
  } else if (err.type === "entity.too.large") {
    statusCode = 413;
    message = "Request body too large";
  } else if (Number.isInteger(err.statusCode || err.status) && (err.statusCode || err.status) < 500 && err.expose) {
    // Other expected client errors raised by Express/http-errors
    statusCode = err.statusCode || err.status;
    message = err.message;
  }

  const error = new ApiError(statusCode, message, [], statusCode < 500);
  error.cause = err;

  return next(error);
};

/* eslint-disable-next-line no-unused-vars */
export const errorHandler = (err, req, res, next) => {
  const statusCode = Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const isServerError = statusCode >= 500;
  const original = err.cause || err;

  const logMeta = {
    requestId: req.id,
    method: req.method,
    url: req.originalUrl,
    status: statusCode,
    ip: getClientIp(req),
    ...(req.user && { userId: String(req.user.id) }),
  };

  if (isServerError) {
    // Full diagnostic detail stays in the private server log.
    logger.error(original.message || INTERNAL_ERROR_MESSAGE, { ...logMeta, stack: original.stack });
  } else {
    logger.warn(err.message, logMeta);
  }

  if (res.headersSent) {
    // A streamed response (e.g. a file download) failed midway; let Express close the connection.
    return next(err);
  }

  // Error responses must never be cached by browsers or Cloudflare (the state may change any moment).
  res.setHeader("Cache-Control", "no-store");

  return res.status(statusCode).json({
    success: false,
    message: isServerError && !err.isOperational ? INTERNAL_ERROR_MESSAGE : err.message,
    errors: isServerError ? [] : err.errors || [],
    requestId: req.id,
  });
};
