import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveIssuePaths, runAnalysis, type RunInput, type RunKind, type RunSettings, type StepId } from '../../src/core/analysis';
import { ForeshockError } from '../../src/core/errors';
import type { RunOptions } from '../../src/core/processRunner';
import { MemoryLogger } from '../../src/core/logger';
import { SonarClient } from '../../src/core/sonarClient';
import { FakeProcesses, FakeServer, fixture, git, gitRepo, has, json, recordedServer, tempDir, writeFile } from './helpers';

const TOKEN = 'squ_analysis_test_token_abcdef';
const TOOLS = 'Package Id   Version   Commands\n------\ndotnet-sonarscanner   12.1.0   dotnet-sonarscanner\n';

const settings = (over: Partial<RunSettings> = {}): RunSettings => ({
  baseBranch: 'master',
  pullRequestKey: '',
  dotnetPath: 'dotnet',
  scannerPath: '',
  coverageTool: 'auto',
  buildArguments: [],
  testArguments: [],
  scannerProperties: {},
  tokenTransport: 'environment',
  analysisTimeoutSeconds: 5,
  keepScannerFiles: false,
  includeChanges: 'staged',
  buildScope: 'changed',
  analyzeTestProjects: 'changed',
  ...over,
});

let dir: string;
let cleanup: () => void;
let solution: string;

