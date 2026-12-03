/**
 * Glue between the run (analysis.ts) and the incremental coverage engine (src/incremental):
 * the cache folder and its lock, the settings that key the cache, test runner capabilities, and
 * running a plan (with escalation when a filtered run produced no usable report).
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  commitRun,
  dotnetTestArguments,
  escalateToRerun,
  finalizeProjectReport,
  finalizeRunReports,
  planRun,
  plannedReportPaths,
  type CommitOutcome,
  type FinalizeOutcome,
  type Plan,
  type ProjectAction,
  type ProjectPlan,
  type ProjectRunResult,
} from '../incremental';
import { parseTestSummary, type TestSummary } from './coverage';
import { ForeshockError } from './errors';
import type { Logger } from './logger';
import type { RunResult } from './processRunner';
import { configurationOf, COVERLET_COLLECTOR, type Command } from './scanner';

/** Folder of Foreshock's local state, next to the solution; ignored by git (it holds a `.gitignore` with `*`). */
export const FORESHOCK_FOLDER = '.foreshock';
export const LOCK_FILE = 'cache.lock';
/** Bump when the way Foreshock runs tests changes in a way that affects coverage: invalidates every cache. */
const INVOCATION_VERSION = 1;

export function foreshockFolder(solution: string): string {
  return path.join(path.dirname(path.resolve(solution)), FORESHOCK_FOLDER);
}

export function coverageCacheDirectory(solution: string): string {
  return path.join(foreshockFolder(solution), 'cache');
}

/** Creates `.foreshock/` with a `.gitignore` that ignores everything in it (itself included). */
export function ensureForeshockFolder(folder: string): void {
  fs.mkdirSync(folder, { recursive: true });
  const ignore = path.join(folder, '.gitignore');
  if (!fs.existsSync(ignore)) {
    fs.writeFileSync(ignore, "# Foreshock's local coverage cache: never committed.\n*\n");
  }
}

// ---------------------------------------------------------------------------------------------
// Lock: one writer per cache (the extension runs one analysis at a time; this covers two windows).

interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
}

export interface CacheLock {
  file: string;
  release(): void;
}

export interface LockOptions {
  isAlive?: (pid: number) => boolean;
  host?: string;
  now?: () => Date;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(file: string): LockInfo | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockInfo>;
    return typeof parsed.pid === 'number' && typeof parsed.host === 'string' && typeof parsed.startedAt === 'string' ? (parsed as LockInfo) : undefined;
  } catch {
    return undefined;
  }
}

const FOREIGN_LOCK_MAX_AGE_MS = 24 * 3600 * 1000;
const UNREADABLE_LOCK_MAX_AGE_MS = 10 * 1000;

/**
 * Takes `.foreshock/cache.lock` (created exclusively). A lock whose process is gone (same machine),
 * that is older than a day (another machine, e.g. a network share), or that stayed unreadable for
 * 10 s is stale and taken over. Throws `cacheLocked` while another run holds it.
 */
export function acquireCacheLock(solution: string, options: LockOptions = {}): CacheLock {
  const isAlive = options.isAlive ?? processAlive;
  const host = options.host ?? os.hostname();
  const now = options.now ?? (() => new Date());
  const folder = foreshockFolder(solution);
  ensureForeshockFolder(folder);
  const file = path.join(folder, LOCK_FILE);
  const info: LockInfo = { pid: process.pid, host, startedAt: now().toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const holder = readLock(file);
      let age = 0;
      try {
        age = now().getTime() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // released meanwhile
      }
      const stale = holder ? (holder.host === host ? !isAlive(holder.pid) : age > FOREIGN_LOCK_MAX_AGE_MS) : age > UNREADABLE_LOCK_MAX_AGE_MS;
      if (!stale) {
        throw new ForeshockError('cacheLocked', `The coverage cache is in use by process ${holder?.pid ?? '?'} on ${holder?.host ?? '?'} since ${holder?.startedAt ?? '?'} (${file}).`, [String(holder?.pid ?? '?'), file]);
      }
      fs.rmSync(file, { force: true });
      continue;
    }
    try {
      fs.writeSync(fd, JSON.stringify(info));
    } finally {
      fs.closeSync(fd);
    }
    let released = false;
    return {
      file,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        const current = readLock(file);
        if (current && current.pid === info.pid && current.startedAt === info.startedAt && current.host === info.host) {
          fs.rmSync(file, { force: true });
        }
      },
    };
  }
  throw new ForeshockError('cacheLocked', `Could not take the coverage cache lock ${file}.`, ['?', file]);
}

