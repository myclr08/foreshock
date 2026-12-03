import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { decideCoverage, parseTestSummary, type CoverageSetting, type CoverageTool, type TestSummary } from './coverage';
import { buildErrors, classifyScannerOutput, ForeshockError, fromApiError, looksLikeMissingRestore } from './errors';
import { currentBranch, defaultPullRequestKey, gitSnapshot, pullRequestScope, repositoryRoot, resolveBaseRef, runGit, type GitRunner } from './git';
import { formatDuration, maskingLogger, maskSecrets, type Logger } from './logger';
import {
  acquireCacheLock,
  commitIncrementalRun,
  coverageCacheDirectory,
  describeIncremental,
  engineSettings,
  executePlan,
  identifyingNames,
  planIncrementalRun,
  runSettingsHaveFilter,
  scannerReportPaths,
  splitUserFilter,
  usesTestingPlatform,
  type CacheLock,
  type ExecuteOutcome,
  type IncrementalSummary,
} from './incrementalCoverage';
import { formatCommand } from './paths';
import type { ProcessRunner, RunResult } from './processRunner';
import { ceTaskIdFromOutput, readReportTask } from './reportTask';
import {
  beginArgs,
  buildCommand,
  endArgs,
  javaAvailable,
  lookupTools,
  scannerEnvironment,
  scannerPath,
  testInvocation,
  testPlan,
  type PullRequest,
  type ScannerInvocation,
  type TestTarget,
  type TokenTransport,
} from './scanner';
import { scannerProvisionsJre, scannerSupportsTokenProperty, isSupported } from './serverVersion';
import { solutionProjects } from './solution';
import { reportsPathsProperty, type Plan } from '../incremental';
import type { CeTask, GateStatus, IssuePage, ServerInfo, SonarClient, SonarIssue } from './sonarClient';

export type RunKind = 'smells' | 'gate';

export type StepId = 'server' | 'git' | 'tools' | 'begin' | 'build' | 'test' | 'end' | 'wait' | 'results';

export const STEPS: Record<RunKind, StepId[]> = {
  smells: ['server', 'git', 'tools', 'begin', 'build', 'end', 'wait', 'results'],
  gate: ['server', 'git', 'tools', 'begin', 'build', 'test', 'end', 'wait', 'results'],
};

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
  /** Test invocations instead of one `dotnet test <solution>` (per project, with filters). */
  testTargets?: TestTarget[];
  /** Exact coverage report paths for the scanner instead of the default patterns. */
  coverageReportPaths?: string[];
  /**
   * Incremental coverage (docs/incremental-coverage.md): run only the tests whose coverage is not
   * in the cache and send cached + fresh reports. `full` ignores the cache (and refills it).
   * Absent: one `dotnet test` on the solution, no cache.
   */
  incremental?: { full: boolean };
}

export interface RunDependencies {
  client: SonarClient;
  runProcess: ProcessRunner;
  git?: GitRunner;
  logger: Logger;
  /** Called when a step starts (progress notification, status bar). */
  onStep?: (step: StepId, index: number, count: number, detail?: string) => void;
  /**
   * Uncommitted or untracked files that are not part of the pull request (no branch commit touches
   * them): return false to stop. Without it the run continues with a warning.
   */
  confirmOutsideFiles?: (files: string[]) => Promise<boolean>;
  /** Called for every output line of a child process (already masked by the caller's logger). */
  onOutput?: (line: string) => void;
  /** Names that identify the code (projects, test names), for the "outside the company" log redaction. */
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
  task: CeTask;
  issues: ResolvedIssue[];
  issueTotal: number;
  issuesTruncated: boolean;
  gate?: GateStatus;
  measures?: Record<string, string>;
  tests?: TestSummary;
  testsExitCode?: number | null;
  coverageTool?: CoverageTool;
  /** What the incremental coverage engine did (gate runs in incremental mode). */
  incremental?: IncrementalSummary;
  /** Why incremental mode was requested but the tests ran as one full solution run. */
  incrementalUnavailable?: string;
  pullRequestUrl: string;
  issuesUrl: string;
  steps: StepTiming[];
  warnings: string[];
}

