# Foreshock design (v0.4)

Verified server facts live in [sonar-flow.md](sonar-flow.md); where this document and that one
disagree, sonar-flow.md wins and this document is out of date.

## 1. Goals

Before a .NET developer opens a pull request, show what SonarQube will say about it. Three
buttons (view title, Command Palette, welcome view):

| Command | ID | Kind | What runs | What is shown |
|---|---|---|---|---|
| **Analyze Code Smells** | `foreshock.analyzeChanges` | `smells` | normal build → begin → changed projects with the analyzers (section 13) → end → wait | open code smells of the pull request; no gate (it would fail on coverage only) |
| **Run Tests & Check Coverage (local)** | `foreshock.runTestsAndCheckGate` | `coverage` | build `--no-restore` (incremental, no scanner) → `dotnet test --no-build` with coverlet → local computation | new-code coverage with the server's formula vs the gate's coverage conditions, measures, test counts, files with uncovered new lines |
| **Full Analysis (Code Smells + Coverage + Quality Gate)** | `foreshock.fullAnalysis` | `full` | normal build → begin → changed projects → `dotnet test --no-build` with coverage → end → wait | code smells, the full gate (every condition, actual vs required), coverage measures, test counts |

**Copy Code Smells** (`foreshock.copySmells`, view title and Command Palette; `foreshock.copyFileSmells`
and `foreshock.copyIssue` in the context menus of file and issue nodes) puts the code smells on the
clipboard as Markdown for an AI assistant (section 14).

The first two IDs are those of 0.1/0.2 (users have keybindings); only their titles changed. The URL
and a personal token are entered once. Primary target: SonarQube Server **Enterprise 2026.1** on
Windows developer machines behind a corporate network; anything from 9.9 LTA up and Developer
Edition up is supported for the scanner runs (the local coverage check also works with Community).

Non-goals: Community edition pull request analysis, SonarCloud, branch analysis, security
hotspots, issue transitions.

## 2. Architecture

```
src/core/       pure Node modules, no vscode import (enforced by ESLint), unit-tested
  analysis.ts     the run: preflight -> [prebuild] -> [begin] -> build -> [test] -> [snapshot, end, restore, wait] -> results
  buildScope.ts   build scope plan (changed projects, layers, full-build reasons), traversal project,
                  scanner project info check, incremental PR cache messages
  projectGraph.ts static MSBuild reading: solution graph, properties, items, file ownership
  copySmells.ts   Copy Code Smells Markdown, rule description HTML -> text, content stamps
  snapshot.ts     temporary snapshot commit around `end`, recovery marker (section 11)
  newCode.ts      new lines of the pull request from git (merge base, diff -U0, untracked files); changed files of any type
  openCover.ts    coverlet OpenCover reports -> line hits and branch points, exact merge
  coverageMetrics.ts the formula, server rounding, "N more to cover"
  localCoverage.ts policy (gate conditions, exclusions), lines of code, the local computation, verdict
  sonarGlob.ts    SonarQube's file patterns (WildcardPattern semantics)
  sonarClient.ts  Web API client, version adaptation, logging of every call
  serverVersion.ts capabilities per server version
  scanner.ts      scanner lookup, begin/end/build/test command lines, token environment
  coverage.ts     test projects, coverlet / dotnet-coverage decision, test summary parsing
  solution.ts     solution discovery, `.sln`/`.slnx` parsing, project names
  git.ts          branch, base ref resolution, pull request scope (porcelain v2), PR key, git version
  projectKey.ts   key detection from sonar-project.properties and CI files
  reportTask.ts   .sonarqube/out/.sonar/report-task.txt
  errors.ts       error codes, scanner output classification
  presentation.ts metric names, condition and severity display
  diagnosticLog.ts log buffer and redaction for "Copy Diagnostic Log"
  processRunner.ts child processes (stdin redirected, process-tree kill, bounded drain)
  xml.ts          minimal non-validating XML reader (coverage reports)
  http.ts         Node http/https transport (VS Code proxy and certificate support)
src/vscode/     VS Code glue: connection (SecretStorage), tree view, diagnostics, status bar,
                localized messages, settings
src/extension.ts controller: one run at a time, progress, cancellation, persistence, snapshot
                recovery, coverage policy cache
```

