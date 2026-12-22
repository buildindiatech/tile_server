#!/usr/bin/env bash
# Backs up MongoDB, the MBTiles files and the deployment configuration.
#
# Usage: deploy/backup.sh [--label <text>] [--no-db] [--no-mbtiles]
#
#   BACKUP_DIR/<UTC time>[-label]/
#     mongodb.archive.gz   mongodump --archive --gzip of MONGO_URI (from ENV_FILE)
#     mbtiles/             stored MBTiles files (original and WebP), not staging
#     config/              .env, compose file(s), deployment state, Nginx config if NGINX_CONF is set
#     BACKUP, SHA256SUMS   description and checksums (restore.sh verifies them)
#
# Consistency: MBTiles files are copied, then the database is dumped, then files that
# appeared meanwhile are copied too, so every record in the dump has its file. Stored
# files never change after they are written, so a file already in the previous backup is
# hard-linked instead of copied (BACKUP_LINK_PREVIOUS=no to always copy).
# A backup only gets its final name when it is complete. Old backups are never deleted.
source "$(dirname "$0")/lib.sh"
load_config

LABEL="" DB=yes MBTILES="${BACKUP_MBTILES:-yes}" LOCK=yes
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:-}"; shift ;;
    --no-db) DB=no ;;
    --no-mbtiles) MBTILES=no ;;
    --no-lock) LOCK=no ;; # used by deploy.sh, which holds the lock
    *) die "Usage: backup.sh [--label <text>] [--no-db] [--no-mbtiles]" ;;
  esac
  shift
done
[ -z "$LABEL" ] || valid_version "$LABEL" || die "Invalid label (letters, digits, . _ -)"
: "${BACKUP_LINK_PREVIOUS:=yes}"
[ "$LOCK" = yes ] && acquire_lock
umask 077

NAME="$(timestamp)${LABEL:+-$LABEL}"
FINAL="$BACKUP_DIR/$NAME"
WORK="$BACKUP_DIR/.$NAME.partial"
mkdir -p "$BACKUP_DIR"
[ -e "$FINAL" ] && die "Backup $FINAL already exists"
mkdir -p "$WORK"
cleanup() { rm -rf "$WORK"; [ "$LOCK" = yes ] && rmdir "$STATE_DIR/lock" 2>/dev/null || true; }
trap cleanup EXIT

PREVIOUS="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d ! -name '.*' 2>/dev/null | LC_ALL=C sort | tail -n 1 || true)"

copy_mbtiles() {
  local src dest name prev copied=0 linked=0
  mkdir -p "$WORK/mbtiles"
  for src in "$UPLOADS_DIR"/mbtiles/*.mbtiles; do
    [ -f "$src" ] || continue
    name="$(basename "$src")"; dest="$WORK/mbtiles/$name"
    [ -e "$dest" ] && continue
    prev="$PREVIOUS/mbtiles/$name"
    if [ "$BACKUP_LINK_PREVIOUS" = yes ] && [ -f "$prev" ] && [ "$(wc -c < "$prev")" = "$(wc -c < "$src")" ] && ln "$prev" "$dest" 2>/dev/null; then
      linked=$((linked + 1))
    elif cp -p "$src" "$dest" 2>/dev/null; then
      copied=$((copied + 1))
    elif [ ! -e "$src" ]; then
      continue # deleted meanwhile (replaced or removed): not referenced any more
    else
      die "Could not copy $src"
    fi
  done
  log "MBTiles: $copied copied, $linked unchanged (hard-linked to the previous backup)"
}

if [ "$MBTILES" = yes ]; then
  [ -d "$UPLOADS_DIR/mbtiles" ] || die "MBTiles storage not found: $UPLOADS_DIR/mbtiles"
  copy_mbtiles
fi

if [ "$DB" = yes ]; then
  uri="${MONGO_URI:-$(env_value MONGO_URI "$ENV_FILE")}"
  [ -n "$uri" ] || die "MONGO_URI not found (set it or ENV_FILE)"
  log "MongoDB dump"
  # shellcheck disable=SC2086
  $MONGODUMP_CMD --uri="$uri" --archive --gzip --quiet > "$WORK/mongodb.archive.gz" || die "mongodump failed (MONGODUMP_CMD=$MONGODUMP_CMD)"
  [ -s "$WORK/mongodb.archive.gz" ] || die "mongodump produced an empty archive"
  unset uri
  # Files written while the dump ran (their records may be in it).
  [ "$MBTILES" = yes ] && copy_mbtiles
fi

mkdir -p "$WORK/config"
[ -f "$ENV_FILE" ] && cp -p "$ENV_FILE" "$WORK/config/app.env"
i=0
for f in $(printf '%s' "$COMPOSE_FILE" | tr ':' ' '); do [ -f "$f" ] && cp -p "$f" "$WORK/config/compose-$i-$(basename "$f")"; i=$((i + 1)); done
for f in current previous history.log; do [ -f "$STATE_DIR/$f" ] && cp -p "$STATE_DIR/$f" "$WORK/config/state-$f"; done
[ -n "$NGINX_CONF" ] && [ -f "$NGINX_CONF" ] && cp -p "$NGINX_CONF" "$WORK/config/nginx.conf"

cat > "$WORK/BACKUP" <<EOF
NAME=$NAME
CREATED_AT=$(timestamp)
RUNNING_VERSION=$(state_get current VERSION)
DATABASE=$DB
MBTILES=$MBTILES
MBTILES_FILES=$(find "$WORK/mbtiles" -type f 2>/dev/null | wc -l | tr -d ' ')
EOF
write_sums "$WORK"
verify_sums "$WORK" || die "Backup verification failed"

mv "$WORK" "$FINAL"
log "Backup complete: $FINAL ($(du -sh "$FINAL" | awk '{print $1}'))"
