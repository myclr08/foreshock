# Sonar analysis flow: verified facts for Foreshock

Reference for the extension code. Every item is labelled:

- **verified (CB 26.2)**: run and observed on the local harness (`scripts/dev-sonar/`).
- **from docs (2026.1)**: SonarQube Server 2026.1 documentation, not verifiable on Community.
- **from source (26.2)**: read in the open-source scanner engine at tag `26.2.0.119303`
  (`sonar-scanner-engine/.../scm/git/GitScmProvider.java`), not run locally.

Target server: **SonarQube Server 2026.1 LTA** (Enterprise, 2026.1.x). The harness runs
**SonarQube Community Build 26.2.0.119303**: the nearest Community Build to 2026.1.0.119033,
built from almost the same code. Other tools in the test environment: SonarScanner for .NET
**12.1.0**, .NET SDK 10.0.108, `coverlet.collector` 6.0.4, `dotnet-coverage` 18.12.0, Linux x64.
Sample: `samples/SmellSample` (1 class library, 2 xUnit test projects, `.sln`).

Community Build has no branch or pull request analysis. Everything below that is the same for
PR and main-branch analysis was verified. Section 11 covers the PR-specific parts.

---

## 1. The flow that works (verified (CB 26.2))

Run from the solution directory. All steps must run **from the same working directory**.

```bash
# token stays off the command line, see section 2
export SONARQUBE_SCANNER_PARAMS='{"sonar.token":"<token>"}'

dotnet restore MySolution.sln                       # if needed, see section 3
dotnet sonarscanner begin /k:"<projectKey>" /d:sonar.host.url="<url>" \
  /d:sonar.cs.opencover.reportsPaths="**/TestResults/*/coverage.opencover.xml"
  # PR (Developer+ only): /d:sonar.pullrequest.key=<key> /d:sonar.pullrequest.branch=<branch> /d:sonar.pullrequest.base=master
dotnet build MySolution.sln --no-restore
dotnet test MySolution.sln --no-build --collect:"XPlat Code Coverage;Format=opencover"
dotnet sonarscanner end
# then read .sonarqube/out/.sonar/report-task.txt and poll api/ce/task (section 7)
```

- The harness runs the scanner as a local tool (`dotnet tool install dotnet-sonarscanner
  --tool-path <dir>`), so the command is `<dir>/dotnet-sonarscanner begin ...`. With the global
  tool, use `dotnet sonarscanner ...` or `dotnet-sonarscanner ...`. Scanner 12.1 targets
  netcoreapp3.1 but **runs on a machine with only the .NET 10 runtime** (it rolls forward).
- Function 1 (code smells only) = the same flow without `dotnet test` and without the
  coverage property.
- The scanner output never contains the token, including at `/d:sonar.token=` and
  `/d:sonar.login=`. Sensitive values are logged as `<sensitive data removed>`.
- During `build`, analyzer issues are also printed as MSBuild warnings, for example
  `PriceCalculator.cs(18,20): warning S2325: Make 'Subtotal' a static method. (https://rules.sonarsource.com/csharp/RSPEC-2325)`.
  These are not a substitute for server results: there is no server-side issue state and no
  new-code filter.
- `begin` creates `.sonarqube/` in the working directory, and every `dotnet build` that runs
  between `begin` and `end` is instrumented through MSBuild `ImportBefore` targets. The working
  directory must be the same for `begin` and `end`.

## 2. Passing the token (verified (CB 26.2))

The table below records which method worked for each step (*begin / end*). Each row is a fresh
`.sonarqube`, with `begin`, then `build`, then `end`.

| begin | end | result |
| --- | --- | --- |
| `/d:sonar.token=T` | `/d:sonar.token=T` | OK (documented way, token visible in the process list) |
| `SONARQUBE_SCANNER_PARAMS={"sonar.token":"T"}` | same env var | **OK, recommended** |
| `SONARQUBE_SCANNER_PARAMS` | `SONAR_TOKEN=T` env | OK |
| `SONARQUBE_SCANNER_PARAMS` | nothing | end fails: `ERROR: Not authorized. Analyzing this project requires authentication. Please check the user token in the property '<sensitive data removed>` |
| `/d:sonar.token=T` | `SONAR_TOKEN=T` env or nothing | end fails: `Credentials must be passed in both begin and end steps or not at all` |
| `SONAR_TOKEN=T` env | any | **begin fails**: begin ignores `SONAR_TOKEN` (docs agree: "not supported by SonarScanner for .NET") |
| `/s:<abs path to SonarQube.Analysis.xml containing sonar.token>` | nothing | OK, but `end` reads the **same file again**. If it was deleted, `end` crashes with `Unhandled exception. System.IO.FileNotFoundException: <path>`, exit code **134** |
| `/d:sonar.login=T` | `/d:sonar.login=T` | OK on 26.2, with `WARNING: WARN: The property 'sonar.login' is deprecated...` |

**Recommendation:** set `SONARQUBE_SCANNER_PARAMS` (a JSON object) in the child-process
environment for both `begin` and `end`. Remove any inherited `SONAR_TOKEN` from the child
environment as well, because `end` falls back to it and that can hide bugs. The token is not
written anywhere under `.sonarqube/` (verified with grep).

`SONARQUBE_SCANNER_PARAMS` is read by Scanner for .NET 12.1 but is **not listed** on the 2026.1
analysis-parameters page (**from docs (2026.1)**). The documented alternative is
`/d:sonar.token=` on both steps. As a fallback, consider the `/s:` file in a private temp
directory that is deleted after `end`.

Web API calls accept the token as HTTP Basic user with an empty password
(`-u "<token>:"`) or as `Authorization: Bearer <token>`. Both are verified.

## 3. Restore and `--no-restore` (verified (CB 26.2))

- `begin` does not restore. When packages are already restored (`obj/project.assets.json`
  exists), `dotnet build --no-restore` after `begin` works.
