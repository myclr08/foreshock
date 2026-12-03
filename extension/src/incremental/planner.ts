/**
 * Plans a coverage run: for each test project, reuse its cached coverage, run only its new tests,
 * or run it entirely, so that cached + fresh reports always add up to the coverage a full run
 * would produce. Every decision carries a plain-English reason.
 */
import { promises as fsp } from 'fs';
import * as path from 'path';
import {
  FileHasher,
  loadCacheState,
  newRunId,
  projectKey,
  readSnapshot,
  resultsDirectory,
  stableStringify,
  type CachedProject,
  type CachedReport,
  type CacheState,
} from './cache';
import { classifyTestFileChange, type TestSelector } from './classifier';
import { baseTypeNames, declaredTypes, scanCSharp } from './csharpStructure';
import {
  implicitInputsAbove,
  loadProjectGraph,
  pathKey,
  projectFiles,
  referenceClosure,
  testProjects as findTestProjects,
  toPosix,
  type ProjectGraph,
  type ProjectNode,
  type WalkOptions,
} from './msbuild';
import type { CoverageFormat } from './opencover';
import { finalReportName } from './reports';
import { buildTestFilter, DEFAULT_MAX_FILTER_LENGTH } from './testFilter';

export type ProjectAction = 'reuse' | 'runNewTests' | 'rerunProject' | 'runNewProject';

export interface PlanInput {
  /** The `.sln` / `.slnx` file. */
  solution: string;
  /** Cache folder (e.g. `<workspace>/.foreshock/cache`); created on commit. */
  cacheDir: string;
  coverageFormat: CoverageFormat;
  /**
   * Everything that affects build output, test behavior or coverage: coverage tool and its
   * settings, build and test arguments, configuration, .NET SDK version, ... Any difference from
   * the cached run invalidates the whole cache.
   */
  settings: Record<string, unknown>;
  /** Ignore the cache and run every test project. */
  full?: boolean;
  /** Test project files to use instead of detecting them from the solution. */
  testProjects?: string[];
  /**
   * False when the test runner cannot take a VSTest `--filter` (then new tests rerun the project);
   * a function decides per test project file.
   */
  filterSupported?: boolean | ((projectFile: string) => boolean);
  /** Longest filter to pass on the command line (default {@link DEFAULT_MAX_FILTER_LENGTH}). */
  maxFilterLength?: number;
  /** After this many accumulated reports a project is rerun to consolidate (default 20). */
  maxReportsPerProject?: number;
  /** Extra folders never hashed (the cache folder is always excluded). */
  excludedPaths?: string[];
  runId?: string;
}

export interface ProjectPlan {
  key: string;
  /** Absolute project file path. */
  project: string;
  name: string;
  action: ProjectAction;
  /** Why, in plain English. */
  reason: string;
  /** `--filter` value for `runNewTests`. */
  filter?: string;
  /** New tests found (for display), for `runNewTests`. */
  newTests?: string[];
  /** `--results-directory` for this project's run (absent for `reuse`). */
  resultsDirectory?: string;
  /** The deterministic path this run's report will have after {@link finalizeRunReports}. */
  runReport?: string;
  /** Cached reports that stay part of this project's coverage (all of them for reuse and runNewTests, none otherwise). */
  keptReports: CachedReport[];
  /** State to commit for this project if the run succeeds. */
  pending: { inputs: Record<string, string>; testFiles: Record<string, string> };
}

export interface Plan {
  runId: string;
  createdAt: string;
  mode: 'full' | 'incremental';
  /** Why the whole cache was ignored, for mode `full`. */
  fullReason?: string;
  solution: string;
  solutionDir: string;
  cacheDir: string;
  coverageFormat: CoverageFormat;
  settingsKey: string;
  globalInputs: Record<string, string>;
  solutionText: string;
  projects: ProjectPlan[];
  /** Test projects in the cache that are gone from the solution: their reports are dropped. */
  removedProjects: { key: string; project: string; reason: string }[];
  /** The previous state the plan was built on (undefined for a first run). */
  previous?: CacheState;
  /** Plain-English summary lines for the log. */
  summary: string[];
}

const MAX_LISTED = 5;

function listFiles(files: string[]): string {
  const shown = files.slice(0, MAX_LISTED).join(', ');
  return files.length > MAX_LISTED ? `${shown} and ${files.length - MAX_LISTED} more` : shown;
}

