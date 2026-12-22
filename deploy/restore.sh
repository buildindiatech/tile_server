#!/usr/bin/env bash
# Restores a backup made by backup.sh, after verifying its checksums.
#
# Usage: deploy/restore.sh <backup folder> [--db] [--mbtiles] [--config] [--confirm <backup name>]
#   Choose what to restore; at least one of --db, --mbtiles, --config.
#   Without --confirm you are asked to type the backup's name.
#
# Before changing anything, a safety backup of the current state is made
# (SAFETY_BACKUP=no to skip). The backend is stopped while data is restored and
# started again afterwards.
#   --db       mongorestore --drop: the collections in the backup replace the current ones
#   --mbtiles  copies back files that are missing; existing files are never overwritten
#              or deleted (files not in the backup stay, and show up in the dashboard's cleanup)
#   --config   puts back .env and the compose file(s); the current ones are kept as *.before-restore-<time>
source "$(dirname "$0")/lib.sh"
load_config

SRC="" DB=no MBTILES=no CONFIG=no CONFIRM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --db) DB=yes ;;
    --mbtiles) MBTILES=yes ;;
    --config) CONFIG=yes ;;
    --confirm) CONFIRM="${2:-}"; shift ;;
    -*) die "Unknown option $1" ;;
    *) SRC="$1" ;;
  esac
  shift
done
[ -n "$SRC" ] && [ -d "$SRC" ] || die "Usage: restore.sh <backup folder> [--db] [--mbtiles] [--config] [--confirm <name>]"
[ "$DB$MBTILES$CONFIG" != nonono ] || die "Choose what to restore: --db, --mbtiles and/or --config"
SRC="$(cd "$SRC" && pwd)"
NAME="$(meta_get NAME "$SRC/BACKUP")"
[ -n "$NAME" ] || die "Not a backup folder (no BACKUP file): $SRC"
: "${SAFETY_BACKUP:=yes}"

need docker curl
[ "$DB" = no ] || [ -f "$SRC/mongodb.archive.gz" ] || die "This backup has no database dump"
[ "$MBTILES" = no ] || [ -d "$SRC/mbtiles" ] || die "This backup has no MBTiles files"

log "Verifying backup $NAME"
verify_sums "$SRC" || die "The backup is damaged or incomplete; nothing was restored"

if [ -n "$CONFIRM" ]; then
  [ "$CONFIRM" = "$NAME" ] || die "--confirm does not match the backup name ($NAME); nothing was restored"
else
  confirm "Restore$([ "$DB" = yes ] && echo ' database')$([ "$MBTILES" = yes ] && echo ' MBTiles')$([ "$CONFIG" = yes ] && echo ' configuration') from $NAME (created $(meta_get CREATED_AT "$SRC/BACKUP"))?" "$NAME"
fi

acquire_lock
if [ "$SAFETY_BACKUP" = yes ]; then
  log "Safety backup of the current state"
  BACKUP_MBTILES=no "$DEPLOY_DIR/backup.sh" --label pre-restore --no-lock || die "Safety backup failed; nothing was restored"
fi

stopped=no
if [ "$DB" = yes ] || [ "$MBTILES" = yes ]; then
  if [ -n "$(container_id)" ]; then
    log "Stopping the backend"
    compose stop "$COMPOSE_SERVICE" >/dev/null
    stopped=yes
  fi
fi

if [ "$MBTILES" = yes ]; then
  mkdir -p "$UPLOADS_DIR/mbtiles"
  restored=0 kept=0 conflicts=0
  for src in "$SRC"/mbtiles/*.mbtiles; do
    [ -f "$src" ] || continue
    dest="$UPLOADS_DIR/mbtiles/$(basename "$src")"
    if [ -e "$dest" ]; then
      if [ "$(sha256_file "$dest")" = "$(sha256_file "$src")" ]; then kept=$((kept + 1)); else conflicts=$((conflicts + 1)); warn "Different file with the same name kept: $dest"; fi
      continue
    fi
    cp -p "$src" "$dest.restoring" && mv "$dest.restoring" "$dest"
    [ "$(id -u)" = 0 ] && chown "$UPLOADS_UID:$UPLOADS_UID" "$dest"
    chmod 644 "$dest"
    restored=$((restored + 1))
  done
  log "MBTiles: $restored restored, $kept already present, $conflicts kept unchanged"
fi

if [ "$DB" = yes ]; then
  uri="${MONGO_URI:-$(env_value MONGO_URI "$ENV_FILE")}"
  [ -n "$uri" ] || die "MONGO_URI not found (set it or ENV_FILE)"
  log "Restoring the database (collections in the backup replace the current ones)"
  # shellcheck disable=SC2086
  $MONGORESTORE_CMD --uri="$uri" --archive --gzip --drop --quiet < "$SRC/mongodb.archive.gz" || die "mongorestore failed; the safety backup is in $BACKUP_DIR"
  unset uri
fi

if [ "$CONFIG" = yes ]; then
  stamp="$(timestamp)"
  if [ -f "$SRC/config/app.env" ]; then
    [ -f "$ENV_FILE" ] && cp -p "$ENV_FILE" "$ENV_FILE.before-restore-$stamp"
    cp -p "$SRC/config/app.env" "$ENV_FILE"
  fi
  i=0
  for f in $(printf '%s' "$COMPOSE_FILE" | tr ':' ' '); do
    saved="$SRC/config/compose-$i-$(basename "$f")"
    if [ -f "$saved" ]; then [ -f "$f" ] && cp -p "$f" "$f.before-restore-$stamp"; cp -p "$saved" "$f"; fi
    i=$((i + 1))
  done
  log "Configuration restored (previous files kept as *.before-restore-$stamp)"
fi

if [ "$stopped" = yes ] || [ "$CONFIG" = yes ]; then
  version="$(state_get current VERSION)"
  log "Starting the backend"
  TILE_SERVER_IMAGE="$IMAGE_NAME" TILE_SERVER_VERSION="${version:-latest}" compose up -d --no-build --pull never "$COMPOSE_SERVICE" >/dev/null
  wait_healthy || die "The backend did not become ready after the restore; check 'docker compose logs'"
fi
history_add "RESTORED $NAME (db=$DB mbtiles=$MBTILES config=$CONFIG)"
log "Restore from $NAME complete"
