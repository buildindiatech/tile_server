/** Escapes a user-supplied string so it matches literally inside a RegExp / MongoDB $regex. */
export const escapeRegExp = (value = "") => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Maximum length of free-text search input accepted by list endpoints. */
export const SEARCH_MAX_LENGTH = 100;
