import express from "express";

import * as userController from "./user.controller.js";
import * as userValidation from "./user.validation.js";

import validate from "../../middlewares/validate.middleware.js";
import authenticate from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/rbac.middleware.js";
import noStore from "../../middlewares/noStore.middleware.js";

import { uploadSingle } from "../../middlewares/upload.middleware.js";
import { ROLES } from "../../constants/roles.js";

const router = express.Router();

// All routes below require authentication
router.use(noStore, authenticate);

// Current user
router.get("/me", userController.getMe);

router.patch("/me", validate(userValidation.updateProfile), userController.updateProfile);

router.post("/me/avatar", uploadSingle("avatar"), userController.uploadAvatar);

// Admin-only user management (static RBAC)
router.post("/", authorize(ROLES.ADMIN), validate(userValidation.createUser), userController.createUser);

router.get("/", authorize(ROLES.ADMIN, ROLES.MODERATOR), validate(userValidation.listUsersQuery, "query"), userController.getAllUsers);

router.get("/:id", authorize(ROLES.ADMIN, ROLES.MODERATOR), validate(userValidation.userIdParam, "params"), userController.getUserById);

router.patch(
  "/:id",
  authorize(ROLES.ADMIN),
  validate(userValidation.userIdParam, "params"),
  validate(userValidation.updateUserProfile),
  userController.updateUserProfile,
);

router.patch(
  "/:id/role",
  authorize(ROLES.ADMIN),
  validate(userValidation.userIdParam, "params"),
  validate(userValidation.updateUserRole),
  userController.updateUserRole,
);

router.patch("/:id/toggle", authorize(ROLES.ADMIN), validate(userValidation.userIdParam, "params"), userController.toggleUserStatus);

router.delete("/:id", authorize(ROLES.ADMIN), validate(userValidation.userIdParam, "params"), userController.deleteUser);

export default router;