- When they are not restored, the build fails with exit code 1 in about 0.5 s, once per
  project:
  ```
  /usr/share/dotnet/sdk/10.0.108/Sdks/Microsoft.NET.Sdk/targets/Microsoft.PackageDependencyResolution.targets(266,5): error NETSDK1004: Assets file '<repo>/src/SmellSample/obj/project.assets.json' not found. Run a NuGet package restore to generate this file. [<repo>/src/SmellSample/SmellSample.csproj]
  ```
  Detect `error NETSDK1004` and offer to run `dotnet restore`. The order
  `restore → begin → build --no-restore` and the order `begin → restore → build --no-restore`
  both work.
- If `end` runs after a failed or missing build, it exits with code 1:
  ```
  The SonarScanner for .NET integration failed: SonarQube was unable to collect the required information about your projects.
  Possible causes:
    1. The project has not been built - the project must be built in between the begin and end steps.
    2. An unsupported version of MSBuild has been used to build the project. Supported versions: MSBuild 16 and higher.
    3. The begin, build and end steps have not all been launched from the same folder.
    4. None of the analyzed projects have a valid ProjectGuid and you have not used a solution (.sln).
  Post-processing failed. Exit code: 1
  ```

## 4. Incremental build vs `--no-incremental` (verified (CB 26.2))

The docs use `dotnet build --no-incremental` (plus `--disable-build-servers` in the scanner page)
in every example (**from docs (2026.1)**). Observed with scanner 12.1:

- `begin` rewrites `.sonarqube/conf/cs/SonarLint.xml`, and each instrumented build writes a new
  `.sonarqube/conf/<n>/SonarProjectConfig.xml` per project. Both are compiler inputs
  (AdditionalFiles). As a result, **`CoreCompile` reruns for every project** on the first build
  after `begin`, and again on a second build inside the same session. MSBuild logged
  `Input file ".../.sonarqube/conf/cs/SonarLint.xml" is newer than output file ...`. No project
  was skipped as up to date.
- Test: full analysis, then a change to one test file, then `begin` → `dotnet build --no-restore`
  (incremental) → `test` → `end`. Issues, file list and per-file coverage were **identical** to
  the full run, for both a committed and an uncommitted test-file change.
- Building twice between one `begin`/`end` pair creates duplicate project-info folders
  (`.sonarqube/out/0..5`). `end` handles this, and the results did not change.
- Apart from Sonar, the .NET SDK puts the git commit SHA into `AssemblyInformationalVersion`.
  Every commit therefore regenerates `*.AssemblyInfo.cs` and recompiles every project anyway.

Conclusion: with scanner 12.x, an incremental build inside a `begin`/`end` session loses
nothing, because the scanner forces recompilation. Passing `--no-incremental` costs nothing
extra and protects against future scanner versions that might not force it. **It is the
recommended choice.**

## 5. Coverage (verified (CB 26.2))

### coverlet (OpenCover)

- `dotnet test <sln> --no-build --collect:"XPlat Code Coverage;Format=opencover"` needs the
  `coverlet.collector` package in each test project. It writes **one file per test project**:
  `<testProjectDir>/TestResults/<guid>/coverage.opencover.xml`, with a new GUID folder on every
  run. Old folders are not removed, so delete `TestResults/` before a run.
- With `--results-directory <dir>`, all files go to `<dir>/<guid>/coverage.opencover.xml`.
  The test project can no longer be identified from the path, and the report does not name it
  (`<ModulePath>` is the *instrumented* assembly, such as `SmellSample.dll`). For a per-project
  cache, run `dotnet test <project>.csproj --results-directory <cache>/<project>` per
  project, or keep the default layout.
- Property: `sonar.cs.opencover.reportsPaths`. The glob `**/TestResults/*/coverage.opencover.xml`
  works, and so does a **comma-separated list of absolute paths, including paths outside the
  repository**. The scanner excludes the report files from indexing (`Excluded sources:` lines
  in the log).
- **Multiple reports are merged per line.** A line counts as covered if any report hits it.
  Each coverlet report contains **every source file of the instrumented assembly**, with 0 hits
  for code the project does not exercise. In the sample, `TextUtils.cs` is covered only by
  `SmellSample.Text.Tests` and `PriceCalculator.cs` only by `SmellSample.Tests`. The merged
  result has each file at its correct value (TextUtils 100 %, PriceCalculator 53.1 %), the same
  as with fresh reports.
- **Stale reports are accepted silently and corrupt the numbers.** Test: insert 5 comment lines
  at the top of `PriceCalculator.cs`, rerun only `SmellSample.Tests`, and reuse the
  `SmellSample.Text.Tests` report produced before the change.
  - `PriceCalculator.cs` went from `lines_to_cover=24, uncovered=11, coverage=53.1` to
    `lines_to_cover=32, uncovered=21, coverage=32.6`. The project went from 34.0 % to 29.7 %.
  - The stale report's 0-hit points at the old line numbers became extra uncovered lines.
  - There was **no warning**.
  - Only when a stale report pointed **past the end of a file** did the scanner print
    `WARNING: WARN: Invalid data found in the coverage report, please check the debug logs for more details and raise an issue on the coverage tool being used.`
    The numbers were still wrong in that case.

  **For a per-test-project coverage cache:** a cached report is safe to reuse only if **none of
  the source files listed in it** (`<File fullPath="...">`, absolute paths) changed since it was
  produced. Every report lists every file of the instrumented assembly. In practice: hash the
  listed files when caching, rerun the project if any hash differs, or strip the changed files'
  `<File>` and `<SequencePoint>`/`<BranchPoint>` entries before passing the report. The absolute
  paths also tie a cached report to one checkout location.

### dotnet-coverage (VS coverage XML)

- `dotnet-coverage collect -f xml -o TestResults/dotnet-coverage.xml dotnet test <sln> --no-build`
  plus `/d:sonar.cs.vscoveragexml.reportsPaths=TestResults/dotnet-coverage.xml` **works**. It
  writes one merged file for all test projects and needs no package in the test projects.
- The file is **29 MB** for this tiny sample, because it instruments all loaded modules. Test
  time is 3.2 s compared with 1.4 s for coverlet.
- Its line counting differs from coverlet: new-code coverage was 23.5 % compared with 19.5 %,
  because coverlet also counts braces as lines to cover.
