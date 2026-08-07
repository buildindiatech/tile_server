import ApiError from "../utils/ApiError.js";

const notFound = (req, res, next) => {
  next(ApiError.notFound(`Route not found - ${req.originalUrl}`));
};

export default notFound;
