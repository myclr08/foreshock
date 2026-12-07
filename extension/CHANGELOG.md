# Changelog

## 0.3.0 (2026-12-07)

- **Three buttons** in the view title, the Command Palette and the welcome view:
  - **Analyze Code Smells** (`foreshock.analyzeChanges`, magnifier): scanner, build, code smells
    of the pull request; no tests, no quality gate.
  - **Run Tests & Check Coverage (local)** (`foreshock.runTestsAndCheckGate`, beaker): no scanner
    and nothing sent. A normal incremental `dotnet build --no-restore`, one `dotnet test
    --no-build` with coverlet, then the **coverage on new code computed locally with SonarQube's
    formula** against the threshold of the project's quality gate (read from the server, cached per
    session): *78.3% — required ≥ 85.0% — FAILED (12 more lines to cover)*, lines and conditions
    to cover, test counts, files with their uncovered and partly covered new lines (click to go to
    the line), the gate and the exclusions used. Server rounding, the small-change rule and
    `sonar.exclusions` / `sonar.coverage.exclusions` are applied like on the server; verified equal
    to the server's figures on the sample. Optional Problems panel entries for uncovered new lines
    (`foreshock.coverage.showUncoveredLines`).
  - **Full Analysis (Code Smells + Coverage + Quality Gate)** (`foreshock.fullAnalysis`, new):
    tests with coverage, code smells, the full quality gate and the coverage measures.
  The command IDs of the first two are unchanged (keybindings keep working); their titles changed.
- **Staged changes count without a commit** (`foreshock.includeChanges`: `staged` by default,
  `committed`, `all`). Scanner runs analyze a temporary snapshot commit of the index (or of
  everything) checked out as a detached HEAD only during `end`; the branch, index, working tree and
  stash are never touched, HEAD is restored right after (also when `end` fails), and the analysis
  keeps the real HEAD as `sonar.scm.revision`. A marker in the git folder repairs HEAD after a crash
  (and asks when HEAD has moved since). Skipped during a merge, rebase, cherry-pick, revert or
  bisect, or with git older than 2.13. Every git command is in the output.
- The dirty-tree warning lists only what will not count: unstaged and untracked files in `staged`
  mode, every uncommitted file in `committed` mode, nothing in `all` mode.
- **Removed: incremental coverage** (`foreshock.coverage.incremental`, **Run All Tests & Check
  Quality Gate**, **Clear Coverage Cache**, the `.foreshock/` cache and its lock). Tests run again
  as one `dotnet test <solution> --no-build` (test projects in parallel). A leftover `.foreshock/`
  folder can be deleted.
- git missing: a clear error instead of "not a git repository".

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
