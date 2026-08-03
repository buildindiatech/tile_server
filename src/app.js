const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const morgan = require("morgan");
const mongoSanitize = require("express-mongo-sanitize");
const xss = require("xss-clean");
const path = require("path");

const env = require("./config/env");
const logger = require("./utils/logger");
const routes = require("./routes");
const notFound = require("./middlewares/notFound.middleware");
const { errorConverter, errorHandler } = require("./middlewares/error.middleware");

const app = express();

app.use(helmet());

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:3000",
  "https://tile.thebi.tech",
  "https://construction.ravplot.com",
  "https://bi.ravplot.com",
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

module.exports = app;
