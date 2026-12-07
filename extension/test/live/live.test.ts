// Opt-in: the real flow (scanner, dotnet build/test, Web API) against a real SonarQube server.
//
//   FORESHOCK_SONAR_URL=http://127.0.0.1:9000 \
//   FORESHOCK_SONAR_TOKEN=<user token with Browse + Execute Analysis> \
//   FORESHOCK_SONAR_PROJECT=<project key> \
//   FORESHOCK_SAMPLE_REPO=<git repository with one restored .sln/.slnx, on a branch, base branch present> \
//   npm run test:live
//
// Optional: FORESHOCK_SONAR_NOSCAN_TOKEN (a token without Execute Analysis: expects that error),
// FORESHOCK_BASE_BRANCH (default master), FORESHOCK_SCANNER_PATH, FORESHOCK_LIVE_VERBOSE=1.
// These change the sample repository (commits, staged files), so point FORESHOCK_SAMPLE_REPO at a
// scratch copy of the sample repository (scripts/dev-sonar/make-sample-repo.sh builds one):
//   FORESHOCK_LIVE_STAGED=1            stages a change and runs all three commands: `end` on the
//                                      detached snapshot, the repository identical afterwards, the
//                                      server records the branch HEAD as the revision;
//   FORESHOCK_LIVE_SCOPE_COMPARE=1     a commit changing one project (then two dependent ones): Analyze
//                                      Code Smells with foreshock.build.scope "full", then "changed";
//                                      the issues on the changed projects' files must be equal (keys,
//                                      rules, lines); timings of both are printed; a final full run
//                                      on the starting branch restores the server's analysis;
//   FORESHOCK_LIVE_COVERAGE_COMPARE=1  compares the local new-code coverage with the server's: two
//                                      main branch analyses, the first set as the project's new code
//                                      baseline (needs FORESHOCK_SONAR_ADMIN_AUTH=<user>:<password>
//                                      of a project administrator), so new code = the commit in
//                                      between; the baseline is unset again afterwards.
// On a Community server (no pull request analysis) the scanner runs analyze without pull request
// parameters, which replaces the project's main analysis: use a throwaway project.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { runAnalysis, type RunInput, type RunSettings } from '../../src/core/analysis';
import { ForeshockError } from '../../src/core/errors';
import { MemoryLogger } from '../../src/core/logger';
import { runProcess } from '../../src/core/processRunner';
import { findSolutions } from '../../src/core/solution';
import { SonarClient } from '../../src/core/sonarClient';

const env = process.env;
/** One run (begin ... results) on the sample takes 5-15 s; anything near this limit is a hang. */
const RUN_LIMIT_MS = 5 * 60 * 1000;
const enabled = !!(env.FORESHOCK_SONAR_URL && env.FORESHOCK_SONAR_TOKEN && env.FORESHOCK_SONAR_PROJECT && env.FORESHOCK_SAMPLE_REPO);
const repo = env.FORESHOCK_SAMPLE_REPO ?? '';

const baseSettings: RunSettings = {
  baseBranch: env.FORESHOCK_BASE_BRANCH || 'master',
  pullRequestKey: '',
  dotnetPath: 'dotnet',
  scannerPath: env.FORESHOCK_SCANNER_PATH || '',
  coverageTool: 'auto',
  buildArguments: [],
  testArguments: [],
  scannerProperties: {},
  tokenTransport: 'environment',
  analysisTimeoutSeconds: 600,
  keepScannerFiles: false,
  includeChanges: 'staged',
  buildScope: (env.FORESHOCK_BUILD_SCOPE as RunSettings['buildScope']) || 'changed',
  analyzeTestProjects: 'changed',
};

interface LiveOptions {
  token?: string;
  forcePullRequest?: boolean;
  settings?: Partial<RunSettings>;
  allLinesNew?: boolean;
}

