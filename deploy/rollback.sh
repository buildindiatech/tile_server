#!/usr/bin/env bash
# Restores the previous backend image and dashboard release (as recorded by deploy.sh),
# or a named earlier release.
#
# Usage: deploy/rollback.sh [--to <version>] [--yes]
#
# Only the running code changes: the database, MBTiles files and configuration are left
# as they are (restore.sh restores data from a backup). Releases are never deleted, so
# rolling forward again is another rollback.sh --to <version>.
source "$(dirname "$0")/lib.sh"
load_config

TO="" ASSUME_YES=no
while [ $# -gt 0 ]; do
  case "$1" in
    --to) TO="${2:-}"; shift ;;
    --yes) ASSUME_YES=yes ;;
    *) die "Usage: rollback.sh [--to <version>] [--yes]" ;;
  esac
  shift
done

need docker curl
acquire_lock

current_version="$(state_get current VERSION)"
current_image="$(state_get current IMAGE)"
current_frontend="$(state_get current FRONTEND)"

if [ -n "$TO" ]; then
  valid_version "$TO" || die "Invalid version"
  version="$TO"; image="$IMAGE_NAME:$TO"; frontend="$FRONTEND_RELEASES_DIR/$TO"
  [ -d "$frontend" ] || { warn "No dashboard release $TO; the dashboard stays as it is"; frontend=""; }
else
  [ -f "$STATE_DIR/previous" ] || die "No previous version recorded in $STATE_DIR"
  version="$(state_get previous VERSION)"; image="$(state_get previous IMAGE)"; frontend="$(state_get previous FRONTEND)"
fi

[ -n "$(image_id "$image")" ] || die "Image $image is not on this server (docker images $IMAGE_NAME)"
[ -z "$frontend" ] || [ -f "$frontend/index.html" ] || die "Dashboard release not found: $frontend"
[ "$version" != "$current_version" ] || die "$version is already the current version"

[ "$ASSUME_YES" = yes ] || confirm "Roll back from ${current_version:-unknown} to $version?" "$version"

log "Starting the backend on $version"
if ! start_backend "$version" "$image"; then
  warn "$version did not become ready; returning to ${current_version:-the previous state}"
  [ -n "$current_image" ] && start_backend "$current_version" "$current_image" || true
  [ -n "$current_frontend" ] && switch_frontend "$current_frontend" || true
  history_add "ROLLBACK FAILED to $version"
  die "Rollback to $version failed; ${current_version:-the previous version} is running again"
fi
[ -n "$frontend" ] && switch_frontend "$frontend"
verify_urls || warn "Some VERIFY_URLS failed after the rollback; check them"

state_write previous "$current_version" "$current_image" "$current_frontend"
state_write current "$version" "$image" "${frontend:-$current_frontend}"
history_add "ROLLED BACK from ${current_version:-unknown} to $version"
log "Now running $version. Undo with: deploy/rollback.sh"
