#!/usr/bin/env bash
# Print process state, web status and version of the local SonarQube.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
sonar_sh status || true
st="$(server_status)"
printf 'url:     %s\nstatus:  %s\n' "$SONAR_HOST_URL" "$st"
if [[ "$st" != "UNREACHABLE" ]]; then
  printf 'version: %s\n' "$(curl -fsS "$SONAR_HOST_URL/api/server/version" || echo '?')"
fi
[[ -f "$ENV_FILE" ]] && printf 'env:     %s\n' "$ENV_FILE"
[[ "$st" == "UP" ]]
