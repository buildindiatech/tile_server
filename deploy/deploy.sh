#!/usr/bin/env bash
# Deploys a release package built by build.sh on the server.
#
# Usage: deploy/deploy.sh <release folder> [--yes] [--check]
#   --check   validate the package and the server configuration only; change nothing
#   --yes     do not ask for confirmation
#
# Steps: verify checksums -> validate configuration, storage and disk space -> back up
# (MongoDB + configuration; MBTiles optional) -> load the image (never overwriting a tag) ->
# restart the backend on the new version and wait for readiness -> unpack and switch the
# dashboard -> check VERIFY_URLS. If any step after the switch fails, the previous backend
# and dashboard are restored automatically (AUTO_ROLLBACK=no to disable).
#
# Nothing in UPLOADS_DIR is changed or deleted; the database is not migrated.
source "$(dirname "$0")/lib.sh"
load_config

RELEASE_DIR="" ASSUME_YES=no CHECK_ONLY=no
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) ASSUME_YES=yes ;;
    --check) CHECK_ONLY=yes ;;
    -*) die "Unknown option $1" ;;
    *) RELEASE_DIR="$1" ;;
  esac
  shift
done
[ -n "$RELEASE_DIR" ] || die "Usage: deploy.sh <release folder> [--yes] [--check]"
RELEASE_DIR="$(cd "$RELEASE_DIR" && pwd)" || die "Release folder not found"
: "${AUTO_ROLLBACK:=yes}"
: "${DEPLOY_BACKUP:=yes}"
: "${DEPLOY_BACKUP_MBTILES:=no}"
: "${ALLOW_CDN_PURGE:=no}"

need docker curl tar
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) is required"

# ------------------------------------------------------------------ 1. package
[ -f "$RELEASE_DIR/RELEASE" ] || die "Not a release folder (no RELEASE file): $RELEASE_DIR"
VERSION="$(meta_get VERSION "$RELEASE_DIR/RELEASE")"
valid_version "$VERSION" || die "Invalid version in RELEASE"
IMAGE="$IMAGE_NAME:$VERSION"
IMAGE_TAR="$RELEASE_DIR/tile-server-$VERSION.tar"
DASHBOARD_TGZ="$RELEASE_DIR/dashboard-$VERSION.tar.gz"
EXPECTED_ID="$(meta_get IMAGE_ID "$RELEASE_DIR/RELEASE")"
log "Release $VERSION: verifying checksums"
verify_sums "$RELEASE_DIR" || die "The release package is incomplete or damaged; nothing was changed"

# ------------------------------------------------------------------ 2. configuration
problems=0
COMPOSE_FILES="$(printf '%s' "$COMPOSE_FILE" | tr ':' ' ')"
# Name for what was running before the first deployment with these scripts (image tag and dashboard folder).
LEGACY="pre-release-$(timestamp)"
problem() { warn "$*"; problems=$((problems + 1)); }

