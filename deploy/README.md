# Deployment scripts

The existing setup stays as it is:
- the backend runs as a Docker image (TAR) under Docker Compose with host networking;
- MongoDB is the existing database;
- MBTiles files live in `uploads/`;
- Nginx serves the dashboard's `dist` and proxies the API;
- Cloudflare is in front.

The scripts add versioning, checks, backups and rollback. They need bash, Docker with Compose v2, curl and tar on the server. MongoDB tools are needed only for backups (`MONGODUMP_CMD` can use a `mongo` container instead).

| Script | Where | What it does |
|---|---|---|
| `build.sh [version]` | build machine | Runs tests. Builds `tile-server:<version>` and the dashboard. Writes `releases/<version>/` (image TAR, dashboard archive, compose file, scripts, `RELEASE`, `SHA256SUMS`). Never overwrites an image tag or a release. |
| `deploy.sh <release> [--check] [--yes]` | server | Verifies checksums. Validates `.env`, storage owner, disk space and package. Backs up the database and configuration. Loads the image. Restarts the backend and waits for `/health/ready`. Switches the dashboard and checks `VERIFY_URLS`. **Rolls back automatically** if a check fails. `--check` validates only. |
| `status.sh` | server | Release, container state and health, readiness (database and storage), MBTiles count, owner and disk use, dashboard release, latest backup. Exit 1 if something needs attention. |
| `rollback.sh [--to <version>] [--yes]` | server | Returns to the previous (or a named) backend image and dashboard release. Data and configuration are untouched. |
| `backup.sh [--label x] [--no-db] [--no-mbtiles]` | server | MongoDB dump, MBTiles files (hard-linked to the previous backup when unchanged) and configuration, with checksums. Old backups are never deleted. |
| `restore.sh <backup> [--db] [--mbtiles] [--config] [--confirm <name>]` | server | Verifies checksums. Asks for the backup name, or takes `--confirm`. Makes a safety backup. Stops the backend, restores and starts it again. MBTiles are only added, never overwritten or deleted. |

## First deployment on a server

1. Copy `deploy.env.example` to `/etc/tile-server/deploy.env` and set the real paths: where `docker-compose.yml`, `.env` and `uploads/` are now, and the Nginx root.
2. Use the release's `docker-compose.yml`, or add its changes to the server's compose file:
   - `image: ${TILE_SERVER_IMAGE:-tile-server}:${TILE_SERVER_VERSION:-latest}`
   - `security_opt` / `cap_drop`
   - the uploads volume
   Keep the server's volume paths and `environment:` values.
3. Point Nginx's root at `FRONTEND_CURRENT_LINK` (see `nginx/tile-server.conf.example`).
   - The first `deploy.sh` with `ADOPT_FRONTEND_DIR=yes` moves an existing dashboard folder into `releases/pre-release-<time>` and replaces it with the link.
   - The running backend image is kept as `tile-server:pre-release-<time>`. Both remain the rollback target.
4. `deploy/deploy.sh /opt/tile-server/releases/<version> --check`, then without `--check`.

## Day to day

```bash
# build machine
deploy/build.sh                                  # -> releases/<version>/
scp -r releases/<version> server:/opt/tile-server/releases/

# server
/opt/tile-server/releases/<version>/deploy/deploy.sh /opt/tile-server/releases/<version>
/opt/tile-server/releases/<version>/deploy/status.sh
/opt/tile-server/releases/<version>/deploy/rollback.sh        # if needed
```

Safety rules built into the scripts:
- `uploads/` is never deleted or rewritten.
- Image tags and release folders are never overwritten.
- One script runs at a time (lock in `STATE_DIR`).
- `CLOUDFLARE_PURGE_ENABLED=true` is refused until Phase 5B (override: `ALLOW_CDN_PURGE=yes`).

Cloudflare cache rules and purge settings: `CLOUDFLARE.md`.