function rel(solutionDir: string, file: string): string {
  return toPosix(path.relative(solutionDir, file));
}

async function hashAll(files: string[], solutionDir: string, hasher: FileHasher): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const file of files) {
    const hash = await hasher.hash(file);
    if (hash !== undefined) {
      result[rel(solutionDir, file)] = hash;
    }
  }
  return result;
}

function diffKeys(previous: Record<string, string>, current: Record<string, string>): { added: string[]; removed: string[]; changed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [file, hash] of Object.entries(current)) {
    if (!(file in previous)) added.push(file);
    else if (previous[file] !== hash) changed.push(file);
  }
  for (const file of Object.keys(previous)) {
    if (!(file in current)) removed.push(file);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

/**
 * The solution text without the entries of the given projects (and lines naming their GUIDs), so
 * adding or removing a test project does not count as a solution change.
 */
export function normalizeSolutionText(solutionFile: string, text: string, ignoredProjects: string[]): string {
  const dir = path.dirname(path.resolve(solutionFile));
  const ignored = new Set(ignoredProjects.map((p) => toPosix(path.relative(dir, p)).toLowerCase()));
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const out: string[] = [];
  if (path.extname(solutionFile).toLowerCase() === '.slnx') {
    for (const line of lines) {
      const match = /<Project\b[^>]*\bPath\s*=\s*"([^"]*)"/i.exec(line);
      if (match && ignored.has(match[1].replace(/\\/g, '/').toLowerCase())) continue;
      if (line) out.push(line);
    }
    return out.join('\n');
  }
  const guids: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const match = /^Project\("\{[^}]*\}"\)\s*=\s*"[^"]*"\s*,\s*"([^"]*)"\s*,\s*"(\{[^}]*\})"/i.exec(line);
    if (match && ignored.has(match[1].replace(/\\/g, '/').toLowerCase())) {
      guids.push(match[2].toLowerCase());
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/^EndProject$/i.test(line)) skipping = false;
      continue;
    }
    if (line) out.push(line);
  }
  return out.filter((line) => !guids.some((g) => line.toLowerCase().includes(g))).join('\n');
}

interface ProjectFacts {
  node: ProjectNode;
  key: string;
  inputs: Record<string, string>;
  testFiles: Record<string, string>;
  /** Absolute paths of the test files by relative path. */
  testFilePaths: Map<string, string>;
  unresolvedReason?: string;
}

async function gatherProject(graph: ProjectGraph, node: ProjectNode, hasher: FileHasher, walk: WalkOptions): Promise<ProjectFacts> {
  const solutionDir = graph.solutionDir;
  const closure = referenceClosure(graph, node.info.file);
  const files = new Set<string>();
  let testSources: string[] = [];
  for (const member of closure.projects) {
    const owned = await projectFiles(member, walk);
    owned.inputs.forEach((f) => files.add(f));
    if (member === node) testSources = owned.compiledSources;
  }
  const unresolved = closure.projects.flatMap((p) => p.info.unresolved);
  let unresolvedReason: string | undefined;
  if (closure.missing.length > 0) {
    unresolvedReason = `referenced project ${listFiles(closure.missing.map((m) => rel(solutionDir, m)))} does not exist, so its inputs cannot be tracked`;
  } else if (unresolved.length > 0) {
    unresolvedReason = `the reference or item ${listFiles([...new Set(unresolved)])} uses MSBuild properties Foreshock cannot resolve, so its inputs cannot be tracked`;
  }
  const inputs = await hashAll([...files].sort(), solutionDir, hasher);
  const testFilePaths = new Map<string, string>();
  const testFiles: Record<string, string> = {};
  const isCSharpProject = path.extname(node.info.file).toLowerCase() === '.csproj';
  if (isCSharpProject) {
    for (const file of testSources) {
      const relative = rel(solutionDir, file);
      if (inputs[relative] !== undefined) {
        testFiles[relative] = inputs[relative];
        testFilePaths.set(relative, file);
      }
    }
  }
  return { node, key: projectKey(solutionDir, node.info.file), inputs, testFiles, testFilePaths, unresolvedReason };
}

/** Simple names of every type used as a base type in the project's test files; undefined if a file cannot be scanned. */
async function projectBaseTypeNames(facts: ProjectFacts): Promise<Set<string> | undefined> {
  const names = new Set<string>();
  for (const file of facts.testFilePaths.values()) {
    try {
      const parsed = scanCSharp(await fsp.readFile(file, 'utf8'));
      for (const declared of declaredTypes(parsed)) {
        baseTypeNames(declared.type).forEach((n) => names.add(n));
      }
    } catch {
      return undefined;
    }
  }
  return names;
}

