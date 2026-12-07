import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describeReason, fullPlan, missingAnalyses, parsePullRequestCache, planBuild, traversalProject, type BuildPlan, type BuildScopeSetting, type FullBuildReason, type PlannedProject, type PullRequestCache, type TestProjectSetting } from './buildScope';
import { stampOf, type SourceStamp } from './copySmells';
import { decideCoverage, parseTestSummary, type CoverageSetting, type CoverageTool, type TestSummary } from './coverage';
import type { CoverageCounts, FileMetrics } from './coverageMetrics';
import { buildErrors, classifyScannerOutput, ForeshockError, fromApiError, looksLikeMissingRestore } from './errors';
import { currentBranch, defaultPullRequestKey, gitSnapshot, gitText, gitVersion, pullRequestScope, repositoryRoot, resolveBaseRef, runGit, type GitRunner } from './git';
import { buildPolicy, computeLocalCoverage, evaluateCoverage, POLICY_SETTING_KEYS, type CoveragePolicy, type CoverageVerdict } from './localCoverage';
import { formatDuration, maskingLogger, maskSecrets, type Logger } from './logger';
import { changedFiles, computeNewCode, type ChangedFile } from './newCode';
import { findOpenCoverReports } from './openCover';
import { formatCommand } from './paths';
import type { ProcessRunner, RunResult } from './processRunner';
import { ceTaskIdFromOutput, readReportTask } from './reportTask';
import { beginArgs, buildCommand, endArgs, javaAvailable, lookupTools, scannerEnvironment, testPlan, type PullRequest, type ScannerInvocation, type TestPlan, type TokenTransport } from './scanner';
import { scannerProvisionsJre, scannerSupportsTokenProperty, isSupported } from './serverVersion';
import { createSnapshot, restoreSnapshot, snapshotBlocker, type ActiveSnapshot, type IncludeChanges } from './snapshot';
import { loadProjectGraph, type ProjectGraph } from './projectGraph';
import { projectNames, solutionProjects } from './solution';
import type { CeTask, GateDefinition, GateStatus, IssuePage, ServerInfo, SonarClient, SonarIssue } from './sonarClient';

/**
 * - `smells`: "Analyze Code Smells" (scanner, build, PR code smells; no tests, no gate);
 * - `coverage`: "Run Tests & Check Coverage (local)" (no scanner: build, tests with coverlet, new-code
 *   coverage computed locally with the server's formula against the gate's threshold);
 * - `full`: "Full Analysis" (scanner, build, tests with coverage, code smells, the full quality gate).
 */
export type RunKind = 'smells' | 'coverage' | 'full';

export type StepId = 'server' | 'git' | 'tools' | 'prebuild' | 'begin' | 'build' | 'test' | 'end' | 'wait' | 'results';

/** Steps of a run; `prebuild` (the normal build before `begin`) only when the scanner builds the changed projects only. */
export const STEPS: Record<RunKind, StepId[]> = {
  smells: ['server', 'git', 'tools', 'begin', 'build', 'end', 'wait', 'results'],
  coverage: ['server', 'git', 'tools', 'build', 'test', 'results'],
  full: ['server', 'git', 'tools', 'begin', 'build', 'test', 'end', 'wait', 'results'],
};

export function stepsOf(kind: RunKind, changedScope: boolean): StepId[] {
  const list = STEPS[kind];
  const begin = list.indexOf('begin');
  return changedScope && begin >= 0 ? [...list.slice(0, begin), 'prebuild', ...list.slice(begin)] : list;
}

export interface RunSettings {
  baseBranch: string;
  pullRequestKey: string;
  dotnetPath: string;
  scannerPath: string;
  coverageTool: CoverageSetting;
  buildArguments: string[];
  testArguments: string[];
  scannerProperties: Record<string, string>;
  tokenTransport: TokenTransport;
  analysisTimeoutSeconds: number;
  keepScannerFiles: boolean;
  /** What counts as the pull request besides the branch commits (DESIGN.md "Staged changes"). */
  includeChanges: IncludeChanges;
  /** Scanner runs: build only the changed projects with the analyzers, or the whole solution (DESIGN.md "Build scope"). */
  buildScope: BuildScopeSetting;
  /** Changed scope: changed test projects are analyzed (`changed`) or left out (`never`). */
  analyzeTestProjects: TestProjectSetting;
}

export interface RunInput {
  kind: RunKind;
  solution: string;
  projectKey: string;
  token: string;
  settings: RunSettings;
  /**
   * Analyze without pull request parameters (a main branch analysis). Not offered in the UI: it
   * replaces the project's main analysis. Used by the live test against a local Community server,
   * which has no pull request analysis.
   */
  withoutPullRequest?: boolean;
  /** Local coverage: the threshold and exclusions read earlier in this session (cached by the caller). */
  policy?: CoveragePolicy;
  /** Local coverage, verification only: every line counts as new (compares with the server's overall coverage). */
  allLinesNew?: boolean;
}