- Write the file to a gitignored folder. A `coverage.xml` at the repository root was picked up
  by `git add -A` in the harness. The scanner still excluded it from analysis.

## 6. `end`: output and exit codes (verified (CB 26.2))

`end` returns **after uploading**, not after server processing. Exit code 0 means the report
was uploaded. On success it prints:

```
INFO: ANALYSIS SUCCESSFUL, you can find the results at: <url>/dashboard?id=<key>
INFO: More about the report processing at <url>/api/ce/task?id=<ceTaskId>
Post-processing succeeded.
```

`report-task.txt` is at **`<workdir>/.sonarqube/out/.sonar/report-task.txt`**:

```
projectKey=foreshock-sample
serverUrl=http://127.0.0.1:9000
serverVersion=26.2.0.119303
dashboardUrl=http://127.0.0.1:9000/dashboard?id=foreshock-sample
ceTaskId=cc9de2fd-4332-4aa7-8e88-6c009012662a
ceTaskUrl=http://127.0.0.1:9000/api/ce/task?id=cc9de2fd-4332-4aa7-8e88-6c009012662a
```

For a PR analysis, `dashboardUrl` should carry `&pullRequest=<key>` (**from docs**, not checked).
Use `ceTaskId`, not log scraping.

Failures (exit code 1 unless noted; prefix `HH:MM:SS.mmm  `):

| Situation | Step | Message |
| --- | --- | --- |
| Invalid / revoked token | begin | `WARNING: Authentication with the server has failed.` followed by a misleading hint: `WARNING: In version 7 of the scanner, the default value for the sonar.host.url changed from "http://localhost:9000" to "https://sonarcloud.io". If the intention was to connect to the local SonarQube Server instance, please add the parameter: /d:sonar.host.url="http://localhost:9000"`, then `Pre-processing failed. Exit code: 1` |
| Server unreachable | begin | `Unable to connect to server. Please check if the server is running and if the address is correct. Url: '<url>/api/settings/values?component=unknown'.` then `Unhandled exception. System.Net.Http.HttpRequestException: Connection refused (...)`, **exit code 134** (crash, stack trace) |
| No token at begin and end | end | `ERROR: Not authorized. Analyzing this project requires authentication. Please check the user token in the property '<sensitive data removed>` / `The scanner engine did not complete successfully` |
| Token without Execute Analysis | **end** (begin succeeds) | `ERROR: You're not authorized to analyze this project or the project doesn't exist on SonarQube and you're not authorized to create it. Please contact an administrator.` |
| Unknown project key, no Create Projects permission | end (begin succeeds) | same message as above |
| PR / branch parameters on Community | **end** (begin succeeds) | see section 10 |
| Token passed to begin only | end | `Credentials must be passed in both begin and end steps or not at all` |
| `/d:sonar.qualitygate.wait=true` and gate fails | end | `ERROR: QUALITY GATE STATUS: FAILED - View details on <dashboardUrl>`, exit 1. The scanner polls every ~5 s (default timeout 300 s). Exit 1 cannot be told apart from a real error, so **do not use it**; poll yourself. |

## 7. Compute Engine task (verified (CB 26.2))

`GET api/ce/task?id=<ceTaskId>` returns:

```json
{"task":{"id":"...","type":"REPORT","componentId":"...","componentKey":"foreshock-sample",
 "componentName":"Foreshock Sample","componentQualifier":"TRK","analysisId":"7ca91e62-...",
 "status":"SUCCESS","submittedAt":"2026-12-04T00:09:24+0300","submitterLogin":"foreshock-dev",
 "startedAt":"...","executedAt":"...","executionTimeMs":2310,"hasScannerContext":true,
 "warningCount":0,"warnings":[],"infoMessages":[]}}
```

- Statuses: `PENDING` → `IN_PROGRESS` → `SUCCESS` | `FAILED` | `CANCELED`. On `FAILED` the task
  carries `errorMessage` (**from docs**; a failure could not be provoked). For a PR the task
  also carries `pullRequest` (and `branch`/`branchType` for branches; field added in 6.6).
- Timing on the sample: SUCCESS **2.0–3.1 s** after `end` returned (`executionTimeMs` 1.4–2.3 s).
  Polling every 0.5–1 s is fine. Use a timeout (for example 5 minutes, the scanner's own
  default), because a busy company server queues tasks as `PENDING`.
- **Permission:** requires Execute Analysis or Administer on the project. A Browse-only token
  gets **HTTP 403** `{"errors":[{"msg":"Insufficient privileges"}]}`. The user who ran the
  analysis already has the permission. `api/ce/component?component=<key>` (queue + current task)
  works with Browse only.
- Use `task.analysisId` for `api/qualitygates/project_status?analysisId=...` (verified). This
  returns the gate of exactly this analysis, with no race against other analyses.
- `warnings[]` holds analysis warnings such as `Could not find ref ...` in PR analysis
  (**from source**). Show them.

## 8. Reading results

### 8.1 Issues: `GET api/issues/search` (verified (CB 26.2))

Open maintainability issues (code smells) of the project, newest analysis:

```
api/issues/search?components=<key>&issueStatuses=OPEN,CONFIRMED
  &impactSoftwareQualities=MAINTAINABILITY&ps=500&p=1&additionalFields=rules
```

- For a PR, add `&pullRequest=<key>`. The parameter exists on 26.2; "Not available in the
  community edition". All issues in a PR are new code (**from docs (2026.1)**:
  "Only issues on new code are reported").
- For main-branch new code: `&inNewCodePeriod=true` (needs a single project in `components`).
  On the sample it returned 5 of 7.
- `types=CODE_SMELL` still works on 26.2, and so do `severities=...`, `resolved=false` and
  `componentKeys=`. On the sample, `types=CODE_SMELL` and
  `impactSoftwareQualities=MAINTAINABILITY` gave the same set (7).
- **`sinceLeakPeriod=true` is silently ignored** (removed in 10.0): it returned 7, not 5.
- Unknown `pullRequest=`/`branch=` on Community: **HTTP 200, `total: 0`**, no error. Compare
  `api/qualitygates/project_status` / `api/measures/component`, which return 404 for the same
  input.
