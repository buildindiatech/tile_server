import Joi from "joi";

const passwordRule = Joi.string()
  .min(8)
  .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
  .message("Password must contain at least one uppercase letter, one lowercase letter and one number")
  .required();

export const register = Joi.object({
  name: Joi.string().trim().max(100).required(),
  email: Joi.string().email().required(),
  password: passwordRule,
});

export const login = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().required(),
});

// The refresh token may come in the body (older clients) or, preferably, from the
// httpOnly refreshToken cookie set at login (the dashboard cannot read that cookie).
export const refreshToken = Joi.object({
  refreshToken: Joi.string(),
});

export const changePassword = Joi.object({
  currentPassword: Joi.string().required(),
  newPassword: passwordRule,
});
