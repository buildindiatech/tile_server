/**
 * Marks a response as never cacheable (browsers, Cloudflare or other proxies).
 * Used for authenticated, user-specific and administrative responses.
 */
const noStore = (req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.vary("Authorization");
  next();
};

export default noStore;
