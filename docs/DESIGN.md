# Foreshock design (v0.1)

Verified server facts live in [sonar-flow.md](sonar-flow.md); where this document and that one
disagree, sonar-flow.md wins and this document is out of date.

## 1. Goals

Before a .NET developer opens a pull request, show what SonarQube will say about it:

1. **Analyze Changes**: build the solution without restore, send a SonarQube **pull request
   analysis** of the current branch against the base branch, list the open **code smells** of that
   pull request.
2. **Run Tests & Check Quality Gate**: the same, plus the unit tests with coverage; then show the
   **quality gate** of that analysis (every condition, actual vs required) and the code smells.

The URL and a personal token are entered once. Primary target: SonarQube Server **Enterprise
2026.1** on Windows developer machines behind a corporate network; anything from 9.9 LTA up and
Developer Edition up is supported.

Non-goals for v0.1: Community edition (no pull request analysis), SonarCloud, branch analysis,
security hotspots, issue transitions, incremental coverage (v0.2 works in `extension/src/incremental/`).

## 2. Architecture

```
src/core/       pure Node modules, no vscode import (enforced by ESLint), unit-tested
  analysis.ts     the run: preflight -> begin -> build -> test -> end -> wait -> results
  sonarClient.ts  Web API client, version adaptation, logging of every call
  serverVersion.ts capabilities per server version
  scanner.ts      scanner lookup, begin/end/build/test command lines, token environment
  coverage.ts     test projects, coverlet / dotnet-coverage decision, test summary parsing
  git.ts          branch, base ref resolution, pull request scope, PR key
  projectKey.ts   key detection from sonar-project.properties and CI files
  reportTask.ts   .sonarqube/out/.sonar/report-task.txt
  errors.ts       error codes, scanner output classification
  presentation.ts metric names, condition and severity display
  diagnosticLog.ts log buffer and redaction for "Copy Diagnostic Log"
  processRunner.ts child processes (stdin redirected, process-tree kill, bounded drain)
  http.ts         Node http/https transport (VS Code proxy and certificate support)
src/vscode/     VS Code glue: connection (SecretStorage), tree view, diagnostics, status bar,
                localized messages, settings
src/extension.ts controller: one run at a time, progress, cancellation, persistence
```

## 3. Flow

| # | Step | What happens | Fails fast with |
|---|---|---|---|
| 1 | server | `api/server/version`, `api/system/status`, `api/navigation/global` (edition), mode, `api/authentication/validate` | unreachable, certificate, not UP, < 9.9, bad token, Community |
| 2 | git | repo root, branch (`symbolic-ref`), base ref, merge base, uncommitted files outside branch commits, stale local base, shallow clone; `api/components/show` | not a repo, detached HEAD, base missing |
| 3 | tools | `dotnet tool list` (local, global) or `foreshock.scannerPath`; Java when the server or scanner cannot provision one; coverage decision (gate) | dotnet / scanner / Java missing |
| 4 | begin | `dotnet sonarscanner begin /k: /d:sonar.host.url= /d:sonar.pullrequest.key/branch/base [coverage paths] [extra properties]` | scanner output classification |
| 5 | build | `dotnet build <sln> --no-restore --no-incremental -nologo [buildArguments]` | NETSDK1004 -> "run dotnet restore once"; compiler errors |
| 6 | test (gate) | `dotnet test <sln> --no-build --logger trx --results-directory <.sonarqube/foreshock-tests> [--configuration] [coverage] [testArguments]` | no tests ran |
| 7 | end | `dotnet sonarscanner end`, then `report-task.txt` -> `ceTaskId` | Execute Analysis, Community, Java, certificate |
| 8 | wait | poll `api/ce/task?id=` (1 s, x1.5, max 5 s) until SUCCESS/FAILED/CANCELED or `foreshock.analysisTimeoutSeconds` | FAILED (server message), timeout |
| 9 | results | issues of the pull request; gate by `analysisId` and coverage measures (gate run only) | |

All steps run in the solution folder (`begin`, build and `end` must share it). Pull request key:
`foreshock.pullRequestKey` or `foreshock-<sanitized branch>`, never numeric, so it does not collide
with CI's real pull requests. The scanner folder `.sonarqube` is deleted after every run
(`foreshock.keepScannerFiles` keeps it): while it exists, normal builds in that folder stay
instrumented. Failing tests do not stop the run (coverage is still sent); a test command that ran
no test does.

**Two commands, one analysis.** Both commands analyze the same pull request key, so the later run
replaces the earlier one on the server. Analyze Changes sends no coverage, so it never fetches or
shows a gate (it would fail on coverage only). The view keeps the gate of the last test run and
marks it stale once an Analyze Changes run replaced that analysis.

**Pull request scope** (sonar-flow.md 11): the scanner treats as changed only files that differ
between the merge base and HEAD; uncommitted edits count only inside those. Foreshock lists
uncommitted or untracked files outside that set and asks before continuing (commit, no push
needed). It also warns when the local base branch is behind `origin/<base>` (the scanner prefers
the local one) and on shallow clones.

## 4. Coverage

`foreshock.coverageTool` = `auto` (default): coverlet when a test project (or a
`Directory.Build.props/targets` above it) references `coverlet.collector`; else `dotnet-coverage`
when it is a dotnet tool or on PATH; else none (warning: the coverage condition gets no value).