beforeEach(() => {
  ({ dir, cleanup } = tempDir());
  gitRepo(dir, 'master', 'feature/smells');
  solution = path.join(dir, 'SmellSample.sln');
  writeFile(
    solution,
    [
      'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "SmellSample", "src\\SmellSample\\SmellSample.csproj", "{1}"',
      'EndProject',
      'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "SmellSample.Tests", "tests\\SmellSample.Tests\\SmellSample.Tests.csproj", "{2}"',
      'EndProject',
    ].join('\n'),
  );
  writeFile(path.join(dir, 'src', 'SmellSample', 'SmellSample.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>');
  writeFile(path.join(dir, 'src', 'SmellSample', 'PriceCalculator.cs'), 'class P {}');
  writeFile(path.join(dir, 'src', 'SmellSample', 'ShippingRules.cs'), 'class S {}');
  writeFile(
    path.join(dir, 'tests', 'SmellSample.Tests', 'SmellSample.Tests.csproj'),
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" /><PackageReference Include="coverlet.collector" Version="6.0.4" /></ItemGroup></Project>',
  );
});

afterEach(() => cleanup());

/** dotnet processes that behave like a successful run; `end` writes report-task.txt. */
function processes(): FakeProcesses {
  return new FakeProcesses()
    .on(has('tool', 'list', '--global'), { output: TOOLS })
    .on(has('tool', 'list'), { output: '' })
    .on(has('begin'), (o) => {
      fs.mkdirSync(path.join(o.cwd, '.sonarqube', 'conf'), { recursive: true });
      return { exitCode: 0, output: 'Pre-processing succeeded.' };
    })
    .on(has('build'), { exitCode: 0, output: 'Build succeeded.' })
    .on(has('test'), (o) => {
      const results = o.args[o.args.indexOf('--results-directory') + 1];
      writeFile(path.join(results, 'guid', 'coverage.opencover.xml'), '<CoverageSession/>');
      return { exitCode: 1, output: 'Failed!  - Failed:     1, Passed:     4, Skipped:     0, Total:     5, Duration: 1 s - SmellSample.Tests.dll (net8.0)' };
    })
    .on(has('end'), (o) => {
      writeFile(path.join(o.cwd, '.sonarqube', 'out', '.sonar', 'report-task.txt'), fixture('sonar', '26.2', 'report-task.txt'));
      return { exitCode: 0, output: 'Post-processing succeeded.' };
    });
}

function server2026(overrides: Parameters<typeof recordedServer>[1] = {}): FakeServer {
  return recordedServer('26.2', { '/api/server/version': { status: 200, headers: {}, body: '2026.1.3.120000' }, ...overrides });
}

/** PATH without directories that hold a java executable, so Java detection does not depend on the machine (CI runners ship Java). */
function pathWithoutJava(): string {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  return (process.env.PATH ?? '').split(path.delimiter).filter((d) => d && !fs.existsSync(path.join(d, exe))).join(path.delimiter);
}

async function analyze(kind: RunKind, server: FakeServer, procs: FakeProcesses, over: Partial<RunInput> = {}, signal = new AbortController().signal) {
  const logger = new MemoryLogger();
  const steps: StepId[] = [];
  const client = new SonarClient({ serverUrl: 'https://sonar.example.com', token: TOKEN, transport: server.transport, logger });
  const run = runAnalysis(
    { kind, solution, projectKey: 'foreshock-sample', token: TOKEN, settings: settings(), ...over },
    { client, runProcess: procs.run, logger, onStep: (s) => steps.push(s), env: { PATH: pathWithoutJava() } },
    signal,
  );
  return { run, logger, steps };
}

describe('runAnalysis', () => {
  it('Analyze Code Smells: begin with PR parameters, build without restore, end, wait, code smells mapped to local files', async () => {
    const server = server2026();
    const procs = processes();
    const { run, logger, steps } = await analyze('smells', server, procs);
    const result = await run;

    expect(steps).toEqual(['server', 'git', 'tools', 'begin', 'build', 'end', 'wait', 'results']);
    const scanner = procs.calls.filter((c) => c.args.includes('sonarscanner'));
    expect(scanner.map((c) => c.args)).toEqual([
      ['sonarscanner', 'begin', '/k:foreshock-sample', '/d:sonar.host.url=https://sonar.example.com', '/d:sonar.pullrequest.key=foreshock-feature-smells', '/d:sonar.pullrequest.branch=feature/smells', '/d:sonar.pullrequest.base=master', `/d:sonar.scm.revision=${git(dir, 'rev-parse', 'HEAD')}`, `/d:sonar.pullrequest.cache.basePath=${dir}`],
      ['sonarscanner', 'end'],
    ]);
    expect(scanner[0].env?.SONAR_TOKEN).toBeUndefined();
    expect(JSON.parse(scanner[0].env!.SONARQUBE_SCANNER_PARAMS!)).toEqual({ 'sonar.token': TOKEN });
    expect(procs.argsOf('build')).toEqual([['build', solution, '--no-restore', '--no-incremental', '-nologo']]);
    expect(procs.argsOf('test')).toEqual([]);
    expect(procs.calls.every((c) => c.cwd === dir)).toBe(true);

    expect(result.pullRequest).toEqual({ key: 'foreshock-feature-smells', branch: 'feature/smells', base: 'master' });
    expect(result.server).toMatchObject({ edition: 'enterprise', mode: 'MQR', version: { major: 2026 } });
    expect(result.issueTotal).toBe(7);
    expect(result.issues[0].localPath).toBe(path.join(dir, 'src', 'SmellSample', 'PriceCalculator.cs'));
    expect(result.gate).toBeUndefined();
    expect(server.calls('/api/qualitygates/project_status')).toHaveLength(0);
    expect(Object.fromEntries(server.calls('/api/issues/search')[0].params)).toMatchObject({ pullRequest: 'foreshock-feature-smells', impactSoftwareQualities: 'MAINTAINABILITY' });
    expect(result.pullRequestUrl).toBe('https://sonar.example.com/dashboard?id=foreshock-sample&pullRequest=foreshock-feature-smells');
    expect(result.steps.map((s) => s.step)).toEqual(['server', 'git', 'tools', 'begin', 'build', 'end', 'wait', 'results']);
    // The scanner folder is removed so later builds are not instrumented.
    expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(false);
    // The log tells the whole story, without the token.
    expect(logger.text).toContain('version 2026.1.3.120000, edition enterprise, status UP, issue mode MQR');
    expect(logger.text).toContain('> dotnet sonarscanner begin /k:foreshock-sample');
    expect(logger.text).toMatch(/HTTP GET \/api\/ce\/task\?id=cc9de2fd.* -> 200/);
    expect(logger.text).toContain('Java: provided by the server');
    expect(logger.text).not.toContain(TOKEN);
  });

  it('Full Analysis: coverlet coverage, tests, gate conditions and measures', async () => {
    const server = server2026();
    const procs = processes();
    const { run, steps } = await analyze('full', server, procs, { settings: settings({ buildArguments: ['-c', 'Release'], keepScannerFiles: true }) });
    const result = await run;
    expect(steps).toContain('test');
    const begin = procs.argsOf('begin')[0];
    const results = path.join(dir, '.sonarqube', 'foreshock-tests').split(path.sep).join('/');
    expect(begin).toContain(`/d:sonar.cs.opencover.reportsPaths=${results}/**/coverage.opencover.xml`);
    expect(begin).toContain(`/d:sonar.cs.vstest.reportsPaths=${results}/**/*.trx`);
    expect(procs.argsOf('test')).toHaveLength(1);
    const test = procs.argsOf('test')[0];
    expect(test.slice(0, 3)).toEqual(['test', solution, '--no-build']);
    expect(test).toEqual(expect.arrayContaining(['--no-build', '--collect', 'XPlat Code Coverage;Format=opencover', '--configuration', 'Release']));
    expect(procs.calls.find((c) => c.args.includes('test'))?.env?.SONAR_TOKEN).toBeUndefined();
    expect(result.coverageTool).toBe('coverlet');
    expect(result.tests).toEqual({ total: 5, passed: 4, failed: 1, skipped: 0 });
    expect(result.warnings.some((w) => w.includes('1 test(s) failed'))).toBe(true);
    expect(result.gate?.status).toBe('ERROR');
    // The gate of exactly this analysis (the task's analysisId).
    expect(Object.fromEntries(server.calls('/api/qualitygates/project_status')[0].params)).toEqual({ analysisId: 'AZ-analysis' });
    expect(result.gate?.conditions.map((c) => c.metricKey)).toEqual(['new_coverage', 'new_duplicated_lines_density', 'new_violations']);
    expect(result.measures).toMatchObject({ new_coverage: '19.5', new_lines_to_cover: '70', new_uncovered_lines: '54' });
    expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(true);
  });

  it('adapts to 9.9: sonar.login in the parameters, Java required', async () => {
    const procs = processes();
    const { run } = await analyze('smells', recordedServer('9.9'), procs);
    await expect(run).rejects.toMatchObject({ code: 'javaMissing' });
    expect(procs.argsOf('begin')).toEqual([]);

    const javaHome = path.join(dir, 'jdk');
    writeFile(path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), '');
    const logger = new MemoryLogger();
    const server = recordedServer('9.9', { '/api/ce/task': json({ task: { id: 't', status: 'SUCCESS' } }) });
    const client = new SonarClient({ serverUrl: 'https://s', token: TOKEN, transport: server.transport, logger });
    const procs2 = processes();
    const result = await runAnalysis({ kind: 'smells', solution, projectKey: 'legacy-app', token: TOKEN, settings: settings() }, { client, runProcess: procs2.run, logger, env: { JAVA_HOME: javaHome } }, new AbortController().signal);
    expect(JSON.parse(procs2.calls.find((c) => c.args.includes('begin'))!.env!.SONARQUBE_SCANNER_PARAMS!)).toEqual({ 'sonar.login': TOKEN });
    expect(Object.fromEntries(server.calls('/api/issues/search')[0].params)).toMatchObject({ componentKeys: 'legacy-app', types: 'CODE_SMELL', resolved: 'false' });
    expect(result.issues.map((i) => i.path)).toEqual(['src/Billing/Invoice.cs', 'src/Billing/Invoice.cs', 'src/Billing/Tax.cs']);
    expect(result.issues[0].localPath).toBeUndefined();
  });

  const failing: [string, () => { server?: FakeServer; procs?: FakeProcesses; input?: Partial<RunInput>; prepare?: () => void }, string, boolean][] = [
    ['a Community server', () => ({ server: server2026({ '/api/navigation/global': json({ edition: 'community' }) }) }), 'communityEdition', false],
    ['an invalid token', () => ({ server: server2026({ '/api/authentication/validate': json({ valid: false }) }) }), 'badToken', false],
    ['a server that is starting', () => ({ server: server2026({ '/api/system/status': json({ status: 'STARTING' }) }) }), 'serverNotUp', false],
    ['a 401 on an API call', () => ({ server: server2026({ '/api/navigation/global': json({}, 401), '/api/authentication/validate': json({}, 401) }) }), 'badToken', false],
    ['a detached HEAD', () => ({ prepare: () => git(dir, 'checkout', '-q', '--detach') }), 'detachedHead', false],
    ['a missing base branch', () => ({ input: { settings: settings({ baseBranch: 'develop' }) } }), 'baseBranchMissing', false],
    ['a missing scanner', () => ({ procs: new FakeProcesses().on(has('list'), { output: '' }) }), 'scannerMissing', false],
    ['packages that are not restored', () => ({ procs: processes().on(() => false, {}), prepare: () => undefined }), 'restoreNeeded', true],
    ['a token without Execute Analysis', () => ({}), 'noExecuteAnalysis', true],
    ['a failed background task', () => ({ server: server2026({ '/api/ce/task': json(fixture('sonar', '9.9', 'ce-task.json')) }) }), 'analysisFailed', true],
    ['a background task that never finishes', () => ({ server: server2026({ '/api/ce/task': json({ task: { id: 't', status: 'IN_PROGRESS' } }) }), input: { settings: settings({ analysisTimeoutSeconds: 0.05 }) } }), 'analysisTimeout', true],
    ['a compiler error', () => ({}), 'buildFailed', true],
  ];

  for (const [name, setup, code, begun] of failing) {
    it(`reports ${name} as ${code}${begun ? ' and removes the scanner folder' : ' before starting the scanner'}`, async () => {
      const s = setup();
      s.prepare?.();
      let procs = s.procs ?? processes();
      if (code === 'restoreNeeded') {
        procs = new FakeProcesses().on(has('--global'), { output: TOOLS }).on(has('list'), { output: '' }).on(has('begin'), (o) => {
          fs.mkdirSync(path.join(o.cwd, '.sonarqube'), { recursive: true });
          return { exitCode: 0 };
        }).on(has('build'), { exitCode: 1, output: fixture('scanner-output', 'build-no-restore.log') });
      }
      if (code === 'noExecuteAnalysis') {
        procs = processes();
        procs = new FakeProcesses().on(has('end'), { exitCode: 1, output: fixture('scanner-output', 'end-no-execute-analysis.log') });
        const base = processes();
        procs.on(() => true, (o) => base.run(o));
      }
      if (code === 'buildFailed') {
        const base = processes();
        procs = new FakeProcesses().on(has('build'), { exitCode: 1, output: 'P.cs(3,1): error CS1002: ; expected [/r/P.csproj]\nBuild FAILED.' }).on(() => true, (o) => base.run(o));
      }
      const { run } = await analyze('smells', s.server ?? server2026(), procs, s.input ?? {});
      const error = (await run.catch((e) => e)) as ForeshockError;
      expect(error).toBeInstanceOf(ForeshockError);
      expect(error.code).toBe(code);
      expect(procs.calls.some((c) => c.args.includes('begin'))).toBe(begun);
      expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(false);
      if (code === 'buildFailed') {
        expect(error.detail).toContain('error CS1002');
      }
    });
  }

  it('cancels a running build and cleans up', async () => {
    const controller = new AbortController();
    const base = processes();
    const procs = new FakeProcesses()
      .on(has('build'), (o: RunOptions) => {
        controller.abort();
        expect(o.signal?.aborted).toBe(true);
        return { exitCode: null, cancelled: true };
      })
      .on(() => true, (o) => base.run(o));
    const { run } = await analyze('smells', server2026(), procs, {}, controller.signal);
    await expect(run).rejects.toMatchObject({ code: 'cancelled' });
    expect(procs.argsOf('end')).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(false);
  });

  it('warns about uncommitted files outside the branch commits and stops when the user says so', async () => {
    const procs = processes();
    const logger = new MemoryLogger();
    const server = server2026();
    const client = new SonarClient({ serverUrl: 'https://sonar.example.com', token: TOKEN, transport: server.transport, logger });
    let asked: string[] = [];
    const run = runAnalysis(
      { kind: 'smells', solution, projectKey: 'foreshock-sample', token: TOKEN, settings: settings() },
      { client, runProcess: procs.run, logger, confirmOutsideFiles: async (files) => ((asked = files), false) },
      new AbortController().signal,
    );
    await expect(run).rejects.toMatchObject({ code: 'cancelled' });
    expect(asked).toContain('SmellSample.sln');
    expect(procs.argsOf('begin')).toEqual([]);

    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'work');
    const { run: second } = await analyze('smells', server2026(), processes());
    expect((await second).warnings.filter((w) => w.includes('uncommitted'))).toEqual([]);
  });

  it('can analyze without pull request parameters (local Community server verification)', async () => {
    const server = server2026({ '/api/navigation/global': json({ edition: 'community' }) });
    const procs = processes();
    const { run } = await analyze('smells', server, procs, { withoutPullRequest: true });
    const result = await run;
    expect(procs.argsOf('begin')[0].some((a) => a.includes('pullrequest'))).toBe(false);
    expect(server.calls('/api/issues/search')[0].params.has('pullRequest')).toBe(false);
    expect(result.pullRequestUrl).toBe('https://sonar.example.com/dashboard?id=foreshock-sample');
  });

  it('passes the token as arguments when configured, masked in the log', async () => {
    const procs = processes();
    const { run, logger } = await analyze('smells', server2026(), procs, { settings: settings({ tokenTransport: 'argument' }) });
    await run;
    expect(procs.argsOf('begin')[0].at(-1)).toBe(`/d:sonar.token=${TOKEN}`);
    expect(procs.calls.find((c) => c.args.includes('begin'))?.env?.SONAR_TOKEN).toBeUndefined();
    expect(logger.text).toContain('/d:sonar.token=*****');
    expect(logger.text).not.toContain(TOKEN);
  });
});

