const Joi = require("joi");
const { ROLE_LIST } = require("../../constants/roles");

const updateProfile = Joi.object({
  name: Joi.string().trim().max(100),
  email: Joi.string().email(),
});

const updateUserRole = Joi.object({
  role: Joi.string()
    .valid(...ROLE_LIST)
    .required(),
});

const userIdParam = Joi.object({
  id: Joi.string()
    .regex(/^[0-9a-fA-F]{24}$/)
    .required()
    .messages({ "string.pattern.base": "Invalid user id" }),
});

const createUser = Joi.object({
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

module.exports = { updateProfile, updateUserRole, userIdParam, createUser };
