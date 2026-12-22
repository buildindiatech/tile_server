import Joi from "joi";

import { ROLE_LIST } from "../../constants/roles.js";
import { SEARCH_MAX_LENGTH } from "../../utils/regex.js";

export const updateProfile = Joi.object({
  name: Joi.string().trim().max(100),
  email: Joi.string().email(),
});

export const updateUserRole = Joi.object({
  role: Joi.string()
    .valid(...ROLE_LIST)
    .required(),
});

export const userIdParam = Joi.object({
  id: Joi.string()
    .regex(/^[0-9a-fA-F]{24}$/)
    .required()
    .messages({
      "string.pattern.base": "Invalid user id",
    }),
});

export const createUser = Joi.object({
  name: Joi.string().trim().max(100).required(),

  email: Joi.string().email().required(),

  password: Joi.string()
    .min(8)
    .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .required(),

  role: Joi.string()
    .valid(...ROLE_LIST)
    .required(),
});

export const listUsersQuery = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(100),
  role: Joi.string().valid(...ROLE_LIST),
  search: Joi.string().trim().max(SEARCH_MAX_LENGTH).allow(""),
  // Phase 4: account status filter and sort order.
  status: Joi.string().valid("active", "inactive"),
  sort: Joi.string().valid("newest", "oldest", "name").default("newest"),
});

// Admin edits another account's profile (same fields a user can change on their own).
export const updateUserProfile = Joi.object({
  name: Joi.string().trim().max(100),
  email: Joi.string().email(),
})
  .min(1)
  .messages({ "object.min": "Provide a name or an email to update" });