describe('staged changes: a temporary snapshot around end', () => {
  /** Commits the sample files on the branch, then stages a change to a file no branch commit touches. */
  function stageOutsideChange(): void {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'sample');
    git(dir, 'branch', '-f', 'master');
    writeFile(path.join(dir, 'src', 'SmellSample', 'PriceCalculator.cs'), 'class P { int x; }');
    git(dir, 'commit', '-q', '-am', 'branch work');
    writeFile(path.join(dir, 'src', 'SmellSample', 'ShippingRules.cs'), 'class S { int staged; }');
    git(dir, 'add', 'src/SmellSample/ShippingRules.cs');
  }
  const repoState = () => ({
    head: git(dir, 'rev-parse', 'HEAD'),
    ref: git(dir, 'symbolic-ref', 'HEAD'),
    status: git(dir, 'status', '--porcelain=v2'),
    cached: git(dir, 'diff', '--cached'),
  });

  it('end sees HEAD at a detached snapshot of the index; afterwards HEAD, index and working tree are as before', async () => {
    stageOutsideChange();
    const before = repoState();
    let during: { head: string; detached: boolean; files: string } | undefined;
    const base = processes();
    const procs = new FakeProcesses()
      .on(has('end'), (o) => {
        during = { head: git(dir, 'rev-parse', 'HEAD'), detached: spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: dir }).status !== 0, files: git(dir, 'diff', '--name-only', 'master', 'HEAD') };
        return base.run(o);
      })
      .on(() => true, (o) => base.run(o));
    const { run, logger } = await analyze('smells', server2026(), procs);
    const result = await run;
    expect(during?.detached).toBe(true);
    expect(during?.head).not.toBe(before.head);
    expect(during?.files.split('\n').sort()).toEqual(['src/SmellSample/PriceCalculator.cs', 'src/SmellSample/ShippingRules.cs']);
    expect(repoState()).toEqual(before);
    expect(result.snapshot).toEqual({ mode: 'staged', files: 1 });
    // begin pins the analysis to the real HEAD, never the snapshot.
    expect(procs.argsOf('begin')[0]).toContain(`/d:sonar.scm.revision=${before.head}`);
    expect(logger.text).toMatch(/git> git .*update-ref --no-deref .*HEAD/);
    expect(logger.text).toMatch(/HEAD restored: refs\/heads\/feature\/smells/);
  });

  it('restores HEAD when end fails, and makes no snapshot with includeChanges "committed"', async () => {
    stageOutsideChange();
    const before = repoState();
    const base = processes();
    const failing = new FakeProcesses().on(has('end'), { exitCode: 1, output: fixture('scanner-output', 'end-no-execute-analysis.log') }).on(() => true, (o) => base.run(o));
    await expect((await analyze('smells', server2026(), failing)).run).rejects.toMatchObject({ code: 'noExecuteAnalysis' });
    expect(repoState()).toEqual(before);

    let asked: { files: string[]; mode: string } | undefined;
    const procs = processes();
    const logger = new MemoryLogger();
    const server = server2026();
    const client = new SonarClient({ serverUrl: 'https://sonar.example.com', token: TOKEN, transport: server.transport, logger });
    const result = await runAnalysis(
      { kind: 'smells', solution, projectKey: 'foreshock-sample', token: TOKEN, settings: settings({ includeChanges: 'committed' }) },
      { client, runProcess: procs.run, logger, confirmOutsideFiles: async (files, mode) => ((asked = { files, mode }), true) },
      new AbortController().signal,
    );
    expect(asked).toEqual({ files: ['src/SmellSample/ShippingRules.cs'], mode: 'committed' });
    expect(result.snapshot).toBeUndefined();
    expect(logger.text).not.toContain('update-ref');
  });

  it('staged mode lists only files that are neither staged nor committed; a merge in progress falls back to committed', async () => {
    stageOutsideChange();
    writeFile(path.join(dir, 'Untracked.cs'), 'class U { }');
    let asked: string[] = [];
    const procs = processes();
    const logger = new MemoryLogger();
    const server = server2026();
    const client = new SonarClient({ serverUrl: 'https://sonar.example.com', token: TOKEN, transport: server.transport, logger });
    const go = (over: Partial<RunSettings>) =>
      runAnalysis(
        { kind: 'smells', solution, projectKey: 'foreshock-sample', token: TOKEN, settings: settings(over) },
        { client, runProcess: procs.run, logger, confirmOutsideFiles: async (files) => ((asked = files), true) },
        new AbortController().signal,
      );
    await go({});
    expect(asked).toEqual(['Untracked.cs']);
    asked = [];
    await go({ includeChanges: 'all' });
    expect(asked).toEqual([]);
    fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), `${git(dir, 'rev-parse', 'master')}\n`);
    const merging = await go({});
    expect(merging.warnings.some((w) => w.includes('a merge is in progress'))).toBe(true);
    expect(asked.sort()).toEqual(['Untracked.cs', 'src/SmellSample/ShippingRules.cs']);
    expect(merging.snapshot).toBeUndefined();
  });
});