/** "Clear Coverage Cache": removes `.foreshock/cache` under the lock. Returns false when there was none. */
export function clearCoverageCache(solution: string, options: LockOptions = {}): boolean {
  const cacheDir = coverageCacheDirectory(solution);
  if (!fs.existsSync(cacheDir)) {
    return false;
  }
  const lock = acquireCacheLock(solution, options);
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Settings and runner capabilities.

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function stripXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

/** The given file names in `start` and every folder above it. */
function filesAbove(start: string, names: readonly string[]): string[] {
  const found: string[] = [];
  let current = path.resolve(start);
  for (;;) {
    for (const name of names) {
      const file = path.join(current, name);
      if (fs.existsSync(file)) {
        found.push(file);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return found;
    }
    current = parent;
  }
}

/**
 * Does `dotnet test` run this project in Microsoft.Testing.Platform mode, where the VSTest
 * `--filter` is not available? Conservative: any sign of MTP counts (a false positive only costs a
 * whole-project run instead of a filtered one).
 */
export function usesTestingPlatform(projectFile: string, solutionDir: string): boolean {
  const msbuild = [projectFile, ...filesAbove(path.dirname(projectFile), ['Directory.Build.props', 'Directory.Build.targets'])].map((f) => stripXmlComments(readText(f) ?? ''));
  for (const text of msbuild) {
    if (/<(TestingPlatformDotnetTestSupport|UseMicrosoftTestingPlatformRunner|EnableMSTestRunner|EnableNUnitRunner)>\s*true\s*</i.test(text)) {
      return true;
    }
    if (/<PackageReference\b[^>]*\bInclude\s*=\s*"TUnit(\.Engine|\.Core)?"/i.test(text)) {
      return true;
    }
  }
  const project = msbuild[0];
  if (/Sdk\s*=\s*"MSTest\.Sdk/i.test(project) && !msbuild.some((t) => /<UseVSTest>\s*true\s*</i.test(t))) {
    return true;
  }
  // .NET 10+: `"test": { "runner": "Microsoft.Testing.Platform" }` in the global.json dotnet uses.
  const globalJson = filesAbove(solutionDir, ['global.json'])[0];
  return !!globalJson && /"runner"\s*:\s*"Microsoft\.Testing\.Platform"/i.test(readText(globalJson) ?? '');
}

/** The user's own `--filter` in foreshock.testArguments, and the arguments without it. */
export function splitUserFilter(args: readonly string[]): { filters: string[]; rest: string[] } {
  const filters: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--filter' && i + 1 < args.length) {
      filters.push(args[++i]);
    } else if (/^--filter[:=]/.test(arg)) {
      filters.push(arg.slice('--filter'.length + 1));
    } else {
      rest.push(arg);
    }
  }
  return { filters, rest };
}

/** `--settings x.runsettings` / `-s x` / `--settings:x` files, resolved against the solution folder. */
export function runSettingsFiles(args: readonly string[], cwd: string): string[] {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--settings' || arg === '-s') && i + 1 < args.length) {
      files.push(path.resolve(cwd, args[++i]));
    } else if (/^--settings[:=]/.test(arg)) {
      files.push(path.resolve(cwd, arg.slice('--settings'.length + 1)));
    }
  }
  return files;
}

export interface EngineSettingsInput {
  buildArguments: readonly string[];
  testArguments: readonly string[];
  dotnetSdk: string;
  solutionDir: string;
}

/**
 * Everything that affects the coverage a run produces, as the cache key: any difference from the
 * cached run means a full run. Run settings files count by content.
 */
export function engineSettings(input: EngineSettingsInput): Record<string, unknown> {
  const runSettings: Record<string, string | null> = {};
  for (const file of runSettingsFiles(input.testArguments, input.solutionDir)) {
    const text = readText(file);
    runSettings[file] = text === undefined ? null : createHash('sha256').update(text).digest('hex');
  }
  return {
    invocation: INVOCATION_VERSION,
    coverageTool: 'coverlet',
    collector: COVERLET_COLLECTOR,
    buildArguments: [...input.buildArguments],
    testArguments: [...input.testArguments],
    configuration: configurationOf(input.buildArguments) ?? configurationOf(input.testArguments) ?? null,
    dotnetSdk: input.dotnetSdk,
    runSettings,
  };
}

/** Does a run settings file carry its own test filter (a CLI `--filter` could not be combined with it reliably)? */
export function runSettingsHaveFilter(testArguments: readonly string[], cwd: string): boolean {
  return runSettingsFiles(testArguments, cwd).some((file) => /<TestCaseFilter>/i.test(readText(file) ?? ''));
}

// ---------------------------------------------------------------------------------------------
// Running a plan.