for f in $COMPOSE_FILES; do [ -f "$f" ] || problem "Compose file not found: $f"; done
if [ -f "$ENV_FILE" ]; then
  [ "$(env_value NODE_ENV "$ENV_FILE")" = production ] || grep -Eqs 'NODE_ENV:[[:space:]]*production' $COMPOSE_FILES || problem "NODE_ENV is not production"
  for key in MONGO_URI JWT_ACCESS_SECRET JWT_REFRESH_SECRET; do
    [ -n "$(env_value "$key" "$ENV_FILE")" ] || problem "$key is missing in $ENV_FILE"
  done
  a="$(env_value JWT_ACCESS_SECRET "$ENV_FILE")"; r="$(env_value JWT_REFRESH_SECRET "$ENV_FILE")"
  { [ "${#a}" -ge 32 ] && [ "${#r}" -ge 32 ]; } || problem "JWT secrets must be at least 32 characters"
  [ -z "$a" ] || [ "$a" != "$r" ] || problem "JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ"
  unset a r
  base="$(env_value PUBLIC_BASE_URL "$ENV_FILE")"
  [ -z "$base" ] && base="$(grep -hEs 'PUBLIC_BASE_URL:' $COMPOSE_FILES | tail -n 1 | sed 's/.*PUBLIC_BASE_URL:[[:space:]]*//' || true)"
  case "$base" in https://*) ;; *) problem "PUBLIC_BASE_URL must be an https:// origin (got \"${base:-empty}\")" ;; esac
  [ -n "$(env_value CORS_ALLOWED_ORIGINS "$ENV_FILE")" ] || warn "CORS_ALLOWED_ORIGINS is empty: only the default domains in src/config/cors.js can use the admin APIs"
  [ "$(env_value TRUST_PROXY "$ENV_FILE")" != true ] || problem "TRUST_PROXY=true is not allowed"
  if [ "$(env_value CLOUDFLARE_PURGE_ENABLED "$ENV_FILE")" = true ] && [ "$ALLOW_CDN_PURGE" != yes ]; then
    problem "CLOUDFLARE_PURGE_ENABLED=true: keep it off until Phase 5B has verified the Cloudflare plan (or set ALLOW_CDN_PURGE=yes)"
  fi
else
  problem "App environment file not found: $ENV_FILE"
fi

if [ -d "$UPLOADS_DIR/mbtiles" ]; then
  owner="$(file_owner_uid "$UPLOADS_DIR/mbtiles")"
  [ "$owner" = "$UPLOADS_UID" ] || \
    problem "$UPLOADS_DIR/mbtiles is owned by uid $owner; the container writes as uid $UPLOADS_UID (chown -R $UPLOADS_UID:$UPLOADS_UID $UPLOADS_DIR)"
  log "Storage: $(find "$UPLOADS_DIR/mbtiles" -maxdepth 1 -name '*.mbtiles' | wc -l | tr -d ' ') MBTiles files in $UPLOADS_DIR/mbtiles (left as they are)"
else
  problem "MBTiles storage not found: $UPLOADS_DIR/mbtiles (existing deployments keep it in ./uploads next to docker-compose.yml)"
fi
grep -qs 'TILE_SERVER_VERSION' $COMPOSE_FILES || warn "The compose file does not use \${TILE_SERVER_VERSION}; the release runs as $IMAGE_NAME:latest (also fine)"

need_mb=$(( $(du -sk "$IMAGE_TAR" | awk '{print $1}') * 3 / 1024 + MIN_FREE_DISK_MB ))
docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /)"
[ -d "$docker_root" ] || docker_root=/
for dir in "$UPLOADS_DIR" "$docker_root" "$(dirname "$FRONTEND_CURRENT_LINK")"; do
  [ -d "$dir" ] || continue
  free="$(free_mb "$dir")"
  [ "$free" -ge "$need_mb" ] || problem "Only ${free} MB free on the disk holding $dir (need ${need_mb} MB)"
done

if [ -e "$FRONTEND_CURRENT_LINK" ] && [ ! -L "$FRONTEND_CURRENT_LINK" ] && [ "${ADOPT_FRONTEND_DIR:-no}" != yes ]; then
  problem "$FRONTEND_CURRENT_LINK is a folder, not a release link. Set ADOPT_FRONTEND_DIR=yes once to keep it as the previous release and switch to versioned releases."
fi

existing_id="$(image_id "$IMAGE")"
if [ -n "$existing_id" ] && [ -n "$EXPECTED_ID" ] && [ "$existing_id" != "$EXPECTED_ID" ]; then
  problem "Image $IMAGE already exists with different contents; it is never overwritten"
fi

[ "$problems" -eq 0 ] || die "$problems problem(s) found; nothing was changed"
log "Package and configuration checks passed"
[ "$CHECK_ONLY" = yes ] && { log "--check: stopping here"; exit 0; }

