#!/usr/bin/env bash
# Builds a versioned release package on the build machine (not on the server):
#
#   releases/<version>/
#     tile-server-<version>.tar      backend Docker image (docker save of tile-server:<version>)
#     dashboard-<version>.tar.gz     dashboard build (contents of dist/)
#     docker-compose.yml, deploy/    the matching compose file and scripts
#     RELEASE, SHA256SUMS            metadata and checksums (verified by deploy.sh)
#
# Usage: deploy/build.sh [version]
#   version defaults to <UTC date>-<time>-<backend git sha>[-dirty].
# Settings (environment or deploy/deploy.env): IMAGE_NAME, DOCKER_PLATFORM (linux/amd64),
#   FRONTEND_DIR (../tile_server_frontend), RELEASE_OUTPUT_DIR (./releases),
#   DASHBOARD_API_BASE_URL (overrides VITE_API_BASE_URL of .env.production), RUN_TESTS (yes).
# Never overwrites an existing image tag or release folder.
source "$(dirname "$0")/lib.sh"
load_config

BACKEND_DIR="$(cd "$DEPLOY_DIR/.." && pwd)"
: "${FRONTEND_DIR:=$BACKEND_DIR/../tile_server_frontend}"
: "${RELEASE_OUTPUT_DIR:=$BACKEND_DIR/releases}"
: "${DOCKER_PLATFORM:=linux/amd64}"
: "${RUN_TESTS:=yes}"
FRONTEND_DIR="$(cd "$FRONTEND_DIR" && pwd)" || die "FRONTEND_DIR not found"

need docker git npm tar

git_sha() { git -C "$1" rev-parse --short=7 HEAD 2>/dev/null || echo nogit; }
git_dirty() { [ -n "$(git -C "$1" status --porcelain 2>/dev/null)" ] && echo yes || echo no; }

BACKEND_SHA="$(git_sha "$BACKEND_DIR")"; FRONTEND_SHA="$(git_sha "$FRONTEND_DIR")"
BACKEND_DIRTY="$(git_dirty "$BACKEND_DIR")"; FRONTEND_DIRTY="$(git_dirty "$FRONTEND_DIR")"

VERSION="${1:-$(date -u '+%Y%m%d-%H%M%S')-$BACKEND_SHA}"
if [ -z "${1:-}" ] && { [ "$BACKEND_DIRTY" = yes ] || [ "$FRONTEND_DIRTY" = yes ]; }; then VERSION="$VERSION-dirty"; fi
valid_version "$VERSION" || die "Invalid version \"$VERSION\" (letters, digits, . _ -; at most 64 characters)"

IMAGE="$IMAGE_NAME:$VERSION"
OUT="$RELEASE_OUTPUT_DIR/$VERSION"
[ -e "$OUT" ] && die "Release folder already exists: $OUT (choose another version)"
[ -n "$(image_id "$IMAGE")" ] && die "Image $IMAGE already exists; it is never overwritten (choose another version)"
docker info >/dev/null 2>&1 || die "Docker is not running"

[ "$BACKEND_DIRTY" = yes ] && warn "tile_server has uncommitted changes; they are included (version marked -dirty)"
[ "$FRONTEND_DIRTY" = yes ] && warn "tile_server_frontend has uncommitted changes; they are included"

if [ "$RUN_TESTS" = yes ]; then
  log "Backend tests"; (cd "$BACKEND_DIR" && npm test >/dev/null) || die "Backend tests failed (see: npm test)"
  log "Dashboard unit tests"; (cd "$FRONTEND_DIR" && npm test >/dev/null) || die "Dashboard tests failed (see: npm test)"
fi

STAGE="$RELEASE_OUTPUT_DIR/.$VERSION.partial"
rm -rf "$STAGE"; mkdir -p "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

log "Building $IMAGE ($DOCKER_PLATFORM)"
docker build --platform "$DOCKER_PLATFORM" -t "$IMAGE" \
  --label "org.opencontainers.image.version=$VERSION" \
  --label "org.opencontainers.image.revision=$BACKEND_SHA" \
  "$BACKEND_DIR"
log "Saving image"
docker save -o "$STAGE/tile-server-$VERSION.tar" "$IMAGE"

log "Building the dashboard (type check + production build)"
(
  cd "$FRONTEND_DIR"
  if [ -n "${DASHBOARD_API_BASE_URL:-}" ]; then export VITE_API_BASE_URL="$DASHBOARD_API_BASE_URL"; fi
  npm run build >/dev/null
) || die "Dashboard build failed (see: npm run build in $FRONTEND_DIR)"
API_URL="$(grep -ho 'https\{0,1\}://[^"]*/api/v1' "$FRONTEND_DIR"/dist/assets/index-*.js | head -n 1 || true)"
# The release marker is a dotfile: Nginx does not serve dotfiles.
printf 'VERSION=%s\nFRONTEND_GIT=%s\nBUILT_AT=%s\n' "$VERSION" "$FRONTEND_SHA" "$(timestamp)" > "$FRONTEND_DIR/dist/.release"
tar -czf "$STAGE/dashboard-$VERSION.tar.gz" -C "$FRONTEND_DIR/dist" .

cp "$BACKEND_DIR/docker-compose.yml" "$STAGE/"
mkdir -p "$STAGE/deploy"
cp "$DEPLOY_DIR"/*.sh "$DEPLOY_DIR/deploy.env.example" "$DEPLOY_DIR/README.md" "$DEPLOY_DIR/CLOUDFLARE.md" "$STAGE/deploy/"
cp -R "$DEPLOY_DIR/nginx" "$STAGE/deploy/"

cat > "$STAGE/RELEASE" <<EOF
VERSION=$VERSION
IMAGE=$IMAGE
IMAGE_ID=$(image_id "$IMAGE")
PLATFORM=$DOCKER_PLATFORM
BACKEND_GIT=$BACKEND_SHA
BACKEND_DIRTY=$BACKEND_DIRTY
FRONTEND_GIT=$FRONTEND_SHA
FRONTEND_DIRTY=$FRONTEND_DIRTY
DASHBOARD_API=$API_URL
BUILT_AT=$(timestamp)
EOF
write_sums "$STAGE"

mv "$STAGE" "$OUT"
trap - EXIT
log "Release $VERSION ready: $OUT"
log "Dashboard API URL in this build: ${API_URL:-unknown}"
log "Next: copy the folder to the server and run: deploy/deploy.sh $OUT"
