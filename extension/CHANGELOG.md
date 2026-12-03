# Changelog

## 0.1.0 (unreleased)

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
