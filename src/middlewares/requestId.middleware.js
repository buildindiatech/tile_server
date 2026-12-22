import { randomUUID } from "node:crypto";

/** Tags every request with an id that appears in logs and error responses. */
const requestId = (req, res, next) => {
  req.id = randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
};

export default requestId;
