import express from "express";

import * as authController from "./auth.controller.js";
import validate from "../../middlewares/validate.middleware.js";
import * as authValidation from "./auth.validation.js";
import authenticate from "../../middlewares/auth.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";
import { authLimiter, loginLimiter } from "../../middlewares/rateLimiter.middleware.js";
import env from "../../config/env.js";
import ApiError from "../../utils/ApiError.js";

const router = express.Router();

router.use(noStore);

// Public self-registration is disabled; administrators create accounts (POST /api/v1/users).
// Set ALLOW_PUBLIC_REGISTRATION=true to re-enable it.
const registrationGuard = (req, res, next) => {
  if (!env.ALLOW_PUBLIC_REGISTRATION) {
    return next(ApiError.forbidden("Public registration is disabled. Please contact an administrator for an account."));
  }

  return next();
};

router.post("/register", authLimiter, registrationGuard, validate(authValidation.register), authController.register);

router.post("/login", loginLimiter, validate(authValidation.login), authController.login);

router.post("/refresh-token", authLimiter, validate(authValidation.refreshToken), authController.refresh);

router.post("/logout", authenticate, authController.logout);

router.patch("/change-password", authLimiter, authenticate, validate(authValidation.changePassword), authController.changePassword);

export default router;
