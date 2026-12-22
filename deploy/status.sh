#!/usr/bin/env bash
# Shows the deployment's state: release, container, readiness (database and storage),
# storage usage, dashboard release and the latest backup. Read-only.
#
# Usage: deploy/status.sh
# Exit code: 0 when everything is fine, 1 when something needs attention.
source "$(dirname "$0")/lib.sh"
load_config
need docker curl
bad=0
flag() { printf '  %-12s %s\n' "$1" "$2"; }
fail() { flag "$1" "PROBLEM: $2"; bad=1; }

echo "Release"
flag current "$(state_get current VERSION || true)"
flag previous "$(state_get previous VERSION || true)"
[ -f "$STATE_DIR/history.log" ] && flag last "$(tail -n 1 "$STATE_DIR/history.log")"

echo "Container"
cid="$(container_id)"
if [ -z "$cid" ]; then
  fail container "not running ($COMPOSE_SERVICE)"
else
  state="$(docker inspect --format '{{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} restarts={{.RestartCount}} since={{.State.StartedAt}}' "$cid")"
  flag state "$state"
  flag image "$(docker inspect --format '{{.Config.Image}}' "$cid") ($(docker inspect --format '{{.Image}}' "$cid" | cut -c1-19))"
  # "starting" is the first minute after a (re)start; readiness below still has to answer.
  case "$state" in running*health=healthy*|running*health=none*|running*health=starting*) ;; *) bad=1 ;; esac
fi

echo "Readiness ($HEALTH_URL)"
if body="$(curl -sS -m 5 "$HEALTH_URL" 2>&1)"; then
  flag response "$body"
  printf '%s' "$body" | grep -q '"status":"ok"' || bad=1
else
  fail response "no answer: $body"
fi

echo "Storage ($UPLOADS_DIR)"
if [ -d "$UPLOADS_DIR/mbtiles" ]; then
  flag files "$(find "$UPLOADS_DIR/mbtiles" -maxdepth 1 -name '*.mbtiles' | wc -l | tr -d ' ') MBTiles, $(du -sh "$UPLOADS_DIR/mbtiles" | awk '{print $1}')"
  staged="$(find "$UPLOADS_DIR/.staging" -type f 2>/dev/null | wc -l | tr -d ' ')"
  flag staging "$staged file(s) in progress or abandoned"
  owner="$(file_owner_uid "$UPLOADS_DIR/mbtiles")"
  [ "$owner" = "$UPLOADS_UID" ] && flag owner "uid $owner" || fail owner "uid $owner (container writes as uid $UPLOADS_UID)"
  used="$(df -Pk "$UPLOADS_DIR" | awk 'NR==2 {gsub("%","",$5); print $5}')"
  flag disk "${used}% used, $(free_mb "$UPLOADS_DIR") MB free"
  [ "$used" -lt 95 ] || fail disk "almost full"
else
  fail files "$UPLOADS_DIR/mbtiles not found"
fi

echo "Dashboard"
if [ -L "$FRONTEND_CURRENT_LINK" ]; then
  target="$(readlink "$FRONTEND_CURRENT_LINK")"
  flag current "$target ($(meta_get VERSION "$target/.release"))"
  [ -f "$target/index.html" ] || fail current "index.html missing"
  [ -L "$FRONTEND_PREVIOUS_LINK" ] && flag previous "$(readlink "$FRONTEND_PREVIOUS_LINK")"
elif [ -d "$FRONTEND_CURRENT_LINK" ]; then
  flag current "$FRONTEND_CURRENT_LINK (plain folder: not yet deployed with deploy.sh)"
else
  fail current "$FRONTEND_CURRENT_LINK not found"
fi
for url in $VERIFY_URLS; do
  code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$url" || true)"
  [ "$code" = 200 ] && flag check "200 $url" || fail check "$code $url"
done

echo "Backups ($BACKUP_DIR)"
latest="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d ! -name '.*' 2>/dev/null | LC_ALL=C sort | tail -n 1 || true)"
if [ -n "$latest" ]; then flag latest "$(basename "$latest")"; else flag latest "none"; fi

echo
[ "$bad" -eq 0 ] && echo "Status: OK" || echo "Status: NEEDS ATTENTION"
exit "$bad"