## 3. Flow

| # | Step | Kinds | What happens | Fails fast with |
|---|---|---|---|---|
| 1 | server | all | `api/server/version`, `api/system/status`, `api/navigation/global` (edition), mode, `api/authentication/validate`. `coverage`: instead the policy (section 12) unless cached; the edition is not checked | unreachable, certificate, not UP, < 9.9, bad token, Community (scanner runs) |
| 2 | git | all | git version, repo root, branch (`symbolic-ref`), base ref, merge base, files that will not count (section 11), stale local base branch, shallow clone; snapshot blockers; full HEAD sha; `api/components/show` (scanner runs) | git missing, not a repo, detached HEAD, base missing |
| 3 | tools | all | `dotnet tool list` (local, global) or `foreshock.scannerPath`; Java (scanner runs); coverage decision (`coverage`: coverlet required) | dotnet / scanner / Java missing, no coverlet |
| 3a | prebuild | smells, full (changed scope) | `dotnet build <sln> --no-restore -nologo [buildArguments]` without the scanner environment; a leftover `.sonarqube` is removed first | NETSDK1004, compiler errors (`error CS/BC/FS`); other failures: full build |
| 4 | begin | smells, full | `dotnet sonarscanner begin /k: /d:sonar.host.url= /d:sonar.pullrequest.key/branch/base /d:sonar.scm.revision=<HEAD> [coverage paths] [extra properties]` | scanner output classification |
| 5 | build | all | changed scope: `dotnet build .sonarqube/foreshock/changed-projects.proj --no-restore -nologo [buildArguments]` (section 13); full scope: `dotnet build <sln> --no-restore --no-incremental -nologo [buildArguments]`; `coverage`: without `--no-incremental` and without the scanner environment | NETSDK1004 -> "run dotnet restore once"; compiler errors |
| 6 | test | coverage, full | `dotnet test <sln> --no-build --nologo --logger trx --results-directory <dir> [--configuration] --collect "XPlat Code Coverage;Format=opencover" [testArguments]` (dotnet-coverage: wrapped in `dotnet coverage collect`, full only). `<dir>` = `.sonarqube/foreshock-tests` (scanner) or a temporary folder (local, deleted after the run) | no tests ran |
| 7 | end | smells, full | snapshot (section 11), `dotnet sonarscanner end`, restore HEAD (always), `report-task.txt` -> `ceTaskId` | Execute Analysis, Community, Java, certificate |
| 8 | wait | smells, full | poll `api/ce/task?id=` (1 s, x1.5, max 5 s) until SUCCESS/FAILED/CANCELED or `foreshock.analysisTimeoutSeconds` | FAILED (server message), timeout |
| 9 | results | all | smells/full: issues of the pull request; full: gate by `analysisId` and coverage measures. coverage: section 12 | |

All steps run in the solution folder (`begin`, build and `end` must share it). Pull request key:
`foreshock.pullRequestKey` or `foreshock-<sanitized branch>`, never numeric, so it does not collide
with CI's real pull requests. `begin` also gets `sonar.pullrequest.cache.basePath=<repository root>`
(section 13; `foreshock.scannerProperties` can override it). The scanner folder `.sonarqube` is deleted after every scanner run
(`foreshock.keepScannerFiles` keeps it): while it exists, normal builds in that folder stay
instrumented; the local check warns when it finds one. Failing tests do not stop the run (coverage
is still sent or computed); a test command that ran no test does. Test projects run in parallel
inside the one `dotnet test` on the solution.

**Two scanner commands, one analysis.** Analyze Code Smells and Full Analysis analyze the same
pull request key, so the later run replaces the earlier one on the server. Analyze Code Smells
sends no coverage, so it never fetches or shows a gate. The view keeps the gate of the last Full
Analysis and marks it stale once an Analyze Code Smells run replaced that analysis. The local
coverage check sends nothing and leaves the gate as it is.

