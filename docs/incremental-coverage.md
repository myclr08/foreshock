# Incremental coverage (v0.2)

Every SonarQube analysis of a pull request **replaces** the previous one, so the coverage sent
with it must always be complete. Running every test after a small test change is slow; running
only the changed tests would send incomplete coverage. Foreshock does neither: it runs only what
changed and sends **cached reports + fresh reports**, which together equal the coverage of a full
run. Exactness comes first: when Foreshock cannot prove that a shortcut gives the same result as
a full run, it runs the whole test project.

The engine lives in `extension/src/incremental/` and has no `vscode` dependency.

## Flow

1. `planRun(input)` reads the solution, the project files and the cache, and decides per test
   project: `reuse`, `runNewTests` (with a `--filter`), `rerunProject` or `runNewProject`. Each
   decision has a plain-English reason (`plan.summary` lists them all).
2. `plannedReportPaths(plan)` lists every report the analysis needs: cached reports that stay
   valid plus one deterministic path per run (`<cache>/runs/<runId>/<project>/coverage.opencover.xml`).
   It is known before the tests run, so it goes into the scanner's `begin` step as a
   comma-separated list for `sonar.cs.opencover.reportsPaths` (or `sonar.cs.vscoveragexml.reportsPaths`).
   No globs: a glob could pick up stale reports.
3. Build the solution, then for each project that runs:
   `dotnet <dotnetTestArguments(project)> --collect "XPlat Code Coverage;Format=opencover"`
   (that is `test <project> --no-build --results-directory <dir> [--filter ...]`).
4. `finalizeRunReports(plan)` moves coverlet's `<dir>/<guid>/coverage.opencover.xml` to the
   deterministic path (several reports from a multi-targeted project are merged). A problem
   (no report) can be fixed with `escalateToRerun(plan, key, reason)` and running that project again.
5. Scanner `end`.
6. `commitRun(plan, results)` records the run in the cache.

## Rules and why each is exact

Coverage of a test project is a function of the code it runs: its own files, the projects it
references (transitively), the build settings and the tools. The cache records, per test project,
the SHA-256 of every file in that **reference closure**, plus the solution-wide build inputs and
the settings.

| Situation | Action | Why it is exact |
| --- | --- | --- |
| Nothing in the closure changed | `reuse` | Same inputs, same tests, same coverage. |
| A non-test file in the closure changed (production code, `.csproj`, test data, any file under a referenced project) | `rerunProject` | The fresh report replaces all cached reports of that project. |
| Only test files changed, and every change is a **pure structural addition** | `runNewTests` | Coverage is a union; independent new tests can only add hits. Existing tests and the code they run are byte-for-byte unchanged, so their cached coverage is still right. |
| Any other test-file change (edit in a test body, deleted test, changed attribute such as `Skip`, changed setup, fixture, base class) | `rerunProject` | |
| Test file deleted, renamed or moved | `rerunProject` | A removed test removes coverage, which a union cannot express. |
| New test project | `runNewProject` | |
| Test project removed from the solution | reports dropped | |
| Comment-, whitespace- or helper-only change in a test file | `reuse` (new snapshot saved) | Nothing new can run: a method without attributes is not a test in any framework, and no existing code calls it. |
| Filter longer than the safe limit (7,000 characters by default) | `rerunProject` | Windows limits a command line to 32,767 characters, `cmd.exe` to 8,191. |
| Full mode | everything runs | |

**Full run of everything** when: there is no cache, it is unreadable or from another version, the
solution or cache folder is different, the coverage format or any setting differs (coverage tool,
build/test arguments, SDK version: coverlet and dotnet-coverage count lines differently, so tools
are never mixed), a solution-wide input changed (`Directory.Build.props/targets/rsp`,
`Directory.Packages.props`, `Directory.Solution.*`, `global.json`, `NuGet.config` in the solution
folder, any project folder, or any folder above them), or the solution file changed in a way other
than adding or removing test projects.