describe('Run Tests & Check Coverage (local)', () => {
  const calc = () => path.join(dir, 'src', 'SmellSample', 'PriceCalculator.cs');
  /** dotnet test writes a coverlet report: PriceCalculator.cs lines 1-4 (3 covered), one condition of two on line 2. */
  function coverageProcesses(): FakeProcesses {
    return new FakeProcesses()
      .on(has('tool', 'list', '--global'), { output: TOOLS })
      .on(has('tool', 'list'), { output: '' })
      .on(has('build'), { exitCode: 0, output: 'Build succeeded.' })
      .on(has('test'), (o) => {
        const results = o.args[o.args.indexOf('--results-directory') + 1];
        writeFile(
          path.join(results, 'guid', 'coverage.opencover.xml'),
          `<CoverageSession><Modules><Module><Files><File uid="1" fullPath="${calc()}" /></Files><Classes><Class><Methods><Method><Name>M</Name><FileRef uid="1" /><SequencePoints><SequencePoint vc="1" sl="1" fileid="1" /><SequencePoint vc="1" sl="2" fileid="1" /><SequencePoint vc="1" sl="3" fileid="1" /><SequencePoint vc="0" sl="4" fileid="1" /></SequencePoints><BranchPoints><BranchPoint vc="1" path="0" offset="1" offsetend="2" sl="2" fileid="1" /><BranchPoint vc="0" path="1" offset="1" offsetend="3" sl="2" fileid="1" /></BranchPoints></Method></Methods></Class></Classes></Module></Modules></CoverageSession>`,
        );
        return { exitCode: 0, output: 'Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 1 s - SmellSample.Tests.dll (net8.0)' };
      });
  }

  beforeEach(() => {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'sample');
    git(dir, 'branch', '-f', 'master');
    writeFile(calc(), 'class P {\n  int A(bool b) => b ? 1 : 2;\n  int B() => 3;\n  int C() => 4;\n}\n');
    git(dir, 'add', '-A');
  });

  it('no scanner, nothing sent: incremental build, one dotnet test with coverlet, the gate threshold from the server, the formula locally', async () => {
    const server = server2026();
    const procs = coverageProcesses();
    const { run, steps } = await analyze('coverage', server, procs);
    const result = await run;
    expect(steps).toEqual(['server', 'git', 'tools', 'build', 'test', 'results']);
    expect(procs.calls.some((c) => c.args.includes('sonarscanner') || c.args.includes('begin') || c.args.includes('end'))).toBe(false);
    expect(procs.argsOf('build')).toEqual([['build', solution, '--no-restore', '-nologo']]);
    expect(procs.argsOf('test')[0]).toEqual(expect.arrayContaining(['--collect', 'XPlat Code Coverage;Format=opencover']));
    expect(procs.calls.find((c) => c.args.includes('test'))?.env?.SONARQUBE_SCANNER_PARAMS).toBeUndefined();
    expect(server.calls('/api/ce/task')).toHaveLength(0);
    expect(server.calls('/api/qualitygates/show')).toHaveLength(1);
    // New lines 1-4 (and 5, a brace without a sequence point): 3 of 4 lines, 1 of 2 conditions -> 4/6.
    expect(result.local?.counts).toEqual({ coverableLines: 4, coveredLines: 3, conditions: 2, coveredConditions: 1 });
    expect(result.local?.verdict).toEqual({ status: 'ignored', conditions: [{ metric: 'new_coverage', threshold: 80, actualTenths: 667, passed: false, needed: 1 }] });
    expect(result.local?.files[0].metrics.uncoveredLines).toEqual([4]);
    expect(result.local?.policy.gateName).toBe('Sonar way');
    expect(result.tests).toEqual({ total: 5, passed: 5, failed: 0, skipped: 0 });
    expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(false);
    const reportDir = procs.argsOf('test')[0][procs.argsOf('test')[0].indexOf('--results-directory') + 1];
    expect(fs.existsSync(reportDir)).toBe(false);

    // Small-change rule off: failed. The policy is reused (no server calls for it).
    const policy = { ...result.local!.policy, ignoreSmallChanges: false };
    const second = await (await analyze('coverage', server, coverageProcesses(), { policy })).run;
    expect(second.local?.verdict.status).toBe('failed');
    expect(server.calls('/api/qualitygates/show')).toHaveLength(1);
  });

  it('works on a Community server and needs coverlet', async () => {
    const community = server2026({ '/api/navigation/global': json({ edition: 'community' }) });
    expect((await (await analyze('coverage', community, coverageProcesses())).run).local).toBeDefined();
    writeFile(path.join(dir, 'tests', 'SmellSample.Tests', 'SmellSample.Tests.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>');
    await expect((await analyze('coverage', server2026(), coverageProcesses())).run).rejects.toMatchObject({ code: 'localCoverageUnavailable' });
  });
});