# ------------------------------------------------------------------ 3. confirm, lock, back up
acquire_lock
mkdir -p "$FRONTEND_RELEASES_DIR" "$RELEASES_DIR"

current_version="$(state_get current VERSION)"
running_id="$(running_image_id)"
[ "$ASSUME_YES" = yes ] || confirm "Deploy $VERSION (currently running: ${current_version:-unknown})?" "$VERSION"

if [ "$DEPLOY_BACKUP" = yes ]; then
  log "Backup before deploying"
  BACKUP_MBTILES="$DEPLOY_BACKUP_MBTILES" "$DEPLOY_DIR/backup.sh" --label "pre-deploy-$VERSION" --no-lock || die "Backup failed; nothing was changed"
fi

# What to return to if this deployment fails.
prev_image="" prev_version="${current_version:-}" prev_frontend=""
if [ -n "$running_id" ]; then
  prev_image="$(state_get current IMAGE)"
  if [ -z "$prev_image" ] || [ "$(image_id "$prev_image")" != "$running_id" ]; then
    # First deployment with these scripts: keep the running image under its own tag.
    prev_version="$LEGACY"
    prev_image="$IMAGE_NAME:$prev_version"
    docker tag "$running_id" "$prev_image"
    log "The running image is kept as $prev_image"
  fi
fi
[ -L "$FRONTEND_CURRENT_LINK" ] && prev_frontend="$(readlink "$FRONTEND_CURRENT_LINK")"

# ------------------------------------------------------------------ 4. backend
if [ -z "$existing_id" ]; then
  log "Loading $IMAGE"
  docker load -i "$IMAGE_TAR" >/dev/null
  [ -n "$(image_id "$IMAGE")" ] || die "The image file did not contain $IMAGE"
fi

rollback_now() {
  if [ "$AUTO_ROLLBACK" != yes ]; then die "Deployment of $VERSION failed (AUTO_ROLLBACK=no: nothing was rolled back)"; fi
  warn "Deployment of $VERSION failed; restoring the previous version"
  if [ -n "$prev_image" ]; then start_backend "$prev_version" "$prev_image" || warn "The previous backend did not become ready either: check 'docker compose logs'"; fi
  if [ -n "$prev_frontend" ]; then switch_frontend "$prev_frontend" || true; fi
  history_add "FAILED $VERSION, restored ${prev_version:-nothing}"
  die "Deployment of $VERSION failed; ${prev_version:-the previous version} is running again"
}

log "Starting the backend on $VERSION"
start_backend "$VERSION" "$IMAGE" || rollback_now

# ------------------------------------------------------------------ 5. dashboard
target="$FRONTEND_RELEASES_DIR/$VERSION"
if [ ! -d "$target" ]; then
  tmp="$FRONTEND_RELEASES_DIR/.$VERSION.partial"
  rm -rf "$tmp"; mkdir -p "$tmp"
  tar -xzf "$DASHBOARD_TGZ" -C "$tmp"
  chmod -R a+rX "$tmp"
  mv "$tmp" "$target"
fi
if [ -e "$FRONTEND_CURRENT_LINK" ] && [ ! -L "$FRONTEND_CURRENT_LINK" ]; then
  adopted="$FRONTEND_RELEASES_DIR/$LEGACY"
  mv "$FRONTEND_CURRENT_LINK" "$adopted"
  ln -s "$adopted" "$FRONTEND_CURRENT_LINK"
  prev_frontend="$adopted"
  log "The existing dashboard folder is kept as $adopted"
fi
switch_frontend "$target" || rollback_now

# ------------------------------------------------------------------ 6. verify
wait_healthy || rollback_now
verify_urls || rollback_now

[ -n "$prev_image" ] && state_write previous "$prev_version" "$prev_image" "$prev_frontend"
state_write current "$VERSION" "$IMAGE" "$target"
history_add "DEPLOYED $VERSION (previous ${prev_version:-none})"
log "Deployed $VERSION. Previous version for rollback: ${prev_version:-none}"
