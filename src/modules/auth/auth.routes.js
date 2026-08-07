import express from "express";

import * as authController from "./auth.controller.js";
import validate from "../../middlewares/validate.middleware.js";
import * as authValidation from "./auth.validation.js";
import authenticate from "../../middlewares/auth.middleware.js";
// import { authLimiter } from "../../middlewares/rateLimiter.middleware.js";

const router = express.Router();

router.post("/register", validate(authValidation.register), authController.register);

// router.post(
//   "/register",
//   authLimiter,
//   validate(authValidation.register),
//   authController.register,
// );

router.post("/login", validate(authValidation.login), authController.login);

// router.post(
//   "/login",
//   authLimiter,
//   validate(authValidation.login),
//   authController.login,
// );

router.post("/refresh-token", validate(authValidation.refreshToken), authController.refresh);

router.post("/logout", authenticate, authController.logout);

router.patch("/change-password", authenticate, validate(authValidation.changePassword), authController.changePassword);

export default router;
