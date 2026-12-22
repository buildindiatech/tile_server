#!/usr/bin/env bash
# End-to-end test of the deployment scripts with real Docker, on small isolated data:
# build -> first deploy (adopting a running "legacy" deployment) -> deploy -> failed
# deploy with automatic rollback -> validation refusals -> rollback -> status -> backup ->
# restore (and refusal of a damaged backup) -> graceful shutdown -> Nginx config.
#
# Usage: deploy/test/deploy-test.sh      (needs Docker, mongod and mongodump on this machine)
# Uses its own image name, container, compose project, ports 4567/27119/8443 and a temporary
# folder; nothing else on the machine is touched. KEEP=yes keeps the temporary folder.
set -euo pipefail

DEPLOY="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$(cd "$DEPLOY/.." && pwd)"
IMAGE=tile-server-p5a-test
PROJECT=p5a-test
API_PORT=4567
MONGO_PORT=27119
NGINX_PORT=8443
WORK="${TEST_WORK:-$(mktemp -d "${TMPDIR:-/tmp}/tile-deploy-test.XXXXXX")}"
WORK="$(cd "$WORK" && pwd -P)"
PASS=0 FAIL=0

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$*"; }
check() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$label"; else bad "$label"; fi; }
check_not() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$label"; else ok "$label"; fi; }
step() { printf '\n== %s\n' "$*"; }