export const COVERAGE_METRICS = ['coverage', 'new_coverage', 'new_lines_to_cover', 'new_uncovered_lines', 'new_line_coverage', 'new_branch_coverage', 'new_uncovered_conditions'];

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

/**
 * One run of "Analyze Changes" (smells) or "Run Tests & Check Quality Gate" (gate): preflight checks,
 * scanner begin, build without restore, tests with coverage (gate), scanner end, wait for the
 * server's background task, then read the issues (and the gate). Throws ForeshockError.
 */
/** Test projects run side by side: half the logical processors, at least 1, at most 4. */
function testParallelism(): number {
  return Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
}

export async function runAnalysis(input: RunInput, deps: RunDependencies, signal: AbortSignal): Promise<RunResultSummary> {
  const { client, settings } = { ...deps, settings: input.settings };
  // The token never reaches the log, whatever the caller's logger does.
  const logger = maskingLogger(deps.logger, () => [input.token]);
  const git = deps.git ?? runGit;
  const env = deps.env ?? process.env;
  const steps = STEPS[input.kind];
  const timings: StepTiming[] = [];
  const warnings: string[] = [];
  const started = Date.now();
  const workingDirectory = path.dirname(input.solution);
  let stepStarted = Date.now();
  let currentStep: StepId | undefined;
  let begun = false;
  let cacheLock: CacheLock | undefined;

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
    step('server');
    const server = await api(() => client.serverInfo(signal));
    logger.info(`Server ${client.serverUrl}: version ${server.version?.raw ?? 'unknown'}, edition ${server.edition ?? 'unknown'}, status ${server.status ?? 'unknown'}, issue mode ${server.mode ?? 'n/a'}.`);
    const caps = client.capabilities;
    logger.info(`API adaptation: auth ${caps.auth}, token property ${caps.tokenProperty}, issue filter ${caps.impacts ? 'impactSoftwareQualities=MAINTAINABILITY' : 'types=CODE_SMELL'}, ${caps.issueStatuses ? 'issueStatuses=OPEN,CONFIRMED' : 'resolved=false'}, JRE provisioning ${caps.jreProvisioning}.`);
    if (server.status && server.status !== 'UP') {
      throw new ForeshockError('serverNotUp', `The server is not ready (status ${server.status}).`, [server.status]);
    }
    if (!isSupported(server.version)) {
      throw new ForeshockError('serverTooOld', `SonarQube ${server.version?.raw} is older than 9.9, which Foreshock needs.`, [server.version?.raw ?? '?']);
    }
    if (!(await api(() => client.validateToken(signal)))) {
      throw new ForeshockError('badToken', 'The server says the token is not valid (api/authentication/validate).');
    }
    if (server.edition === 'community' && !input.withoutPullRequest) {
      throw new ForeshockError('communityEdition', 'The server is a Community edition/build: it has no pull request analysis.', [client.serverUrl]);
    }
    checkCancelled();

    // 2. Git: branch, base branch available locally.
    step('git');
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
    const snapshot = await gitSnapshot(repository, baseRef, git);
    logger.info(`Repository ${repository}: branch ${branch} at ${snapshot.head ?? '?'}, base ${base} (${baseRef}), ${snapshot.ahead ?? '?'} commit(s) ahead, ${snapshot.changedFiles ?? '?'} file(s) with uncommitted changes.`);
    if (input.withoutPullRequest) {
      logger.warn('Analysis WITHOUT pull request parameters (main branch analysis; test mode).');
    }
    const prKey = input.withoutPullRequest ? undefined : pullRequest.key;
    if (!input.withoutPullRequest) {
      const scope = await pullRequestScope(repository, base, baseRef, git);
      logger.info(`Merge base with ${baseRef}: ${scope.mergeBase ?? 'none'}.`);
      if (!scope.mergeBase) {
        warnings.push(`HEAD and ${base} have no common history (shallow clone or unrelated branches): the server cannot tell which lines changed.`);
        logger.warn(warnings[warnings.length - 1]);
      }
      if (scope.shallow) {
        warnings.push('This is a shallow clone: the scanner skips blame information. Fetch the full history (git fetch --unshallow).');
        logger.warn(warnings[warnings.length - 1]);
      }
      if (scope.localBaseBehind) {
        warnings.push(`Your local ${base} is ${scope.localBaseBehind} commit(s) behind origin/${base}, and the scanner compares with the local one: more lines may count as changed. Update it (git fetch origin ${base}:${base}).`);
        logger.warn(warnings[warnings.length - 1]);
      }
      if (scope.outsideBranch.length > 0) {
        const shown = scope.outsideBranch.slice(0, 20).join(', ') + (scope.outsideBranch.length > 20 ? ', …' : '');
        logger.warn(`${scope.outsideBranch.length} uncommitted/untracked file(s) are not in any commit of this branch, so SonarQube does not treat them as pull request changes: ${shown}`);
        if (deps.confirmOutsideFiles && !(await deps.confirmOutsideFiles(scope.outsideBranch))) {
          throw new ForeshockError('cancelled', 'Stopped: commit the changes first (no push needed).');
        }
        warnings.push(`${scope.outsideBranch.length} uncommitted file(s) are not part of the pull request analysis (commit them to include them): ${shown}`);
      }
    }
    logger.info(`Pull request analysis: key ${pullRequest.key}, branch ${pullRequest.branch}, base ${pullRequest.base}; project ${input.projectKey}.`);
    if (!(await api(() => client.projectExists(input.projectKey, signal)))) {
      warnings.push(`Project "${input.projectKey}" was not found on the server (or the token cannot browse it). The analysis creates it only if the token may create projects.`);
      logger.warn(warnings[warnings.length - 1]);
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
    const scanner: ScannerInvocation = tools.scanner;
    logger.info(`Scanner: ${formatCommand(scanner.command, scanner.prefix)} (${scanner.source}${scanner.version ? `, version ${scanner.version.raw}` : ''}).`);
    let tokenProperty = caps.tokenProperty;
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

    const resultsDirectory = path.join(workingDirectory, '.sonarqube', 'foreshock-tests');
    let coverageTool: CoverageTool | undefined;
    let plan: ReturnType<typeof testPlan> | undefined;
    let engine: { plan: Plan; userFilter?: string; testArguments: string[] } | undefined;
    let incrementalUnavailable: string | undefined;
    if (input.kind === 'gate') {
      const decision = await decideCoverage(settings.coverageTool, input.solution, async () => tools.dotnetCoverage, repository);
      coverageTool = decision.tool;
      logger.info(`Coverage: ${decision.tool}. ${decision.reason}`);
      logger.info(`Test projects: ${decision.testProjects.map((p) => path.basename(p)).join(', ') || 'none'}.`);
      if (decision.tool === 'coverlet' && decision.withoutCoverlet.length > 0) {
        warnings.push(`These test projects do not reference coverlet.collector, so the code they test is not measured: ${decision.withoutCoverlet.map((p) => path.basename(p)).join(', ')}.`);
        logger.warn(warnings[warnings.length - 1]);
      }
      if (decision.tool === 'none') {
        warnings.push('No coverage is collected (see the output). A coverage condition of the quality gate will have no value or fail.');
        logger.warn(warnings[warnings.length - 1]);
      }
      const projectFiles = solutionProjects(input.solution);
      deps.onIdentifiers?.(identifyingNames(projectFiles, undefined));
      if (input.incremental) {
        incrementalUnavailable =
          decision.tool === 'dotnet-coverage'
            ? 'incremental coverage works with coverlet (OpenCover reports) only; with dotnet-coverage every run is a full run'
            : decision.tool === 'none'
              ? 'no coverage is collected'
              : decision.testProjects.length === decision.withoutCoverlet.length
                ? 'no test project collects coverage with coverlet'
                : undefined;
        if (!incrementalUnavailable) {
          cacheLock = acquireCacheLock(input.solution);
          try {
            const planned = await planEngine(input, decision.testProjects.filter((p) => !decision.withoutCoverlet.includes(p)));
            if ('unavailable' in planned) {
              incrementalUnavailable = planned.unavailable;
            } else {
              engine = planned;
            }
          } catch (error) {
            if (error instanceof ForeshockError) {
              throw error;
            }
            incrementalUnavailable = `the coverage cache could not be planned (${(error as Error).message})`;
          }
          if (!engine) {
            cacheLock.release();
            cacheLock = undefined;
          }
        }
        if (incrementalUnavailable) {
          logger.info(`Tests: one full run of the solution, because ${incrementalUnavailable}.`);
        }
      }
      if (engine) {
        // Projects without coverlet add no coverage: they run whole every time, without the collector.
        const extraTargets: TestTarget[] = decision.withoutCoverlet.map((p, i) => ({ path: p, resultsDirectory: path.join(resultsDirectory, `${i + 1}-${path.basename(p, path.extname(p))}`) }));
        const reports = scannerReportPaths(engine.plan);
        plan = testPlan({
          dotnetPath: settings.dotnetPath,
          solution: input.solution,
          tool: 'none',
          resultsDirectory,
          buildArguments: settings.buildArguments,
          testArguments: settings.testArguments,
          targets: extraTargets,
          trxPaths: [...reports.trx, ...extraTargets.map((t) => `${scannerPath(t.resultsDirectory)}/**/*.trx`)],
        });
        plan.properties[reportsPathsProperty(engine.plan.coverageFormat)] = reports.coverage.map(scannerPath).join(',');
        plan.coverageReports = reports.coverage;
        deps.onIdentifiers?.(identifyingNames(projectFiles, summarize(engine.plan)));
      } else {
        plan = testPlan({
          dotnetPath: settings.dotnetPath,
          solution: input.solution,
          tool: decision.tool,
          resultsDirectory,
          buildArguments: settings.buildArguments,
          testArguments: settings.testArguments,
          targets: input.testTargets,
          reportPaths: input.coverageReportPaths,
        });
      }
    }
    checkCancelled();

    // 4. Scanner begin.
    step('begin');
    const scannerSettings = {
      projectKey: input.projectKey,
      serverUrl: client.serverUrl,
      token: input.token,
      tokenProperty,
      tokenTransport: settings.tokenTransport,
      pullRequest: input.withoutPullRequest ? undefined : pullRequest,
      properties: { ...settings.scannerProperties, ...(plan?.properties ?? {}) },
    };
    logger.info(`Token passed via ${settings.tokenTransport === 'environment' ? 'the environment (SONARQUBE_SCANNER_PARAMS)' : `the ${tokenProperty} argument (masked here)`}.`);
    const scanEnv = scannerEnvironment(env, scannerSettings);
    begun = true;
    const begin = await run(scanner.command, beginArgs(scanner, scannerSettings), scanEnv, 'scanner begin');
    if (begin.exitCode !== 0) {
      throw classifyScannerOutput('begin', begin.output, client.serverUrl) ?? new ForeshockError('scannerFailed', `The scanner's begin step failed (exit code ${begin.exitCode}).`, ['begin', String(begin.exitCode)]);
    }

    // 5. Build without restore.
    step('build');
    const build = buildCommand(settings.dotnetPath, input.solution, settings.buildArguments);
    const built = await run(build.command, build.args, scanEnv, 'dotnet build');
    if (built.exitCode !== 0) {
      if (looksLikeMissingRestore(built.output)) {
        throw new ForeshockError('restoreNeeded', 'The build needs restored packages: run "dotnet restore" once (Foreshock builds with --no-restore).', [input.solution]);
      }
      const errors = buildErrors(built.output);
      throw new ForeshockError('buildFailed', `The build failed (exit code ${built.exitCode}).`, [String(errors.length)], errors.join('\n'));
    }

    // 6. Tests with coverage.
    let tests: TestSummary | undefined;
    let testsExitCode: number | null | undefined;
    let executed: ExecuteOutcome | undefined;
    let incremental: IncrementalSummary | undefined;
    if (plan) {
      step('test', engine ? `${coverageTool}, ${engine.plan.mode}` : coverageTool);
      fs.rmSync(resultsDirectory, { recursive: true, force: true });
      const outputs: string[] = [];
      let failedExit: number | null | undefined;
      if (engine) {
        const current = engine;
        executed = await executePlan({
          plan: current.plan,
          userFilter: current.userFilter,
          command: (baseArgs) => testInvocation({ dotnetPath: settings.dotnetPath, tool: 'coverlet', baseArgs, buildArguments: settings.buildArguments, testArguments: current.testArguments }),
          run: (command, name) => run(command.command, command.args, dotnetEnvOnly(env), name),
          logger,
          parallelism: testParallelism(),
        });
        outputs.push(...executed.outputs);
        failedExit = executed.failedExit;
        incremental = { ...summarize(executed.plan), projects: executed.projects };
        for (const project of executed.projects.filter((p) => p.problem)) {
          warnings.push(`The coverage of ${project.name} is incomplete in this analysis: ${project.problem}. It runs again next time.`);
          logger.warn(warnings[warnings.length - 1]);
        }
        logger.info(`Tests: ${describeIncremental(incremental)}.`);
      }
      for (const command of plan.commands) {
        const tested = await run(command.command, command.args, dotnetEnvOnly(env), coverageTool === 'dotnet-coverage' ? 'dotnet-coverage' : 'dotnet test');
        outputs.push(tested.output);
        if (tested.exitCode !== 0 && failedExit === undefined) {
          failedExit = tested.exitCode;
        }
      }
      const output = outputs.join('\n');
      testsExitCode = failedExit ?? 0;
      tests = parseTestSummary(output);
      if (tests) {
        logger.info(`Tests: ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped (${tests.total} total).`);
      }
      if (failedExit !== undefined) {
        if (!tests || tests.total === 0) {
          if (looksLikeMissingRestore(output)) {
            throw new ForeshockError('restoreNeeded', 'The test run needs restored packages: run "dotnet restore" once.', [input.solution]);
          }
          throw new ForeshockError('testsFailedToRun', `dotnet test failed before running tests (exit code ${failedExit}).`, [String(failedExit)], output.split(/\r?\n/).slice(-25).join('\n'));
        }
        warnings.push(`${tests.failed} test(s) failed. Coverage is still sent; failed tests may lower it.`);
        logger.warn(warnings[warnings.length - 1]);
      }
      const reports = engine
        ? plan.coverageReports.filter((f) => fs.existsSync(f))
        : [...new Set([resultsDirectory, ...(input.testTargets ?? []).map((t) => t.resultsDirectory)])].flatMap(listFiles).filter((f) => /coverage\.(opencover\.)?xml$/i.test(f));
      logger.info(`Coverage reports: ${reports.length > 0 ? reports.join(', ') : 'none found'}.`);
      if (coverageTool !== 'none' && reports.length === 0) {
        warnings.push(`No coverage report was written under ${resultsDirectory}. The coverage condition will have no value.`);
        logger.warn(warnings[warnings.length - 1]);
      }
    }

    // 7. Scanner end (uploads the analysis).
    step('end');
    const end = await run(scanner.command, endArgs(scanner, scannerSettings), scanEnv, 'scanner end');
    if (end.exitCode !== 0) {
      throw classifyScannerOutput('end', end.output, client.serverUrl) ?? new ForeshockError('scannerFailed', `The scanner's end step failed (exit code ${end.exitCode}).`, ['end', String(end.exitCode)]);
    }
    if (executed && incremental) {
      // The analysis is uploaded: record what this run's reports cover for the next run.
      try {
        const outcome = await commitIncrementalRun(executed.plan, executed.results);
        incremental.committed = true;
        incremental.dropped = outcome.dropped.map((d) => ({ name: executed?.plan.projects.find((p) => p.key === d.key)?.name ?? d.key, reason: d.reason }));
        for (const dropped of incremental.dropped) {
          logger.info(`Coverage cache: ${dropped.name} not recorded (${dropped.reason}); it runs again next time.`);
        }
        logger.info(`Coverage cache updated (${coverageCacheDirectory(input.solution)}).`);
      } catch (error) {
        warnings.push(`The coverage cache could not be updated (${(error as Error).message}); the next run is a full run.`);
        logger.warn(warnings[warnings.length - 1]);
      }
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
    if (input.kind === 'gate') {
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
      kind: input.kind,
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
      incremental,
      incrementalUnavailable,
      pullRequestUrl: client.pullRequestUrl(input.projectKey, prKey),
      issuesUrl: client.issuesUrl(input.projectKey, prKey),
      steps: timings,
      warnings,
    };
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
    cacheLock?.release();
    if (begun && !settings.keepScannerFiles) {
      removeScannerFolder(workingDirectory, logger);
    }
  }

  /** Plans the incremental run (the cache lock is held), or says why the tests run the v0.1 way. */
  async function planEngine(runInput: RunInput, coverletProjects: string[]): Promise<{ plan: Plan; userFilter?: string; testArguments: string[] } | { unavailable: string }> {
    const version = await run(settings.dotnetPath, ['--version'], dotnetEnvOnly(env), 'dotnet --version');
    const sdk = version.exitCode === 0 ? version.output.trim().split(/\r?\n/).pop()?.trim() : undefined;
    const { filters, rest } = splitUserFilter(settings.testArguments);
    const filterUsable = filters.length <= 1 && !runSettingsHaveFilter(settings.testArguments, workingDirectory);
    if (!filterUsable) {
      logger.info('Tests: new tests run their whole project (several --filter arguments, or a run settings file with its own TestCaseFilter).');
    }
    if (!sdk) {
      logger.warn('"dotnet --version" gave no version: the SDK cannot be compared with the cached run, so this is a full run.');
    }
    const engineLogger = logger;
    const planned = await planIncrementalRun({
      solution: runInput.solution,
      testProjects: coverletProjects,
      full: runInput.incremental?.full === true || !sdk,
      settings: engineSettings({ buildArguments: settings.buildArguments, testArguments: settings.testArguments, dotnetSdk: sdk ?? 'unknown', solutionDir: workingDirectory }),
      filterSupported: (project) => {
        const supported = filterUsable && !usesTestingPlatform(project, workingDirectory);
        if (!supported && filterUsable) {
          engineLogger.info(`${path.basename(project)}: Microsoft.Testing.Platform mode (no VSTest --filter), so new tests run the whole project.`);
        }
        return supported;
      },
    });
    const plannedFiles = new Set(planned.projects.map((p) => path.resolve(p.project)));
    const missing = coverletProjects.filter((p) => !plannedFiles.has(path.resolve(p)));
    if (missing.length > 0) {
      return { unavailable: `the coverage engine could not read ${missing.map((p) => path.basename(p)).join(', ')}` };
    }
    for (const line of planned.summary) {
      logger.info(`Coverage plan: ${line}`);
    }
    return { plan: planned, userFilter: filters[0], testArguments: rest };
  }
}

/** The plan as a summary for the result (before the tests ran). */
function summarize(plan: Plan): IncrementalSummary {
  return {
    mode: plan.mode,
    fullReason: plan.fullReason,
    projects: plan.projects.map((p) => ({ name: p.name, project: p.project, action: p.action, reason: p.reason, newTests: p.newTests })),
    removed: plan.removedProjects.map((p) => path.basename(p.project, path.extname(p.project))),
    dropped: [],
    committed: false,
  };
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