**Rerun of one project** on any cache inconsistency for it: a cached report is missing or was
modified, a test-file snapshot is missing or does not match its hash, a `ProjectReference` or item
uses an MSBuild property Foreshock cannot resolve (such a project never reuses), or a referenced
project file does not exist.

### Reports are checked against the sources they list

Every coverlet report lists every source file of each instrumented assembly, with zero hits where
nothing ran. A stale report whose files have since changed is accepted by the scanner without a
warning and moves coverage to the wrong lines (`docs/sonar-flow.md`, section 5). So, in addition to
the closure hashes, the commit records the hash of every file a report lists, and the plan reruns a
project as soon as any of them differs, even a file outside the closure (linked or generated code).

### Pure structural addition

Each changed test file is compared with its snapshot by a lightweight C# scanner (no Roslyn). The
tokenizer knows comments, preprocessor lines, regular / verbatim / interpolated / raw / interpolated
raw strings (with nested holes), `u8` literals, character literals and verbatim identifiers. On top
of it, a brace tracker splits the file into using directives, assembly attributes, namespaces
(block and file-scoped), types (classes, records, structs, interfaces, enums, delegates, generic,
nested, partial, with primary constructors) and members, each with its attributes.

The comparison is on tokens, so comments and formatting do not count. The old file's items must
appear in the new file, in order and unchanged; everything else must be an inserted item that is
allowed:

