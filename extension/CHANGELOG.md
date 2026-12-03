# Changelog

## 0.2.0 (2026-12-04)

- **Incremental coverage** (`foreshock.coverage.incremental`, on by default): after the first
  run, **Run Tests & Check Quality Gate** runs each test project only when its coverage may have
  changed, and only the **new tests** when tests were just added; the analysis gets the cached
  reports plus the fresh ones, so SonarQube sees the same coverage as after a full run. Rules and
  limits: [docs/incremental-coverage.md](https://github.com/myclr08/foreshock/blob/main/docs/incremental-coverage.md).
  Works with coverlet; with dotnet-coverage every run is a full run (the log says why).
- **Run All Tests & Check Quality Gate**: a full run that ignores the cache (and refills it).
- **Clear Coverage Cache**.
- Test projects run side by side (half the logical processors, at most 4), like `dotnet test`
  on a solution.
- The cache lives in `.foreshock/` next to the solution, with a `.gitignore` so it is never
  committed; a lock file keeps two VS Code windows from using it at once.
- The view's last run shows how the tests ran (*incremental — 1 project ran (3 new tests), 1
  reused*) with each project's action and reason; the status bar and the notification say when a
  run was incremental.
- Your own `--filter` in `foreshock.testArguments` is combined with the filter for new tests;
  Microsoft.Testing.Platform projects rerun whole instead of filtering.
- Copy Diagnostic Log for sharing outside the company also replaces project and test names.
- One implementation of solution parsing and test project detection for the whole extension.

## 0.1.0 (2026-12-04)

- Connect once: server URL in user settings, token in the OS keychain (SecretStorage), checked
  with `api/server/version`, `api/system/status` and `api/authentication/validate`.
- **Analyze Changes (Code Smells)**: scanner `begin` with pull request parameters, `dotnet build
  --no-restore`, `end`, wait for the background task, open maintainability issues of the pull
  request.
- **Run Tests & Check Quality Gate**: plus `dotnet test --no-build` with coverlet or dotnet-coverage
  coverage and TRX results; quality gate of the analysis (`analysisId`) with every condition and
  the new-code coverage measures. The gate of a test run stays visible, marked stale after a
  later Analyze Changes.
- Server versions 9.9 to 2026.1: token property, authentication, issue parameters, MQR / Standard
  Experience severities, JRE provisioning.
- Project key detection (`sonar-project.properties`, Azure Pipelines, GitHub workflows) and
  server search; solution picker.
- Pre-flight checks: Community edition, server status, token, detached HEAD, missing base branch,
  uncommitted files outside the branch commits, stale local base branch, shallow clone, scanner
  and Java.
- Activity bar view, Problems panel entries, status bar, cancellation of the whole process tree,
  output channel with every step, command and HTTP call; **Copy Diagnostic Log** with optional
  redaction of everything identifying.
- English and Turkish UI.