describe('resolveIssuePaths', () => {
  it('looks below each root in order', () => {
    const files = new Set([path.resolve('/repo/src/A.cs'), path.resolve('/sln/B.cs')]);
    const resolved = resolveIssuePaths(
      [
        { key: '1', rule: 'r', message: 'm', component: 'p:src/A.cs', path: 'src/A.cs', impacts: [] },
        { key: '2', rule: 'r', message: 'm', component: 'p:B.cs', path: 'B.cs', impacts: [] },
        { key: '3', rule: 'r', message: 'm', component: 'p', impacts: [] },
      ],
      ['/sln', '/repo'],
      (f) => files.has(f),
    );
    expect(resolved.map((i) => i.localPath)).toEqual([path.resolve('/repo/src/A.cs'), path.resolve('/sln/B.cs'), undefined]);
  });
});

describe('build scope: only the changed projects get the analyzers', () => {
  const traversalOf = (o: RunOptions) => o.args.find((a) => a.endsWith('changed-projects.proj'));
  /** The branch changes PriceCalculator.cs (committed); the traversal build writes the scanner's project info when `analyze` is set. */
  function changedScopeProcesses(options: { analyze?: boolean; prebuild?: { exitCode: number; output: string } } = {}): FakeProcesses {
    const base = processes();
    return new FakeProcesses()
      .on(
        (o) => o.args[0] === 'build' && o.args[1] === solution && !o.args.includes('--no-incremental'),
        () => options.prebuild ?? { exitCode: 0, output: 'Build succeeded.' },
      )
      .on(
        (o) => !!traversalOf(o),
        (o) => {
          if (options.analyze !== false) {
            const out = path.join(o.cwd, '.sonarqube', 'out', '0');
            writeFile(path.join(out, 'Issues.json'), '{}');
            writeFile(
              path.join(out, 'ProjectInfo.xml'),
              `<ProjectInfo><FullPath>${path.join(dir, 'src', 'SmellSample', 'SmellSample.csproj')}</FullPath><AnalysisSettings><Property Name="sonar.cs.roslyn.reportFilePaths">${path.join(out, 'Issues.json')}</Property></AnalysisSettings></ProjectInfo>`,
            );
          }
          return { exitCode: 0, output: 'Build succeeded.' };
        },
      )
      .on(has('begin'), (o) => {
        fs.mkdirSync(path.join(o.cwd, '.sonarqube', 'conf'), { recursive: true });
        return { exitCode: 0, output: '12:00:01.000  Using cache base path: /repo\n12:00:01.100  Incremental PR analysis: 3 files out of 4 are unchanged.\nPre-processing succeeded.' };
      })
      .on(() => true, (o) => base.run(o));
  }

  beforeEach(() => {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'sample');
    git(dir, 'branch', '-f', 'master');
    writeFile(path.join(dir, 'src', 'SmellSample', 'PriceCalculator.cs'), 'class P { int unused; }\n');
    writeFile(path.join(dir, 'docs', 'notes.md'), 'notes\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'branch work');
  });

  it('normal build first, then begin, then the changed project with BuildProjectReferences=false, then end', async () => {
    const procs = changedScopeProcesses();
    const { run, logger, steps } = await analyze('smells', server2026(), procs);
    const result = await run;
    expect(steps).toEqual(['server', 'git', 'tools', 'prebuild', 'begin', 'build', 'end', 'wait', 'results']);
    const order = procs.calls.filter((c) => c.args.includes('build') || c.args.includes('begin') || c.args.includes('end')).map((c) => (traversalOf(c) ? 'changed' : c.args.includes('begin') ? 'begin' : c.args.includes('end') ? 'end' : 'normal'));
    expect(order).toEqual(['normal', 'begin', 'changed', 'end']);
    const normal = procs.calls.find((c) => c.args[0] === 'build')!;
    expect(normal.args).toEqual(['build', solution, '--no-restore', '-nologo']);
    expect(normal.env?.SONARQUBE_SCANNER_PARAMS).toBeUndefined();
    const changed = procs.calls.find((c) => traversalOf(c))!;
    expect(changed.args).toEqual(['build', traversalOf(changed), '--no-restore', '-nologo']);
    expect(JSON.parse(changed.env!.SONARQUBE_SCANNER_PARAMS!)).toEqual({ 'sonar.token': TOKEN });
    expect(procs.calls.some((c) => c.args.includes('--no-incremental'))).toBe(false);
    expect(result.buildScope).toMatchObject({ scope: 'changed', totalProjects: 2, projects: [{ name: 'SmellSample', test: false, changedFiles: ['src/SmellSample/PriceCalculator.cs'], layer: 0 }] });
    expect(result.buildScope?.ignoredFiles).toEqual([{ file: 'docs/notes.md', reason: 'not a build input' }]);
    expect(result.pullRequestCache).toMatchObject({ status: 'used', unchanged: 3, total: 4, basePath: '/repo' });
    expect(result.sourceStamps?.['src/SmellSample/PriceCalculator.cs']).toEqual({ sha1: expect.any(String), lines: 2 });
    expect(logger.text).toContain('Build scope: changed — 1 of 2 projects get the analyzers');
    expect(logger.text).toContain('Incremental PR analysis (scanner): 3 of 4 files unchanged');
    expect(logger.text).toMatch(/Timings: server .*prebuild .*build .*; build scope changed \(1 of 2 projects\)/);
    expect(result.steps.map((s) => s.step)).toContain('prebuild');
    expect(fs.existsSync(path.join(dir, '.sonarqube'))).toBe(false);
  });

  it('falls back to the full build when the analyzers did not run for a changed project, or by setting', async () => {
    const procs = changedScopeProcesses({ analyze: false });
    const result = await (await analyze('smells', server2026(), procs)).run;
    expect(result.buildScope).toMatchObject({ scope: 'full', reason: { code: 'notAnalyzed', projects: ['SmellSample'] } });
    expect(procs.argsOf('--no-incremental')).toEqual([['build', solution, '--no-restore', '--no-incremental', '-nologo']]);
    expect(result.warnings.some((w) => w.includes('the analyzers did not run for SmellSample'))).toBe(true);

    const bySetting = changedScopeProcesses();
    const full = await (await analyze('full', server2026(), bySetting, { settings: settings({ buildScope: 'full' }) })).run;
    expect(full.buildScope).toMatchObject({ scope: 'full', reason: { code: 'setting' } });
    expect(bySetting.calls.some((c) => traversalOf(c))).toBe(false);
    expect(bySetting.argsOf('build')[0]).toEqual(['build', solution, '--no-restore', '--no-incremental', '-nologo']);
  });

  it('a global input changes: full build without the normal build first', async () => {
    writeFile(path.join(dir, 'Directory.Build.props'), '<Project />');
    git(dir, 'add', '-A');
    const procs = changedScopeProcesses();
    const { run, steps } = await analyze('smells', server2026(), procs);
    const result = await run;
    expect(result.buildScope).toMatchObject({ scope: 'full', reason: { code: 'globalInput', file: 'Directory.Build.props' } });
    expect(steps).not.toContain('prebuild');
    expect(procs.argsOf('build')).toEqual([['build', solution, '--no-restore', '--no-incremental', '-nologo']]);
  });

  it('the normal build fails: compiler errors stop the run before begin, other failures fall back', async () => {
    const broken = changedScopeProcesses({ prebuild: { exitCode: 1, output: 'src/SmellSample/PriceCalculator.cs(1,11): error CS1002: ; expected [x.csproj]' } });
    await expect((await analyze('smells', server2026(), broken)).run).rejects.toMatchObject({ code: 'buildFailed' });
    expect(broken.calls.some((c) => c.args.includes('begin'))).toBe(false);

    const odd = changedScopeProcesses({ prebuild: { exitCode: 1, output: 'MSBUILD : error MSB1009: something odd' } });
    const result = await (await analyze('smells', server2026(), odd)).run;
    expect(result.buildScope).toMatchObject({ scope: 'full', reason: { code: 'prebuildFailed', exitCode: 1 } });
    expect(odd.argsOf('--no-incremental')).toHaveLength(1);
  });

  it('full analysis: tests run --no-build after the changed-projects build', async () => {
    const procs = changedScopeProcesses();
    const { run, steps } = await analyze('full', server2026(), procs);
    await run;
    expect(steps).toEqual(['server', 'git', 'tools', 'prebuild', 'begin', 'build', 'test', 'end', 'wait', 'results']);
    expect(procs.argsOf('test')[0]).toEqual(expect.arrayContaining(['test', solution, '--no-build']));
  });
});