export interface IncrementalProjectSummary {
  name: string;
  project: string;
  action: ProjectAction;
  reason: string;
  /** New tests found, for "run new tests only". */
  newTests?: string[];
  /** Counts of this project's run (absent when it reused its cached coverage). */
  tests?: TestSummary;
  /** Its filtered run was turned into a whole-project run. */
  escalated?: boolean;
  /** Its coverage is incomplete in this analysis (no usable report). */
  problem?: string;
}

export interface IncrementalSummary {
  mode: 'incremental' | 'full';
  /** Why every project ran, for mode `full`. */
  fullReason?: string;
  projects: IncrementalProjectSummary[];
  /** Test projects removed from the solution (their cached coverage was dropped). */
  removed: string[];
  /** Projects the cache did not record this time, with the reason (they run again next time). */
  dropped: { name: string; reason: string }[];
  /** The cache was updated after the analysis. */
  committed: boolean;
}

export interface PlanOptions {
  solution: string;
  testProjects: string[];
  full: boolean;
  settings: Record<string, unknown>;
  /** Per project: can `dotnet test` take a VSTest `--filter`? */
  filterSupported: (projectFile: string) => boolean;
}

export async function planIncrementalRun(options: PlanOptions): Promise<Plan> {
  return planRun({
    solution: options.solution,
    cacheDir: coverageCacheDirectory(options.solution),
    coverageFormat: 'opencover',
    settings: options.settings,
    full: options.full,
    testProjects: options.testProjects,
    filterSupported: options.filterSupported,
  });
}

/** Coverage reports for `begin` (cached + fresh), and the TRX files of the same runs. */
export function scannerReportPaths(plan: Plan): { coverage: string[]; trx: string[] } {
  const coverage = plannedReportPaths(plan);
  const trx = [...new Set(coverage.map((report) => `${path.dirname(report)}/*.trx`))];
  return { coverage, trx };
}

/** `dotnet test` base arguments of one project, the user's own filter combined with the plan's. */
export function projectTestArguments(project: ProjectPlan, userFilter: string | undefined): string[] {
  const filter = project.filter && userFilter ? `(${userFilter})&(${project.filter})` : project.filter;
  const args = dotnetTestArguments({ ...project, filter });
  if (userFilter && !filter && args.length > 0) {
    args.push('--filter', userFilter);
  }
  return args;
}

const ABORTED = /Test Run Aborted|The active test run was aborted|Test host process crashed/i;
const NOTHING_SELECTED = /No test matches the given testcase filter/i;

/** The run finished normally: exit 0, or tests ran and some failed (coverage is still complete). */
export function runCompleted(result: RunResult, tests: TestSummary | undefined): boolean {
  if (result.cancelled || result.spawnError || result.timedOut) {
    return false;
  }
  if (result.exitCode === 0) {
    return !ABORTED.test(result.output);
  }
  return !!tests && tests.total > 0 && tests.failed > 0 && !ABORTED.test(result.output);
}

export interface ExecuteOptions {
  plan: Plan;
  /** Builds the full command for a project's base `dotnet test` arguments. */
  command: (baseArgs: string[]) => Command;
  userFilter?: string;
  run: (command: Command, name: string) => Promise<RunResult>;
  logger: Logger;
  /** How many test projects run at the same time (like `dotnet test` on a solution). Default 1. */
  parallelism?: number;
}

export interface ExecuteOutcome {
  /** The plan after escalations (commit this one). */
  plan: Plan;
  results: ProjectRunResult[];
  outputs: string[];
  /** First non-zero exit code of a test command. */
  failedExit?: number | null;
  projects: IncrementalProjectSummary[];
}

/** Runs `work` for every item, at most `limit` at a time, in order of start. */
export async function runWithLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        await work(items[next++]);
      }
    }),
  );
}

/**
 * Runs every project the plan does not reuse, finalizes the reports, and turns a filtered run
 * without a usable report (or one that selected no test) into a whole-project run.
 */