interface Decision {
  action: ProjectAction;
  reason: string;
  filter?: string;
  newTests?: string[];
  keepReports: boolean;
}

/** Do the cached report files still exist unmodified? */
async function verifyReportFiles(cached: CachedProject, hasher: FileHasher): Promise<string | undefined> {
  if (cached.reports.length === 0) {
    return 'the cache holds no coverage report for it';
  }
  for (const report of cached.reports) {
    const hash = await hasher.hash(report.path);
    if (hash === undefined) return `its cached coverage report ${report.path} is missing`;
    if (hash !== report.sha256) return `its cached coverage report ${report.path} was modified`;
  }
  return undefined;
}

/** A source file listed in a cached report that changed (such a report would move coverage to wrong lines). */
async function changedReportSource(cached: CachedProject, hasher: FileHasher): Promise<string | undefined> {
  for (const report of cached.reports) {
    for (const [source, expected] of Object.entries(report.sources)) {
      if (((await hasher.hash(source)) ?? null) !== expected) {
        return source;
      }
    }
  }
  return undefined;
}

async function decide(input: PlanInput, facts: ProjectFacts, cached: CachedProject, cacheDir: string, hasher: FileHasher): Promise<Decision> {
  const rerun = (reason: string): Decision => ({ action: 'rerunProject', reason, keepReports: false });
  const reportProblem = await verifyReportFiles(cached, hasher);
  if (reportProblem) return rerun(`Cache inconsistency: ${reportProblem}.`);
  if (facts.unresolvedReason) return rerun(`Always rerun: ${facts.unresolvedReason}.`);

  const diff = diffKeys(cached.inputs, facts.inputs);
  const addedTests = diff.added.filter((f) => f in facts.testFiles);
  const removedTests = diff.removed.filter((f) => f in cached.testFiles);
  const changedTests = diff.changed.filter((f) => f in facts.testFiles && f in cached.testFiles);
  // Anything else, including a file that switched between "test file" and "other input" (e.g. excluded from compilation).
  const testChanges = new Set([...addedTests, ...removedTests, ...changedTests]);
  const nonTest = [...diff.added, ...diff.removed, ...diff.changed].filter((f) => !testChanges.has(f)).sort();
  if (nonTest.length > 0) {
    return rerun(`Production code or project files in its reference closure changed: ${listFiles(nonTest)}.`);
  }
  if (removedTests.length > 0) {
    return rerun(`Test file deleted, renamed or moved: ${listFiles(removedTests)}.`);
  }
  const changedSource = await changedReportSource(cached, hasher);
  if (changedSource) {
    return rerun(`Its cached coverage report lists ${changedSource}, which changed since that report was made.`);
  }
  if (addedTests.length === 0 && changedTests.length === 0) {
    if ((input.maxReportsPerProject ?? 20) <= cached.reports.length) {
      return rerun(`It has ${cached.reports.length} accumulated coverage reports; running it once to consolidate them.`);
    }
    return { action: 'reuse', reason: 'Nothing in its reference closure changed; reusing its cached coverage.', keepReports: true };
  }
  if (path.extname(facts.node.info.file).toLowerCase() !== '.csproj') {
    return rerun(`Test files changed in a non-C# project: ${listFiles([...addedTests, ...changedTests])}.`);
  }

  let baseNames: Set<string> | undefined | null = null;
  const selectors: TestSelector[] = [];
  const added: string[] = [];
  for (const file of [...changedTests, ...addedTests].sort()) {
    const current = await fsp.readFile(facts.testFilePaths.get(file) as string, 'utf8').catch(() => undefined);
    if (current === undefined) return rerun(`Test file ${file} could not be read.`);
    let previous: string | undefined;
    if (changedTests.includes(file)) {
      previous = await readSnapshot(cacheDir, cached.testFiles[file]);
      if (previous === undefined) return rerun(`Cache inconsistency: the snapshot of ${file} is missing or damaged.`);
    }
    if (baseNames === null) baseNames = await projectBaseTypeNames(facts);
    const change = classifyTestFileChange(previous, current, { baseTypeNames: baseNames });
    if (change.kind === 'modified') {
      return rerun(`${file}: ${change.reason}.`);
    }
    if (change.kind === 'additive') {
      if (baseNames === undefined && change.selectors.some((s) => s.member !== undefined)) {
        return rerun(`${file}: tests were added to an existing class, and another test file could not be scanned to rule out inheritance.`);
      }
      selectors.push(...change.selectors);
      added.push(...change.added);
    }
  }
  if (selectors.length === 0) {
    return {
      action: 'reuse',
      reason: `Only comments, formatting or non-test members changed in ${listFiles([...changedTests, ...addedTests])}; reusing its cached coverage.`,
      keepReports: true,
    };
  }
  const filterSupported = typeof input.filterSupported === 'function' ? input.filterSupported(facts.node.info.file) : input.filterSupported !== false;
  if (!filterSupported) {
    return rerun(`New tests were added (${listFiles(added)}), but the test runner does not support filtering; running the whole project.`);
  }
  const filter = buildTestFilter(selectors) as string;
  const max = input.maxFilterLength ?? DEFAULT_MAX_FILTER_LENGTH;
  if (filter.length > max) {
    return rerun(`New tests were added, but the filter to select them (${filter.length} characters) is longer than the safe limit (${max}); running the whole project.`);
  }
  if ((input.maxReportsPerProject ?? 20) <= cached.reports.length) {
    return rerun(`New tests were added and it already has ${cached.reports.length} accumulated coverage reports; running it once to consolidate them.`);
  }
  return {
    action: 'runNewTests',
    reason: `Only new tests were added (${listFiles(added)}); running just those and adding their coverage to the cached coverage.`,
    filter,
    newTests: added,
    keepReports: true,
  };
}