## 4. Coverage tools

`foreshock.coverageTool` = `auto` (default): coverlet when a test project (or a
`Directory.Build.props/targets` above it) references `coverlet.collector`; else (Full Analysis
only) `dotnet-coverage` when it is a dotnet tool or on PATH; else none (warning: the coverage
condition gets no value). The local check needs coverlet (`localCoverageUnavailable` otherwise).

| Tool | Test command | Scanner property |
|---|---|---|
| coverlet | `--collect "XPlat Code Coverage;Format=opencover"` | `sonar.cs.opencover.reportsPaths=<dir>/**/coverage.opencover.xml` |
| dotnet-coverage | `dotnet coverage collect -f xml -o <dir>/coverage.xml "dotnet test ..."` | `sonar.cs.vscoveragexml.reportsPaths=<dir>/coverage.xml` |

TRX files are always sent (`sonar.cs.vstest.reportsPaths`). The results folder is deleted before
every run (stale reports are merged silently).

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
`unable to collect the required information about your projects` -> nothing built. Without git
on PATH: `gitMissing`; the local check without coverlet: `localCoverageUnavailable`. A failing
policy read (gate or settings) is not an error: the figure is computed and the view says what
could not be read.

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
  and host, project and pull request keys, branch names, local paths (workspace, solution,
  repository, home and temp folders), the user name, and the names of the solution's projects and
  their dot-separated parts (collected during the session; dots count as word boundaries).

## 8. Diagnostics

The output channel logs every step with its duration, the exact command lines (token masked), the
working folder, exit codes, every HTTP call (`HTTP GET <path?query> -> <status> (<ms>)` and the
server's error message), server version / edition / mode, the API adaptation in use, git facts
(branch, HEAD, base ref, merge base, commits ahead, uncommitted files), every git command of a
snapshot with its exit code and the restore result, the coverage policy (gate, conditions,
exclusions and where they came from), the local coverage per file and scanner output. The last
20 000 lines are kept in memory for `Copy Diagnostic Log`, which adds extension, VS Code, OS and
non-identifying settings.

## 9. Processes

Child processes run without a shell, with stdin redirected (git without stdin can hang on
Windows), in their own process group (POSIX) so cancellation kills the whole tree (`kill(-pid)`;
`taskkill /T /F /PID` on Windows). Output is drained for at most 2 s after exit, because MSBuild
nodes can inherit the pipes; `MSBUILDDISABLENODEREUSE=1` and `DOTNET_CLI_USE_MSBUILD_SERVER=0`
keep them from outliving the run.

## 10. Limits

- Developer Edition or higher for the scanner runs; the user token needs Browse and **Execute
  Analysis** on the project (`api/ce/task` needs it too).
- Each branch has one pull request analysis on the server (`foreshock-<branch>`), visible to
  others and purged after the server's inactivity period. Deleting it needs project admin.
- What counts as the pull request: section 11.
- If the project is bound to a DevOps platform, the server may try to decorate the
  non-existent pull request and record a warning; Foreshock shows task warnings.
- Microsoft.Testing.Platform test projects need a coverage tool that works with them
  (coverlet.collector does not).
- First issues page limit: 1000 shown, the 10 000 API cap applies beyond that.
- Local coverage: section 12.

## 11. Staged changes (`foreshock.includeChanges`)

The scanner engine takes the pull request's **changed files** from the diff of the merge base and
the **HEAD commit**, then the **changed lines** inside them from the working tree (sonar-flow.md
11). The build already compiles the working tree, so the analyzed content is current; what is
missing is that files changed only in the index or the working tree are no pull request files.
That computation happens in `end` (the scanner engine), not during the build. So, right before
`end` and only for the scanner runs:

| Mode | Snapshot tree | Warned before the run (do not count) |
|---|---|---|
| `staged` (default) | the index: `write-tree` on a copy of the index | unstaged-only and untracked files outside the branch commits |
| `all` | copy of the index, `GIT_INDEX_FILE=<copy> git add --all -- . ':(exclude,literal)<.sonarqube>'` (respects .gitignore), gitlinks (submodules, nested repositories) put back as in the index, `write-tree` | nothing |
| `committed` | none (0.1 behaviour) | every uncommitted or untracked file outside the branch commits |

1. Blockers (the run continues in `committed` mode with a warning): git older than 2.13, a merge,
   rebase, `git am`, cherry-pick, revert or bisect in progress (`<gitdir>/MERGE_HEAD`,
   `rebase-merge`, `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`), an existing
   marker, an unborn branch. Tree equal to `HEAD^{tree}`: nothing to include, no snapshot.
2. `git -c commit.gpgSign=false commit-tree <tree> -p <HEAD> -m "Foreshock temporary snapshot (not a
   real commit)" --no-gpg-sign`; when `git var GIT_AUTHOR_IDENT`/`GIT_COMMITTER_IDENT` fail, with
   `GIT_AUTHOR_*`/`GIT_COMMITTER_*` = Foreshock / foreshock@localhost (no config is written).
3. Marker `<gitdir>/foreshock-snapshot.json` (`--absolute-git-dir`: per worktree), created
   exclusively: original symbolic ref or none (detached), original sha, snapshot sha, pid, host,
   time.
4. `git update-ref --no-deref -m "foreshock: temporary snapshot for the analysis" HEAD <snapshot>
   <original>` (compare-and-swap). Index, working tree, branches, tags and stash are untouched;
   the branch reflog gets nothing, HEAD's reflog two entries.
5. `end`. In `finally`: when HEAD is still the detached snapshot, `git symbolic-ref -m "foreshock:
   restore HEAD after the analysis" HEAD refs/heads/<branch>` (or `update-ref --no-deref HEAD
   <original> <snapshot>` for an originally detached HEAD, or when the branch was deleted), then
   the marker is deleted. HEAD moved meanwhile: nothing is touched, the marker stays, a warning.
6. Ref updates run with `core.hooksPath` pointing at an empty location (no `reference-transaction`
   hook); every git command and its exit code is logged.

`begin` gets `sonar.scm.revision=<original HEAD>` (reserved, `foreshock.scannerProperties` cannot
override it), so the analysis records the branch's commit, not the snapshot (verified on CB 26.2:
`api/project_analyses/search` returns the original sha). The per-line blame of the included lines
names the snapshot commit (verified: `api/sources/scm`), with the user's identity and the run's
time; the next analysis after the real commit replaces it.

