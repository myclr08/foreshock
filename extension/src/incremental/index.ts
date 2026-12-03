/**
 * Incremental coverage engine (no `vscode` dependency).
 *
 * Flow for the caller:
 * 1. `planRun(input)` → `Plan` (log `plan.summary`).
 * 2. `plannedReportPaths(plan)` → pass to the scanner's `begin` (`reportsPathsProperty(format)`).
 * 3. Build the solution; for each `plan.projects` entry with action ≠ `reuse` run
 *    `dotnet <dotnetTestArguments(p)> <coverage collector args>`.
 * 4. `finalizeRunReports(plan)` → one report per run at `p.runReport` (escalate problems with
 *    `escalateToRerun` and run that project again).
 * 5. Scanner `end`.
 * 6. `commitRun(plan, results)` → new `CacheState`.
 */
export { planRun, dotnetTestArguments, escalateToRerun, actionLabel, normalizeSolutionText } from './planner';
export type { Plan, PlanInput, ProjectPlan, ProjectAction } from './planner';
export { commitRun } from './commit';
export type { CommitOutcome, ProjectRunResult } from './commit';
export { coverageReportPaths, plannedReportPaths, finalizeRunReports, finalizeProjectReport, locateReports, reportsPathsProperty, finalReportName } from './reports';
export type { FinalizeOutcome } from './reports';
export { loadCacheState, writeCacheState, collectGarbage, projectKey, CACHE_VERSION } from './cache';
export type { CacheState, CachedProject, CachedReport } from './cache';
export { mergeOpenCover, openCoverLines, describeCoverage, reportSourceFiles } from './opencover';
export type { CoverageFormat, CoverageByLine, LineCoverage } from './opencover';
export { classifyTestFileChange } from './classifier';
export type { FileChange, TestSelector, ClassifyContext } from './classifier';
export { buildTestFilter, selectorTerm, escapeFilterValue, DEFAULT_MAX_FILTER_LENGTH } from './testFilter';
export { loadProjectGraph, readSolution, parseSolutionText, parseProjectText, isTestProjectText, projectFiles, referenceClosure, testProjects } from './msbuild';
export type { ProjectGraph, ProjectNode, ProjectFileInfo } from './msbuild';
export { scanCSharp } from './csharpStructure';
export { tokenizeCSharp, CSharpScanError } from './csharpLexer';
