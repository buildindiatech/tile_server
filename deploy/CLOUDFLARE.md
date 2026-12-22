# Cloudflare caching for the Tile Server

## What the app sends (unchanged)

| Response | Cache-Control | Cache at Cloudflare? |
|---|---|---|
| Tile 200 (`/api/v1/tiles/<id>/<z>/<x>/<y>.png\|jpg\|jpeg\|webp\|pbf`) | `public, max-age=3600` | **Yes** |
| Empty tile 204 | none | No (204 is not cached by default) |
| TileJSON (`/api/v1/tiles/<id>/tilejson.json`) | none | No: small, and its URLs and status must be current |
| Auth, users, tileset list/management, health, dashboard APIs | `private, no-store` | **Never** |
| Downloads (`/download`, `/webp/download`) | `no-store` (admin only) | **Never** |
| Errors (4xx/5xx, including inactive or deleted tilesets) | `no-store` | **Never** |

## Recommended cache rules (Phase 5B: create after verifying the plan)

Rules → Cache Rules, host `tile.example.com` (replace). When several Cache Rules match a request, the settings of the **later** rule win. Rule 2 therefore excludes the tile paths explicitly, so the two rules never match the same request and their order does not matter. Both expressions use only operators available on every plan.

1. **Tiles: cache.**
   - Match: `(http.host eq "tile.example.com" and starts_with(http.request.uri.path, "/api/v1/tiles/") and (ends_with(http.request.uri.path, ".png") or ends_with(http.request.uri.path, ".jpg") or ends_with(http.request.uri.path, ".jpeg") or ends_with(http.request.uri.path, ".webp") or ends_with(http.request.uri.path, ".pbf")))`
   - Settings: Eligible for cache. Edge TTL: **use the origin's Cache-Control** (1 hour). Browser TTL: **respect origin**. This overrides the zone's Browser Cache TTL, which is 4 hours by default.
   - Cache key: default. Do not ignore the query string. Tiles have none, so this costs nothing.
   - Cloudflare caches only GET and HEAD, so the method needs no condition.
2. **Everything else on this host: bypass.**
   - Match: `(http.host eq "tile.example.com" and not (starts_with(http.request.uri.path, "/api/v1/tiles/") and (ends_with(http.request.uri.path, ".png") or ends_with(http.request.uri.path, ".jpg") or ends_with(http.request.uri.path, ".jpeg") or ends_with(http.request.uri.path, ".webp") or ends_with(http.request.uri.path, ".pbf"))))`
   - Settings: Bypass cache. Browser TTL: respect origin.
   - This is a safety net for TileJSON, auth, admin, downloads and errors: those responses are `no-store` or uncached anyway.

Also check *Rules → Page Rules* for older rules on this host, such as "Cache Everything" or an Edge Cache TTL. A Page Rule can conflict with the Cache Rules, so remove or disable it.

Check after creating the rules:

```bash
T=https://tile.example.com/api/v1/tiles/<id>/<z>/<x>/<y>.png
curl -sI "$T" | grep -iE "cf-cache-status|cache-control"   # 1st: MISS (or EXPIRED/REVALIDATED)
curl -sI "$T" | grep -iE "cf-cache-status|cache-control"   # 2nd: HIT, cache-control: public, max-age=3600
curl -sI https://tile.example.com/api/v1/tiles/000000000000000000000000/1/0/0.png | grep -iE "^HTTP|cf-cache-status"  # 404, never HIT
curl -sI https://tile.example.com/api/v1/users/me | grep -iE "^HTTP|cf-cache-status"                                # 401, BYPASS or DYNAMIC
```

Do **not** use "Cache Everything" with an Edge TTL override for `/api/`. It would cache error responses and, if misconfigured, authenticated responses. Tiles are public and need no cookies; `Authorization` is never needed for them.

## Purging changed tilesets (in the app, disabled until Phase 5B)

When a tileset is replaced, deleted, activated or deactivated, renamed, or its WebP version becomes ready or is removed, the backend purges only that tileset's URLs. It never purges the whole zone. Settings are in `.env`:

```
CLOUDFLARE_PURGE_ENABLED=false     # true only after Phase 5B verification
CLOUDFLARE_ZONE_ID=                # 32-character zone ID
CLOUDFLARE_API_TOKEN=              # API token with only "Zone > Cache Purge" on this zone
CLOUDFLARE_PURGE_METHOD=prefix     # prefix | tags | urls (see below)
CLOUDFLARE_PURGE_HOSTS=            # default: host of PUBLIC_BASE_URL
CLOUDFLARE_PURGE_MAX_ATTEMPTS=5
CLOUDFLARE_PURGE_RETRY_BASE_MS=2000
CLOUDFLARE_PURGE_REPEAT_AFTER_MS=35000   # second purge after in-flight requests finish; 0 = off
```

| Method | Purges | Needs |
|---|---|---|
| `prefix` (default) | `tile.example.com/api/v1/tiles/<id>/`: every tile and the TileJSON | Purge by prefix on the zone's plan |
| `tags` | Cache-Tag `tileset-<id>`. The app adds this header to tile and TileJSON responses when this method is chosen; Cloudflare removes it before visitors see it | Purge by tag on the zone's plan |
| `urls` | TileJSON URLs only. Tile URLs cannot be listed, so they expire after their max-age (≤ 1 hour) | Purge by URL (all plans) |

Behaviour:
- Purges run in the background, so an API change never waits for Cloudflare or fails because of it.
- Network errors, 429 (respecting `Retry-After`) and 5xx are retried with exponential backoff. Other errors are not retried.
- Final failures are logged as `CDN cache purge failed` and shown in `GET /api/v1/health/details` → `cdnCache` (status `disabled`, `ok` or `failing`, with counts and times).
- Purges still waiting at a restart are lost. Affected tiles expire after max-age.

## Browser caches (not reachable by any purge)

- Browsers keep tiles for up to **1 hour** (`max-age=3600`). A purge only clears Cloudflare.
  - A user who viewed a tileset may see old tiles of a replaced tileset, or tiles of a deactivated one, for up to an hour, until a hard reload.
  - Map apps that add their own cache (offline caches, service workers, QGIS cache) can keep tiles longer.
- To make a change visible immediately everywhere, publish under a new URL: upload as a new tileset (new ID). Or accept the hour.
- Lowering `max-age` shortens the window but costs more origin traffic. It is not changed in Phase 5A.
- The dashboard itself is not affected: `index.html` is `no-cache`, and its assets have content-hashed names.