export interface RunDependencies {
  client: SonarClient;
  runProcess: ProcessRunner;
  git?: GitRunner;
  logger: Logger;
  /** Called when a step starts (progress notification, status bar). */
  onStep?: (step: StepId, index: number, count: number, detail?: string) => void;
  /**
   * Uncommitted or untracked files that will not count as pull request changes with the effective
   * `includeChanges` mode: return false to stop. Without it the run continues with a warning.
   */
  confirmOutsideFiles?: (files: string[], mode: IncludeChanges) => Promise<boolean>;
  /** Called for every output line of a child process (already masked by the caller's logger). */
  onOutput?: (line: string) => void;
  /** Names that identify the code (projects), for the "outside the company" log redaction. */
  onIdentifiers?: (names: string[]) => void;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedIssue extends SonarIssue {
  /** Absolute local path, when the file was found. */
  localPath?: string;
}

export interface StepTiming {
  step: StepId;
  durationMs: number;
}

/** The local new-code coverage of a `coverage` run. */
export interface LocalCoverageSummary {
  counts: CoverageCounts;
  verdict: CoverageVerdict;
  files: { path: string; relativePath: string; metrics: FileMetrics }[];
  excluded: { relativePath: string; pattern: string; kind: 'exclusions' | 'coverageExclusions' }[];
  projectsWithoutCoverage: string[];
  newLinesOfCode: number;
  policy: CoveragePolicy;
  includeChanges: IncludeChanges;
  mergeBase: string;
  reportCount: number;
  allLinesNew?: boolean;
}

export interface RunResultSummary {
  kind: RunKind;
  startedAt: number;
  durationMs: number;
  solution: string;
  repository: string;
  projectKey: string;
  pullRequest: PullRequest;
  server: ServerInfo;
  serverUrl: string;
  /** The server's background task (scanner runs). */
  task?: CeTask;
  /** Code smells (scanner runs; empty for local coverage). */
  issues: ResolvedIssue[];
  issueTotal: number;
  issuesTruncated: boolean;
  gate?: GateStatus;
  measures?: Record<string, string>;
  tests?: TestSummary;
  testsExitCode?: number | null;
  coverageTool?: CoverageTool;
  /** Local coverage (`coverage` runs). */
  local?: LocalCoverageSummary;
  /** The temporary snapshot of a scanner run (`includeChanges`): how many files it added, or why it was skipped. */
  snapshot?: { mode: IncludeChanges; files: number; skipped?: string };
  /** Scanner runs: which projects were built with the analyzers, or why the whole solution was. */
  buildScope?: BuildScopeSummary;
  /** Scanner runs with pull request parameters: what the scanner said about its incremental analysis cache. */
  pullRequestCache?: PullRequestCache;
  /** Content stamps of the issue files at build time (repository-relative path), to tell when a file changed since. */
  sourceStamps?: Record<string, SourceStamp>;
  pullRequestUrl: string;
  issuesUrl: string;
  steps: StepTiming[];
  warnings: string[];
}

export interface BuildScopeSummary {
  scope: 'changed' | 'full';
  reason?: FullBuildReason;
  totalProjects: number;
  projects: PlannedProject[];
  skippedTests: PlannedProject[];
  ignoredFiles: { file: string; reason: string }[];
}

function scopeSummary(plan: BuildPlan): BuildScopeSummary {
  return { scope: plan.scope, reason: plan.reason, totalProjects: plan.totalProjects, projects: plan.projects, skippedTests: plan.skippedTests, ignoredFiles: plan.ignoredFiles.slice(0, 50) };
}

/** The plan in the output: analyzed projects with their reasons, or why everything is built. */
export function logPlan(plan: BuildPlan, logger: Logger): void {
  if (plan.scope === 'full') {
    logger.info(`Build scope: full solution build with the analyzers, because ${describeReason(plan.reason ?? { code: 'setting' })}.`);
    return;
  }
  logger.info(`Build scope: changed — ${plan.projects.length} of ${plan.totalProjects} projects get the analyzers (${plan.changedFileCount} changed file(s)), in ${plan.layers.length} layer(s):`);
  for (const project of plan.projects) {
    const shown = project.changedFiles.slice(0, 5).join(', ') + (project.changedFiles.length > 5 ? `, … (${project.changedFiles.length})` : '');
    logger.info(`  [${project.layer + 1}] ${project.name}${project.test ? ' (test project)' : ''}: ${shown}`);
  }
  for (const project of plan.skippedTests) {
    logger.info(`  skipped test project ${project.name} (foreshock.analyzeTestProjects is "never"): ${project.changedFiles.slice(0, 5).join(', ')}`);
  }
  for (const item of plan.ignoredFiles.slice(0, 20)) {
    logger.info(`  not in any project, ignored (${item.reason}): ${item.file}`);
  }
}

export const COVERAGE_METRICS = ['coverage', 'new_coverage', 'new_lines_to_cover', 'new_uncovered_lines', 'new_line_coverage', 'new_branch_coverage', 'new_conditions_to_cover', 'new_uncovered_conditions'];

/** The local file of an issue: its path below the solution folder, the repository root or the scanner's folder. */
export function resolveIssuePaths(issues: readonly SonarIssue[], roots: readonly string[], exists: (file: string) => boolean = fs.existsSync): ResolvedIssue[] {
  const uniqueRoots = [...new Set(roots.map((r) => path.resolve(r)))];
  return issues.map((issue) => {
    if (!issue.path) {
      return { ...issue };
    }
    const relative = issue.path.split('/').join(path.sep);
    for (const root of uniqueRoots) {
      const candidate = path.join(root, relative);
      if (exists(candidate)) {
        return { ...issue, localPath: candidate };
      }
    }
    return { ...issue };
  });
}

/** Removes the scanner's work folder: while it exists, later builds in this folder are still instrumented. */
export function removeScannerFolder(workingDirectory: string, logger: Logger): void {
  const folder = path.join(workingDirectory, '.sonarqube');
  try {
    if (fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      logger.info(`Removed ${folder} (set foreshock.keepScannerFiles to keep it).`);
    }
  } catch (error) {
    logger.warn(`Could not remove ${folder}: ${(error as Error).message}`);
  }
}

/** Reads the coverage threshold and exclusions from the server (read-only). Failures leave a problem, not an error. */
export async function readCoveragePolicy(client: SonarClient, projectKey: string, scannerProperties: Record<string, string>, logger: Logger, signal?: AbortSignal): Promise<CoveragePolicy> {
  let gate: GateDefinition | undefined;
  let settings = new Map<string, string | string[]>();
  const problems: string[] = [];
  try {
    gate = await client.projectGate(projectKey, signal);
  } catch (error) {
    problems.push(`the quality gate could not be read (${(error as Error).message})`);
  }
  try {
    settings = await client.settingValues(projectKey, POLICY_SETTING_KEYS, signal);
  } catch (error) {
    problems.push(`the exclusions could not be read (${(error as Error).message})`);
  }
  const policy = buildPolicy(gate, settings, scannerProperties, problems.length > 0 ? problems.join('; ') : undefined);
  logger.info(
    `Coverage policy: gate ${policy.gateName ?? '?'}; conditions ${policy.conditions.map((c) => `${c.metric} ${c.op} ${c.threshold}`).join(', ') || 'none on new-code coverage'}${policy.otherCoverageConditions.length ? `; not evaluated for pull requests: ${policy.otherCoverageConditions.join(', ')}` : ''}; sonar.exclusions ${policy.exclusions.join(',') || '(none)'} (${policy.exclusionSource.exclusions}); sonar.coverage.exclusions ${policy.coverageExclusions.join(',') || '(none)'} (${policy.exclusionSource.coverageExclusions}); ignoreSmallChanges ${policy.ignoreSmallChanges}.`,
  );
  if (policy.problem) {
    logger.warn(`Coverage policy: ${policy.problem}.`);
  }
  return policy;
}

/**
 * One run (see RunKind): preflight checks, then either the scanner flow (begin, build, [tests],
 * end, wait for the server, results) or the local coverage flow (build, tests, computation).
 * Throws ForeshockError.
 */
export async function runAnalysis(input: RunInput, deps: RunDependencies, signal: AbortSignal): Promise<RunResultSummary> {
  const { client, settings } = { ...deps, settings: input.settings };
  // The token never reaches the log, whatever the caller's logger does.
  const logger = maskingLogger(deps.logger, () => [input.token]);
  const git = deps.git ?? runGit;
  const env = deps.env ?? process.env;
  const kind = input.kind;
  const scannerRun = kind !== 'coverage';
  const withTests = kind !== 'smells';
  let steps = STEPS[kind];
  const timings: StepTiming[] = [];
  const warnings: string[] = [];
  const started = Date.now();
  const workingDirectory = path.dirname(input.solution);
  let stepStarted = Date.now();
  let currentStep: StepId | undefined;
  let begun = false;
  let localResults: string | undefined;
  let pullRequestCache: PullRequestCache | undefined;

  const closeStep = () => {
    if (currentStep) {
      timings.push({ step: currentStep, durationMs: Date.now() - stepStarted });
      logger.info(`Step "${currentStep}" took ${formatDuration(Date.now() - stepStarted)}.`);
    }
  };
  const step = (id: StepId, detail?: string) => {
    closeStep();
    currentStep = id;
    stepStarted = Date.now();
    logger.info(`── Step ${steps.indexOf(id) + 1}/${steps.length}: ${id}${detail ? ` (${detail})` : ''}`);
    deps.onStep?.(id, steps.indexOf(id), steps.length, detail);
  };
  const warn = (message: string) => {
    warnings.push(message);
    logger.warn(message);
  };
  const checkCancelled = () => {
    if (signal.aborted) {
      throw new ForeshockError('cancelled', 'Cancelled.');
    }
  };
  const api = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (signal.aborted) {
        throw new ForeshockError('cancelled', 'Cancelled.');
      }
      throw fromApiError(error, client.serverUrl);
    }
  };
  const run = async (command: string, args: string[], runEnv: NodeJS.ProcessEnv, name: string): Promise<RunResult> => {
    logger.info(`> ${formatCommand(command, args)}`);
    logger.info(`  (in ${workingDirectory})`);
    const result = await deps.runProcess({ command, args, cwd: workingDirectory, env: runEnv, signal, onLine: (line) => deps.onOutput?.(maskSecrets(line, [input.token])) });
    logger.info(`  ${name} exited with ${result.cancelled ? 'cancellation' : result.spawnError ? `spawn error: ${result.spawnError.message}` : `code ${result.exitCode}`} after ${formatDuration(result.durationMs)}.`);
    if (result.cancelled) {
      throw new ForeshockError('cancelled', 'Cancelled.');
    }
    if (result.spawnError) {
      const code = (result.spawnError as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && command === settings.dotnetPath) {
        throw new ForeshockError('dotnetMissing', `"${command}" was not found. Install the .NET SDK or set foreshock.dotnetPath.`, [command]);
      }
      throw new ForeshockError('scannerFailed', `${name} could not start: ${result.spawnError.message}`, [name, result.spawnError.message]);
    }
    return result;
  };

  try {
    // 1. Server: reachable, up, supported, token valid, edition with pull request analysis.
    //    Local coverage only reads the gate's threshold and the exclusions (cached per session).
    step('server');
    let server: ServerInfo = {};
    let policy = input.policy;
    if (scannerRun || !policy) {
      server = await api(() => client.serverInfo(signal));
      logger.info(`Server ${client.serverUrl}: version ${server.version?.raw ?? 'unknown'}, edition ${server.edition ?? 'unknown'}, status ${server.status ?? 'unknown'}, issue mode ${server.mode ?? 'n/a'}.`);
      if (server.status && server.status !== 'UP') {
        throw new ForeshockError('serverNotUp', `The server is not ready (status ${server.status}).`, [server.status]);
      }
      if (!isSupported(server.version)) {
        throw new ForeshockError('serverTooOld', `SonarQube ${server.version?.raw} is older than 9.9, which Foreshock needs.`, [server.version?.raw ?? '?']);
      }
      if (!(await api(() => client.validateToken(signal)))) {
        throw new ForeshockError('badToken', 'The server says the token is not valid (api/authentication/validate).');
      }
    }
    const caps = client.capabilities;
    if (scannerRun) {
      logger.info(`API adaptation: auth ${caps.auth}, token property ${caps.tokenProperty}, issue filter ${caps.impacts ? 'impactSoftwareQualities=MAINTAINABILITY' : 'types=CODE_SMELL'}, ${caps.issueStatuses ? 'issueStatuses=OPEN,CONFIRMED' : 'resolved=false'}, JRE provisioning ${caps.jreProvisioning}.`);
      if (server.edition === 'community' && !input.withoutPullRequest) {
        throw new ForeshockError('communityEdition', 'The server is a Community edition/build: it has no pull request analysis.', [client.serverUrl]);
      }
    } else if (policy) {
      logger.info(`Coverage policy of this session: gate ${policy.gateName ?? '?'} (read earlier; reload the window to read it again).`);
    } else {
      policy = await readCoveragePolicy(client, input.projectKey, settings.scannerProperties, logger, signal);
      if (policy.problem) {
        warnings.push(`Coverage rule: ${policy.problem}.`);
      }
    }
    checkCancelled();

    // 2. Git: branch, base branch available locally, what counts as the pull request.
    step('git');
    if (!(await gitVersion(git, workingDirectory))) {
      throw new ForeshockError('gitMissing', 'git was not found on PATH.');
    }
    const repository = await repositoryRoot(workingDirectory, git);
    if (!repository) {
      throw new ForeshockError('notGitRepository', `${workingDirectory} is not inside a git repository.`, [workingDirectory]);
    }
    const branch = await currentBranch(repository, git);
    if (!branch) {
      throw new ForeshockError('detachedHead', 'HEAD is detached: check out a branch first.');
    }
    const base = settings.baseBranch.trim() || 'master';
    const baseRef = await resolveBaseRef(repository, base, git);
    if (!baseRef) {
      throw new ForeshockError('baseBranchMissing', `The base branch "${base}" is not available locally (looked in refs/heads, refs/remotes/upstream, refs/remotes/origin).`, [base]);
    }
    if (branch === base) {
      warnings.push(`You are on the base branch "${base}" itself: the pull request has no changes.`);
    }
    const pullRequest: PullRequest = { key: settings.pullRequestKey.trim() || defaultPullRequestKey(branch), branch, base };
    const facts = await gitSnapshot(repository, baseRef, git);
    const headSha = await gitText(git, ['rev-parse', '--verify', 'HEAD'], repository);
    logger.info(`Repository ${repository}: branch ${branch} at ${facts.head ?? '?'}, base ${base} (${baseRef}), ${facts.ahead ?? '?'} commit(s) ahead, ${facts.changedFiles ?? '?'} file(s) with uncommitted changes.`);
    if (input.withoutPullRequest) {
      logger.warn('Analysis WITHOUT pull request parameters (main branch analysis; test mode).');
    }
    const prKey = input.withoutPullRequest ? undefined : pullRequest.key;
    let includeChanges: IncludeChanges = settings.includeChanges;
    if (scannerRun && includeChanges !== 'committed') {
      const blocker = await snapshotBlocker(repository, git);
      if (blocker) {
        warn(`Uncommitted changes cannot be included in this analysis because ${blocker}: only the branch commits count as the pull request.`);
        includeChanges = 'committed';
      }
    }
    logger.info(`Changes included besides the branch commits: ${includeChanges === 'committed' ? 'none (committed)' : includeChanges === 'staged' ? 'staged changes (staged)' : 'all uncommitted changes and untracked files (all)'}.`);
    const scope = await pullRequestScope(repository, base, baseRef, git);
    logger.info(`Merge base with ${baseRef}: ${scope.mergeBase ?? 'none'}.`);
    if (!scope.mergeBase) {
      if (!scannerRun) {
        throw new ForeshockError('baseBranchMissing', `HEAD and ${base} have no common history, so the new lines cannot be computed.`, [base]);
      }
      warn(`HEAD and ${base} have no common history (shallow clone or unrelated branches): the server cannot tell which lines changed.`);
    }
    if (scope.shallow && scannerRun) {
      warn('This is a shallow clone: the scanner skips blame information. Fetch the full history (git fetch --unshallow).');
    }
    if (scope.localBaseBehind) {
      warn(`Your local ${base} is ${scope.localBaseBehind} commit(s) behind origin/${base}, and the scanner compares with the local one: more lines may count as changed. Update it (git fetch origin ${base}:${base}).`);
    }
    const left = includeChanges === 'committed' ? scope.outsideBranch : includeChanges === 'staged' ? scope.notStaged : [];
    if (left.length > 0 && !input.withoutPullRequest) {
      const shown = left.slice(0, 20).join(', ') + (left.length > 20 ? ', …' : '');
      logger.warn(`${left.length} changed file(s) do not count as pull request changes (${includeChanges === 'staged' ? 'not staged' : 'not committed'}): ${shown}`);
      if (deps.confirmOutsideFiles && !(await deps.confirmOutsideFiles(left, includeChanges))) {
        throw new ForeshockError('cancelled', includeChanges === 'staged' ? 'Stopped: stage the changes first (git add).' : 'Stopped: commit the changes first (no push needed).');
      }
      warnings.push(`${left.length} changed file(s) are not part of this ${scannerRun ? 'analysis' : 'coverage'} (${includeChanges === 'staged' ? 'stage' : 'commit'} them to include them): ${shown}`);
    }
    if (scannerRun) {
      logger.info(`Pull request analysis: key ${pullRequest.key}, branch ${pullRequest.branch}, base ${pullRequest.base}; project ${input.projectKey}.`);
      if (!(await api(() => client.projectExists(input.projectKey, signal)))) {
        warn(`Project "${input.projectKey}" was not found on the server (or the token cannot browse it). The analysis creates it only if the token may create projects.`);
      }
    }
    checkCancelled();

    // 3. Tools: the scanner, Java when the server cannot provide one, the coverage tool.
    step('tools');
    const tools = await lookupTools({ dotnetPath: settings.dotnetPath, scannerPath: settings.scannerPath, cwd: workingDirectory, run: deps.runProcess, signal }).catch((error: NodeJS.ErrnoException) => {
      if (signal.aborted) {
        throw new ForeshockError('cancelled', 'Cancelled.');
      }
      if (error.code === 'ENOENT') {
        throw new ForeshockError('dotnetMissing', `"${settings.dotnetPath}" was not found. Install the .NET SDK or set foreshock.dotnetPath.`, [settings.dotnetPath]);
      }
      throw error;
    });
    let scanner: ScannerInvocation | undefined;
    let tokenProperty = caps.tokenProperty;
    if (scannerRun) {
      if (!tools.scanner) {
        throw new ForeshockError(
          'scannerMissing',
          settings.scannerPath.trim()
            ? `foreshock.scannerPath (${settings.scannerPath}) is not SonarScanner.MSBuild.dll/.exe or a folder containing it.`
            : 'SonarScanner for .NET (dotnet-sonarscanner) is not installed as a global or local dotnet tool.',
          [settings.scannerPath],
          `Looked at: ${tools.tried.join('; ')}`,
        );
      }
      scanner = tools.scanner;
      logger.info(`Scanner: ${formatCommand(scanner.command, scanner.prefix)} (${scanner.source}${scanner.version ? `, version ${scanner.version.raw}` : ''}).`);
      if (tokenProperty === 'sonar.token' && !scannerSupportsTokenProperty(scanner.version)) {
        tokenProperty = 'sonar.login';
        logger.info(`Scanner ${scanner.version?.raw} predates sonar.token; using sonar.login.`);
      }
      const jreFromServer = caps.jreProvisioning && scannerProvisionsJre(scanner.version);
      if (!jreFromServer) {
        const java = javaAvailable(env);
        if (!java) {
          throw new ForeshockError(
            'javaMissing',
            `The scanner needs Java: the server (${server.version?.raw ?? '?'}) or the scanner (${scanner.version?.raw ?? '?'}) cannot provide one, and no java was found in JAVA_HOME or PATH.`,
          );
        }
        logger.info(`Java: ${java}`);
      } else {
        logger.info('Java: provided by the server (JRE auto-provisioning).');
      }
    }

    const projectFiles = solutionProjects(input.solution);
    deps.onIdentifiers?.(projectNames(projectFiles));
    // Scanner runs write test results below .sonarqube (removed after the run); the local run uses a
    // temporary folder, so it never creates .sonarqube (which would instrument later builds).
    const resultsDirectory = scannerRun ? path.join(workingDirectory, '.sonarqube', 'foreshock-tests') : fs.mkdtempSync(path.join(os.tmpdir(), 'foreshock-coverage-'));
    if (!scannerRun) {
      localResults = resultsDirectory;
    }
    let coverageTool: CoverageTool | undefined;
    let testProjects: string[] = [];
    let testRun: TestPlan | undefined;
    if (withTests) {
      const decision = await decideCoverage(settings.coverageTool, input.solution, async () => scannerRun && tools.dotnetCoverage, repository);
      coverageTool = decision.tool;
      testProjects = decision.testProjects;
      logger.info(`Coverage: ${decision.tool}. ${decision.reason}`);
      logger.info(`Test projects: ${decision.testProjects.map((p) => path.basename(p)).join(', ') || 'none'}.`);
      if (!scannerRun && decision.tool !== 'coverlet') {
        throw new ForeshockError(
          'localCoverageUnavailable',
          `The local coverage needs coverlet.collector in the test projects (coverage tool: ${decision.tool}). ${decision.reason}`,
          [settings.coverageTool],
        );
      }
      if (decision.tool === 'coverlet' && decision.withoutCoverlet.length > 0) {
        warn(`These test projects do not reference coverlet.collector, so the code they test is not measured: ${decision.withoutCoverlet.map((p) => path.basename(p)).join(', ')}.`);
      }
      if (decision.tool === 'none') {
        warn('No coverage is collected (see the output). A coverage condition of the quality gate will have no value or fail.');
      }
      testRun = testPlan({ dotnetPath: settings.dotnetPath, solution: input.solution, tool: decision.tool, resultsDirectory, buildArguments: settings.buildArguments, testArguments: settings.testArguments });
    }
    // Build scope of the scanner runs: the changed projects only, or the whole solution.
    let plan: BuildPlan | undefined;
    let graph: ProjectGraph | undefined;
    let changed: ChangedFile[] = [];
    if (scannerRun) {
      if (scope.mergeBase) {
        changed = await changedFiles(repository, scope.mergeBase, includeChanges, git).catch((error: Error) => {
          logger.warn(`Changed files could not be listed: ${error.message}`);
          return [];
        });
      }
      if (settings.buildScope === 'full') {
        plan = fullPlan({ code: 'setting' }, undefined, changed);
      } else if (!scope.mergeBase) {
        plan = fullPlan({ code: 'noMergeBase' }, undefined, changed);
      } else {
        try {
          graph = loadProjectGraph(input.solution);
          plan = planBuild({ graph, files: changed, repository, testProjects: settings.analyzeTestProjects });
        } catch (error) {
          plan = fullPlan({ code: 'graph', message: (error as Error).message }, undefined, changed);
        }
      }
      logPlan(plan, logger);
      steps = stepsOf(kind, plan.scope === 'changed');
    }

    if (!scannerRun && fs.existsSync(path.join(workingDirectory, '.sonarqube'))) {
      warn(`${path.join(workingDirectory, '.sonarqube')} exists (left by a scanner run with foreshock.keepScannerFiles): while it exists, builds in this folder run the Sonar analyzers too. Delete it for a faster build.`);
    }
    checkCancelled();

    // 4. Scanner begin.
    // Incremental PR analysis: the scanner downloads the base branch's cache and skips unchanged
    // files; the cache keys are relative to this base path (CI on Azure Pipelines: the sources
    // directory, the repository root). foreshock.scannerProperties can override it.
    const cacheProperties: Record<string, string> = scannerRun && !input.withoutPullRequest ? { 'sonar.pullrequest.cache.basePath': repository } : {};
    const scannerSettings = {
      projectKey: input.projectKey,
      serverUrl: client.serverUrl,
      token: input.token,
      tokenProperty,
      tokenTransport: settings.tokenTransport,
      pullRequest: input.withoutPullRequest ? undefined : pullRequest,
      properties: { ...cacheProperties, ...settings.scannerProperties, ...(testRun?.properties ?? {}) },
      // The analysis belongs to the branch's HEAD, also when `end` runs on a temporary snapshot.
      revision: headSha,
    };
    const scanEnv = scannerEnvironment(env, scannerSettings);

    // 4a. Changed scope: a normal incremental build without the scanner first, so every project the
    //     changed ones reference has current outputs (cheap when up to date).
    const failBuild = (output: string, exitCode: number | null): never => {
      if (looksLikeMissingRestore(output)) {
        throw new ForeshockError('restoreNeeded', 'The build needs restored packages: run "dotnet restore" once (Foreshock builds with --no-restore).', [input.solution]);
      }
      const errors = buildErrors(output);
      throw new ForeshockError('buildFailed', `The build failed (exit code ${exitCode}).`, [String(errors.length)], errors.join('\n'));
    };
    if (plan?.scope === 'changed') {
      step('prebuild', 'no analyzers');
      if (fs.existsSync(path.join(workingDirectory, '.sonarqube'))) {
        // A leftover scanner folder would instrument this build; begin recreates it.
        removeScannerFolder(workingDirectory, logger);
      }
      const normal = buildCommand(settings.dotnetPath, input.solution, settings.buildArguments, true);
      const prebuilt = await run(normal.command, normal.args, dotnetEnvOnly(env), 'dotnet build (normal)');
      if (prebuilt.exitCode !== 0) {
        if (looksLikeMissingRestore(prebuilt.output) || buildErrors(prebuilt.output).some((e) => /error (CS|BC|FS)\d+/i.test(e))) {
          failBuild(prebuilt.output, prebuilt.exitCode);
        }
        plan = fullPlan({ code: 'prebuildFailed', exitCode: prebuilt.exitCode }, graph, changed);
        warn(`Building the whole solution with the analyzers: ${describeReason(plan.reason as FullBuildReason)}.`);
      }
    }

    if (scanner) {
      step('begin');
      logger.info(`Token passed via ${settings.tokenTransport === 'environment' ? 'the environment (SONARQUBE_SCANNER_PARAMS)' : `the ${tokenProperty} argument (masked here)`}.`);
      begun = true;
      const begin = await run(scanner.command, beginArgs(scanner, scannerSettings), scanEnv, 'scanner begin');
      if (begin.exitCode !== 0) {
        throw classifyScannerOutput('begin', begin.output, client.serverUrl) ?? new ForeshockError('scannerFailed', `The scanner's begin step failed (exit code ${begin.exitCode}).`, ['begin', String(begin.exitCode)]);
      }
      if (scannerSettings.pullRequest) {
        pullRequestCache = parsePullRequestCache(begin.output);
        logger.info(`Incremental PR analysis (scanner): ${describeCache(pullRequestCache)}.`);
      }
    }

    // 5. Build without restore: the changed projects (with the analyzers), or the whole solution.
    const sourceStamps = scannerRun ? stampFiles(changed) : {};
    if (plan?.scope === 'changed') {
      step('build', `${plan.projects.length} of ${plan.totalProjects} projects`);
      const traversal = path.join(workingDirectory, '.sonarqube', 'foreshock', 'changed-projects.proj');
      fs.mkdirSync(path.dirname(traversal), { recursive: true });
      fs.writeFileSync(traversal, traversalProject(plan.layers, input.solution));
      logger.info(`Building ${plan.projects.map((p) => p.name).join(', ')} with BuildProjectReferences=false in ${plan.layers.length} layer(s) (${traversal}).`);
      const partial = await run(settings.dotnetPath, ['build', traversal, '--no-restore', '-nologo', ...settings.buildArguments], scanEnv, 'dotnet build (changed projects)');
      let fallback: FullBuildReason | undefined;
      if (partial.exitCode !== 0) {
        if (looksLikeMissingRestore(partial.output)) {
          failBuild(partial.output, partial.exitCode);
        }
        fallback = { code: 'changedBuildFailed', exitCode: partial.exitCode };
      } else {
        const missing = missingAnalyses(plan, path.join(workingDirectory, '.sonarqube'));
        if (missing.length > 0) {
          fallback = { code: 'notAnalyzed', projects: missing };
        }
      }
      if (fallback) {
        plan = fullPlan(fallback, graph, changed);
        warn(`Building the whole solution with the analyzers: ${describeReason(fallback)}.`);
      }
    } else {
      step('build');
    }
    if (plan?.scope !== 'changed') {
      const build = buildCommand(settings.dotnetPath, input.solution, settings.buildArguments, !scannerRun);
      const built = await run(build.command, build.args, scannerRun ? scanEnv : dotnetEnvOnly(env), 'dotnet build');
      if (built.exitCode !== 0) {
        failBuild(built.output, built.exitCode);
      }
    }

    // 6. Tests with coverage: one `dotnet test` on the solution.
    let tests: TestSummary | undefined;
    let testsExitCode: number | null | undefined;
    if (testRun) {
      step('test', coverageTool);
      fs.rmSync(resultsDirectory, { recursive: true, force: true });
      const tested = await run(testRun.command.command, testRun.command.args, dotnetEnvOnly(env), coverageTool === 'dotnet-coverage' ? 'dotnet-coverage' : 'dotnet test');
      testsExitCode = tested.exitCode;
      tests = parseTestSummary(tested.output);
      if (tests) {
        logger.info(`Tests: ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped (${tests.total} total).`);
      }
      if (tested.exitCode !== 0) {
        if (!tests || tests.total === 0) {
          if (looksLikeMissingRestore(tested.output)) {
            throw new ForeshockError('restoreNeeded', 'The test run needs restored packages: run "dotnet restore" once.', [input.solution]);
          }
          throw new ForeshockError('testsFailedToRun', `dotnet test failed before running tests (exit code ${tested.exitCode}).`, [String(tested.exitCode)], tested.output.split(/\r?\n/).slice(-25).join('\n'));
        }
        warn(`${tests.failed} test(s) failed. Coverage is still ${scannerRun ? 'sent' : 'computed'}; failed tests may lower it.`);
      }
      const reports = listFiles(resultsDirectory).filter((f) => /coverage\.(opencover\.)?xml$/i.test(f));
      logger.info(`Coverage reports: ${reports.length > 0 ? reports.join(', ') : 'none found'}.`);
      if (coverageTool !== 'none' && reports.length === 0) {
        warn(`No coverage report was written under ${resultsDirectory}. The coverage condition will have no value.`);
      }
    }

    if (!scannerRun) {
      // Local coverage: new lines from git, reports from this run, the server's formula.
      step('results');
      const activePolicy = policy as CoveragePolicy;
      const mergeBase = scope.mergeBase as string;
      const newCode = await computeNewCode(repository, mergeBase, includeChanges, git).catch((error: Error) => {
        throw new ForeshockError('scannerFailed', error.message, ['git diff', error.message]);
      });
      const local = computeLocalCoverage({
        repository,
        solution: input.solution,
        projects: projectFiles,
        testProjects,
        newCode,
        reports: findOpenCoverReports(resultsDirectory),
        policy: activePolicy,
        allLinesNew: input.allLinesNew,
      });
      const verdict = evaluateCoverage(local.counts, activePolicy, local.newLinesOfCode);
      const c = local.counts;
      logger.info(
        `New-code coverage (local, ${includeChanges}, merge base ${mergeBase}): lines to cover ${c.coverableLines}, uncovered ${c.coverableLines - c.coveredLines}, conditions to cover ${c.conditions}, uncovered ${c.conditions - c.coveredConditions}; about ${local.newLinesOfCode} new lines of code; ${local.reportCount} report(s).`,
      );
      for (const condition of verdict.conditions) {
        logger.info(`  ${condition.passed ? 'OK' : 'ERROR'} ${condition.metric} ${condition.actualTenths === undefined ? 'n/a' : (condition.actualTenths / 10).toFixed(1)} (required >= ${condition.threshold}${condition.needed > 0 ? `, ${condition.needed} more to cover` : ''})`);
      }
      logger.info(`Coverage rule: ${verdict.status}.`);
      for (const file of local.files) {
        logger.info(`  ${file.relativePath}: uncovered ${file.metrics.uncoveredLines.join(',') || '-'}; partly covered ${file.metrics.partialLines.map((p) => `${p.line} (${p.covered}/${p.total})`).join(',') || '-'}`);
      }
      for (const item of local.excluded) {
        logger.info(`  excluded by ${item.kind === 'exclusions' ? 'sonar.exclusions' : 'sonar.coverage.exclusions'} ${item.pattern}: ${item.relativePath}`);
      }
      if (local.projectsWithoutCoverage.length > 0) {
        warn(`No test project covers ${local.projectsWithoutCoverage.map((p) => path.basename(p)).join(', ')}: the server counts their new executable lines as uncovered, the local figure cannot see them.`);
      }
      closeStep();
      const result: RunResultSummary = {
        kind,
        startedAt: started,
        durationMs: Date.now() - started,
        solution: input.solution,
        repository,
        projectKey: input.projectKey,
        pullRequest,
        server,
        serverUrl: client.serverUrl,
        issues: [],
        issueTotal: 0,
        issuesTruncated: false,
        tests,
        testsExitCode,
        coverageTool,
        local: { ...local, verdict, policy: activePolicy, includeChanges, mergeBase, allLinesNew: input.allLinesNew },
        pullRequestUrl: client.pullRequestUrl(input.projectKey, prKey),
        issuesUrl: client.issuesUrl(input.projectKey, prKey),
        steps: timings,
        warnings,
      };
      logger.info(`Done in ${formatDuration(result.durationMs)}: coverage rule ${verdict.status}.`);
      return result;
    }

    // 7. Scanner end (uploads the analysis), on a temporary snapshot of the staged (or all) changes.
    step('end');
    let snapshot: ActiveSnapshot | undefined;
    let snapshotInfo: RunResultSummary['snapshot'];
    if (includeChanges !== 'committed') {
      const outcome = await createSnapshot({ repository, mode: includeChanges, exclude: [path.relative(repository, path.join(workingDirectory, '.sonarqube'))], run: git, logger });
      snapshot = outcome.snapshot;
      snapshotInfo = outcome.skipped ? { mode: includeChanges, files: 0, skipped: outcome.skipped } : { mode: includeChanges, files: outcome.snapshot?.files.length ?? 0 };
      if (outcome.skipped) {
        logger.info(`No snapshot: ${outcome.skipped}.`);
      }
    }
    let end: RunResult;
    try {
      end = await run((scanner as ScannerInvocation).command, endArgs(scanner as ScannerInvocation, scannerSettings), scanEnv, 'scanner end');
    } finally {
      if (snapshot) {
        const restored = await restoreSnapshot(repository, snapshot.marker, snapshot.markerFile, logger, git).catch((error: Error) => ({ restored: false as const, reason: error.message }));
        if (!restored.restored) {
          warn(`HEAD was not restored after the analysis (${restored.reason}). Your branch is ${snapshot.marker.originalRef ?? 'detached'} at ${snapshot.marker.originalSha}; the marker ${snapshot.markerFile} stays until you resolve it.`);
        }
      }
    }
    if (end.exitCode !== 0) {
      throw classifyScannerOutput('end', end.output, client.serverUrl) ?? new ForeshockError('scannerFailed', `The scanner's end step failed (exit code ${end.exitCode}).`, ['end', String(end.exitCode)]);
    }
    const report = readReportTask(workingDirectory);
    const taskId = report.task?.ceTaskId ?? ceTaskIdFromOutput(end.output);
    if (!taskId) {
      throw new ForeshockError('reportTaskMissing', `The scanner finished but wrote no report-task.txt below ${path.join(workingDirectory, '.sonarqube')}.`, [workingDirectory]);
    }
    logger.info(`Report task: ${report.file ?? '(from the scanner output)'}; ceTaskId ${taskId}${report.task?.dashboardUrl ? `; dashboard ${report.task.dashboardUrl}` : ''}.`);

    // 8. Wait for the server to process the analysis.
    step('wait');
    const task = await api(() =>
      client.waitForTask(taskId, {
        signal,
        timeoutMs: settings.analysisTimeoutSeconds * 1000,
        onStatus: (status) => logger.info(`Background task ${taskId}: ${status}`),
      }),
    );
    if (prKey && task.pullRequest && task.pullRequest !== prKey) {
      logger.warn(`The background task belongs to pull request ${task.pullRequest}, not ${prKey}.`);
    }
    for (const warning of task.warnings) {
      warnings.push(`Server: ${warning}`);
      logger.warn(`Server warning: ${warning}`);
    }
    if (task.status === 'FAILED' || task.status === 'CANCELED') {
      throw new ForeshockError('analysisFailed', `The server could not process the analysis (${task.status}): ${task.errorMessage ?? 'no message'}`, [task.status, task.errorMessage ?? '']);
    }
    if (task.status !== 'SUCCESS') {
      throw new ForeshockError('analysisTimeout', `The server did not finish the analysis within ${settings.analysisTimeoutSeconds} s (status ${task.status}).`, [String(settings.analysisTimeoutSeconds), task.status]);
    }

    // 9. Results.
    step('results');
    const page: IssuePage = await api(() => client.pullRequestCodeSmells(input.projectKey, prKey, { signal }));
    const issues = resolveIssuePaths(page.issues, [workingDirectory, repository]);
    logger.info(`Code smells: ${page.total}${page.truncated ? ` (showing ${issues.length})` : ''}.`);
    const unresolved = issues.filter((i) => i.path && !i.localPath);
    if (unresolved.length > 0) {
      logger.warn(`${unresolved.length} issue file(s) not found locally, e.g. ${unresolved[0].path}.`);
    }
    let gate: GateStatus | undefined;
    let measures: Record<string, string> | undefined;
    if (kind === 'full') {
      gate = await api(() => client.pullRequestGate(input.projectKey, prKey, signal, task.analysisId));
      logger.info(`Quality gate: ${gate.status}${gate.ignoredConditions ? ' (some conditions ignored: small change)' : ''}.`);
      for (const c of gate.conditions) {
        logger.info(`  ${c.status.padEnd(8)} ${c.metricKey} ${c.comparator} ${c.errorThreshold ?? '?'} (actual ${c.actualValue ?? 'none'})`);
      }
      measures = Object.fromEntries(await api(() => client.pullRequestMeasures(input.projectKey, prKey, COVERAGE_METRICS, signal)));
      logger.info(`Measures: ${Object.entries(measures).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}.`);
    }
    closeStep();

    const result: RunResultSummary = {
      kind,
      startedAt: started,
      durationMs: Date.now() - started,
      solution: input.solution,
      repository,
      projectKey: input.projectKey,
      pullRequest,
      server,
      serverUrl: client.serverUrl,
      task,
      issues,
      issueTotal: page.total,
      issuesTruncated: page.truncated,
      gate,
      measures,
      tests,
      testsExitCode,
      coverageTool,
      snapshot: snapshotInfo,
      buildScope: plan ? scopeSummary(plan) : undefined,
      pullRequestCache,
      sourceStamps: issueStamps(issues, repository, sourceStamps),
      pullRequestUrl: client.pullRequestUrl(input.projectKey, prKey),
      issuesUrl: client.issuesUrl(input.projectKey, prKey),
      steps: timings,
      warnings,
    };
    logger.info(`Timings: ${timings.map((t) => `${t.step} ${formatDuration(t.durationMs)}`).join(', ')}; build scope ${plan?.scope === 'changed' ? `changed (${plan.projects.length} of ${plan.totalProjects} projects)` : `full (${describeReason(plan?.reason ?? { code: 'setting' })})`}.`);
    logger.info(`Done in ${formatDuration(result.durationMs)}: ${page.total} code smell(s)${gate ? `, quality gate ${gate.status}` : ''}. ${result.pullRequestUrl}`);
    return result;
  } catch (error) {
    const failure = signal.aborted ? new ForeshockError('cancelled', 'Cancelled.') : error instanceof ForeshockError ? error : fromApiError(error, client.serverUrl);
    logger.error(`Failed in step "${currentStep ?? '?'}" [${failure.code}]: ${failure.message}`);
    if (failure.detail) {
      logger.error(failure.detail);
    }
    throw failure;
  } finally {
    if (begun && !settings.keepScannerFiles) {
      removeScannerFolder(workingDirectory, logger);
    }
    if (localResults) {
      fs.rmSync(localResults, { recursive: true, force: true });
    }
  }
}

