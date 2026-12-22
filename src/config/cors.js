import cors from "cors";

import env from "./env.js";

/**
 * Trusted origins for authentication, user management and administrative APIs.
 *
 * These defaults come from the uncommitted src/app.js change that existed
 * before Phase 1: three local development origins, plus any https origin on
 * these domains or their subdomains. Since Phase 2 the localhost origins are
 * only defaults outside production. Override with CORS_ALLOWED_ORIGINS and
 * CORS_ALLOWED_DOMAINS (comma-separated; CORS_ALLOWED_DOMAINS=none disables
 * the domain rule so only the listed origins are trusted).
 */
export const DEFAULT_DEV_ORIGINS = Object.freeze(["http://localhost:5173", "http://localhost:5174", "http://localhost:3000"]);

/** @deprecated kept for compatibility; use DEFAULT_DEV_ORIGINS */
export const DEFAULT_ALLOWED_ORIGINS = DEFAULT_DEV_ORIGINS;

export const DEFAULT_ALLOWED_DOMAINS = Object.freeze(["buildindiarealty.com", "ravplot.com", "ravgis.com", "thebi.tech"]);

const normalizeOrigin = (value) => {
  try {
    return new URL(value).origin.toLowerCase();
  } catch {
    return null;
  }
};

export const createOriginMatcher = ({ origins, domains }) => {
  const allowedOrigins = new Set(origins.map(normalizeOrigin).filter(Boolean));
  const allowedDomains = domains.map((domain) => domain.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean);

  return (origin) => {
    if (!origin) {
      return false;
    }

    const normalized = normalizeOrigin(origin);

    if (!normalized) {
      return false;
    }

    if (allowedOrigins.has(normalized)) {
      return true;
    }

    const { protocol, hostname } = new URL(normalized);

    return protocol === "https:" && allowedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  };
};

/** Resolves the trusted-origin settings for an environment (exported for tests). */
export const resolveTrustedOriginConfig = ({ nodeEnv, origins, domains }) => {
  const explicitDomains = domains.length > 0;
  const domainsDisabled = explicitDomains && domains.every((domain) => domain.toLowerCase() === "none");

  return {
    origins: origins.length ? origins : nodeEnv === "production" ? [] : [...DEFAULT_DEV_ORIGINS],
    domains: domainsDisabled ? [] : explicitDomains ? domains : [...DEFAULT_ALLOWED_DOMAINS],
  };
};

export const trustedOriginConfig = resolveTrustedOriginConfig({
  nodeEnv: env.NODE_ENV,
  origins: env.CORS_ALLOWED_ORIGINS,
  domains: env.CORS_ALLOWED_DOMAINS,
});

export const isTrustedOrigin = createOriginMatcher(trustedOriginConfig);

// Public map endpoints: one tile, or a tileset's TileJSON. Express routing is
// case-insensitive and tolerates a trailing slash, so the matcher does too.
const PUBLIC_MAP_PATH = /^\/api\/v1\/tiles\/[0-9a-f]{24}\/(?:tilejson\.json|\d+\/\d+\/\d+\.[a-z0-9]+)\/?$/i;

export const isPublicMapPath = (urlPath) => PUBLIC_MAP_PATH.test(urlPath);

export const isPublicMapRequest = (req) => isPublicMapPath(req.path);

const SAFE_HEADER_LIST = /^[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9-]+)*$/;

/**
 * Public tiles and TileJSON can be used from any website, without credentials.
 * "*" (instead of echoing the Origin) also means one shared Cloudflare cache
 * entry per tile instead of one per requesting site.
 */
export const publicMapCors = (req, res, next) => {
  if (!isPublicMapRequest(req)) {
    return next();
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "ETag, Content-Encoding");
  // Overrides helmet's same-origin default so <img>-based clients (e.g. Leaflet) work cross-site.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

  if (req.method === "OPTIONS") {
    const requestedHeaders = req.get("access-control-request-headers");

    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");

    if (requestedHeaders && SAFE_HEADER_LIST.test(requestedHeaders)) {
      res.setHeader("Access-Control-Allow-Headers", requestedHeaders);
    }

    res.setHeader("Access-Control-Max-Age", "86400");
    res.vary("Access-Control-Request-Headers");

    return res.status(204).end();
  }

  return next();
};

const trustedCors = cors({
  origin(origin, callback) {
    // Requests without an Origin header (server-to-server, curl, desktop GIS) are not CORS requests.
    if (!origin) {
      return callback(null, true);
    }

    // Disallowed origins simply receive no CORS headers (the browser blocks them); never an error/500.
    return callback(null, isTrustedOrigin(origin));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
});

/** Restricted CORS for everything except the public map endpoints. */
export const restrictedCors = (req, res, next) => {
  if (isPublicMapRequest(req)) {
    return next();
  }

  return trustedCors(req, res, next);
};