export async function executePlan(options: ExecuteOptions): Promise<ExecuteOutcome> {
  const { logger } = options;
  let plan = options.plan;
  const outputs: string[] = [];
  let failedExit: number | null | undefined;
  const runs = new Map<string, { result: RunResult; tests?: TestSummary; escalate?: string }>();

  const runProject = async (project: ProjectPlan) => {
    logger.info(`Tests of ${project.name}: ${project.action === 'runNewTests' ? 'new tests only' : 'all tests'}.`);
    const result = await options.run(options.command(projectTestArguments(project, options.userFilter)), `dotnet test (${project.name})`);
    outputs.push(result.output);
    if (result.exitCode !== 0 && failedExit === undefined) {
      failedExit = result.exitCode;
    }
    const tests = parseTestSummary(result.output);
    let escalate: string | undefined;
    if (project.action === 'runNewTests' && (NOTHING_SELECTED.test(result.output) || (tests && tests.total === 0))) {
      escalate = 'The filter for the new tests selected no test; running the whole project instead.';
    }
    runs.set(project.key, { result, tests, escalate });
  };

  // Each test project has its own output folder (its own copies of the instrumented assemblies),
  // so projects can run side by side, as `dotnet test` does for a solution.
  const queue = plan.projects.filter((p) => p.action !== 'reuse');
  const workers = Math.max(1, Math.min(options.parallelism ?? 1, queue.length));
  if (workers > 1) {
    logger.info(`Running ${queue.length} test projects, ${workers} at a time.`);
  }
  await runWithLimit(queue, workers, runProject);

  const outcomes = new Map<string, FinalizeOutcome>((await finalizeRunReports(plan)).map((o) => [o.key, o]));
  const escalated = new Set<string>();
  for (const project of [...plan.projects]) {
    if (project.action !== 'runNewTests') {
      continue;
    }
    const run = runs.get(project.key);
    const problem = run?.escalate ?? (outcomes.get(project.key)?.problem ? `Its filtered run produced no usable coverage report (${outcomes.get(project.key)?.problem}); running the whole project instead.` : undefined);
    if (!problem) {
      continue;
    }
    logger.warn(`${project.name}: ${problem}`);
    plan = await escalateToRerun(plan, project.key, problem);
    escalated.add(project.key);
    const rerun = plan.projects.find((p) => p.key === project.key) as ProjectPlan;
    await runProject(rerun);
    outcomes.set(project.key, await finalizeProjectReport(rerun, plan.coverageFormat));
  }

  const results: ProjectRunResult[] = [];
  const projects: IncrementalProjectSummary[] = [];
  for (const project of plan.projects) {
    const summary: IncrementalProjectSummary = { name: project.name, project: project.project, action: project.action, reason: project.reason, newTests: project.newTests };
    if (escalated.has(project.key)) {
      summary.escalated = true;
    }
    if (project.action !== 'reuse') {
      const run = runs.get(project.key);
      const outcome = outcomes.get(project.key);
      summary.tests = run?.tests;
      const completed = !!run && runCompleted(run.result, run.tests) && !!outcome?.report;
      if (!outcome?.report) {
        summary.problem = outcome?.problem ?? 'no coverage report';
      } else if (!completed) {
        summary.problem = 'the test run did not complete';
      }
      results.push({ key: project.key, completed });
    }
    projects.push(summary);
  }
  return { plan, results, outputs, failedExit, projects };
}

/** Records the run in the cache (after the scanner's `end`). */
export async function commitIncrementalRun(plan: Plan, results: ProjectRunResult[]): Promise<CommitOutcome> {
  return commitRun(plan, results);
}

/** "incremental: 1 project ran (3 new tests), 1 reused" (English, for the log). */
export function describeIncremental(summary: IncrementalSummary): string {
  const ran = summary.projects.filter((p) => p.action !== 'reuse');
  const reused = summary.projects.length - ran.length;
  const newTests = ran.filter((p) => p.action === 'runNewTests').reduce((n, p) => n + (p.newTests?.length ?? 0), 0);
  const ranText = `${ran.length} project${ran.length === 1 ? '' : 's'} ran${newTests > 0 ? ` (${newTests} new test${newTests === 1 ? '' : 's'})` : ''}`;
  return summary.mode === 'full' ? `full: ${ranText}. ${summary.fullReason ?? ''}`.trim() : `incremental: ${ranText}, ${reused} reused`;
}

/**
 * Names that identify the company or the code (project names, test namespaces, classes and
 * methods), for "Copy for sharing outside the company".
 */
export function identifyingNames(projectFiles: readonly string[], summary: IncrementalSummary | undefined): string[] {
  const names = new Set<string>();
  const generic = new Set(['system', 'microsoft', 'tests', 'test', 'unittests', 'unit', 'integration', 'xunit', 'nunit', 'mstest', 'new', 'class', 'record', 'struct']);
  const add = (name: string) => {
    if (name.length >= 3 && !generic.has(name.toLowerCase())) {
      names.add(name);
    }
  };
  for (const file of projectFiles) {
    const name = path.basename(file, path.extname(file));
    add(name);
    name.split('.').forEach(add);
  }
  for (const project of summary?.projects ?? []) {
    add(project.name);
    for (const test of project.newTests ?? []) {
      const qualified = test.replace(/\s*\(new [^)]*\)$/, '');
      const parts = qualified.split(/[.+]/).filter(Boolean);
      for (let i = parts.length; i >= 2; i--) {
        add(parts.slice(0, i).join('.'));
      }
      parts.forEach(add);
    }
  }
  return [...names];
}