/** Builds the plan. Reads the cache and the workspace; writes nothing. */
export async function planRun(input: PlanInput): Promise<Plan> {
  const solution = path.resolve(input.solution);
  const cacheDir = path.resolve(input.cacheDir);
  const runId = input.runId ?? newRunId();
  const graph = await loadProjectGraph(solution);
  const solutionDir = graph.solutionDir;
  const hasher = new FileHasher();
  const walk: WalkOptions = { excludedPaths: [cacheDir, ...(input.excludedPaths ?? []).map((p) => path.resolve(p))] };

  const nodes = input.testProjects
    ? input.testProjects.map((p) => graph.nodes.get(pathKey(p))).filter((n): n is ProjectNode => n !== undefined)
    : findTestProjects(graph);

  const globalFiles = new Set<string>(await implicitInputsAbove(solutionDir));
  for (const node of graph.nodes.values()) node.implicitInputs.forEach((f) => globalFiles.add(f));
  const globalInputs = await hashAll([...globalFiles].sort(), solutionDir, hasher);
  const solutionText = await fsp.readFile(solution, 'utf8');
  const settingsKey = stableStringify(input.settings);

  const facts: ProjectFacts[] = [];
  for (const node of nodes) {
    facts.push(await gatherProject(graph, node, hasher, walk));
  }

  const loaded = await loadCacheState(cacheDir);
  const previous = loaded.state;
  let fullReason: string | undefined;
  if (input.full) {
    fullReason = 'A full run was requested.';
  } else if (!previous) {
    fullReason = `Full run: ${loaded.problem ?? 'there is no coverage cache yet'}.`;
  } else if (pathKey(previous.solution) !== pathKey(solution)) {
    fullReason = 'Full run: the cache belongs to another solution.';
  } else if (pathKey(previous.cacheDir) !== pathKey(cacheDir)) {
    fullReason = 'Full run: the cache folder moved.';
  } else if (previous.coverageFormat !== input.coverageFormat) {
    fullReason = `Full run: the coverage format changed (${previous.coverageFormat} to ${input.coverageFormat}).`;
  } else if (previous.settingsKey !== settingsKey) {
    fullReason = 'Full run: the build, test or coverage settings changed.';
  } else {
    const diff = diffKeys(previous.globalInputs, globalInputs);
    const changed = [...diff.added, ...diff.removed, ...diff.changed];
    if (changed.length > 0) {
      fullReason = `Full run: solution-wide build inputs changed: ${listFiles(changed)}.`;
    } else {
      // Test projects coming and going are handled per project; compare the rest of the solution.
      const testProjectFiles = [...Object.values(previous.projects).map((p) => p.project), ...facts.map((f) => f.node.info.file)];
      if (normalizeSolutionText(solution, previous.solutionText, testProjectFiles) !== normalizeSolutionText(solution, solutionText, testProjectFiles)) {
        fullReason = 'Full run: the solution file changed beyond adding or removing test projects.';
      }
    }
  }

  const projects: ProjectPlan[] = [];
  for (const fact of facts) {
    const cached = fullReason ? undefined : previous?.projects[fact.key];
    let decision: Decision;
    if (fullReason) {
      decision = { action: previous?.projects[fact.key] ? 'rerunProject' : 'runNewProject', reason: fullReason, keepReports: false };
    } else if (!cached) {
      const dropped = previous?.dropped[fact.key];
      decision = { action: 'runNewProject', reason: dropped ? `No cached coverage: ${dropped}` : 'New test project; running it.', keepReports: false };
    } else {
      decision = await decide(input, fact, cached, cacheDir, hasher);
    }
    const runs = decision.action !== 'reuse';
    const dir = runs ? resultsDirectory(cacheDir, runId, fact.key) : undefined;
    projects.push({
      key: fact.key,
      project: fact.node.info.file,
      name: path.basename(fact.node.info.file, path.extname(fact.node.info.file)),
      action: decision.action,
      reason: decision.reason,
      filter: decision.filter,
      newTests: decision.newTests,
      resultsDirectory: dir,
      runReport: dir ? path.join(dir, finalReportName(input.coverageFormat)) : undefined,
      keptReports: decision.keepReports && cached ? cached.reports : [],
      pending: { inputs: fact.inputs, testFiles: fact.testFiles },
    });
  }

  const removedProjects =
    previous && !fullReason
      ? Object.values(previous.projects)
          .filter((p) => !facts.some((f) => f.key === p.key))
          .map((p) => ({ key: p.key, project: p.project, reason: 'Test project is no longer in the solution; its cached coverage is dropped.' }))
      : [];

  const summary = [
    fullReason ?? `Incremental run: ${projects.filter((p) => p.action === 'reuse').length} of ${projects.length} test projects reuse cached coverage.`,
    ...projects.map((p) => `${p.name}: ${actionLabel(p.action)}. ${p.reason}${p.filter ? ` Filter: ${p.filter}` : ''}`),
    ...removedProjects.map((p) => `${path.basename(p.project)}: ${p.reason}`),
  ];

  return {
    runId,
    createdAt: new Date().toISOString(),
    mode: fullReason ? 'full' : 'incremental',
    fullReason,
    solution,
    solutionDir,
    cacheDir,
    coverageFormat: input.coverageFormat,
    settingsKey,
    globalInputs,
    solutionText,
    projects,
    removedProjects,
    previous,
    summary,
  };
}