function describeCache(cache: PullRequestCache): string {
  switch (cache.status) {
    case 'used':
      return `${cache.unchanged} of ${cache.total} files unchanged since the base branch's analysis (their analysis is skipped)${cache.basePath ? `; base path ${cache.basePath}` : ''}`;
    case 'empty':
      return 'the base branch has no analysis cache on the server (a full analysis is performed)';
    case 'disabled':
      return `disabled (${cache.lines.join(' ')})`;
    case 'error':
      return `the cache could not be read (${cache.lines.join(' ')})`;
    default:
      return 'the scanner did not report on it';
  }
}

/** Content stamps of the changed files right before the analyzed build. */
function stampFiles(files: readonly ChangedFile[]): Record<string, SourceStamp> {
  const stamps: Record<string, SourceStamp> = {};
  for (const file of files) {
    if (file.deleted) {
      continue;
    }
    try {
      stamps[file.relativePath] = stampOf(fs.readFileSync(file.path, 'utf8'));
    } catch {
      // Unreadable or a folder (submodule): no stamp.
    }
  }
  return stamps;
}

/** The stamps of the files that have issues (others are dropped; a file without a build-time stamp is stamped now). */
function issueStamps(issues: readonly ResolvedIssue[], repository: string, stamps: Record<string, SourceStamp>): Record<string, SourceStamp> {
  const result: Record<string, SourceStamp> = {};
  for (const issue of issues) {
    if (!issue.localPath) {
      continue;
    }
    const relative = path.relative(repository, issue.localPath).split(path.sep).join('/');
    if (result[relative]) {
      continue;
    }
    if (stamps[relative]) {
      result[relative] = stamps[relative];
      continue;
    }
    try {
      result[relative] = stampOf(fs.readFileSync(issue.localPath, 'utf8'));
    } catch {
      // Gone since.
    }
  }
  return result;
}

/** The test run does not need the token. */
function dotnetEnvOnly(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env, MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', DOTNET_NOLOGO: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1' };
  delete copy.SONAR_TOKEN;
  delete copy.SONARQUBE_SCANNER_PARAMS;
  return copy;
}

function listFiles(directory: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth > 0) {
        walk(full, depth - 1);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  walk(directory, 4);
  return out;
}
