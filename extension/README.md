# Foreshock for VS Code

> **Preview.** Source: [github.com/myclr08/foreshock](https://github.com/myclr08/foreshock).
> Install from the VS Code Marketplace (`myclr08.foreshock`) or download the VSIX from the
> [GitHub releases](https://github.com/myclr08/foreshock/releases) (Extensions view > ... > Install from VSIX...).

**See what SonarQube will say about your pull request before you open it.**

Foreshock is for .NET teams that use **SonarQube Server Developer Edition or higher**. From VS Code
it shows the **code smells** of your branch, checks its **coverage on new code** against your
quality gate, or runs the **full pull request analysis** with the quality gate. You enter the server
URL and a personal token **once**.

## Install

1. Download `foreshock-<version>.vsix` from the [releases](https://github.com/myclr08/foreshock/releases).
2. VS Code: **Extensions** view → `…` menu → **Install from VSIX…**, or
   `code --install-extension foreshock-<version>.vsix`.

## Connect once

Run **Foreshock: Connect to SonarQube** (or click *Connect* in the Foreshock view):

1. the server URL, the address you open SonarQube with;
2. a **user token**: in SonarQube, *My Account → Security → Generate Tokens*, type *User Token*.

Foreshock checks both (`api/server/version`, `api/system/status`, `api/authentication/validate`),
stores the URL in your user settings (`foreshock.serverUrl`) and the token in the operating
system keychain (VS Code SecretStorage), never in a settings file. Run the command again to change
them, **Foreshock: Disconnect (Forget Token)** to remove the token.

The project key is taken from `foreshock.projectKey`, else from `sonar-project.properties`, an
Azure Pipelines `SonarQubePrepare` task (`projectKey:`) or a `sonarscanner begin /k:` line in your
CI files; otherwise Foreshock asks once per solution and lets you search the server.
**Foreshock: Select SonarQube Project** changes it.

## The three buttons

Open the **Foreshock** view in the activity bar. Its title bar has three buttons (also in the
Command Palette under *Foreshock*):

| Button | Command | What runs | What you see |
|---|---|---|---|
| Magnifier | **Analyze Code Smells** | normal `dotnet build --no-restore` → scanner `begin` → **only the changed projects** built with the analyzers → `end` → wait for the server ([Build scope](#build-scope)) | the **code smells** of the pull request (no tests, no quality gate) |
| Beaker | **Run Tests & Check Coverage (local)** | `dotnet build --no-restore` (normal, incremental) → `dotnet test --no-build` with coverlet → computed **on your machine**; no scanner, **nothing is sent** | **new-code coverage** with SonarQube's formula against the threshold of your quality gate: *78.3% — required ≥ 85.0% — FAILED (12 more lines to cover)*, lines and conditions to cover, test counts, files with their uncovered new lines |
| Double arrow (run all) | **Full Analysis (Code Smells + Coverage + Quality Gate)** | like Analyze Code Smells, plus `dotnet test --no-build` with coverage before `end` | everything: code smells, the **quality gate** with every condition (actual vs required), coverage measures, test counts |

- **The coverage check is the fast one.** It skips the scanner, the upload and the server's
  processing. Analyze Code Smells and Full Analysis both need the scanner, so the full run takes
  about as long as the code smells run plus the tests.
- **The local figure is SonarQube's formula, not the server's own result.** It uses the same
  inputs: the lines your pull request changes (from git, like the scanner), coverlet's OpenCover
  reports (the format SonarQube reads), the gate's coverage conditions and the project's exclusions
  read from the server. On the reference sample it matched the server exactly (see
  [Local coverage](#local-coverage)). Run **Full Analysis** for the server's own verdict before you
  rely on it.
- **The two scanner buttons share one analysis on the server.** Both analyze the same pull request
  (`foreshock-<branch>`), so the later run replaces the earlier one. Analyze Code Smells sends no
  coverage, so it never shows a quality gate (it would fail on coverage only), and after it the
  server's coverage of that pull request is gone: the gate of your last Full Analysis stays in the
  view, marked **stale**. The local coverage check changes nothing on the server.

When there are code smells, a fourth button (**Copy Code Smells**) copies them for an AI
assistant ([Copy code smells](#copy-code-smells)).

Results:

- **The Foreshock view**: last run (branch, base, pull request key, server, duration, tests,
  *Analyzed 3 of 212 projects (changed)* or *Full build: <reason>*, the incremental PR analysis
  cache, warnings); **New-code coverage** (local check), or **Quality Gate** and **Code Smells** grouped
  by file (rule, severity, message; click to open the file at the line); **Open in SonarQube**.
- **Problems panel**: one entry per code smell, source `Foreshock`; the rule links to the issue on
  the server. With `foreshock.coverage.showUncoveredLines`, the local check also lists uncovered and
  partly covered new lines (information entries). Cleared when a new run starts.
- **Status bar**: the running step (click to cancel), then *N code smells*, *Gate passed / failed ·
  N code smells* or *Coverage failed · 78.3%*.
- **Output → Foreshock**: every step with its duration, the exact commands (token masked), every
  git command of the snapshot, every HTTP call, the scanner output, the coverage per file.

Only one run at a time; **Cancel** stops the whole process tree (on Windows with
`taskkill /T /F`). Unsaved files are saved first.

## Build scope

A pull request analysis reports issues on **changed code only**, so the Sonar analyzers only need
to run on the projects that contain changed files. With `foreshock.build.scope` = `changed` (the
default), Analyze Code Smells and Full Analysis:

1. run a **normal incremental build** of the solution (`dotnet build --no-restore`, no scanner, no
   analyzers): every project the changed ones reference gets current outputs; this is quick when
   little changed;
2. run scanner `begin`;
3. build **only the projects that own changed files** with the analyzers, with
   `BuildProjectReferences=false`, the ones a changed project depends on first, independent ones in
   parallel (one MSBuild call on a generated project in `.sonarqube/`);
4. run `end`.

The changed files are the ones that count as your pull request
([What counts as your change](#what-counts-as-your-change)): deleted and renamed files included.
Foreshock reads the project files to map them (SDK default globs, `Compile Include/Remove`, linked
files, imported `.props`, properties from `Directory.Build.props`). Files no project builds and that
cannot change a build (documentation, CI files, images, scripts) are ignored; files of projects
outside the solution too.

**Test projects** are analyzed only when **their own** files changed: their test rules (for example
"tests should have assertions") count in the gate's *new issues*, like on CI. A test project is never
analyzed just because code it tests changed. `foreshock.analyzeTestProjects` = `never` leaves changed
test projects out (faster; issues in changed test code are then not shown).

**Full Analysis** runs the tests with `--no-build` on these outputs (all test projects were built
by the normal build). Coverage still reaches the server for your changed files, because they belong
to analyzed projects; coverage of files outside them is not imported, and a pull request only
evaluates coverage on new code anyway.

Foreshock builds **the whole solution** with the analyzers (the 0.3 behaviour) and says why in the
view and the output when:

- a file that applies to every project changed: `Directory.Build.props/targets/rsp`,
  `Directory.Packages.props`, `global.json`, `NuGet.config`, an `.editorconfig` or `.globalconfig`,
  the solution;
- a changed file belongs to no project and might matter to a build (for example a `.cs` file no
  project includes, a shared `.props` nobody imports, a `stylecop.json`);
- a project uses a path Foreshock cannot resolve without MSBuild (a property function or an unknown
  property in a `Compile Include`, an `Import`, or a `ProjectReference` of a changed project);
- the normal build fails for another reason than a compiler error (compiler errors stop the run),
  the build of the changed projects fails, or the analyzers did not run for a changed project;
- nothing to analyze is left (for example only test files changed with `analyzeTestProjects` =
  `never`), or there is no merge base;
- `foreshock.build.scope` is `full`.

On a 40-project test solution (600 files, one file changed), Analyze Code Smells took **10.5 s
instead of 21.5 s** (normal build 2.1 s + changed project 0.9 s instead of a 5.1 s analyzer build;
`end` 1.9 s instead of 7.5 s), with the same issues on the changed project. Larger solutions gain
more. The one thing a partial build cannot see: **duplications** between a changed file and a file
of a project that was not analyzed (the scanner only compares the files it indexed), so
`new_duplicated_lines_density` can come out lower than on CI; `full` checks it exactly.

**Incremental PR analysis.** Independently, SonarScanner for .NET downloads the base branch's
analysis cache from the server in `begin` and the analyzers skip files that did not change since
then. This needs CI to analyze the base branch (any recent CI analysis of the main branch uploads the
cache). The cache keys are relative paths; Foreshock passes `sonar.pullrequest.cache.basePath` = the
repository root, which matches Azure Pipelines (its sources directory). If your CI runs the scanner
from another folder, set the same folder in `foreshock.scannerProperties`. The view shows what the
scanner reported (*Incremental PR analysis: 40 of 68 files unchanged*).

## Copy code smells

**Copy Code Smells** (view title, Command Palette), **Copy Code Smells** on a file in the view
(right click, or the inline button) and **Copy** on a single issue put Markdown on the clipboard,
ready to paste into an AI assistant:

````
Fix these SonarQube code smells (branch feature/x vs master, 3 issues in 2 files):

## src/Orders/PriceCalculator.cs

1. Lines 42-45 — csharpsquid:S3776 (High, Maintainability)
   Refactor this method to reduce its Cognitive Complexity from 22 to the 15 allowed.
   Rule: Cognitive Complexity of methods should not be too high
   ```csharp
   42 | public decimal Calculate(Order order, Customer customer)
   43 | {
   ...
   ```
````

Files are repository-relative and sorted, issues by line; the severity follows the server's mode
(MQR impacts or Standard Experience severities); the source lines are read from the file on disk now
(at most 15 per issue). When the file changed since the analysis, the text says so (lines may have
moved). `foreshock.copy.includeRuleDescription` appends each rule's description and how to fix it
(read from the server once per session). The text is English whatever the VS Code language.

## What counts as your change

The scanner takes the **changed files** of a pull request from the **commits** between the merge
base with the base branch and HEAD, then the changed lines inside those files from your working
tree. A file you changed but did not commit would not count. `foreshock.includeChanges` decides
what else counts:

| `foreshock.includeChanges` | Counts as the pull request | Listed before the run (not counted) |
|---|---|---|
| `staged` (default) | branch commits + **staged** changes (`git add`) | unstaged edits and untracked files outside the branch commits |
| `committed` | branch commits only | every uncommitted or untracked file outside the branch commits |
| `all` | branch commits + every uncommitted change and untracked, not ignored file | nothing |

**How it works (scanner runs):** right before `end`, Foreshock writes a temporary commit object of
your index (`staged`) or of everything (`all`, through a copy of the index) on top of HEAD and
points HEAD at it, detached. It does **not** touch your branch, your index, your files or your
stash, and creates no branch or tag. The build already compiled your working tree, so only the
"which files changed" part needs the commit. Right after `end`, HEAD goes back to your branch
(`git symbolic-ref`), even when `end` fails. The commit message is *Foreshock temporary snapshot
(not a real commit)*; HEAD's reflog shows the two moves (`foreshock: ...`), your branch's reflog
nothing. The analysis keeps your real HEAD as its revision (`sonar.scm.revision`).

If VS Code closes during `end`, a marker in the git folder (`foreshock-snapshot.json`) remembers
where HEAD was: the next start (or run) puts it back and tells you. If HEAD has moved since (you
committed on top of it, for example), Foreshock touches nothing and shows what it knows; the marker
goes only when you confirm. Nothing is snapshotted when there is nothing to include, during a
merge, rebase, cherry-pick, revert or bisect (with a warning), or with git older than 2.13.
Submodules and nested repositories are left as they are in the index.

**Local coverage** uses the same rule for its new lines: `committed` → files changed between the
merge base and HEAD, `staged` → files whose index differs from the merge base, `all` → all changed
and untracked files; inside those files, the lines that differ from the merge base in your working
tree (whitespace ignored, like the scanner).

The effect on the **pull request's changed files** can only be seen on a server with pull request
analysis (Developer Edition or higher); the development server of this project is a Community
Build, where Foreshock verified that `end` runs on the detached snapshot and the repository is
identical afterwards.

Foreshock also warns when your local `master` is behind `origin/master` (the scanner uses the local
one) and on shallow clones.

## Local coverage

**Run Tests & Check Coverage (local)** computes what SonarQube would compute for the coverage on
new code of your pull request:

```
Coverage = (covered conditions + covered lines) / (conditions to cover + lines to cover)
```

on the new lines only. **Lines to cover** are new lines with a coverlet sequence point, a
**condition** is a branch point (several test projects: a line or condition counts as covered when
any of them covers it, exactly like the server merges reports). The value is rounded to one decimal
the way the server stores it, and the gate's conditions on `new_coverage`, `new_line_coverage` and
`new_branch_coverage` are evaluated with that value. *N more lines to cover* is how many more
lines or conditions must be covered to pass.

- **Threshold**: the quality gate of the project on the server (`api/qualitygates/get_by_project`,
  `api/qualitygates/show`), read once per VS Code session. No coverage condition: the figure is
  shown with *no coverage rule in the quality gate*.
- **Small changes**: like the server (`sonar.qualitygate.ignoreSmallChanges`, on by default), the
  coverage conditions are ignored when the change has fewer than 20 new lines of code (counted
  locally: lines that are not blank, comments or directives).
- **Exclusions**: `sonar.exclusions` and `sonar.coverage.exclusions` of the project
  (`api/settings/values`), overridden by the same keys in `foreshock.scannerProperties`, matched
  with SonarQube's patterns against the solution- and project-relative path. Test projects are
  test code (no coverage), like for the scanner.
- **Verified** on the local SonarQube 26.2 with the sample solution: for a commit with a new
  method (9 new lines to cover, 4 uncovered, 8 conditions, 6 uncovered) the local figures were
  identical to the server's (41.2%), and so were the overall numbers when every line counts as new
  (76.7%, 29 lines, 14 conditions) and those of the sample branch (19.5%, 70 lines, 48 conditions).
- **Can differ** when a project with new code is loaded by no test project (the server counts its
  executable lines as uncovered; coverlet never sees it, the view warns), with test projects
  without `coverlet.collector`, or when the team's pipeline uses another coverage tool (counts
  differ between tools). It needs `coverlet.collector` in the test projects (the default of the
  `dotnet new` test templates).

## When something fails

Errors say what to do and offer a button: connect again (expired token), install the scanner,
run `dotnet restore` once (Foreshock never restores), fetch the base branch, select the project.
**Foreshock: Copy Diagnostic Log** copies the log with the token removed; the second option also
replaces the server address, project and pull request keys, branch names, local paths, project
names and your user name, so you can share it outside your company.

## Requirements

- **SonarQube Server Developer Edition or higher** (pull request analysis), 9.9 LTA or newer;
  primary target 2026.1. Community Build / Community Edition is refused for the scanner runs with
  an explanation (the local coverage check works with it).
- A **user token** with **Browse** and **Execute Analysis** on the project. A *Global Analysis
  Token* cannot read results.
- **.NET SDK** (`dotnet` on PATH or `foreshock.dotnetPath`), **git** (2.13 or newer for staged
  changes), packages restored once (`dotnet restore`).
- **SonarScanner for .NET** as a dotnet tool: `dotnet tool install --global dotnet-sonarscanner`
  (**Foreshock: Install SonarScanner for .NET** does it). Where NuGet is blocked, download the
  scanner zip (.NET version), unzip it and set `foreshock.scannerPath` to the folder.
- Java: provided by the server (10.6+ with SonarScanner for .NET 7+) unless an administrator
  turned that off; otherwise Java 17+ in `JAVA_HOME` or `sonar.scanner.javaExePath`.
- Coverage: `coverlet.collector` in the test projects (Full Analysis also works with the
  `dotnet-coverage` tool).
- A solution file (`.sln` or `.slnx`); with several, Foreshock asks once.

## Settings

| Setting | Default | |
|---|---|---|
| `foreshock.serverUrl` | | Set by *Connect to SonarQube*. |
| `foreshock.projectKey` | | Project key; empty: detected or asked once. |
| `foreshock.baseBranch` | `master` | `sonar.pullrequest.base`; must exist locally or as `origin/<name>`. |
| `foreshock.pullRequestKey` | | Empty: `foreshock-<branch>` (never collides with CI's numeric keys). |
| `foreshock.includeChanges` | `staged` | `staged`, `committed` or `all` ([What counts as your change](#what-counts-as-your-change)). |
| `foreshock.build.scope` | `changed` | `changed`: only projects with changed files get the analyzers; `full`: the whole solution ([Build scope](#build-scope)). |
| `foreshock.analyzeTestProjects` | `changed` | `changed`: a test project is analyzed when its own files changed; `never`. |
| `foreshock.copy.includeRuleDescription` | `false` | Copy Code Smells also appends the rule descriptions. |
| `foreshock.solution` | | `.sln`/`.slnx` to build; empty: the only one, or asked once. |
| `foreshock.dotnetPath` | `dotnet` | The dotnet executable. |
| `foreshock.scannerPath` | | Scanner folder, `SonarScanner.MSBuild.dll` or `.exe` when it is not a dotnet tool. |
| `foreshock.coverageTool` | `auto` | Full Analysis: `auto`, `coverlet`, `dotnet-coverage` or `none`. The local check always uses coverlet. |
| `foreshock.coverage.showUncoveredLines` | `false` | Uncovered new lines of the local check in the Problems panel. |
| `foreshock.testArguments` | `[]` | Extra `dotnet test` arguments (`--settings x.runsettings`, `--filter ...`). |
| `foreshock.buildArguments` | `[]` | Extra `dotnet build` arguments (`-c Release` is repeated for the tests). |
| `foreshock.scannerProperties` | `{}` | Extra `/d:` analysis properties (`sonar.exclusions`, ...); the local check honours the exclusions too. |
| `foreshock.tokenTransport` | `environment` | `environment` (`SONARQUBE_SCANNER_PARAMS`) or `argument` (`/d:sonar.token=`, masked). |
| `foreshock.analysisTimeoutSeconds` | `600` | How long to wait for the server to process the analysis. |
| `foreshock.keepScannerFiles` | `false` | Keep `.sonarqube/` after a run (it instruments later builds while it exists; the changed scope removes it before its normal build). |

## Limits

- Each branch has one pull request analysis on the server, visible to others in the project's
  pull request list and removed by the server after its inactivity period.
- With a snapshot, the server's line-by-line blame of the included lines names the temporary
  commit (your git identity, the time of the run); it is replaced by the real commit's at the next
  analysis after you commit. The temporary commit object stays in your repository as an unreachable
  object until git's garbage collection.
- While `end` runs (seconds), HEAD is detached: a commit made in that moment lands on the snapshot;
  Foreshock then leaves HEAD alone and tells you.
- If the SonarQube project is bound to a DevOps platform, the server may record a decoration
  warning for the Foreshock pull request (it does not exist there).
- Test projects on Microsoft.Testing.Platform need a coverage tool that supports it.
- At most 1000 code smells are listed (the total is shown).
- With the changed build scope, duplications against files of projects that were not analyzed are
  not detected ([Build scope](#build-scope)).

## Privacy

Foreshock talks only to your SonarQube server and runs `dotnet` and `git` locally. No telemetry.

---

Foreshock is not affiliated with or endorsed by SonarSource. SonarQube and SonarScanner are
trademarks of SonarSource SA. MIT license.
