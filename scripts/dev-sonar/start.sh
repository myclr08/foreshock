#!/usr/bin/env bash
# Start the local SonarQube in the background and wait until it is UP.
# Usage: start.sh [--no-wait]
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if [[ "$(server_status)" == "UP" ]]; then
  log "already UP at $SONAR_HOST_URL"; exit 0
fi
sonar_sh start
[[ "${1:-}" == "--no-wait" ]] && exit 0

log "waiting for $SONAR_HOST_URL/api/system/status to report UP (first start takes ~1 min)"
deadline=$((SECONDS + 300)); last=""
while (( SECONDS < deadline )); do
  st="$(server_status)"
  [[ "$st" != "$last" ]] && log "status: $st" && last="$st"
  case "$st" in
    UP) log "UP after ${SECONDS}s"; exit 0 ;;
    DOWN|DB_MIGRATION_NEEDED|DB_MIGRATION_RUNNING) ;;
  esac
  if [[ "$st" == "UNREACHABLE" ]] && ! sonar_sh status >/dev/null 2>&1; then
    tail -n 30 "$LOGS_DIR/sonar.log" >&2 || true
    die "SonarQube process exited; see $LOGS_DIR/*.log"
  fi
  sleep 3
done
die "timed out waiting for UP (last status: $last); see $LOGS_DIR/*.log"