- Paging: `ps` max **500** (`ps=501` → 400 `'ps' value (501) must be less than 500`). Only the
  first **10 000** results are reachable (`p=21&ps=500` → 400 `Can return only the first 10000 results. 10500th result asked.`).
  Use `paging.total` (`total`/`p`/`ps` at the top level are deprecated since 9.8). A page past
  the end returns `issues: []`.
- A Browse-only token can read issues (200).

Issue shape (trimmed, real output):

```json
{
  "key": "0f93202b-3ad3-4a1f-838e-8ddb73f1acc1",
  "rule": "csharpsquid:S1481",
  "severity": "MINOR",
  "component": "foreshock-sample:src/SmellSample/PriceCalculator.cs",
  "project": "foreshock-sample",
  "line": 31,
  "textRange": {"startLine": 31, "endLine": 31, "startOffset": 12, "endOffset": 28},
  "flows": [],
  "status": "OPEN",
  "issueStatus": "OPEN",
  "message": "Remove the unused local variable 'unusedLegacyRate'.",
  "effort": "5min",
  "author": "sample@example.invalid",
  "tags": ["unused"],
  "creationDate": "2026-12-04T00:13:39+0300",
  "type": "CODE_SMELL",
  "scope": "MAIN",
  "cleanCodeAttribute": "CLEAR",
  "cleanCodeAttributeCategory": "INTENTIONAL",
  "impacts": [{"softwareQuality": "MAINTAINABILITY", "severity": "LOW"}],
  "quickFixAvailable": false,
  "messageFormattings": [],
  "codeVariants": []
}
```

- **File path:** `component` minus the `"<projectKey>:"` prefix, which is relative to the scanner's
  project base dir (the solution directory). The `components[]` array of the response also has
  `{"key": ..., "qualifier": "FIL", "path": "src/SmellSample/PriceCalculator.cs"}`; use `path`.
- `line` and `textRange` are 1-based lines. `startOffset`/`endOffset` are 0-based columns.
  File-level issues have no `line`/`textRange`.
- The response carries both `severity`/`type` and `impacts`. The Standard-Experience fields
  are **not deprecated anymore** (changelog 10.8).
- Rule keys: `csharpsquid:Sxxxx` for Sonar C# rules, and **`external_roslyn:<id>`** for
  imported compiler and analyzer diagnostics (CS0219, CA1822 in the sample). Show or filter
  external issues deliberately: the sample's unused local raised both `csharpsquid:S1481` and
  `external_roslyn:CS0219`, and the quality gate counted both.
- Issues seen on the sample (MQR impact severity ↔ standard severity, observed per rule):
  S1135 INFO↔INFO, S1481 LOW↔MINOR, S2325 LOW↔MINOR, S1172 MEDIUM↔MAJOR, CS0219 MEDIUM↔MAJOR,
  S3776 HIGH↔CRITICAL, CA1822 INFO↔INFO.
- Possible values on 26.2: `issueStatuses` OPEN, CONFIRMED (deprecated), FALSE_POSITIVE,
  ACCEPTED, FIXED, IN_SANDBOX; `impactSeverities` INFO, LOW, MEDIUM, HIGH, BLOCKER;
  `impactSoftwareQualities` MAINTAINABILITY, RELIABILITY, SECURITY; `severities` INFO, MINOR,
  MAJOR, CRITICAL, BLOCKER; `types` CODE_SMELL, BUG, VULNERABILITY.

**Rule names:** add `additionalFields=rules` to the issue search. The response then has
`rules: [{"key":"csharpsquid:S1481","name":"Unused local variables should be removed","lang":"cs","status":"READY","langName":"C#"}]`.
No extra calls are needed. `api/rules/show?key=<rule>` gives name, `descriptionSections`
(`root_cause`, `how_to_fix`, `introduction`, `resources`), `impacts` and `params`, also for
`external_roslyn:*` (`isExternal: true`). `htmlDesc` is not returned since 2025.1.
`api/rules/search` has `rule_key` (single). There is **no** `rule_keys`: the unknown parameter is
ignored and all 4000+ rules come back.

### 8.2 Instance mode: MQR vs Standard Experience (verified (CB 26.2))

- `GET api/v2/clean-code-policy/mode` → `{"mode":"MQR","modified":false}` or
  `{"mode":"STANDARD_EXPERIENCE",...}`. Any authenticated user can read it (200). MQR is the
  default on a fresh 26.2. The legacy setting key is `sonar.multi-quality-mode.enabled`. It
  can be read with `api/settings/values` but only changed through
  `PATCH api/v2/clean-code-policy/mode`.
- **The `api/issues/search` response is identical in both modes.** Switching changed nothing
  in the issue JSON. Use the mode only to decide which classification to show: in MQR,
  software quality + impact severity (BLOCKER/HIGH/MEDIUM/LOW/INFO); in Standard,
  type + severity (BLOCKER/CRITICAL/MAJOR/MINOR/INFO). The quality gate metrics differ by mode
  (for example `new_violations` vs `new_code_smells`), and the gate's conditions name whatever
  metrics the gate uses.

### 8.3 Quality gate: `GET api/qualitygates/project_status` (verified (CB 26.2))

`?projectKey=<key>` (latest main-branch analysis), `?analysisId=<id>` (a specific analysis), or
`?projectKey=<key>&pullRequest=<prKey>` (**from docs**; 404 on Community
`Pull request '1' in project 'foreshock-sample' not found`). Real output after analysis 2:

```json
{"projectStatus": {
  "status": "ERROR",
  "conditions": [
    {"status": "ERROR", "metricKey": "new_coverage", "comparator": "LT", "errorThreshold": "80", "actualValue": "19.5"},
    {"status": "OK", "metricKey": "new_duplicated_lines_density", "comparator": "GT", "errorThreshold": "3", "actualValue": "0.0"},
    {"status": "ERROR", "metricKey": "new_violations", "comparator": "GT", "errorThreshold": "0", "actualValue": "5"}
  ],
  "ignoredConditions": false,
  "period": {"mode": "PREVIOUS_VERSION", "date": "2026-12-04T00:13:32+0300", "parameter": "1.0"},
  "caycStatus": "compliant"
}}
```

