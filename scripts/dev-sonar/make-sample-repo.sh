#!/usr/bin/env bash
# Build the scratch git repo .dev-sonar/work/sample-repo from samples/ and run
# two real analyses against the local server:
#   1. "master" baseline (samples/SmellSample), project version 1.0
#   2. branch "feature/smells" = baseline + samples/smell-commit overlay
#      (S1481, S1172, S3776, S1135 + partially covered new code), version 1.1
# The project is deleted and recreated first so the history is reproducible.
# New code definition = PREVIOUS_VERSION, so analysis 2's changes are new code.
#
# Usage: make-sample-repo.sh [--coverage coverlet|dotnet-coverage]
# Community Build has no branch/PR analysis: analysis 2 updates the main branch.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

COVERAGE=coverlet
while [[ $# -gt 0 ]]; do
  case "$1" in
    --coverage) COVERAGE="$2"; shift 2 ;;
    --coverage=*) COVERAGE="${1#*=}"; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ "$COVERAGE" == coverlet || "$COVERAGE" == dotnet-coverage ]] || die "bad --coverage: $COVERAGE"

load_env
[[ "$(server_status)" == "UP" ]] || die "server not UP (run start.sh)"

REPO="$WORK_DIR/sample-repo"
LOG_DIR="$WORK_DIR/logs"
TIMINGS="$WORK_DIR/timings.txt"
mkdir -p "$LOG_DIR"
: > "$TIMINGS"

# The token goes through SONARQUBE_SCANNER_PARAMS (read by begin and end), so
# it never appears on a command line. SONAR_TOKEN is not read by begin.
unset SONAR_TOKEN
export SONARQUBE_SCANNER_PARAMS
SONARQUBE_SCANNER_PARAMS="$(jq -cn --arg t "$DEV_SONAR_TOKEN" '{"sonar.token": $t}')"

# timed LABEL LOGFILE CMD... : run CMD, log output, record wall time.
timed() {
  local label="$1" logfile="$2"; shift 2
  local start=$EPOCHREALTIME rc=0
  "$@" >"$logfile" 2>&1 || rc=$?
  local secs; secs="$(awk -v a="$start" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.1f", b - a }')"
  printf '%-30s %6ss  rc=%d\n' "$label" "$secs" "$rc" | tee -a "$TIMINGS" >&2
  if (( rc != 0 )); then tail -n 25 "$logfile" >&2; die "$label failed (log: $logfile)"; fi
}

# Poll api/ce/task until the background task finishes; prints final status.
wait_ce() { # wait_ce TASK_ID
  local id="$1" status start=$EPOCHREALTIME
  while true; do
    status="$(curl -fsS -u "$DEV_SONAR_TOKEN:" "$SONAR_HOST_URL/api/ce/task?id=$id" | jq -r .task.status)"
    case "$status" in
      SUCCESS|FAILED|CANCELED) break ;;
      PENDING|IN_PROGRESS) sleep 0.5 ;;
      *) die "unexpected CE status: $status" ;;
    esac
  done
  printf '%-30s %6ss  status=%s\n' "  CE task (poll)" \
    "$(awk -v a="$start" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.1f", b - a }')" "$status" | tee -a "$TIMINGS" >&2
  [[ "$status" == SUCCESS ]] || die "CE task $id ended with $status"
}

# analyze N VERSION : restore, begin, build, test (+coverage), end, wait.
analyze() {
  local n="$1" version="$2" cov_args=() test_cmd
  if [[ "$COVERAGE" == coverlet ]]; then
    cov_args=("/d:sonar.cs.opencover.reportsPaths=**/TestResults/*/coverage.opencover.xml")
    test_cmd=(dotnet test SmellSample.sln --no-build --collect:"XPlat Code Coverage;Format=opencover")
  else
    # Output under TestResults/ (gitignored) so it is never committed.
    cov_args=("/d:sonar.cs.vscoveragexml.reportsPaths=TestResults/dotnet-coverage.xml")
    test_cmd=("$TOOLS_DIR/dotnet-coverage" collect -f xml -o TestResults/dotnet-coverage.xml
              dotnet test SmellSample.sln --no-build)
  fi
  rm -rf .sonarqube TestResults ./*/*/TestResults
  log "analysis $n (version $version, branch $(git branch --show-current), coverage: $COVERAGE)"
  timed "[$n] dotnet restore" "$LOG_DIR/$n-restore.log" dotnet restore SmellSample.sln
  timed "[$n] scanner begin" "$LOG_DIR/$n-begin.log" "$TOOLS_DIR/dotnet-sonarscanner" begin \
    "/k:$SONAR_PROJECT_KEY" "/d:sonar.host.url=$SONAR_HOST_URL" "/v:$version" "${cov_args[@]}"
  timed "[$n] dotnet build --no-restore" "$LOG_DIR/$n-build.log" dotnet build SmellSample.sln --no-restore
  timed "[$n] dotnet test (+coverage)" "$LOG_DIR/$n-test.log" "${test_cmd[@]}"
  timed "[$n] scanner end" "$LOG_DIR/$n-end.log" "$TOOLS_DIR/dotnet-sonarscanner" end
  local task
  task="$(sed -n 's/^ceTaskId=//p' .sonarqube/out/.sonar/report-task.txt)"
  [[ -n "$task" ]] || die "no ceTaskId in report-task.txt"
  wait_ce "$task"
}

# --- reset the project on the server ----------------------------------------
if [[ "$(api_admin GET "/api/projects/search?projects=$SONAR_PROJECT_KEY" | jq '.components | length')" != "0" ]]; then
  api_admin POST /api/projects/delete --data-urlencode "project=$SONAR_PROJECT_KEY" >/dev/null
  log "deleted project $SONAR_PROJECT_KEY (fresh history)"
fi
ensure_project
api_admin POST /api/new_code_periods/set --data-urlencode "project=$SONAR_PROJECT_KEY" \
  --data-urlencode type=PREVIOUS_VERSION >/dev/null

# --- scratch repo: baseline on master ---------------------------------------
rm -rf "$REPO"; mkdir -p "$REPO"
(cd "$REPO_ROOT/samples/SmellSample" && tar --exclude=bin --exclude=obj --exclude=TestResults \
  --exclude=.sonarqube -cf - .) | tar -xf - -C "$REPO"
cd "$REPO"
export GIT_AUTHOR_NAME="Foreshock Sample" GIT_AUTHOR_EMAIL="sample@example.invalid"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
git init -q -b master
git add -A
git commit -qm "Baseline: clean, fully tested sample"
analyze 1 1.0

# --- second commit with smells on a feature branch ---------------------------
git checkout -q -b feature/smells
cp -r "$REPO_ROOT/samples/smell-commit/." "$REPO/"
git add -A
git commit -qm "Add loyalty discount and shipping rules (with smells)"
analyze 2 1.1

# --- summary -----------------------------------------------------------------
api() { curl -fsS -u "$DEV_SONAR_TOKEN:" "$SONAR_HOST_URL$1"; }
qg="$(api "/api/qualitygates/project_status?projectKey=$SONAR_PROJECT_KEY")"
log "quality gate: $(jq -r .projectStatus.status <<<"$qg") ($(jq -r '[.projectStatus.conditions[] | "\(.metricKey)=\(.actualValue // "-")/\(.status)"] | join(", ")' <<<"$qg"))"
log "open issues on new code: $(api "/api/issues/search?components=$SONAR_PROJECT_KEY&issueStatuses=OPEN,CONFIRMED&inNewCodePeriod=true&ps=1" | jq .total)"
log "timings: $TIMINGS"
