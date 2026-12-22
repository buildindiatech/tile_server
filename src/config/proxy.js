import net from "node:net";

/**
 * Cloudflare edge ranges, from https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6 (fetched 2026-12-18). Cloudflare changes
 * these rarely; re-check them when upgrading.
 */
export const CLOUDFLARE_IPV4 = Object.freeze([
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
]);

export const CLOUDFLARE_IPV6 = Object.freeze([
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
]);

const cloudflareBlockList = new net.BlockList();

for (const range of CLOUDFLARE_IPV4) {
  const [address, prefix] = range.split("/");
  cloudflareBlockList.addSubnet(address, Number(prefix), "ipv4");
}

for (const range of CLOUDFLARE_IPV6) {
  const [address, prefix] = range.split("/");
  cloudflareBlockList.addSubnet(address, Number(prefix), "ipv6");
}

/** Strips the IPv4-mapped IPv6 prefix (::ffff:1.2.3.4 -> 1.2.3.4). */
export const normalizeIp = (address = "") => {
  const value = String(address).trim();
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);

  return mapped ? mapped[1] : value;
};

export const isCloudflareIp = (address) => {
  const ip = normalizeIp(address);
  const family = net.isIP(ip);

  if (family === 4) return cloudflareBlockList.check(ip, "ipv4");
  if (family === 6) return cloudflareBlockList.check(ip, "ipv6");

  return false;
};

/**
 * Converts the TRUST_PROXY setting into an Express "trust proxy" value.
 *
 *   "false" / "none"          -> trust nothing (use the socket address)
 *   "1", "2", ...             -> trust that many hops
 *   "loopback,cloudflare,..." -> trust these addresses/subnets; "cloudflare"
 *                                expands to the Cloudflare ranges above
 *
 * "true" is rejected because it trusts any client-supplied X-Forwarded-For.
 */
export const parseTrustProxy = (value = "") => {
  const raw = String(value).trim().toLowerCase();

  if (!raw || raw === "false" || raw === "none") {
    return false;
  }

  if (raw === "true" || raw === "*") {
    throw new Error("TRUST_PROXY=true is unsafe: list the proxy addresses instead (e.g. loopback,cloudflare)");
  }

  if (/^\d+$/.test(raw)) {
    return Number(raw);
  }

  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .flatMap((item) => (item === "cloudflare" ? [...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6] : [item]));
};

/**
 * Real client IP for rate limiting and logs.
 *
 * Express resolves req.ip by walking X-Forwarded-For through the trusted
 * proxies only. When that walk ends at a Cloudflare edge address (for example
 * because the reverse proxy overwrote X-Forwarded-For), the request really did
 * come through Cloudflare, so its CF-Connecting-IP header is trustworthy.
 * A client that bypasses Cloudflare cannot make req.ip a Cloudflare address,
 * so a forged CF-Connecting-IP header is ignored.
 */
export const getClientIp = (req) => {
  const ip = normalizeIp(req.ip || req.socket?.remoteAddress || "");

  if (isCloudflareIp(ip)) {
    const cfIp = normalizeIp(req.get?.("cf-connecting-ip") || "");

    if (net.isIP(cfIp)) {
      return cfIp;
    }
  }

  return ip;
};