- `status`: `OK` | `ERROR` | `NONE` (no gate); `WARN` is legacy. Values are strings.
  `actualValue` can be missing when there is no data (for example no coverage report).
- `ignoredConditions: true` means coverage/duplication conditions were skipped because the new
  code is small. By default this applies to fewer than 20 new lines to cover, setting
  `sonar.qualitygate.ignoreSmallChanges` (**from docs**). Explain this in the UI instead of
  showing "passed".
- `period` (singular). `periods`/`periodIndex` were removed in 10.0.
- Requires Browse (a Browse-only token got 200) or Execute Analysis (since 9.5).
- Default gate "Sonar way" on 26.2 (`api/qualitygates/show?name=Sonar%20way`) has **4**
  conditions: `new_violations GT 0`, `new_coverage LT 80`, `new_duplicated_lines_density GT 3`,
  `new_security_hotspots_reviewed LT 100`. `project_status` returned only **3**: the hotspot
  condition was left out because the sample has no hotspots. **Conditions without a value can
  be missing from `conditions[]`**, so treat the list as "evaluated conditions". A company
  server may use another gate; never hardcode it.

### 8.4 Coverage measures: `GET api/measures/component` (verified (CB 26.2))

```
api/measures/component?component=<key>&metricKeys=new_coverage,new_lines_to_cover,new_uncovered_lines,coverage&additionalFields=period,metrics
```

```json
{"component": {"key": "foreshock-sample", "qualifier": "TRK", "measures": [
  {"metric": "coverage", "value": "34.0", "bestValue": false},
  {"metric": "new_coverage", "period": {"index": 1, "value": "19.5", "bestValue": false}},
  {"metric": "new_uncovered_lines", "period": {"index": 1, "value": "54", "bestValue": false}},
  {"metric": "new_lines_to_cover", "period": {"index": 1, "value": "70"}}
]},
 "period": {"index": 1, "mode": "PREVIOUS_VERSION", "date": "2026-12-04T00:13:32+0300", "parameter": "1.0"},
 "metrics": [{"key": "new_coverage", "name": "Coverage on New Code", "type": "PERCENT"}, "..."]}
```

- New-code metrics hold their value in **`measures[].period.value`**. Overall metrics use
  `measures[].value`. There is no `periods` array (removed in 10.0; it was `periods[]` before
  8.1). Metrics with no data are **omitted**: `new_coverage` is missing when there are no new
  lines to cover.
- `new_coverage` combines line and condition coverage, so it is not `1 - uncovered/lines_to_cover`.
- `new_maintainability_issues` is a JSON string: `{"INFO":1,"LOW":1,"MEDIUM":2,"HIGH":1,"BLOCKER":0,"total":5}`.
- Per file: `api/measures/component_tree?component=<key>&qualifiers=FIL&metricKeys=new_coverage,new_uncovered_lines&ps=500`
  returns `components[].path`. PR: `&pullRequest=<key>` is supported on both.
- Per line (internal API, may change): `api/sources/lines?key=<key>:<path>&from=&to=`
  returns `lineHits`, `conditions`, `coveredConditions`, `isNew`, `scmDate`, `scmRevision`
  per line. It is the only way to highlight uncovered **new** lines in the editor. Browse is
  enough. It also accepts `pullRequest`.

### 8.5 Server checks (verified (CB 26.2))

| Call | Auth | Result |
| --- | --- | --- |
| `api/server/version` | none (public even with force-auth) | `text/plain` `26.2.0.119303`. On 2026.1 expect `2026.1.x.<build>` |
| `api/system/status` | none | `{"id":"...","version":"26.2.0.119303","status":"UP"}`; status `STARTING`/`UP`/`DOWN`/`RESTARTING`/`DB_MIGRATION_NEEDED`/`DB_MIGRATION_RUNNING` |
| `api/authentication/validate` | token | valid → `{"valid":true}`; **invalid token → HTTP 200 `{"valid":false}`** (not 401); no token → `{"valid":false}` |
| any other endpoint | invalid token | **HTTP 401, empty body** |
| any other endpoint | no token (force-auth on, the default) | HTTP 401 |
| `api/users/current` | token | `login`, `permissions.global` (`[]` for the dev user; contains `"scan"` only for *global* Execute Analysis). Project-level rights are **not** listed |
| `api/navigation/global` (internal) | token | `"edition":"community"` on CB. Commercial servers are expected to report `developer` / `enterprise` / `datacenter` (**not verified**) |
| `api/features/list` (internal) | token | `[]` on Community. Commercial editions are expected to list `branch-support` (not verified) |

Execute Analysis cannot be pre-checked cheaply with a non-admin token (project permissions are
admin-only). Detect the failure in `end` (section 6) or with a 403 on `api/ce/task`.

## 9. Permissions (verified (CB 26.2), with a project-level setup like a company server)

`foreshock-dev` has Browse + See Source Code + Execute Analysis on the project.
`foreshock-noscan` has Browse + See Source Code only.

| Step / call | Browse only | + Execute Analysis |
| --- | --- | --- |
| `begin` | **succeeds** | succeeds |
| `end` | **fails** (message in section 6) | succeeds |
| `api/ce/task` | **403 Insufficient privileges** | 200 |
| `api/ce/component`, `api/issues/search`, `api/qualitygates/project_status`, `api/measures/component`, `api/sources/lines`, `api/rules/show` | 200 | 200 |

A **fresh Community install grants global Execute Analysis and Create Projects to every user**
through `sonar-users`. The harness removes both.

## 10. Community Build and PR parameters (verified (CB 26.2))

`begin` **accepts** `/d:sonar.pullrequest.key=... /d:sonar.pullrequest.branch=... /d:sonar.pullrequest.base=master`.
It even downloads the base branch cache: `Downloading cache. Project key: foreshock-sample, branch: master.`
and `Incremental PR analysis: 4 files out of 4 are unchanged.` The build runs. **`end` then
fails** after the full build, exit 1:

