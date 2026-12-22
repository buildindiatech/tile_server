import path from "node:path";
import winston from "winston";

import env from "../config/env.js";

const isProduction = env.NODE_ENV === "production";
const isTest = env.NODE_ENV === "test";

// Development console format: one line, with request metadata appended.
const devFormat = winston.format.printf(({ level, message, timestamp, stack, ...meta }) => {
  const details = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";

  return `${timestamp} [${level}]: ${stack || message}${details}`;
});

const transports = [new winston.transports.Console()];

if (env.LOG_TO_FILE && !isTest) {
  // Bounded on disk: each file rotates at LOG_FILE_MAX_MB, keeping LOG_FILE_MAX_FILES files.
  const fileOptions = {
    maxsize: env.LOG_FILE_MAX_MB * 1024 * 1024,
    maxFiles: env.LOG_FILE_MAX_FILES,
    tailable: true,
    format: winston.format.combine(winston.format.uncolorize(), winston.format.json()),
  };

  transports.push(
    new winston.transports.File({ ...fileOptions, filename: path.join(env.LOG_DIR, "error.log"), level: "error" }),
    new winston.transports.File({ ...fileOptions, filename: path.join(env.LOG_DIR, "combined.log") }),
  );
}

const logger = winston.createLogger({
  level: env.LOG_LEVEL,
  silent: isTest && !process.env.LOG_LEVEL,

  format: winston.format.combine(
    winston.format.timestamp({
      format: "YYYY-MM-DD HH:mm:ss",
    }),

    winston.format.errors({
      stack: true,
    }),

    isProduction ? winston.format.json() : winston.format.combine(winston.format.colorize(), devFormat),
  ),

  transports,

  exitOnError: false,
});

export default logger;
