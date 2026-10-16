import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import mongoSanitize from "express-mongo-sanitize";
import xss from "xss-clean";
import path from "node:path";

import env from "./config/env.js";
import logger from "./utils/logger.js";
import routes from "./routes/index.js";
import notFound from "./middlewares/notFound.middleware.js";
import { errorConverter, errorHandler } from "./middlewares/error.middleware.js";

const app = express();

app.use(helmet());

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:3000",
  "https://tile.thebi.tech",
  "https://construction.ravplot.com",
  "https://bi.ravplot.com",
  "https://tile.ravplot.com",
  "https://test.ravplot.com",
  "https://testconst.thebi.tech",
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      console.log("Blocked by CORS:", origin);

      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

app.options("*", cors());

app.use(express.json({ limit: "10kb" }));
app.use(express.urlencoded({ extended: true, limit: "10kb" }));
app.use(cookieParser());

app.use(mongoSanitize());
app.use(xss());

app.use(compression());

if (env.NODE_ENV !== "test") {
  app.use(
    morgan(env.NODE_ENV === "development" ? "dev" : "combined", {
      stream: {
        write: (message) => logger.info(message.trim()),
      },
    }),
  );
}

app.use(`/${env.UPLOAD_DIR}`, express.static(path.join(process.cwd(), env.UPLOAD_DIR)));

app.use("/api/v1", routes);

app.use(notFound);

app.use(errorConverter);
app.use(errorHandler);

export default app;