async function live(kind: RunInput['kind'], options: LiveOptions = {}) {
  const token = options.token ?? env.FORESHOCK_SONAR_TOKEN!;
  const logger = new MemoryLogger((line) => {
    if (env.FORESHOCK_LIVE_VERBOSE) {
      console.log(line);
    }
  });
  const client = new SonarClient({ serverUrl: env.FORESHOCK_SONAR_URL!, token, logger });
  const edition = (await client.serverInfo()).edition;
  const solution = findSolutions(repo)[0];
  expect(solution, 'a solution in FORESHOCK_SAMPLE_REPO').toBeDefined();
  const result = await runAnalysis(
    {
      kind,
      solution,
      projectKey: env.FORESHOCK_SONAR_PROJECT!,
      token,
      settings: { ...baseSettings, ...options.settings },
      withoutPullRequest: edition === 'community' && !options.forcePullRequest,
      allLinesNew: options.allLinesNew,
    },
    { client, runProcess, logger, onOutput: (line) => logger.debug(line) },
    // A hard limit per run: on timeout the whole process tree (scanner, MSBuild, tests) is killed and
    // the run fails as cancelled instead of hanging the suite.
    AbortSignal.timeout(RUN_LIMIT_MS),
  ).catch((error: unknown) => {
    if (env.FORESHOCK_LIVE_VERBOSE) {
      console.log(logger.text);
    }
    throw error;
  });
  expect(logger.text).not.toContain(token);
  return { result, logger, edition, client };
}

