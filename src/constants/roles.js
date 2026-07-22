/**
 * Static Role Based Access Control (RBAC) definition.
 * Add new roles here and reference ROLES.<NAME> everywhere else
 * instead of hardcoding strings.
 */
const ROLES = Object.freeze({
  ADMIN: 'admin',
  USER: 'user',
  MODERATOR: 'moderator',
});

const ROLE_LIST = Object.values(ROLES);

/**
 * Optional: permission map if you later want finer-grained control
 * than route-level role checks. Kept simple/static as requested.
 */
const ROLE_HIERARCHY = Object.freeze({
  [ROLES.ADMIN]: 3,
  [ROLES.MODERATOR]: 2,
  [ROLES.USER]: 1,
});

module.exports = { ROLES, ROLE_LIST, ROLE_HIERARCHY };