- In an existing type: a new **method** or **property/indexer without initializer**, or a new
  **nested type**. Not allowed: fields, constructors (static or instance), finalizers, events,
  operators, members marked `override`, `new`, `extern` or `partial`, `Dispose`/`DisposeAsync`/
  `InitializeAsync`, setup/teardown attributes (`SetUp`, `TearDown`, `OneTimeSetUp`,
  `TestInitialize`, `ClassInitialize`, TUnit `Before`/`After`, ...), and new tests in a class that
  is abstract or is a base class of another test class in the project (their tests run under the
  derived classes' names).
- Anywhere: a new **type** or a new block **namespace** of new types. A new `partial` type is
  treated as possibly another part of an existing type: it may not carry attributes, a base list,
  constraints or a primary constructor, and its members follow the rules above.
- `#region` / `#endregion` lines. Other directives and `using` directives only in a new file or a
  new namespace block (where they cannot affect existing code). Never: `global using`, assembly or
  module attributes, top-level statements.
- Never anywhere in added code: attributes with effects beyond the new code (`ModuleInitializer`,
  NUnit `SetUpFixture`, MSTest `AssemblyInitialize`/`AssemblyCleanup`/`GlobalTestInitialize`,
  xUnit `CollectionDefinition`/`AssemblyFixture`, TUnit `BeforeEvery`/`AfterEvery`/
  `Before(Assembly)`/`Before(TestSession)`).

Anything the scanner cannot place exactly (unbalanced braces across `#if` branches, an
unterminated literal) is treated as "modified".

### Filters

New tests are selected with VSTest filter terms joined by `|`, using the *contains* operator:
`FullyQualifiedName~Ns.Class.Method`, `FullyQualifiedName~Ns.Class.` for a new class. Selecting
more than the new tests is harmless when only tests were added (an existing test adds coverage the
cache already holds); selecting fewer would lose coverage. So the terms are built to match every
naming form the adapters use:

- nested types: `(FullyQualifiedName~Ns.Outer&FullyQualifiedName~Inner.Method)` matches both
  `Ns.Outer+Inner.Method` and `Ns.Outer.Inner.Method`;
- generic types: `(FullyQualifiedName~Ns.Fixture&FullyQualifiedName~.Method)` matches
  `Ns.Fixture<Int32>.Method` and ``Ns.Fixture`1.Method``;
- parameterized tests: `Ns.Class.Method(1, 2)` (NUnit) contains `Ns.Class.Method`.

Filter operators in names are escaped with a backslash. A new class is selected when it has
attributes, a base list (inherited tests) or attributed members; a new method when it has
attributes. Runners without VSTest filters (Microsoft.Testing.Platform mode) should pass
`filterSupported: false` (or a function that decides per project file); new tests then rerun the
project. How the extension decides is in [DESIGN.md](DESIGN.md#11-incremental-coverage).

## Cache layout

```
<cacheDir>/                         e.g. <workspace>/.foreshock/cache (gitignored)
  state.json                        the last committed CacheState
  snapshots/<sha256>.cs             test-file contents by hash (for the next comparison)
  runs/<runId>/<projectKey>/        --results-directory of one project in one run
    coverage.opencover.xml          its report after finalizeRunReports
```

`state.json` holds, per test project: the closure hashes (paths relative to the solution folder),
the test-file hashes, and the reports that together make up its coverage (path, hash, and the hash
of every source file each report lists). A `runNewTests` run adds a report to the list; a rerun
replaces the list. After 20 accumulated reports a project is rerun once to consolidate.

`commitRun` is crash-safe: it writes `state.json` to a temporary file in the same folder, flushes
it and renames it over the old one. Results folders and snapshots that are no longer referenced are
deleted only after the rename, so a crash at any point leaves the previous state and every file it
references intact. Before committing a project it re-hashes the project's inputs and the files its
reports list; a file that changed while the tests ran keeps that project out of the cache (it runs
again next time). A project whose run did not complete or produced no report is also left out,
with the reason recorded for the next plan. The cache assumes one writer at a time.

## Merging reports

The scanner merges several report paths itself (a line hit in any report is covered; verified in
`docs/sonar-flow.md`). `mergeOpenCover` does the same union for local reporting and as a fallback:
modules by name, files by full path, sequence points by file and start/end position, branch points
by file, line, IL offsets and path, keeping the highest visit count; summaries are recomputed. For
Visual Studio coverage XML (`dotnet-coverage`), the fallback is
`dotnet-coverage merge -f xml -o merged.xml a.xml b.xml`.

## Limits

The shortcut assumes tests are independent and deterministic, as the union argument requires:

- **Non-deterministic tests** (time, randomness, concurrency) can cover different lines on each
  run, with or without the cache.
- **Shared state between tests** (static fields, singletons, shared fixtures, xUnit collection
  fixtures, a database): in a full run, new tests could change what existing tests see and thus
  their coverage. Running only the new tests cannot reproduce that interaction.
- **Inputs outside the closure:** tests that read files outside the projects' folders,
  environment variables, network services or machine state. Projects loaded by path (plugins) or
  by reflection rather than `ProjectReference` are not tracked.
- **Reflection over the test assembly** (a test that enumerates all types or methods) sees new
  types and members, so it can behave differently after an addition that is otherwise "pure".
  The same holds for source generators that collect types across the test project, and for
  `[CallerLineNumber]` values, which shift when members are inserted above.
- **NuGet floating versions** (`1.*`) can resolve to new packages without any file changing. Pin
  versions or use a lock file (`packages.lock.json` is part of the closure).
- **MSBuild evaluation is approximated:** conditions are ignored (all references count, which can
  only add inputs). In a `ProjectReference`, `Compile` item or `Import`, a property other than the
  `MSBuildThisFile*`, `MSBuildProject*` and `SolutionDir` ones (or a toolchain property such as
  `MSBuildToolsPath` in an import) makes the project "always rerun". Other items with such
  properties (`None`, `Content`, ...) outside the project folder are not tracked. Everything under
  a project's folder counts as an input, except `bin`, `obj`, `TestResults`, `node_modules` and
  IDE/VCS folders. Test projects are detected by `isTestProjectText`, the one implementation the
  whole extension uses; the extension passes the list of its coverage decision.
- If the test assembly itself is instrumented (`IncludeTestAssembly`), its reports list the test
  files, so any test change reruns the project.
- **The cache is local.** Different machines or checkouts have their own caches.