export function actionLabel(action: ProjectAction): string {
  switch (action) {
    case 'reuse':
      return 'reuse cached coverage';
    case 'runNewTests':
      return 'run new tests only';
    case 'rerunProject':
      return 'run all tests';
    case 'runNewProject':
      return 'run all tests (not cached)';
  }
}

/**
 * Arguments for `dotnet test` for one project of the plan (without the coverage collector and the
 * user's own test arguments, which the caller adds). `--no-build` assumes the solution was built.
 */
export function dotnetTestArguments(projectPlan: ProjectPlan): string[] {
  if (projectPlan.action === 'reuse' || !projectPlan.resultsDirectory) {
    return [];
  }
  const args = ['test', projectPlan.project, '--no-build', '--results-directory', projectPlan.resultsDirectory];
  if (projectPlan.action === 'runNewTests' && projectPlan.filter) {
    args.push('--filter', projectPlan.filter);
  }
  return args;
}

/**
 * Turns `runNewTests` (or any run) for a project into a whole-project run, e.g. when its filtered
 * run produced no report. The results folder is emptied; the report path stays the same, so the
 * paths already given to the scanner remain right. Cached reports already handed to the scanner
 * for this round stay correct (only tests were added); the commit keeps just the fresh report.
 */
export async function escalateToRerun(plan: Plan, key: string, reason: string): Promise<Plan> {
  const projects: ProjectPlan[] = [];
  for (const project of plan.projects) {
    if (project.key !== key || project.action === 'reuse' || !project.resultsDirectory) {
      projects.push(project);
      continue;
    }
    await fsp.rm(project.resultsDirectory, { recursive: true, force: true });
    await fsp.mkdir(project.resultsDirectory, { recursive: true });
    projects.push({ ...project, action: 'rerunProject', reason, filter: undefined, newTests: undefined, keptReports: [] });
  }
  return { ...plan, projects };
}
