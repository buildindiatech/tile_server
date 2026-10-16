import dotenv from "dotenv";

dotenv.config();

const env = {
  NODE_ENV: process.env.NODE_ENV || "development",
  PORT: process.env.PORT || 5000,
  CLIENT_URL: process.env.CLIENT_URL || "*",
  // Public origin used for absolute tile URLs in TileJSON, e.g. https://tile.thebi.tech
  PUBLIC_BASE_URL: (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),

  MONGO_URI: process.env.MONGO_URI || "mongodb://127.0.0.1:27017/myapp_db",

  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
  JWT_ACCESS_EXPIRES_IN: process.env.JWT_ACCESS_EXPIRES_IN || "15m",
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || "7d",

  MAX_FILE_UPLOAD_MB: Number(process.env.MAX_FILE_UPLOAD_MB) || 5,
  MAX_MBTILES_UPLOAD_MB: Number(process.env.MAX_MBTILES_UPLOAD_MB) || 500,
  UPLOAD_DIR: process.env.UPLOAD_DIR || "uploads",

  RATE_LIMIT_WINDOW_MIN: Number(process.env.RATE_LIMIT_WINDOW_MIN) || 15,
  RATE_LIMIT_MAX_REQUESTS: Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 100,
};

// Fail fast if critical secrets are missing in production
if (env.NODE_ENV === "production") {
  const required = ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "MONGO_URI"];

  const missing = required.filter((key) => !env[key]);

  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

export default env;
