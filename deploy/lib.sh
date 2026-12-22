# Shared helpers for the deployment scripts. Sourced, not executed.
# Works with bash 3.2+ (macOS build machines) and GNU/Linux servers.

set -euo pipefail
umask 027

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ------------------------------------------------------------------ output

log()  { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }
warn() { printf '[%s] WARNING: %s\n' "$(date '+%H:%M:%S')" "$*" >&2; }
die()  { printf '[%s] ERROR: %s\n' "$(date '+%H:%M:%S')" "$*" >&2; exit 1; }

# ------------------------------------------------------------------ configuration

# Reads KEY=VALUE lines (no code is executed). Values already set in the
# environment win over the file, so any setting can be overridden per run.
load_config() {
  # DEPLOY_CONFIG, else deploy.env next to the scripts, else /etc/tile-server/deploy.env.
  local file="${DEPLOY_CONFIG:-}"
  if [ -z "$file" ]; then
    file="$DEPLOY_DIR/deploy.env"
    [ -f "$file" ] || file="/etc/tile-server/deploy.env"
  fi
  [ -n "${DEPLOY_CONFIG:-}" ] && [ ! -f "$file" ] && die "DEPLOY_CONFIG file not found: $file"
  if [ -f "$file" ]; then
    local line key value
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      case "$line" in ''|'#'*) continue ;; esac
      key="${line%%=*}"
      value="${line#*=}"
      key="$(printf '%s' "$key" | tr -d '[:space:]')"
      printf '%s' "$key" | grep -Eq '^[A-Z_][A-Z0-9_]*$' || die "Invalid line in $file: $line"
      value="$(strip_quotes "$value")"
      if [ -z "${!key+x}" ]; then export "$key=$value"; fi
    done < "$file"
  fi

  : "${IMAGE_NAME:=tile-server}"
  : "${APP_DIR:=/opt/tile-server}"
  : "${COMPOSE_FILE:=$APP_DIR/docker-compose.yml}"
  : "${COMPOSE_SERVICE:=tile-server}"
  : "${ENV_FILE:=$APP_DIR/.env}"
  : "${UPLOADS_DIR:=$APP_DIR/uploads}"
  : "${UPLOADS_UID:=1000}"
  : "${RELEASES_DIR:=$APP_DIR/releases}"
  : "${STATE_DIR:=$APP_DIR/.deploy}"
  : "${FRONTEND_RELEASES_DIR:=/var/www/tile-dashboard/releases}"
  : "${FRONTEND_CURRENT_LINK:=/var/www/tile-dashboard/current}"
  : "${FRONTEND_PREVIOUS_LINK:=/var/www/tile-dashboard/previous}"
  : "${HEALTH_URL:=http://127.0.0.1:3000/api/v1/health/ready}"
  : "${HEALTH_TIMEOUT_SEC:=120}"
  : "${VERIFY_URLS:=}"
  : "${BACKUP_DIR:=/var/backups/tile-server}"
  : "${MONGODUMP_CMD:=mongodump}"
  : "${MONGORESTORE_CMD:=mongorestore}"
  : "${MIN_FREE_DISK_MB:=2048}"
  : "${NGINX_CONF:=}"
  export IMAGE_NAME APP_DIR COMPOSE_FILE COMPOSE_SERVICE ENV_FILE UPLOADS_DIR UPLOADS_UID RELEASES_DIR STATE_DIR \
    FRONTEND_RELEASES_DIR FRONTEND_CURRENT_LINK FRONTEND_PREVIOUS_LINK HEALTH_URL HEALTH_TIMEOUT_SEC VERIFY_URLS \
    BACKUP_DIR MONGODUMP_CMD MONGORESTORE_CMD MIN_FREE_DISK_MB NGINX_CONF
}

strip_quotes() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
  case "$v" in \"*\") v="${v#\"}"; v="${v%\"}" ;; \'*\') v="${v#\'}"; v="${v%\'}" ;; esac
  printf '%s' "$v"
}

# Value of KEY in a KEY=VALUE file (the app's .env), empty if absent. Never printed by callers.
env_value() {
  local key="$1" file="$2" line
  [ -f "$file" ] || return 0
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$file" | tail -n 1 || true)"
  [ -n "$line" ] && strip_quotes "${line#*=}"
  return 0
}

# ------------------------------------------------------------------ small utilities

need() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "Required command not found: $c"; done; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# Verifies "<sha256>  <relative path>" lines of a SHA256SUMS file inside its folder.
verify_sums() {
  local dir="$1" sums="$1/SHA256SUMS" expected path actual failed=0
  [ -f "$sums" ] || die "Missing $sums"
  while read -r expected path; do
    [ -n "$expected" ] || continue
    if [ ! -f "$dir/$path" ]; then warn "Missing file: $path"; failed=1; continue; fi
    actual="$(sha256_file "$dir/$path")"
    [ "$actual" = "$expected" ] || { warn "Checksum mismatch: $path"; failed=1; }
  done < "$sums"
  [ "$failed" -eq 0 ]
}

# Writes SHA256SUMS for every regular file below $1 (relative paths, stable order).
write_sums() {
  local dir="$1" f
  ( cd "$dir" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r f; do
      printf '%s  %s\n' "$(sha256_file "$f")" "$f"
    done ) > "$dir/SHA256SUMS"
}

file_owner_uid() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1"; }

free_mb() { df -Pk "$1" | awk 'NR==2 {print int($4/1024)}'; }

valid_version() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'; }