```
ERROR: Validation of project failed:
  o To use the property "sonar.pullrequest.key" and analyze pull requests, Developer Edition or above is required. See https://docs.sonarsource.com/sonarqube-community-build/analyzing-source-code/analysis-parameters/#multibranch for more information.
  o To use the property "sonar.pullrequest.branch" and analyze pull requests, Developer Edition or above is required. See ... for more information.
  o To use the property "sonar.pullrequest.base" and analyze pull requests, Developer Edition or above is required. See ... for more information.
The scanner engine did not complete successfully
Post-processing failed. Exit code: 1
```

`sonar.branch.name` gives the same with
`To use the property "sonar.branch.name" and analyze branches, Developer Edition or above is required.`
Detect `Developer Edition or above is required` in the `end` output. Better: check before the
build with `api/navigation/global` → `edition == "community"` (internal API) and offer the
non-PR (main-branch) analysis, or refuse.

## 11. PR analysis on SonarQube Server 2026.1 (not verified locally)

### Parameters (from docs (2026.1))

| Parameter | Meaning | Default |
| --- | --- | --- |
| `sonar.pullrequest.key` | "Unique identifier of your pull request. Must correspond to the key of the pull request in your DevOps Platform." | none |
| `sonar.pullrequest.branch` | "The name of the branch that contains the changes to be merged." | none |
| `sonar.pullrequest.base` | "The branch into which the pull request will be merged (target branch)." | **the main branch** |

- "Manually setting pull request parameters overrides automatic detection" (CI detection on
  Azure Pipelines, Bitbucket Pipelines, Codemagic, GitHub Actions, GitLab CI/CD, Jenkins). A
  local run has no CI, so pass all three explicitly as `/d:` arguments to `begin`.
- `sonar.pullrequest.key`: for a branch that has no PR yet, the extension needs its own key
  scheme (for example the branch name). The key appears as a PR in the project's PR list on
  the server, visible to others. Inactive PRs are purged by the housekeeping setting for
  inactive branches/PRs (default 30 days; **from docs, version not re-checked**). Tell users.