**Recovery.** On activation (every workspace folder's repository), before every run and after it:
a marker whose pid is alive on this host (and younger than an hour) belongs to another window and
is left alone; HEAD still at the detached snapshot -> restored, the user is told; HEAD elsewhere ->
nothing is touched, a warning shows the marker's facts, the marker is deleted only when the user
confirms; an unreadable marker -> the same confirmation. Only one run at a time, so one snapshot at
a time.

Tests: `test/unit/snapshot.test.ts` against real temporary repositories (index = snapshot tree,
`all` keeps `.git/index` byte-identical, HEAD/branch/status/cached diff/stash identical after a run,
crash recovery, HEAD moved, detached original, new staged file, merge base through the snapshot, no
branch/tag/branch reflog entry, worktree, identity fallback, nested repository).

## 12. Local coverage

**Policy** (cached per session by server, project and `foreshock.scannerProperties`):
`api/qualitygates/get_by_project?project=` -> gate name -> `api/qualitygates/show?name=` ->
conditions on `new_coverage`, `new_line_coverage`, `new_branch_coverage` (`LT` + threshold); other
coverage conditions (overall `coverage`, ...) are listed as not evaluated for pull requests.
`api/settings/values?component=&keys=sonar.coverage.exclusions,sonar.exclusions,sonar.test.exclusions,sonar.qualitygate.ignoreSmallChanges`;
the same keys in `foreshock.scannerProperties` win. All read-only, Browse is enough.

**New lines** (`newCode.ts`, ported from Aftershock): files per mode (`committed`: `git diff
--name-only <merge-base> HEAD`; `staged`: `--cached <merge-base>`; `all`: working tree + `git
ls-files --others --exclude-standard`), lines from `git diff -U0 -w --find-renames <merge-base>`
against the working tree (what was built and tested; whitespace ignored like the scanner's
`WS_IGNORE_ALL`), C# files only, user diff configuration neutralized.

**Coverage** (`openCover.ts`): coverlet's OpenCover reports, read like SonarQube's C# importer: a
sequence point is a line to cover (its start line), a branch point is a condition of its start
line, identified by method, IL offsets and path, so reports of several test projects merge exactly
(a condition is covered when any report visits it; Cobertura's per-line counts could not tell two
half-covered reports apart). Deterministic `/_/` paths are mapped below the repository or solution
folder.

**Formula** (`coverageMetrics.ts`): `(CT + CF + LC) / (2B + EL)` over new lines; line and branch
coverage likewise. Integer arithmetic; the value is rounded half up to one decimal like the
server stores it, and the verdict uses that value (84.96% passes an 85% gate, as on the server).
*N more to cover* = `ceil((2 d T - d) / 2000) - n` with `T` the threshold in tenths rounded up.

**Scope** (`localCoverage.ts`): only files inside a main project of the solution (innermost
project folder); test projects' files, `bin/`, `obj/` are skipped; `sonar.exclusions` (no
coverage, no lines of code) and `sonar.coverage.exclusions` (no coverage) matched with
`sonarGlob.ts` against the solution- and project-relative path (`file:` patterns against the
absolute path). Small changes: with `ignoreSmallChanges` (default) and fewer than 20 new lines of
code (non-blank, non-comment, non-directive lines of main files, multi-line strings included), a
failing verdict becomes `ignored` like the server's `SmallChangesetQualityGateSpecialCase`.