timestamp() { date -u '+%Y%m%dT%H%M%SZ'; }

# KEY=VALUE metadata files (RELEASE, state files).
meta_get() { local line; line="$(grep -E "^$1=" "$2" 2>/dev/null | tail -n 1 || true)"; printf '%s' "${line#*=}"; }

confirm() {
  # confirm "<question>" "<word to type>"
  local answer
  [ -t 0 ] || die "Confirmation needed but no terminal is attached. Re-run interactively, or pass the documented confirmation flag."
  printf '%s\nType %s to continue: ' "$1" "$2"
  read -r answer
  [ "$answer" = "$2" ] || die "Not confirmed; nothing was changed."
}

# ------------------------------------------------------------------ locking and state

acquire_lock() {
  mkdir -p "$STATE_DIR"
  if ! mkdir "$STATE_DIR/lock" 2>/dev/null; then
    die "Another deployment script is running (lock $STATE_DIR/lock). If it crashed, remove that folder."
  fi
  trap 'rmdir "$STATE_DIR/lock" 2>/dev/null || true' EXIT
}

# state files: $STATE_DIR/current and $STATE_DIR/previous hold VERSION, IMAGE, FRONTEND.
state_get() { meta_get "$2" "$STATE_DIR/$1"; }

state_write() {
  # state_write <current|previous> <version> <image ref> <frontend target>
  local tmp="$STATE_DIR/.$1.tmp"
  printf 'VERSION=%s\nIMAGE=%s\nFRONTEND=%s\nUPDATED_AT=%s\n' "$2" "$3" "$4" "$(timestamp)" > "$tmp"
  mv -f "$tmp" "$STATE_DIR/$1"
}

history_add() { printf '%s %s\n' "$(timestamp)" "$*" >> "$STATE_DIR/history.log"; }

# ------------------------------------------------------------------ docker

compose() {
  # COMPOSE_FILE may list several files separated by ":" (Docker Compose convention).
  local args="" f
  local IFS=':'
  for f in $COMPOSE_FILE; do args="$args -f $f"; done
  unset IFS
  # shellcheck disable=SC2086
  docker compose $args ${COMPOSE_PROJECT_NAME:+-p "$COMPOSE_PROJECT_NAME"} "$@"
}

image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

container_id() { compose ps -q "$COMPOSE_SERVICE" 2>/dev/null | head -n 1; }

# Image ID the service container is running (empty if none).
running_image_id() {
  local cid; cid="$(container_id)"
  [ -n "$cid" ] && docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true
}

# Starts the service on an image ref, then waits for readiness. Returns 1 if not healthy.
start_backend() {
  local version="$1" image_ref="$2"
  # Tag the image as the version compose expects and as :latest, so a manual
  # "docker compose up -d" runs the same image.
  docker tag "$image_ref" "$IMAGE_NAME:latest"
  TILE_SERVER_IMAGE="$IMAGE_NAME" TILE_SERVER_VERSION="$version" compose up -d --no-build --pull never --force-recreate "$COMPOSE_SERVICE" || return 1
  wait_healthy
}

wait_healthy() {
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SEC )) cid status
  log "Waiting for readiness ($HEALTH_URL, up to ${HEALTH_TIMEOUT_SEC}s)"
  while [ "$(date +%s)" -lt "$deadline" ]; do
    cid="$(container_id)"
    if [ -n "$cid" ]; then
      status="$(docker inspect --format '{{.State.Status}}' "$cid" 2>/dev/null || echo missing)"
      if [ "$status" = "exited" ] || [ "$status" = "dead" ]; then
        warn "The container stopped. Last log lines:"; docker logs --tail 20 "$cid" >&2 || true; return 1
      fi
    fi
    if curl -fsS -m 5 -o /dev/null "$HEALTH_URL" 2>/dev/null; then log "Backend is ready"; return 0; fi
    sleep 2
  done
  warn "The backend did not become ready in time. Last log lines:"
  [ -n "${cid:-}" ] && docker logs --tail 20 "$cid" >&2 || true
  return 1
}

verify_urls() {
  local url failed=0
  for url in $VERIFY_URLS; do
    if curl -fsS -m 10 -o /dev/null "$url"; then log "OK  $url"; else warn "FAILED  $url"; failed=1; fi
  done
  return "$failed"
}

# ------------------------------------------------------------------ frontend releases

# Points FRONTEND_CURRENT_LINK at $1 and FRONTEND_PREVIOUS_LINK at the old target.
# The switch is a rename of a symlink: Nginx sees either the old or the new release.
switch_frontend() {
  local target="$1" old=""
  [ -f "$target/index.html" ] || { warn "No index.html in $target"; return 1; }
  [ -L "$FRONTEND_CURRENT_LINK" ] && old="$(readlink "$FRONTEND_CURRENT_LINK")"
  if [ -n "$old" ] && [ "$old" != "$target" ]; then swap_link "$old" "$FRONTEND_PREVIOUS_LINK"; fi
  swap_link "$target" "$FRONTEND_CURRENT_LINK"
  log "Dashboard now serves $(basename "$target")"
}

swap_link() {
  local target="$1" link="$2" tmp
  tmp="$(dirname "$link")/.$(basename "$link").$$"
  ln -sfn "$target" "$tmp"
  if mv -T "$tmp" "$link" 2>/dev/null; then return 0; fi
  # No GNU "mv -T" (macOS): replace the link non-atomically.
  rm -f "$tmp"; ln -sfn "$target" "$link"
}
