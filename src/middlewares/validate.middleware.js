const ApiError = require('../utils/ApiError');

/**
 * Generic Joi schema validator.
 * Usage: router.post('/', validate(authValidation.register), controller.register)
 *
 * @param {Object} schema - Joi object schema (validates req.body by default)
 * @param {'body'|'query'|'params'} source
 */
const validate = (schema, source = 'body') => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req[source], {
      abortEarly: false,
      stripUnknown: true,
    });

    if (error) {
      const errors = error.details.map((detail) => ({
        field: detail.path.join('.'),
        message: detail.message.replace(/"/g, ''),
      }));
      return next(ApiError.badRequest('Validation failed', errors));
    }

    req[source] = value;
    next();
  };
};

module.exports = validate;