function git(...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=Foreshock Live', '-c', 'user.email=live@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** Everything the snapshot must leave as it was. */
function repositoryState() {
  const gitDir = git('rev-parse', '--absolute-git-dir');
  return {
    head: git('rev-parse', 'HEAD'),
    ref: git('symbolic-ref', 'HEAD'),
    status: git('status', '--porcelain=v2', '--untracked-files=all'),
    cached: git('diff', '--cached'),
    stash: git('stash', 'list'),
    refs: git('for-each-ref', '--format=%(refname) %(objectname)'),
    index: fs.readFileSync(path.join(gitDir, 'index')).toString('base64'),
  };
}

/** The revision the server recorded for the project's latest analysis (main branch). */
async function lastRevision(client: SonarClient): Promise<string | undefined> {
  const page = await client.getJson<{ analyses?: { revision?: string }[] }>('/api/project_analyses/search', { project: env.FORESHOCK_SONAR_PROJECT!, ps: 1 });
  return page.analyses?.[0]?.revision;
}

/** A Web API call as a project administrator (new code baseline of the comparison). */
async function admin(method: 'POST', apiPath: string, params: Record<string, string>): Promise<void> {
  const response = await fetch(`${env.FORESHOCK_SONAR_URL}${apiPath}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(env.FORESHOCK_SONAR_ADMIN_AUTH ?? '').toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  expect(response.status, `${apiPath}: ${await response.text()}`).toBeLessThan(300);
}

/** Inserts `text` before the last closing brace of a C# file (the end of its class). */
function insertBeforeLastBrace(file: string, text: string): void {
  const source = fs.readFileSync(file, 'utf8');
  const end = source.lastIndexOf('}');
  fs.writeFileSync(file, `${source.slice(0, end)}${text}${source.slice(end)}`);
}

const COMPARED = ['new_coverage', 'new_lines_to_cover', 'new_uncovered_lines', 'new_conditions_to_cover', 'new_uncovered_conditions', 'coverage', 'lines_to_cover', 'uncovered_lines', 'conditions_to_cover', 'uncovered_conditions'];

describe.skipIf(!enabled)('live SonarQube', () => {
  it('Analyze Code Smells', async () => {
    const { result, edition } = await live('smells');
    console.log(`smells: ${result.issueTotal} code smells on ${edition} ${result.server.version?.raw} in ${result.durationMs} ms`);
    expect(result.task?.status).toBe('SUCCESS');
    for (const issue of result.issues) {
      expect(issue.localPath, issue.path).toBeDefined();
      expect(path.isAbsolute(issue.localPath!)).toBe(true);
    }
    expect(result.gate).toBeUndefined();
  });

  it('Full Analysis', async () => {
    const { result } = await live('full');
    console.log(`full: gate ${result.gate?.status}, ${JSON.stringify(result.measures)}, tests ${JSON.stringify(result.tests)}, coverage ${result.coverageTool}, ${result.durationMs} ms`);
    expect(result.task?.status).toBe('SUCCESS');
    expect(result.gate).toBeDefined();
    expect(result.coverageTool).not.toBe('none');
    expect(result.warnings.filter((w) => w.startsWith('No coverage report'))).toEqual([]);
    // The overall coverage proves the report arrived (a first analysis has no new code).
    expect(Number(result.measures?.coverage)).toBeGreaterThan(0);
  });

  it('Run Tests & Check Coverage (local): no scanner, the gate threshold from the server', async () => {
    const { result } = await live('coverage');
    console.log(`coverage (local): ${JSON.stringify(result.local?.counts)} -> ${result.local?.verdict.status} ${JSON.stringify(result.local?.verdict.conditions)}, gate ${result.local?.policy.gateName}, tests ${JSON.stringify(result.tests)}, ${result.durationMs} ms`);
    expect(result.task).toBeUndefined();
    expect(result.local?.policy.gateName).toBeTruthy();
    expect(result.local?.reportCount).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(path.dirname(result.solution), '.sonarqube'))).toBe(false);
  });

  it.skipIf(!env.FORESHOCK_LIVE_STAGED)('staged change: end runs on the detached snapshot, the repository is identical afterwards', async () => {
    const file = path.join(repo, 'src', 'SmellSample', 'TextUtils.cs');
    const original = fs.readFileSync(file, 'utf8');
    insertBeforeLastBrace(file, '\n    public static int StagedHelper(int value)\n    {\n        int unused = 42;\n        return value > 10 ? value : -value;\n    }\n');
    git('add', '--', file);
    try {
      const before = repositoryState();
      for (const kind of ['smells', 'full', 'coverage'] as const) {
        const { result, logger, client } = await live(kind);
        expect(repositoryState()).toEqual(before);
        if (kind === 'coverage') {
          const textUtils = result.local?.files.find((f) => f.relativePath.endsWith('TextUtils.cs'));
          console.log(`staged/coverage (local): ${JSON.stringify(result.local?.counts)}; TextUtils.cs uncovered ${textUtils?.metrics.uncoveredLines.join(',')}, partial ${JSON.stringify(textUtils?.metrics.partialLines)}; ${result.durationMs} ms`);
          expect(textUtils).toBeDefined();
          continue;
        }
        expect(result.task?.status).toBe('SUCCESS');
        expect(result.snapshot).toEqual({ mode: 'staged', files: 1 });
        expect(logger.text).toMatch(/Snapshot [0-9a-f]{40} \(staged\) checked out detached/);
        expect(logger.text).toMatch(/scanner end exited with code 0/);
        expect(logger.text).toMatch(/HEAD restored: refs\/heads\//);
        const revision = await lastRevision(client);
        console.log(`staged/${kind}: end OK on the snapshot, server revision ${revision} (HEAD ${before.head}), ${result.issueTotal} code smells, ${result.durationMs} ms`);
        expect(revision).toBe(before.head);
      }
    } finally {
      git('reset', '-q', '--', file);
      fs.writeFileSync(file, original);
    }
  });

  it.skipIf(!env.FORESHOCK_LIVE_SCOPE_COMPARE)('a changed-scope run finds the same issues on the changed projects as a full build', async () => {
    const startBranch = git('symbolic-ref', '--short', 'HEAD');
    const abstractions = path.join(repo, 'src', 'SmellSample.Abstractions', 'PriceDefaults.cs');
    const library = path.join(repo, 'src', 'SmellSample', 'TextUtils.cs');
    const smellyMethod = (name: string) =>
      `\n    public static int ${name}(int value, int unusedParameter)\n    {\n        int unusedLocal = 42;\n        // TODO: remove this helper\n        if (value > 10) { if (value > 20) { if (value > 30) { return value; } } }\n        return -value;\n    }\n`;
    const scenarios = [
      { name: 'one project', changes: [abstractions], projects: ['SmellSample.Abstractions'] },
      { name: 'two dependent projects', changes: [abstractions, library], projects: ['SmellSample.Abstractions', 'SmellSample'] },
    ];
    const issuesIn = (result: { issues: { localPath?: string; key: string; rule: string; line?: number }[] }, folders: string[]) =>
      result.issues
        .filter((i) => i.localPath && folders.some((f) => i.localPath!.startsWith(f + path.sep)))
        .map((i) => `${path.relative(repo, i.localPath!).split(path.sep).join('/')}:${i.line ?? '-'} ${i.rule} ${i.key}`)
        .sort();
    try {
      for (const scenario of scenarios) {
        const branch = `foreshock-scope-${Date.now()}`;
        git('switch', '-q', '-c', branch, startBranch);
        try {
          scenario.changes.forEach((file, index) => insertBeforeLastBrace(file, smellyMethod(`ScopeHelper${index}`)));
          git('commit', '-q', '-am', `scope compare: ${scenario.name}`);
          const settings = { includeChanges: 'committed' as const, baseBranch: startBranch };
          const { result: full } = await live('smells', { settings: { ...settings, buildScope: 'full' } });
          const { result: changed, logger } = await live('smells', { settings: { ...settings, buildScope: 'changed' } });
          expect(changed.buildScope?.scope, logger.text.split('\n').filter((l) => /Build scope|full solution/.test(l)).join('\n')).toBe('changed');
          expect(changed.buildScope?.projects.map((p) => p.name)).toEqual(scenario.projects);
          const folders = scenario.projects.map((name) => path.join(repo, 'src', name));
          const fromFull = issuesIn(full, folders);
          const fromChanged = issuesIn(changed, folders);
          const steps = (r: typeof full) => r.steps.map((t) => `${t.step} ${(t.durationMs / 1000).toFixed(1)} s`).join(', ');
          console.log(`scope/${scenario.name}: full ${(full.durationMs / 1000).toFixed(1)} s (${steps(full)}); changed ${(changed.durationMs / 1000).toFixed(1)} s (${steps(changed)})`);
          console.log(`scope/${scenario.name}: ${fromFull.length} issues on ${scenario.projects.join(', ')} (full) vs ${fromChanged.length} (changed); whole project ${full.issueTotal} vs ${changed.issueTotal}\n  ${fromChanged.join('\n  ')}`);
          expect(fromFull.length).toBeGreaterThan(0);
          expect(fromChanged).toEqual(fromFull);
        } finally {
          git('checkout', '-q', '-f', startBranch);
          git('branch', '-q', '-D', branch);
        }
      }
    } finally {
      // The changed-scope main analysis closed the issues of files it did not analyze: analyze everything again.
      await live('smells', { settings: { buildScope: 'full' } });
    }
  });

  it.skipIf(!env.FORESHOCK_LIVE_COVERAGE_COMPARE || !env.FORESHOCK_SONAR_ADMIN_AUTH)("the local new-code coverage equals the server's for the same changed lines", async () => {
    const project = env.FORESHOCK_SONAR_PROJECT!;
    const startBranch = git('symbolic-ref', '--short', 'HEAD');
    const branch = `foreshock-compare-${Date.now()}`;
    git('switch', '-q', '-c', branch, baseSettings.baseBranch);
    try {
      // Analysis A: the base code, set as the new code baseline.
      const { result: baseline } = await live('smells', { settings: { includeChanges: 'committed' } });
      await admin('POST', '/api/new_code_periods/set', { project, type: 'SPECIFIC_ANALYSIS', value: baseline.task!.analysisId! });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // One commit after A: a new method with branches, partly tested.
      insertBeforeLastBrace(
        path.join(repo, 'src', 'SmellSample', 'PriceCalculator.cs'),
        '\n    public static decimal Discount(decimal amount, bool member, bool coupon)\n    {\n        if (member && amount > 100m)\n        {\n            return amount * 0.9m;\n        }\n        if (coupon || amount > 500m)\n        {\n            return amount - 5m;\n        }\n        return amount;\n    }\n',
      );
      insertBeforeLastBrace(path.join(repo, 'tests', 'SmellSample.Tests', 'PriceCalculatorTests.cs'), '\n    [Fact]\n    public void Member_discount() => Assert.Equal(180m, PriceCalculator.Discount(200m, true, false));\n');
      git('commit', '-q', '-am', 'discount');

      // Analysis B: new code = the lines changed after A = the commit.
      const { result: server, client } = await live('full', { settings: { includeChanges: 'committed' } });
      const measures = Object.fromEntries(await client.pullRequestMeasures(project, undefined, COMPARED));
      const { result: local } = await live('coverage', { settings: { includeChanges: 'committed' } });
      const { result: overall } = await live('coverage', { settings: { includeChanges: 'committed' }, allLinesNew: true });
      const n = local.local!.counts;
      const o = overall.local!.counts;
      const tenths = (covered: number, total: number) => Number((2000n * BigInt(covered) + BigInt(total)) / (2n * BigInt(total))) / 10;
      const localNew = {
        new_coverage: tenths(n.coveredLines + n.coveredConditions, n.coverableLines + n.conditions),
        new_lines_to_cover: n.coverableLines,
        new_uncovered_lines: n.coverableLines - n.coveredLines,
        new_conditions_to_cover: n.conditions,
        new_uncovered_conditions: n.conditions - n.coveredConditions,
      };
      const localOverall = {
        coverage: tenths(o.coveredLines + o.coveredConditions, o.coverableLines + o.conditions),
        lines_to_cover: o.coverableLines,
        uncovered_lines: o.coverableLines - o.coveredLines,
        conditions_to_cover: o.conditions,
        uncovered_conditions: o.conditions - o.coveredConditions,
      };
      const serverNew = Object.fromEntries(Object.keys(localNew).map((k) => [k, Number(measures[k] ?? NaN)]));
      const serverOverall = Object.fromEntries(Object.keys(localOverall).map((k) => [k, Number(measures[k] ?? NaN)]));
      console.log(`compare new code: local ${JSON.stringify(localNew)} server ${JSON.stringify(serverNew)} (server gate ${server.gate?.status}; local verdict ${local.local?.verdict.status})`);
      console.log(`compare overall:  local ${JSON.stringify(localOverall)} server ${JSON.stringify(serverOverall)}`);
      expect(localNew).toEqual(serverNew);
      expect(localOverall).toEqual(serverOverall);
      // The verdict too: the server skips coverage conditions on small changes, so does the local rule.
      expect(local.local!.verdict.status === 'ignored').toBe(server.gate!.ignoredConditions);
      const condition = server.gate!.conditions.find((c) => c.metricKey === 'new_coverage');
      if (condition && !server.gate!.ignoredConditions) {
        expect(local.local!.verdict.status).toBe(condition.status === 'OK' ? 'passed' : 'failed');
      }
    } finally {
      await admin('POST', '/api/new_code_periods/unset', { project });
      git('checkout', '-q', '-f', startBranch);
      git('branch', '-q', '-D', branch);
    }
  });

  it('stops before the build when a Community server cannot analyze pull requests', async () => {
    const client = new SonarClient({ serverUrl: env.FORESHOCK_SONAR_URL!, token: env.FORESHOCK_SONAR_TOKEN! });
    if ((await client.serverInfo()).edition !== 'community') {
      return;
    }
    const error = await live('smells', { forcePullRequest: true }).catch((e: unknown) => e);
    expect((error as ForeshockError).code).toBe('communityEdition');
  });

  it.skipIf(!env.FORESHOCK_SONAR_NOSCAN_TOKEN)('reports a token without Execute Analysis', async () => {
    const error = await live('smells', { token: env.FORESHOCK_SONAR_NOSCAN_TOKEN! }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForeshockError);
    expect((error as ForeshockError).code).toBe('noExecuteAnalysis');
  });
});
