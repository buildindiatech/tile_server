const express = require("express");
const authController = require("./auth.controller");
const validate = require("../../middlewares/validate.middleware");
const authValidation = require("./auth.validation");
const authenticate = require("../../middlewares/auth.middleware");
// const { authLimiter } = require("../../middlewares/rateLimiter.middleware");

const router = express.Router();

router.post("/register", validate(authValidation.register), authController.register);
// router.post("/register", authLimiter, validate(authValidation.register), authController.register);
router.post("/login", validate(authValidation.login), authController.login);
// router.post("/login", authLimiter, validate(authValidation.login), authController.login);
router.post("/refresh-token", validate(authValidation.refreshToken), authController.refresh);
router.post("/logout", authenticate, authController.logout);
router.patch("/change-password", authenticate, validate(authValidation.changePassword), authController.changePassword);

module.exports = router;