**Verdict**: `passed` / `failed` (with the condition and *N more*), `noRule` (no new-code coverage
condition: the figure and "no coverage rule"), `noValue` (nothing to cover), `ignored` (small
change).

**Verified** against CB 26.2 (`FORESHOCK_LIVE_COVERAGE_COMPARE`): a commit adding a method with
two `if`s, baseline = the analysis before it; local and server equal for `new_coverage` 41.2,
`new_lines_to_cover` 9, `new_uncovered_lines` 4, `new_conditions_to_cover` 8,
`new_uncovered_conditions` 6, and, every line counted as new, for `coverage` 76.7,
`lines_to_cover` 29, `uncovered_lines` 4, `conditions_to_cover` 14, `uncovered_conditions` 6; the
server's `ignoredConditions` matched the local `ignored`. The sample branch (version 1.0 -> 1.1)
also matched: 19.5%, 70 lines (54 uncovered), 48 conditions (41 uncovered).

**Known differences**: a main project with new code that no test project loads (the server counts
its executable lines from the C# analyzer as uncovered; coverlet never sees it: warned), test
projects without coverlet (warned), another coverage tool in the team's pipeline, project-level
inclusions (`sonar.inclusions`) and module-specific exclusions (not read), and the lines-of-code
count of the small-change rule (an approximation of the server's `ncloc`).

## 13. Build scope (`foreshock.build.scope`, `foreshock.analyzeTestProjects`)

A pull request analysis reports only issues on changed lines, and an analyzer issue belongs to a
file of the compiled project. So only projects that own changed files need the analyzers; the others
only need current outputs for the changed ones to compile against.

**Plan** (`buildScope.ts`, after the tools step). Changed files: `changedFiles()` with the effective
`includeChanges` (`committed`: merge base vs HEAD, `staged`: vs the index, `all`: vs the working
tree plus untracked files), every file type, `--no-renames` so a rename is a deletion plus an
addition. For each file, in order:

1. a global input (`Directory.Build.props/targets/rsp`, `Directory.Packages.props`,
   `Directory.Solution.*`, `global.json`, `NuGet.config`, `.editorconfig`, `*.globalconfig`,
   `*.sln/.slnx/.slnf`, at any depth) -> full build;
2. its owners (`projectGraph.ts` `owns`): the project file itself, an explicitly imported file,
   a `Compile Include` match (linked files), a file below the project folder (not `bin/`, `obj/`;
   C#/VB/F# files only when default compile items are on and no `Compile Remove` matches, or an
   explicit include matches), another item's `Include`/`Update` or a `HintPath`;
3. no owner: ignorable (documentation, CI folders, images, scripts, `bin/`, `obj/`, `.sonarqube/`)
   or inside the folder of a project that is not in the graph (another solution's project: a full
   build would not analyze it either) -> left out and logged; anything else -> full build.

The graph is every solution project plus what they reference. Project reading is static, like
MSBuild's two passes: properties first, in import order (the `Directory.Build.props` files above
the project, outermost first, the project, the `Directory.Build.targets` files, recursively every
resolvable explicit `Import`), then items with the final values. Only simple definitions are
evaluated: a conditional definition is unknown unless it only fills an empty property
(`'$(X)' == ''`); property functions, item and metadata references are unknown. The chain import
`$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', ...))` is already covered by reading every
`Directory.Build.*` above. A `Compile Include` or `Import` that cannot be resolved anywhere, or a
`ProjectReference` of a changed project or of a project it depends on -> full build. Test projects:
the test SDK or a test framework package in the project, `IsTestProject`, `MSTest.Sdk`, or a test
framework package added without condition by an imported file.

Changed test projects are kept (`analyzeTestProjects: changed`) or dropped (`never`); a test project
never joins because code it tests changed. No project left -> full build. Layers: a project's layer
is one more than the highest layer of the changed projects it reaches through references (also
through unchanged projects, since SDK projects reference their transitive references).

**Build.**
1. `prebuild`: normal incremental `dotnet build <sln> --no-restore` without the scanner (no
   analyzers, outputs current; cheap when up to date). A leftover `.sonarqube` (with
   `keepScannerFiles`) is deleted first, or its targets would instrument this build. Missing restore
   or compiler errors stop the run (the full build would fail the same way); any other failure ->
   full build.
2. `begin`.
3. `build`: one `dotnet build` of a generated traversal project
   (`.sonarqube/foreshock/changed-projects.proj`, deleted with `.sonarqube`):

   ```xml
   <Project DefaultTargets="Build">
     <ItemGroup><ForeshockLayer0 Include="/abs/A.csproj" /> ...</ItemGroup>
     <Target Name="Build">
       <MSBuild Projects="@(ForeshockLayer0)" Targets="Build" BuildInParallel="true"
                Properties="BuildProjectReferences=false;SolutionDir=...;SolutionPath=...;SolutionName=...;SolutionFileName=...;SolutionExt=..." />
       <MSBuild Projects="@(ForeshockLayer1)" ... />
     </Target>
   </Project>
   ```

   Why this form: one MSBuild process (no per-project start-up), the same `MSBuild` task with
   `BuildInParallel` the solution metaproject uses (with the CLI's default `-m`), plain absolute
   paths that work alike on Windows and Linux. Layers run one after the other, so a project never
   compiles against an output that is being rewritten. Not chosen: a solution filter (`.slnf`)
   needs the paths exactly as in the solution, cannot contain projects outside it and does not
   order with `BuildProjectReferences=false`; `-graph` builds every transitive reference; one
   `dotnet build` per project pays start-up per project. The solution properties are set because a
   solution build sets them and project files may use `$(SolutionDir)`. The scanner's ImportBefore
   targets find `.sonarqube` through `$(MSBuildStartupDirectory)` (the solution folder, where every
   step runs), so the projects are instrumented as in a solution build. `Build`, not `Rebuild`:
   `begin` rewrites `SonarLint.xml` (an AdditionalFile) so `CoreCompile` runs anyway, and without
   `Clean` the reference assemblies of the changed projects stay byte-identical (no downstream
   recompilation in the user's next build).
4. Check: every changed project has a `.sonarqube/out/<n>/ProjectInfo.xml` whose
   `sonar.cs|vbnet.roslyn.reportFilePaths` file exists. Otherwise (or when the build failed) ->
   full build in the same session (duplicate project info folders are handled by `end`).
5. `end` processes only the analyzed projects' files.

**Full build** = the 0.3 flow (`--no-incremental` on the solution, no prebuild). Reasons
(`FullBuildReason`): `setting`, `globalInput`, `unmappedFile`, `unresolved`, `noMergeBase`,
`noProjects`, `graph` (unreadable solution), `prebuildFailed`, `changedBuildFailed`, `notAnalyzed`.
The view shows *Analyzed N of M projects (changed)* with each project's changed files, or *Full
build: <reason>*; the output logs the plan, ignored files and every step's duration.

**Full Analysis.** `dotnet test --no-build` runs on the outputs of prebuild + build (all test projects
were built by the prebuild). Coverage is imported by the scanner for indexed files, which include
every changed file (they belong to analyzed projects); a pull request only evaluates coverage on new
code.

**Limits.** Duplications between a changed file and files of projects that were not analyzed are
not detected (the scanner's CPD only sees indexed files), so `new_duplicated_lines_density` can be
lower than on CI. On a main branch analysis (dev server only) a partial build makes the server
close the issues of every file that was not analyzed; a full run restores them.

**Incremental PR analysis cache.** SonarScanner for .NET (5.12+) downloads the target branch's
analysis cache in `begin` when `sonar.pullrequest.base` is set (`api/analysis_cache/get`), writes
the unchanged files to `.sonarqube/conf/UnchangedFiles.txt`, and the analyzers skip them for the
rules that support it. Automatic; it needs the base branch analyzed by a scanner that uploads the
cache (any recent CI analysis). The keys are paths relative to the cache base path: on Azure
Pipelines the scanner uses the build's sources directory (the repository root), elsewhere the
working directory. Foreshock passes `sonar.pullrequest.cache.basePath=<repository root>` and parses
`begin`'s output (`Using cache base path:` (verbose only), `Downloading cache.`, `Incremental PR
analysis: N files out of M are unchanged.`, `Cache data is empty`, `... is disabled`, `an error
occurred while retrieving the cache entries`) into `used` / `empty` / `disabled` / `error` /
`unknown`. Verified on CB 26.2 that `begin` with pull request parameters and the base path reports
the reuse (sonar-flow.md 13); the pull request analysis itself needs Developer Edition.

## 14. Copy code smells

`copySmells.ts` (pure, unit-tested), `Controller.copySmells` (clipboard, rule descriptions).

- Header: `Fix these SonarQube code smells (branch <branch> vs <base>, N issues in M files):`, plus
  the server's total when only the first 1000 were fetched.
- Files: repository-relative path from the local file (else the server's path), `/` separators,
  sorted; issues by start line, then column, then rule; numbered across files.
- Per issue: `Line 42` / `Lines 42-45` (`textRange`) / `File level`, rule key, severity
  (`severityOf`: MQR impact severity and software quality, or Standard Experience severity and
  type), the message, `Rule: <name>` (from `additionalFields=rules`; external Roslyn rules often have
  none), the source lines of the range from the file on disk (CR, LF and CRLF, BOM removed), with
  line numbers, at most 15 (*N more lines of this range not shown*), in a fence longer than any
  backtick run, language from the extension.
- *(file changed since the analysis; lines may have moved)* when the file's SHA-1 or line count
  differs from the stamp taken right before the analyzed build (changed files; other issue files
  are stamped at the results step); *(The file was not found locally; no source lines.)*; a line past
  the end of the file is said so.
- `foreshock.copy.includeRuleDescription`: `api/rules/show` per rule (Browse), cached per session
  and server; sections `introduction`, `root_cause` (*Why is this an issue?*), `how_to_fix` (*How to
  fix it*, per context), `resources` left out; `htmlDesc` for older servers; HTML to plain text.
  Appended once per rule under `## Rule descriptions`.
- The text is English (for a model), whatever the UI language; the notification is localized.
