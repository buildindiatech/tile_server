const ApiError = require('../utils/ApiError');

/**
 * Static Role Based Access Control middleware.
 * Usage: router.delete('/:id', authenticate, authorize(ROLES.ADMIN), controller.remove)
 * Must run AFTER the `authenticate` middleware since it relies on req.user.
 *
 * @param  {...string} allowedRoles
 */
const authorize = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(ApiError.unauthorized('Authentication required'));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(ApiError.forbidden('You do not have permission to perform this action'));
    }

    next();
  };
};

module.exports = authorize;