cleanup() {
  set +e
  docker rm -f "$PROJECT-nginx" >/dev/null 2>&1
  [ "${NGINX_PULLED:-no}" = yes ] && docker rmi nginx:alpine >/dev/null 2>&1
  (cd "$WORK/app" 2>/dev/null && TILE_SERVER_IMAGE=$IMAGE docker compose -f docker-compose.yml -f docker-compose.test.yml -p "$PROJECT" down >/dev/null 2>&1)
  docker images "$IMAGE" --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi -f >/dev/null 2>&1
  [ -f "$WORK/mongo.pid" ] && kill "$(cat "$WORK/mongo.pid")" 2>/dev/null
  if [ "${KEEP:-no}" = yes ]; then echo "Kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

# ------------------------------------------------------------------ preconditions
docker info >/dev/null 2>&1 || { echo "Docker is not running"; exit 2; }
[ -z "$(docker images -q "$IMAGE")" ] || { echo "Images named $IMAGE already exist; remove them first"; exit 2; }
for p in $API_PORT $MONGO_PORT $NGINX_PORT; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then echo "Port $p is in use"; exit 2; fi
done
ARCH="$(docker version --format '{{.Server.Arch}}')"

step "Isolated MongoDB, app folder and configuration in $WORK"
mkdir -p "$WORK/mongo" "$WORK/app/uploads/mbtiles" "$WORK/www/current" "$WORK/backups" "$WORK/releases"
mongod --dbpath "$WORK/mongo" --port $MONGO_PORT --bind_ip 127.0.0.1 --logpath "$WORK/mongod.log" >/dev/null 2>&1 &
echo $! > "$WORK/mongo.pid"
for i in $(seq 1 30); do lsof -nP -iTCP:$MONGO_PORT -sTCP:LISTEN >/dev/null 2>&1 && break; sleep 1; done
cp "$BACKEND/docker-compose.yml" "$WORK/app/"
cat > "$WORK/app/docker-compose.test.yml" <<EOF
# Test-only differences: own name, bridge network with a port (Docker Desktop), native platform.
services:
  tile-server:
    platform: linux/$ARCH
    container_name: $PROJECT-backend
    network_mode: bridge
    ports: ["127.0.0.1:$API_PORT:3000"]
    extra_hosts: ["host.docker.internal:host-gateway"]
    environment:
      PUBLIC_BASE_URL: https://tiles.p5a.test
EOF
cat > "$WORK/app/.env" <<EOF
NODE_ENV=production
MONGO_URI=mongodb://host.docker.internal:$MONGO_PORT/tile_p5a
JWT_ACCESS_SECRET=$(openssl rand -hex 24)
JWT_REFRESH_SECRET=$(openssl rand -hex 24)
CORS_ALLOWED_ORIGINS=https://admin.p5a.test
TRUST_PROXY=loopback
FILE_RETIRE_GRACE_MS=1000
LOG_LEVEL=info
EOF
echo '<!doctype html><title>legacy dashboard</title>' > "$WORK/www/current/index.html"
cat > "$WORK/deploy.env" <<EOF
IMAGE_NAME=$IMAGE
APP_DIR=$WORK/app
COMPOSE_FILE=$WORK/app/docker-compose.yml:$WORK/app/docker-compose.test.yml
COMPOSE_PROJECT_NAME=$PROJECT
ENV_FILE=$WORK/app/.env
UPLOADS_DIR=$WORK/app/uploads
UPLOADS_UID=$(id -u)
RELEASES_DIR=$WORK/releases
STATE_DIR=$WORK/app/.deploy
FRONTEND_RELEASES_DIR=$WORK/www/releases
FRONTEND_CURRENT_LINK=$WORK/www/current
FRONTEND_PREVIOUS_LINK=$WORK/www/previous
HEALTH_URL=http://127.0.0.1:$API_PORT/api/v1/health/ready
HEALTH_TIMEOUT_SEC=90
BACKUP_DIR=$WORK/backups
MIN_FREE_DISK_MB=100
EOF
export DEPLOY_CONFIG="$WORK/deploy.env"
# The host reaches the test MongoDB directly (the container uses host.docker.internal).
export MONGO_URI="mongodb://127.0.0.1:$MONGO_PORT/tile_p5a"
compose() { (cd "$WORK/app" && TILE_SERVER_IMAGE=$IMAGE docker compose -f docker-compose.yml -f docker-compose.test.yml -p "$PROJECT" "$@"); }
running_tag() { docker inspect --format '{{.Config.Image}}' "$PROJECT-backend" 2>/dev/null; }
state() { grep "^VERSION=" "$WORK/app/.deploy/current" | cut -d= -f2; }
API="http://127.0.0.1:$API_PORT/api/v1"

step "build.sh: two releases (native $ARCH, tests skipped here: they run separately)"
export RELEASE_OUTPUT_DIR="$WORK/releases" DOCKER_PLATFORM="linux/$ARCH" RUN_TESTS=no
"$DEPLOY/build.sh" p5a-a >/dev/null
"$DEPLOY/build.sh" p5a-b >/dev/null
check "release A has image, dashboard, compose, scripts, RELEASE and SHA256SUMS" test -s "$WORK/releases/p5a-a/tile-server-p5a-a.tar" -a -s "$WORK/releases/p5a-a/dashboard-p5a-a.tar.gz" -a -f "$WORK/releases/p5a-a/docker-compose.yml" -a -x "$WORK/releases/p5a-a/deploy/deploy.sh" -a -f "$WORK/releases/p5a-a/RELEASE"
check "release checksums verify" bash -c "source '$DEPLOY/lib.sh'; verify_sums '$WORK/releases/p5a-b'"
check_not "build refuses an existing version (never overwrites)" "$DEPLOY/build.sh" p5a-a
check "images are tagged per version" test -n "$(docker images -q $IMAGE:p5a-a)" -a -n "$(docker images -q $IMAGE:p5a-b)"

step "A legacy deployment is running (image :latest, plain dashboard folder) with data"
docker tag "$IMAGE:p5a-a" "$IMAGE:latest"
compose up -d --no-build --pull never >/dev/null
for i in $(seq 1 45); do curl -fsS -o /dev/null "$API/health/ready" 2>/dev/null && break; sleep 2; done
check "legacy backend ready" curl -fsS -o /dev/null "$API/health/ready"
(cd "$BACKEND" && node --input-type=module -e "
  const { default: User } = await import('./src/modules/user/user.model.js');
  await User.base.connect(process.env.MONGO_URI);
  await User.create({ name: 'Deploy Test', email: 'admin@example.com', password: 'Deploy!Test123', role: 'admin' });
  await User.base.disconnect();
  const { buildValid } = await import('./test/helpers/fixtures.js');
  await buildValid('$WORK/fixture.mbtiles', 'png');
")
TOKEN="$(curl -fsS -H 'content-type: application/json' -d '{"email":"admin@example.com","password":"Deploy!Test123"}' "$API/auth/login" | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.accessToken')"
TILE_ID="$(curl -fsS -H "Authorization: Bearer $TOKEN" -F projectName=P5A -F tileName=Existing -F "file=@$WORK/fixture.mbtiles" "$API/tiles" | node -pe 'JSON.parse(require("fs").readFileSync(0)).data._id')"
curl -fsS -o /dev/null -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"quality":"lossless"}' "$API/tiles/$TILE_ID/webp"
for i in $(seq 1 30); do curl -fsS -o /dev/null "$API/tiles/$TILE_ID/0/0/0.webp" 2>/dev/null && break; sleep 1; done
PNG_URL="$API/tiles/$TILE_ID/0/0/0.png" WEBP_URL="$API/tiles/$TILE_ID/0/0/0.webp"
curl -fsS "$PNG_URL" > "$WORK/tile-before.png"
curl -fsS "$WEBP_URL" > "$WORK/tile-before.webp"
ls "$WORK/app/uploads/mbtiles" | LC_ALL=C sort > "$WORK/files-before.txt"
check "seeded: one tileset with PNG and WebP tiles, $(wc -l < "$WORK/files-before.txt" | tr -d ' ') stored files" test -s "$WORK/tile-before.webp"

tiles_unchanged() {
  curl -fsS "$PNG_URL" | cmp -s - "$WORK/tile-before.png" && curl -fsS "$WEBP_URL" | cmp -s - "$WORK/tile-before.webp"
}
files_kept() { ls "$WORK/app/uploads/mbtiles" | LC_ALL=C sort | comm -23 "$WORK/files-before.txt" - | grep -q . && return 1 || return 0; }

step "deploy.sh refusals (nothing may change)"
check_not "refuses a plain dashboard folder without ADOPT_FRONTEND_DIR" "$DEPLOY/deploy.sh" "$WORK/releases/p5a-a" --check
cp -R "$WORK/releases/p5a-b" "$WORK/releases/p5a-b-damaged"
printf 'x' >> "$WORK/releases/p5a-b-damaged/dashboard-p5a-b.tar.gz"
check_not "refuses a damaged package" env ADOPT_FRONTEND_DIR=yes "$DEPLOY/deploy.sh" "$WORK/releases/p5a-b-damaged" --check
sed -e 's|^JWT_ACCESS_SECRET=.*|JWT_ACCESS_SECRET=short|' -e 's|^TRUST_PROXY=.*|TRUST_PROXY=true|' "$WORK/app/.env" > "$WORK/bad.env"
echo "CLOUDFLARE_PURGE_ENABLED=true" >> "$WORK/bad.env"
out="$(ENV_FILE="$WORK/bad.env" ADOPT_FRONTEND_DIR=yes "$DEPLOY/deploy.sh" "$WORK/releases/p5a-a" --check 2>&1 || true)"
check "refuses weak JWT secrets, TRUST_PROXY=true and an enabled CDN purge" bash -c "grep -q 'JWT secrets' <<<'$out' && grep -q 'TRUST_PROXY=true' <<<'$out' && grep -q 'CLOUDFLARE_PURGE_ENABLED' <<<'$out' && grep -q 'nothing was changed' <<<'$out'"
check "--check passes for a valid package and configuration" env ADOPT_FRONTEND_DIR=yes "$DEPLOY/deploy.sh" "$WORK/releases/p5a-a" --check
check "refusals changed nothing (legacy still running, dashboard folder untouched)" test "$(running_tag)" = "$IMAGE:latest" -a ! -L "$WORK/www/current" -a ! -e "$WORK/app/.deploy/current"

step "First deployment (A), adopting the legacy deployment"
check "deploy A" env ADOPT_FRONTEND_DIR=yes "$DEPLOY/deploy.sh" "$WORK/releases/p5a-a" --yes
check "backend runs $IMAGE:p5a-a; state current=A" test "$(running_tag)" = "$IMAGE:p5a-a" -a "$(state)" = p5a-a
check "legacy image kept as :pre-release-* (rollback target)" bash -c "docker images $IMAGE --format '{{.Tag}}' | grep -q '^pre-release-'"
check "legacy dashboard kept as releases/pre-release-*; current -> A; previous -> legacy" bash -c "ls '$WORK/www/releases' | grep -q '^pre-release-' && [ \"\$(readlink '$WORK/www/current')\" = '$WORK/www/releases/p5a-a' ] && grep -q legacy '$WORK/www/previous/index.html'"
check "pre-deploy backup made (database and configuration)" bash -c "ls '$WORK/backups' | grep -q pre-deploy-p5a-a && test -s '$WORK/backups/'\$(ls '$WORK/backups' | grep pre-deploy-p5a-a)'/mongodb.archive.gz'"
check "existing tile and WebP URLs return the same bytes (no re-upload)" tiles_unchanged
check "no stored MBTiles file removed" files_kept

step "Deploy B"
check "deploy B" "$DEPLOY/deploy.sh" "$WORK/releases/p5a-b" --yes
check "backend runs B; previous=A; dashboard current -> B, previous -> A" bash -c "[ \"\$(docker inspect --format '{{.Config.Image}}' $PROJECT-backend)\" = '$IMAGE:p5a-b' ] && grep -q 'VERSION=p5a-a' '$WORK/app/.deploy/previous' && [ \"\$(readlink '$WORK/www/current')\" = '$WORK/www/releases/p5a-b' ] && [ \"\$(readlink '$WORK/www/previous')\" = '$WORK/www/releases/p5a-a' ]"
check ":latest follows the deployed version" test "$(docker images -q $IMAGE:latest)" = "$(docker images -q $IMAGE:p5a-b)"
check "tiles unchanged after B" tiles_unchanged
check "uploads persisted across container recreation" files_kept

step "A release that never becomes ready is rolled back automatically"
mkdir -p "$WORK/broken"
printf 'FROM %s:p5a-b\nCMD ["node", "-e", "process.exit(3)"]\n' "$IMAGE" > "$WORK/broken/Dockerfile"
docker build -q -t "$IMAGE:p5a-c" "$WORK/broken" >/dev/null
mkdir -p "$WORK/releases/p5a-c"
docker save -o "$WORK/releases/p5a-c/tile-server-p5a-c.tar" "$IMAGE:p5a-c"
cp "$WORK/releases/p5a-b/dashboard-p5a-b.tar.gz" "$WORK/releases/p5a-c/dashboard-p5a-c.tar.gz"
printf 'VERSION=p5a-c\nIMAGE=%s:p5a-c\nIMAGE_ID=%s\n' "$IMAGE" "$(docker image inspect --format '{{.Id}}' "$IMAGE:p5a-c")" > "$WORK/releases/p5a-c/RELEASE"
bash -c "source '$DEPLOY/lib.sh'; write_sums '$WORK/releases/p5a-c'"
check_not "deploy C fails" env HEALTH_TIMEOUT_SEC=20 "$DEPLOY/deploy.sh" "$WORK/releases/p5a-c" --yes
check "B running again; state still B; dashboard still B" test "$(running_tag)" = "$IMAGE:p5a-b" -a "$(state)" = p5a-b -a "$(readlink "$WORK/www/current")" = "$WORK/www/releases/p5a-b"
check "backend ready after the automatic rollback" curl -fsS -o /dev/null "$API/health/ready"
check "failure recorded in the history" grep -q "FAILED p5a-c" "$WORK/app/.deploy/history.log"
check "tiles unchanged" tiles_unchanged

step "rollback.sh"
check "rollback (B -> A)" "$DEPLOY/rollback.sh" --yes
check "A running; dashboard -> A; previous now B" test "$(running_tag)" = "$IMAGE:p5a-a" -a "$(state)" = p5a-a -a "$(readlink "$WORK/www/current")" = "$WORK/www/releases/p5a-a"
check "rollback again (A -> B)" "$DEPLOY/rollback.sh" --yes
check "B running again" test "$(running_tag)" = "$IMAGE:p5a-b"
check "rollback --to the legacy image" "$DEPLOY/rollback.sh" --to "$(docker images $IMAGE --format '{{.Tag}}' | grep '^pre-release-' | head -n 1)" --yes
check "back to B with rollback --to" "$DEPLOY/rollback.sh" --to p5a-b --yes
check "tiles unchanged after four switches" tiles_unchanged

step "status.sh"
out="$("$DEPLOY/status.sh" 2>&1)" && rc=0 || rc=$?
check "status OK (exit 0) with release, container, readiness, storage, dashboard, backups" bash -c "[ $rc = 0 ] && grep -q 'Status: OK' <<<'$out' && grep -q 'current *p5a-b' <<<'$out' && grep -q '\"database\":\"ok\"' <<<'$out'"
echo "$out" | sed 's/^/    /'

step "backup.sh"
check "backup with MBTiles" "$DEPLOY/backup.sh" --label test1
B1="$WORK/backups/$(ls "$WORK/backups" | grep -- '-test1$')"
check "backup has database dump, every stored file, configuration, checksums" bash -c "test -s '$B1/mongodb.archive.gz' && [ \$(ls '$B1/mbtiles' | wc -l) -eq $(wc -l < "$WORK/files-before.txt") ] && test -f '$B1/config/app.env' && source '$DEPLOY/lib.sh' && verify_sums '$B1'"
check "backup is private (mode 700)" bash -c "[ \"\$(stat -f %Lp '$B1' 2>/dev/null || stat -c %a '$B1')\" = 700 ]"
"$DEPLOY/backup.sh" --label test2 >/dev/null
B2="$WORK/backups/$(ls "$WORK/backups" | grep -- '-test2$')"
f="$(ls "$B1/mbtiles" | head -n 1)"
check "unchanged MBTiles are hard-linked to the previous backup, not copied again" test "$(ls -i "$B1/mbtiles/$f" | awk '{print $1}')" = "$(ls -i "$B2/mbtiles/$f" | awk '{print $1}')"

step "restore.sh"
curl -fsS -o /dev/null -X DELETE -H "Authorization: Bearer $TOKEN" "$API/tiles/$TILE_ID"
for i in $(seq 1 20); do [ -z "$(ls "$WORK/app/uploads/mbtiles")" ] && break; sleep 1; done
check "tileset deleted: tile 404, files gone" bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' '$PNG_URL')\" = 404 ] && [ -z \"\$(ls '$WORK/app/uploads/mbtiles')\" ]"
cp -R "$B1" "$WORK/backups/damaged"
printf 'x' >> "$WORK/backups/damaged/mongodb.archive.gz"
check_not "refuses a damaged backup" "$DEPLOY/restore.sh" "$WORK/backups/damaged" --db --mbtiles --confirm "$(basename "$B1")"
check_not "refuses a wrong confirmation" "$DEPLOY/restore.sh" "$B1" --db --confirm wrong-name
check "nothing restored by the refusals" test "$(curl -s -o /dev/null -w '%{http_code}' "$PNG_URL")" = 404
rm -rf "$WORK/backups/damaged"
check "restore database and MBTiles" "$DEPLOY/restore.sh" "$B1" --db --mbtiles --confirm "$(basename "$B1")"
check "safety backup taken before restoring" bash -c "ls '$WORK/backups' | grep -q pre-restore"
check "same tileset ID and URLs serve the same PNG and WebP bytes again" tiles_unchanged
check "all stored files back" files_kept

step "Graceful shutdown and restart policy"
compose stop >/dev/null
check "container stops cleanly (exit code 0) and logs a complete shutdown" bash -c "[ \"\$(docker inspect --format '{{.State.ExitCode}}' $PROJECT-backend)\" = 0 ] && docker logs $PROJECT-backend 2>&1 | grep -q 'Shutdown complete'"
check "restart policy unless-stopped, init, no-new-privileges, all capabilities dropped" bash -c "docker inspect --format '{{.HostConfig.RestartPolicy.Name}} {{.HostConfig.Init}} {{.HostConfig.SecurityOpt}} {{.HostConfig.CapDrop}}' $PROJECT-backend | grep -q 'unless-stopped true \[no-new-privileges:true\] \[ALL\]'"
compose start >/dev/null
for i in $(seq 1 45); do curl -fsS -o /dev/null "$API/health/ready" 2>/dev/null && break; sleep 2; done
check "Docker health check reports healthy" bash -c "for i in \$(seq 1 40); do [ \"\$(docker inspect --format '{{.State.Health.Status}}' $PROJECT-backend)\" = healthy ] && exit 0; sleep 3; done; exit 1"

step "Nginx configuration (nginx:alpine): syntax, SPA routing, assets, release switching, API proxy"
mkdir -p "$WORK/nginx"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=localhost" -keyout "$WORK/nginx/key.pem" -out "$WORK/nginx/cert.pem" >/dev/null 2>&1
sed -e "s|dashboard.example.com|dashboard.p5a.test|g" -e "s|tile.example.com|tiles.p5a.test|g" \
    -e "s|/etc/ssl/certs/tile-server.pem|/etc/nginx/test/cert.pem|" -e "s|/etc/ssl/private/tile-server.key|/etc/nginx/test/key.pem|" \
    -e "s|http://127.0.0.1:3000|http://host.docker.internal:$API_PORT|" "$DEPLOY/nginx/tile-server.conf.example" > "$WORK/nginx/tile-server.conf"
mkdir -p "$(readlink "$WORK/www/previous")/assets"
echo "console.log('chunk only in the previous release');" > "$(readlink "$WORK/www/previous")/assets/OldChunk-prev.js"
[ -n "$(docker images -q nginx:alpine)" ] || NGINX_PULLED=yes
docker run -d --name "$PROJECT-nginx" -p "127.0.0.1:$NGINX_PORT:443" --add-host host.docker.internal:host-gateway \
  -v "$WORK/nginx/tile-server.conf:/etc/nginx/conf.d/default.conf:ro" -v "$WORK/nginx:/etc/nginx/test:ro" \
  -v "$WORK/www:/var/www/tile-dashboard:ro" -v "$WORK/www:$WORK/www:ro" nginx:alpine >/dev/null
sleep 2
check "nginx -t accepts the configuration" docker exec "$PROJECT-nginx" nginx -t
D() { curl -ks --resolve "dashboard.p5a.test:$NGINX_PORT:127.0.0.1" "https://dashboard.p5a.test:$NGINX_PORT$1" "${@:2}"; }
T() { curl -ks --resolve "tiles.p5a.test:$NGINX_PORT:127.0.0.1" "https://tiles.p5a.test:$NGINX_PORT$1" "${@:2}"; }
asset="$(ls "$WORK/www/releases/p5a-b/assets" | grep '^index-.*\.js$' | head -n 1)"
check "SPA route returns the app with Cache-Control: no-cache" bash -c "D() { curl -ks --resolve 'dashboard.p5a.test:$NGINX_PORT:127.0.0.1' \"https://dashboard.p5a.test:$NGINX_PORT\$1\" \"\${@:2}\"; }; D /tilesets/abc -D - | grep -qi 'cache-control: no-cache' && D /tilesets/abc | grep -q '<div id=\"root\"'"
check "current hashed asset: 200, immutable" bash -c "curl -ks -D - -o /dev/null --resolve 'dashboard.p5a.test:$NGINX_PORT:127.0.0.1' 'https://dashboard.p5a.test:$NGINX_PORT/assets/$asset' | grep -qi 'immutable'"
check "asset only in the previous release still served (tabs open across a switch)" test "$(D /assets/OldChunk-prev.js -o /dev/null -w '%{http_code}')" = 200
check "unknown asset: 404 (not the app)" test "$(D /assets/missing-123.js -o /dev/null -w '%{http_code}')" = 404
check "release marker not public" test "$(D /.release -o /dev/null -w '%{http_code}')" = 404
check "API proxied: readiness 200 and a tile with its public cache header" bash -c "[ \"\$(curl -ks --resolve 'tiles.p5a.test:$NGINX_PORT:127.0.0.1' -o /dev/null -w '%{http_code}' 'https://tiles.p5a.test:$NGINX_PORT/api/v1/health/ready')\" = 200 ] && curl -ks -D - -o /dev/null --resolve 'tiles.p5a.test:$NGINX_PORT:127.0.0.1' 'https://tiles.p5a.test:$NGINX_PORT/api/v1/tiles/$TILE_ID/0/0/0.png' | grep -qi 'cache-control: public, max-age=3600'"
check "auth API through the proxy is not cacheable" bash -c "curl -ks -D - -o /dev/null --resolve 'tiles.p5a.test:$NGINX_PORT:127.0.0.1' 'https://tiles.p5a.test:$NGINX_PORT/api/v1/users/me' | grep -qi 'no-store'"
"$DEPLOY/rollback.sh" --to p5a-a --yes >/dev/null
check "dashboard switch needs no Nginx reload (serves the new release at once)" test "$(D /index.html -o /dev/null -w '%{http_code}')" = 200
unset -f D T

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
