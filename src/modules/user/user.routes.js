const express = require("express");
const userController = require("./user.controller");
const validate = require("../../middlewares/validate.middleware");
const userValidation = require("./user.validation");
const authenticate = require("../../middlewares/auth.middleware");
const authorize = require("../../middlewares/rbac.middleware");
const { uploadSingle } = require("../../middlewares/upload.middleware");
const { ROLES } = require("../../constants/roles");

const router = express.Router();

// All routes below require authentication
router.use(authenticate);

// Current user
router.get("/me", userController.getMe);
router.patch("/me", validate(userValidation.updateProfile), userController.updateProfile);
router.post("/me/avatar", uploadSingle("avatar"), userController.uploadAvatar);
router.post("/", authorize(ROLES.ADMIN), validate(userValidation.createUser), userController.createUser);

// Admin-only user management (static RBAC)
router.post("/", authorize(ROLES.ADMIN), validate(userValidation.createUser), userController.createUser);
router.get("/", authorize(ROLES.ADMIN, ROLES.MODERATOR), userController.getAllUsers);
router.get("/:id", authorize(ROLES.ADMIN, ROLES.MODERATOR), validate(userValidation.userIdParam, "params"), userController.getUserById);
router.patch(
  "/:id/role",
  authorize(ROLES.ADMIN),
  validate(userValidation.userIdParam, "params"),
  validate(userValidation.updateUserRole),
  userController.updateUserRole,
);
router.patch("/:id/deactivate", authorize(ROLES.ADMIN), validate(userValidation.userIdParam, "params"), userController.deactivateUser);
router.delete("/:id", authorize(ROLES.ADMIN), validate(userValidation.userIdParam, "params"), userController.deleteUser);

module.exports = router;
