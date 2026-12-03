# shellcheck shell=bash
# Shared settings for the dev-sonar scripts. Sourced, not executed.

set -euo pipefail

DEV_SONAR_SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DEV_SONAR_SCRIPTS/../.." && pwd)"
DEV_SONAR_HOME="${DEV_SONAR_HOME:-$REPO_ROOT/.dev-sonar}"

# Pinned versions (bump deliberately; checksums are verified in setup.sh).
# Community Build 26.2.0.119303 is the build closest to SonarQube Server
# 2026.1 LTA (2026.1.0.119033): same Web API generation.
SONARQUBE_VERSION="${SONARQUBE_VERSION:-26.2.0.119303}"
SONARQUBE_URL="https://binaries.sonarsource.com/Distribution/sonarqube/sonarqube-${SONARQUBE_VERSION}.zip"

# A full JDK, not a JRE: the bundled Elasticsearch needs the jdk.jlink module.
JDK_RELEASE="jdk-21.0.13.1+2"
JDK_FILE="OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz"
JDK_URL="https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/${JDK_FILE}"
JDK_SHA256="bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e"

SCANNER_VERSION="${SCANNER_VERSION:-12.1.0}"
DOTNET_COVERAGE_VERSION="${DOTNET_COVERAGE_VERSION:-18.12.0}"

SONAR_PORT="${SONAR_PORT:-9000}"
SONAR_HOST_URL="http://127.0.0.1:${SONAR_PORT}"
SONAR_PROJECT_KEY="${SONAR_PROJECT_KEY:-foreshock-sample}"

# Local-only development password for the built-in admin account.
# Never reuse it anywhere else. Override with DEV_SONAR_ADMIN_PASSWORD.
DEV_SONAR_ADMIN_PASSWORD="${DEV_SONAR_ADMIN_PASSWORD:-Foreshock-dev-admin-1!}"

DOWNLOADS_DIR="$DEV_SONAR_HOME/downloads"
JDK_DIR="$DEV_SONAR_HOME/jdk"
SONARQUBE_DIR="$DEV_SONAR_HOME/sonarqube"
TOOLS_DIR="$DEV_SONAR_HOME/tools"
DATA_DIR="$DEV_SONAR_HOME/data"
LOGS_DIR="$DEV_SONAR_HOME/logs"
TEMP_DIR="$DEV_SONAR_HOME/temp"
WORK_DIR="$DEV_SONAR_HOME/work"
ENV_FILE="$DEV_SONAR_HOME/env"

log() { printf '[dev-sonar] %s\n' "$*" >&2; }
die() { printf '[dev-sonar] ERROR: %s\n' "$*" >&2; exit 1; }

java_home() {
  local d
  d="$(find "$JDK_DIR" -mindepth 1 -maxdepth 1 -type d -name 'jdk-*' 2>/dev/null | head -n1)"
  [[ -n "$d" ]] || die "JDK not found under $JDK_DIR; run setup.sh first"
  printf '%s\n' "$d"
}

sonar_home() {
  local d
  d="$(find "$SONARQUBE_DIR" -mindepth 1 -maxdepth 1 -type d -name 'sonarqube-*' 2>/dev/null | head -n1)"
  [[ -n "$d" ]] || die "SonarQube not found under $SONARQUBE_DIR; run setup.sh first"
  printf '%s\n' "$d"
}

sonar_sh() {
  local home; home="$(sonar_home)"
  SONAR_JAVA_PATH="$(java_home)/bin/java" "$home/bin/linux-x86-64/sonar.sh" "$@"
}

# System status as reported by the web server (STARTING, UP, DOWN, ...), or
# "UNREACHABLE" when nothing answers on the port.
server_status() {
  curl -fsS --max-time 5 "$SONAR_HOST_URL/api/system/status" 2>/dev/null \
    | jq -r '.status' 2>/dev/null || echo UNREACHABLE
}

# Admin API call: api_admin METHOD PATH [curl args...]
api_admin() {
  local method="$1" path="$2"; shift 2
  curl -sS --fail-with-body -u "admin:${DEV_SONAR_ADMIN_PASSWORD}" -X "$method" \
    "$SONAR_HOST_URL$path" "$@"
}

DEV_USER="foreshock-dev"
NOSCAN_USER="foreshock-noscan"

# Create the sample project (main branch "master") if missing and grant the
# dev user Browse + See Source + Execute Analysis, the no-scan user Browse only.
ensure_project() {
  local n perm
  n="$(api_admin GET "/api/projects/search?projects=$SONAR_PROJECT_KEY" | jq '.components | length')"
  if [[ "$n" == "0" ]]; then
    api_admin POST /api/projects/create --data-urlencode "project=$SONAR_PROJECT_KEY" \
      --data-urlencode "name=Foreshock Sample" --data-urlencode mainBranch=master \
      --data-urlencode visibility=private >/dev/null
    log "created project $SONAR_PROJECT_KEY"
  fi
  for perm in user codeviewer scan; do
    api_admin POST /api/permissions/add_user --data-urlencode "login=$DEV_USER" \
      --data-urlencode "projectKey=$SONAR_PROJECT_KEY" --data-urlencode "permission=$perm" >/dev/null
  done
  for perm in user codeviewer; do
    api_admin POST /api/permissions/add_user --data-urlencode "login=$NOSCAN_USER" \
      --data-urlencode "projectKey=$SONAR_PROJECT_KEY" --data-urlencode "permission=$perm" >/dev/null
  done
}

load_env() {
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE missing; run bootstrap.sh first"
  # shellcheck disable=SC1090
  source "$ENV_FILE"
}

scanner() {
  "$TOOLS_DIR/dotnet-sonarscanner" "$@"
}
