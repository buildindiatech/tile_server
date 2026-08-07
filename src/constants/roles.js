export const ROLES = Object.freeze({
  ADMIN: "admin",
  USER: "user",
  MODERATOR: "moderator",
});

export const ROLE_LIST = Object.values(ROLES);

/**
 * Optional: permission map if you later want finer-grained control
 * than route-level role checks. Kept simple/static as requested.
 */
export const ROLE_HIERARCHY = Object.freeze({
  [ROLES.ADMIN]: 3,
  [ROLES.MODERATOR]: 2,
  [ROLES.USER]: 1,
});
