import mongoose from "mongoose";

import env from "./env.js";
import logger from "../utils/logger.js";

mongoose.set("strictQuery", true);

/** Connects to MongoDB. Throws on failure; the caller decides how to stop (see src/server.js). */
const connectDB = async () => {
  const conn = await mongoose.connect(env.MONGO_URI, {
    serverSelectionTimeoutMS: env.MONGO_CONNECT_TIMEOUT_MS,
  });

  logger.info(`MongoDB connected: ${conn.connection.host}`);
};

export const disconnectDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info("MongoDB connection closed");
  }
};

/** Readiness: connected and answering a ping within timeoutMs. Never throws. */
export const checkDatabase = async (timeoutMs = 2000) => {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return false;
  }

  let timer;

  try {
    await Promise.race([
      mongoose.connection.db.admin().ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("ping timeout")), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

mongoose.connection.on("disconnected", () => {
  logger.warn("MongoDB disconnected");
});

mongoose.connection.on("reconnected", () => {
  logger.info("MongoDB reconnected");
});

export default connectDB;