- `sonar.token` replaces `sonar.login`/`sonar.password` (deprecated, "will be removed in the
  future"). `sonar.login=<token>` still works on 26.2 with a warning (verified). For the .NET
  scanner, `sonar.token` needs scanner 5.13+.
- `sonar.qualitygate.wait` (default false) / `sonar.qualitygate.timeout` (default 300 s).

### What a PR analysis shows (from docs (2026.1))

- "new code is defined as the code that has changed in the pull request branch compared to the
  target branch".
- "Analysis results only include issues that have been introduced by the pull request itself";
  "Only issues on new code are reported"; PR analysis "does not report issues raised at the
  file level".
- "Only the Quality Gate's conditions applying to new code metrics are used." The project's
  new code definition (previous version, days, reference branch) does **not** apply to PRs.
- "The first analysis on the target branch after the merge may report new issues on old code
  that were not reported by the pull request analysis."
- Incremental analysis: the scanner downloads "the cache of the target branch", "or, as a
  fallback, the cache of the main branch". The PR's own cache is not uploaded.

### How changed lines are computed (from source (26.2) + docs)

The scanner engine (open source; it is served by the server, so a 2026.1 server serves the same
generation) does this in `GitScmProvider`:

1. **Target ref resolution** for `sonar.pullrequest.base=<base>`: the first existing ref of
   `refs/heads/<base>`, `refs/remotes/origin/<base>`, `refs/remotes/upstream/<base>`,
   `refs/remotes/<base>`. On CircleCI, origin is tried first.
   → **A base that exists only as `origin/master` works** (`base=master` resolves
   `refs/remotes/origin/master`).
   → A **local `master` wins over `origin/master`**, even when it is stale. A stale local
   master gives an older merge base, so more lines count as changed.
   → No ref found: log warning
   `Could not find ref 'master' in refs/heads, refs/remotes, refs/remotes/upstream or refs/remotes/origin`
   plus an analysis warning on the server (`... You may see unexpected issues and changes. Please make sure to fetch this ref before pull request analysis ...`).
   Changed-line information is then missing.
2. **Merge base** of `HEAD` and the target ref (JGit `RevFilter.MERGE_BASE`), logged as
   `Merge base sha1: <sha>`. If there is none: `No merge base found between HEAD and <ref>`.
   This happens with shallow clones or unrelated histories.
3. **Changed files** = diff of merge-base tree vs **`HEAD` commit tree**. **Committed changes
   only.** Renames are detected.
4. **Changed lines** inside those files = diff of merge-base tree vs the **working tree**
   (whitespace ignored, CRLF normalized). Uncommitted edits count, but **only in files that
   are already changed by a commit on the branch**.
   → An uncommitted change to a file not touched by any branch commit, or a new untracked file,
   is **not** a changed file. Its issues and coverage are **not** treated as PR new code.
   **The extension should warn or block when `git status` is dirty**, or ask the user to commit
   first.
5. Docs prerequisites: "The pull request source branch is checked out", "The branch being
   targeted by the pull request (target branch) is fetched in the ... local repository",
   valid `.git` metadata, local code matches the remote. A **full clone** is required for
   blame: "If a shallow clone is found, the blame information retrieval will be skipped".

The base branch should be **analyzed on the server** (it normally is: `master` is the main
branch). The scanner falls back to the main-branch cache when the target has no cache.

For comparison, on a **main-branch** analysis (verified (CB 26.2)), a file with uncommitted
edits loses blame for the whole file
(`WARNING: WARN: Missing blame information for the following files: * src/.../PriceCalculator.cs`),
`scmRevision` becomes empty, and uncommitted lines are dated at analysis time, so they count as
new code.

### JRE auto-provisioning (verified (CB 26.2) + from docs (2026.1))

- On 26.2, scanner 12.1 needed **no local Java**. The first `begin` printed
  `JRE provisioned: OpenJDK21U-jre_x64_linux_hotspot_21.0.9_10.tar.gz` (about 1 s from a local
  server). It is cached in `~/.sonar/cache/<sha256>/...`, and `end` logs
  `Using Java found in Analysis Config: ...`. The server distribution ships the JREs in `jres/`.
- Docs: enabled by default. Supported by "SonarScanner for .NET, from version 7.0"; the server
  side has existed since SonarQube 10.6, so 2026.1 has it. Disable per analysis with
  `/d:sonar.scanner.skipJreProvisioning=true` (then Java 17+ must be on PATH, or use
  `/d:sonar.scanner.javaExePath=<path>`), or instance-wide in Administration > General >
  "Disable Scanner JRE auto provisioning". The env vars `SONAR_SCANNER_SKIP_JRE_PROVISIONING` /
  `SONAR_SCANNER_JAVA_EXE_PATH` are **not supported by SonarScanner for .NET**.
- An admin can turn provisioning off on the company server. Handle `end` failing because Java
  is missing, and point users to `sonar.scanner.javaExePath`.

### Required permissions (from docs (2026.1) + verified on CB)

- Analysis (including PR): **Execute Analysis** on the project (or global), plus **Browse** to
  read results. Without it, `end` fails as in section 6.
- `api/ce/task`: Execute Analysis or Administer (project or global). Project Administrator
  was added in 10.1.
- The PR's quality gate, issues and measures: Browse.

### Reading PR results (from docs; parameters present on 26.2)

```
api/qualitygates/project_status?projectKey=<key>&pullRequest=<prKey>
api/issues/search?components=<key>&pullRequest=<prKey>&issueStatuses=OPEN,CONFIRMED&impactSoftwareQualities=MAINTAINABILITY&additionalFields=rules&ps=500
api/measures/component?component=<key>&pullRequest=<prKey>&metricKeys=new_coverage,new_lines_to_cover,new_uncovered_lines
api/sources/lines?key=<key>:<path>&pullRequest=<prKey>     (internal)
```

Alternatively, `api/qualitygates/project_status?analysisId=<task.analysisId>`. That avoids
needing the PR key at all.

## 11a. Snapshot commits, `sonar.scm.revision`, coverage formula (verified (CB 26.2))

Checked with Foreshock 0.3's live tests (`test/live/live.test.ts`) on a scratch copy of the sample,
main branch analyses (Community has no pull request analysis):

- **`end` on a detached HEAD works.** With a staged change, HEAD pointed at a temporary commit
  (`git commit-tree` of the index, parent = the branch HEAD, `git update-ref --no-deref HEAD`) during
  `end`: `end` exited 0, the task succeeded, and afterwards HEAD, the branch, the index (byte for
  byte), `git status --porcelain=v2`, `git diff --cached` and the stash were identical.
- **`/d:sonar.scm.revision=<sha>`** is accepted by `begin` (scanner 12.1) and recorded as the
  analysis revision: `api/project_analyses/search` returned the branch HEAD, not the snapshot.
- **Per-line SCM data comes from the checked-out commit**: `api/sources/scm` named the snapshot
  sha (with the committer's identity and time) for the staged lines.
- **`/d:sonar.projectVersion=` is rejected by `begin`**: `Please use the parameter prefix '/v:' to
  define the version of the project instead of injecting this version with the help of the
  'sonar.projectVersion' property.` (exit 1).
- **The new-code coverage formula** `(CT + CF + LC) / (2B + EL)` on new lines, computed from
  coverlet's OpenCover reports (sequence point = line to cover at its start line, branch point =
  condition at its start line) and git's changed lines, equals the server's measures exactly
  (`new_coverage` 41.2 = 7/17: 9 lines to cover, 4 uncovered, 8 conditions, 6 uncovered; and
  `coverage` 76.7 with 29 lines / 14 conditions when every line counts as new). New code was set
  with `api/new_code_periods/set type=SPECIFIC_ANALYSIS` (project admin) to the analysis just
  before the commit. The server's `ignoredConditions: true` (fewer than 20 new lines) matched the
  local small-change rule.
- **Not verifiable here**: that a staged-only file becomes a pull request *changed file* on a
  server with pull request analysis (Developer Edition and up). From the engine source (section
  11) it follows from the HEAD commit's tree; it needs a check on the target server.

## 12. Timings (verified (CB 26.2), sample, warm machine)

| Step | Analysis 1 | Analysis 2 |
| --- | --- | --- |
| `dotnet restore` | 0.7 s | 0.6 s |
| `begin` | 0.4–0.7 s (1.9 s first time, including JRE provisioning) | 0.4–0.5 s |
| `dotnet build --no-restore` | 1.0–1.1 s | 1.0–1.1 s |
| `dotnet test` + coverlet | 1.3–1.4 s | 1.4 s |
| `dotnet test` under dotnet-coverage | 3.2 s | 3.2 s |
| `end` (Java engine + upload) | 1.9–2.1 s | 1.9–2.0 s |
| CE task until SUCCESS | 2.1–3.1 s | 2.0–2.6 s |

The server is local and the sample is tiny. On a company server, CE queueing and network time
dominate. Treat these numbers as overhead floors.

## 12a. Changed-projects build and the PR cache (verified (CB 26.2), Foreshock 0.4)

- **A traversal project builds instrumented projects.** After `begin`, `dotnet build
  .sonarqube/foreshock/changed-projects.proj --no-restore` (an `MSBuild` task per layer,
  `BuildInParallel`, `BuildProjectReferences=false`) ran from the solution folder: the scanner's
  ImportBefore targets were loaded for each listed project (they locate `.sonarqube` through
  `$(MSBuildStartupDirectory)`), `CoreCompile` ran for each of them with the `Build` target (not
  `Rebuild`: `begin` rewrote `SonarLint.xml`), and each got `.sonarqube/out/<n>/ProjectInfo.xml`
  with `sonar.cs.roslyn.reportFilePaths` -> an existing `Issues.json`. Referenced projects were not
  rebuilt and got no project info; `end` accepted the partial set.
- **Same issues as a full build.** Scratch copy of the sample (with `SmellSample.Abstractions`
  referenced by `SmellSample`), one commit adding a method with smells to one project, then to two
  dependent ones; Analyze Code Smells (main branch analyses) with `foreshock.build.scope` `full`,
  then `changed`: the issues on the changed projects' files were identical, keys included (5 issues
  on `SmellSample.Abstractions`; 17 on `SmellSample.Abstractions` + `SmellSample`).
  On a main-branch analysis the files of projects that were not built disappear from the analysis
  (their issues are closed); the next full run restores them. A pull request analysis only reports
  changed files, so this does not apply there.