| Tool | Test command | Scanner property |
|---|---|---|
| coverlet | `--collect "XPlat Code Coverage;Format=opencover"` | `sonar.cs.opencover.reportsPaths=<dir>/**/coverage.opencover.xml` |
| dotnet-coverage | `dotnet coverage collect -f xml -o <dir>/coverage.xml "dotnet test ..."` | `sonar.cs.vscoveragexml.reportsPaths=<dir>/coverage.xml` |

TRX files are always sent (`sonar.cs.vstest.reportsPaths`). The results folder is deleted before
every run (stale reports are merged silently). `testPlan` also accepts per-project targets with
filters and explicit report paths for the v0.2 incremental engine.

## 5. Server versions

| | 9.9 | 10.0-10.1 | 10.2-10.3 | 10.4-10.5 | 10.6-10.8 | 2025.1+ / CB 25.1+ (2026.1) |
|---|---|---|---|---|---|---|
| token property | `sonar.login` | `sonar.token` | = | = | = | = |
| HTTP auth | Basic `token:` | Bearer | = | = | = | = |
| issue project param | `componentKeys` | = | `components` | = | = | = |
| smell filter | `types=CODE_SMELL` | = | `impactSoftwareQualities=MAINTAINABILITY` | = | = | = |
| open issues | `resolved=false` | = | = | `issueStatuses=OPEN,CONFIRMED` | = | = |
| severity shown | severity | = | impact (unknown mode) | = | = | MQR: impact; Standard Experience: severity |
| JRE | local Java 17+ | = | = | = | provisioned (scanner 7+) | = |

The mode comes from `api/v2/clean-code-policy/mode` (fallback: setting
`sonar.multi-quality-mode.enabled`). Unknown versions are treated like 2026.1. Scanners older
than 5.13 get `sonar.login`. New-code measures are read from `value`, `period.value` or
`periods[0].value`. Issues: `ps=500`, `additionalFields=rules`, at most 1000 fetched (the total
is shown).

## 6. Errors

Every failure is a `ForeshockError` with a code; `src/vscode/messages.ts` turns it into a
localized message with actions (Connect, Install Scanner, Set Scanner Path, Run dotnet restore,
Fetch Base Branch, Select Project, Show Output, Copy Diagnostic Log). Scanner failures are
classified from the output (`errors.ts`), using the messages recorded in sonar-flow.md:
`Authentication with the server has failed` / `Not authorized. ... token` -> bad token;
`You're not authorized to analyze this project` -> Execute Analysis (or unknown key);
`Developer Edition or above is required` -> Community; `PKIX path building failed` -> Java trust
store; `Could not find 'java'` -> Java; `Unable to connect to server` -> unreachable;
`unable to collect the required information about your projects` -> nothing built.

## 7. Token security

- Stored only in VS Code **SecretStorage** (OS keychain), keyed by server URL; the URL goes to
  the user settings. `Disconnect` deletes the secret.
- Passed to the scanner in **`SONARQUBE_SCANNER_PARAMS`** (JSON, read by `begin` and `end`), never
  on a command line. An inherited `SONAR_TOKEN` is removed from the child environment (`begin`
  ignores it, `end` would fall back to it and hide mistakes). `foreshock.tokenTransport =
  argument` switches to the documented `/d:sonar.token=` on both steps.
- The test run gets neither variable.
- Every log line passes through `maskSecrets` (token, its Basic-auth and URL-encoded forms, and
  any `sonar.token/login/password=` value). The core masks too, independent of the caller.
- `Copy Diagnostic Log` re-masks; the "outside the company" option also replaces the server URL
  and host, project and pull request keys, branch names, local paths and the user name.

## 8. Diagnostics

The output channel logs every step with its duration, the exact command lines (token masked), the
working folder, exit codes, every HTTP call (`HTTP GET <path?query> -> <status> (<ms>)` and the
server's error message), server version / edition / mode, the API adaptation in use, git facts
(branch, HEAD, base ref, merge base, commits ahead, uncommitted files) and scanner output. The last
20 000 lines are kept in memory for `Copy Diagnostic Log`, which adds extension, VS Code, OS and
non-identifying settings.

## 9. Processes

Child processes run without a shell, with stdin redirected (git without stdin can hang on
Windows), in their own process group (POSIX) so cancellation kills the whole tree (`kill(-pid)`;
`taskkill /T /F /PID` on Windows). Output is drained for at most 2 s after exit, because MSBuild
nodes can inherit the pipes; `MSBUILDDISABLENODEREUSE=1` and `DOTNET_CLI_USE_MSBUILD_SERVER=0`
keep them from outliving the run.

## 10. Limits

- Developer Edition or higher; the user token needs Browse and **Execute Analysis** on the
  project (`api/ce/task` needs it too).
- Each branch has one pull request analysis on the server (`foreshock-<branch>`), visible to
  others and purged after the server's inactivity period. Deleting it needs project admin.
- Only committed branch changes are the pull request; see section 3.
- If the project is bound to a DevOps platform, the server may try to decorate the
  non-existent pull request and record a warning; Foreshock shows task warnings.
- Microsoft.Testing.Platform test projects need a coverage tool that works with them
  (coverlet.collector does not).
- First issues page limit: 1000 shown, the 10 000 API cap applies beyond that.