- **Timings.** Sample (5 projects): build with analyzers 1.5–1.6 s vs prebuild 0.8 s + changed
  build 0.6–0.9 s; `end` 1.9 s vs 1.6–1.7 s (too small to gain). Synthetic solution, 40 class
  libraries in 4 layers, 600 files, one file of a layer-1 project changed: whole run 21.5 s
  (build 5.1 s, `end` 7.5 s) vs 10.5 s (prebuild 2.1 s, changed build 0.9 s, `end` 1.9 s) after a
  commit, 21.4 s vs 9.9 s for a staged edit; the issues on the changed project were identical
  (208, keys included).
- **Incremental PR analysis cache in `begin`.** With pull request parameters, `begin` downloads the
  base branch's cache even on Community (`end` then fails, section 10): `Downloading cache.
  Project key: foreshock-sample, branch: master.` / `Incremental PR analysis: 7 files out of 7 are
  unchanged.` with `/d:sonar.pullrequest.cache.basePath=<repository root>`; the same result without
  the property when the solution folder is the repository root, where `/d:sonar.verbose=true` shows
  `Using cache base path: <solution folder>`. With a cache from different content: `0 files out of
  15 are unchanged.` The other messages (from the scanner 12.1 resources): `Cache data is empty. A
  full analysis will be performed.`, `Cannot determine project base path. Incremental PR analysis is
  disabled.`, `Incremental PR analysis: Base branch parameter was not provided.`, `Incremental PR
  analysis: an error occurred while retrieving the cache entries! ...`. Not verifiable here: the
  analyzers actually skipping unchanged files in a pull request analysis, and the cache keys of a CI
  analysis on Azure Pipelines (scanner 12.1 has a resource message for using the Azure DevOps
  sources directory as the project base directory, so the repository root is assumed).
- **coverlet and `const decimal`.** A `public const decimal X = 0.2m;` compiles to a static
  constructor; coverlet reports a sequence point for it (line of the declaration, 0 hits) while the
  server counted no line to cover in that file. The local coverage check counts it (one uncovered
  line too many). The sample avoids `decimal` constants; real code with them can make the local
  figure slightly lower than the server's (not fixed in 0.4).

## 13. Gotchas

1. **`begin` ignores `SONAR_TOKEN`, `end` honours it.** A leftover `SONAR_TOKEN` in the
   environment makes token bugs look like successes. Use `SONARQUBE_SCANNER_PARAMS` for both
   steps and clear `SONAR_TOKEN` in the child environment.
2. An invalid token at `begin` prints a **misleading hint about `sonar.host.url` defaulting to
   sonarcloud.io**, even when the URL was given. Map "Authentication with the server has failed"
   to "token invalid or expired".
3. An unreachable server makes `begin` **crash (exit 134)** with a .NET stack trace instead of a
   clean error. A deleted `/s:` file makes `end` crash the same way. Check
   `api/system/status` before running `begin`.
4. Missing Execute Analysis permission and PR parameters on Community both pass `begin` and
   fail only at `end`, **after the whole build**. Pre-check the edition (and run
   `api/authentication/validate`) before the build.
5. `api/authentication/validate` returns **200** with `{"valid":false}` for a bad token. Check
   the body, not the status code.
6. `api/issues/search` with an unknown `pullRequest`/`branch` returns **200 with 0 issues**,
   while the quality gate and measures return 404. Do not show "no code smells" for a PR that
   does not exist. Check the quality gate first.
7. `sinceLeakPeriod` is silently ignored on 10.0+. Use `inNewCodePeriod=true` (main branch) or
   `pullRequest=` (PR).
8. The analysis imports compiler and analyzer warnings as `external_roslyn:*` issues. One
   unused local produced **two** issues (S1481 + CS0219), and the gate's `new_violations`
   counted both.
9. **Stale coverage reports are merged without warning** and add phantom uncovered lines
   (section 5). Every coverlet report lists every file of the instrumented assembly.
10. `dotnet test --collect` leaves a new `TestResults/<guid>/` on every run. A
    `**/TestResults/*/...` glob then picks up **old reports too**. Delete `TestResults/` before
    testing, or pass explicit paths.
11. `begin` forces a full recompile of every project (`SonarLint.xml` and
    `SonarProjectConfig.xml` are rewritten). An incremental build after `begin` is never
    faster, but it also never loses data.
12. In PR analysis, uncommitted edits count only in files that a branch commit already changed.
    Untracked new files are not PR new code (from source).
13. In PR analysis, a stale local `master` beats `origin/master` in ref resolution (from
    source).
14. The quality gate can skip coverage/duplication conditions for small changes
    (`ignoredConditions: true`, fewer than 20 new lines to cover by default).
15. `new_coverage` and other metrics are **absent** (not 0) when there is no data, and new-code
    values sit under `period.value`.
16. MQR vs Standard Experience does **not** change the `api/issues/search` JSON. Read
    `api/v2/clean-code-policy/mode` to choose the labels.
17. `api/rules/search?rule_keys=` does not exist and returns all rules. Use
    `additionalFields=rules` on the issue search.
18. The server needs a **full JDK** (Elasticsearch requires `jdk.jlink`). This only matters for
    the local harness: SonarQube 2026.1 docs say a JRE "is no longer sufficient" and require
    Java 21+.
19. dotnet-coverage XML is huge (29 MB for the sample) and counts lines differently from
    coverlet, so coverage percentages differ between tools.
20. A fresh Community install lets every user analyze and create projects. Company servers
    usually do not. Test permission errors with the harness's `foreshock-noscan` token.
21. `api/qualitygates/project_status` can leave out conditions that have no value (the
    hotspot condition of "Sonar way" on a project without hotspots). Use
    `api/qualitygates/show` if the full gate definition is needed.
