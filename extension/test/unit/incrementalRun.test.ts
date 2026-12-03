// The glue between the run and the incremental coverage engine, with fake dotnet processes.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAnalysis, type RunInput, type RunSettings } from '../../src/core/analysis';
import {
  acquireCacheLock,
  clearCoverageCache,
  coverageCacheDirectory,
  describeIncremental,
  identifyingNames,
  projectTestArguments,
  runCompleted,
  splitUserFilter,
  usesTestingPlatform,
  runWithLimit,
} from '../../src/core/incrementalCoverage';
import { MemoryLogger } from '../../src/core/logger';
import type { RunOptions, RunResult } from '../../src/core/processRunner';
import { SonarClient } from '../../src/core/sonarClient';
import { openCoverReport, testClass } from '../incremental/helpers';
import { FakeProcesses, fixture, git, gitRepo, has, recordedServer, tempDir, writeFile } from './helpers';

const TOKEN = 'squ_incremental_test_token_abcdef';
const TOOLS = 'Package Id   Version   Commands\n------\ndotnet-sonarscanner   12.1.0   dotnet-sonarscanner\ndotnet-coverage   18.0.0   dotnet-coverage\n';
const SDK_TEST = (extra = '') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n    <PackageReference Include="xunit" Version="2.9.3" />\n    <PackageReference Include="coverlet.collector" Version="6.0.4" />\n    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />\n  </ItemGroup>\n${extra}</Project>\n`;
const NEW_TEST = '\n    [Fact]\n    public void Subtracts() => Assert.Equal(1, Calc.Sub(3, 2));\n';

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
  ...over,
});

let dir: string;
let cleanup: () => void;
let solution: string;
const file = (rel: string) => path.join(dir, rel);

beforeEach(() => {
  ({ dir, cleanup } = tempDir('foreshock-incrun-'));
  gitRepo(dir, 'master', 'feature/tests');
  solution = file('App.sln');
  writeFile(
    solution,
    [
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Lib", "src\\Lib\\Lib.csproj", "{1}"',
      'EndProject',
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "T1", "tests\\T1\\T1.csproj", "{2}"',
      'EndProject',
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "T2", "tests\\T2\\T2.csproj", "{3}"',
      'EndProject',
      '',
    ].join('\n'),
  );
  writeFile(file('src/Lib/Lib.csproj'), '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n');
  writeFile(file('src/Lib/Calc.cs'), 'namespace Lib;\npublic static class Calc\n{\n    public static int Add(int a, int b) => a + b;\n}\n');
  writeFile(file('tests/T1/T1.csproj'), SDK_TEST());
  writeFile(file('tests/T1/CalcTests.cs'), testClass('    [Fact]\n    public void Adds() => Assert.Equal(3, Calc.Add(1, 2));\n'));
  writeFile(file('tests/T2/T2.csproj'), SDK_TEST());
  writeFile(file('tests/T2/MoreTests.cs'), testClass('    [Fact] public void Works() { }\n', 'public class MoreTests'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'sample');
});

afterEach(() => cleanup());

interface Behavior {
  /** Output of a test run (default: one passed test). */
  output?: (o: RunOptions) => string;
  /** Write no coverage report for these runs. */
  noReport?: (o: RunOptions) => boolean;
  exitCode?: (o: RunOptions) => number;
}

/** dotnet that behaves like a real run: coverlet writes `<results>/<guid>/coverage.opencover.xml`. */
function processes(behavior: Behavior = {}, events: string[] = []): FakeProcesses {
  const stateFile = path.join(coverageCacheDirectory(solution), 'state.json');
  return new FakeProcesses()
    .on(has('tool', 'list', '--global'), { output: TOOLS })
    .on(has('tool', 'list'), { output: '' })
    .on(has('--version'), { output: '10.0.108\n' })
    .on(has('begin'), (o) => {
      fs.mkdirSync(path.join(o.cwd, '.sonarqube', 'conf'), { recursive: true });
      return { exitCode: 0, output: 'Pre-processing succeeded.' };
    })
    .on(has('build'), { exitCode: 0, output: 'Build succeeded.' })
    .on(has('test'), (o) => {
      events.push(`test ${path.basename(o.args[1])}${o.args.includes('--filter') ? ' filtered' : ''}`);
      const results = o.args[o.args.indexOf('--results-directory') + 1];
      if (!behavior.noReport?.(o)) {
        writeFile(path.join(results, 'f00d-guid', 'coverage.opencover.xml'), openCoverReport('Lib', file('src/Lib/Calc.cs'), [[4, 1]]));
      }
      writeFile(path.join(results, 'run.trx'), '<TestRun/>');
      return { exitCode: behavior.exitCode?.(o) ?? 0, output: behavior.output?.(o) ?? 'Passed!  - Failed:     0, Passed:     1, Skipped:     0, Total:     1, Duration: 1 s - T.dll (net8.0)' };
    })
    .on(has('end'), (o) => {
      events.push(`end (cache committed: ${fs.existsSync(stateFile) ? fs.statSync(stateFile).mtimeMs : 'no'})`);
      writeFile(path.join(o.cwd, '.sonarqube', 'out', '.sonar', 'report-task.txt'), fixture('sonar', '26.2', 'report-task.txt'));
      return { exitCode: 0, output: 'Post-processing succeeded.' };
    });
}

async function gate(procs: FakeProcesses, over: Partial<RunInput> = {}) {
  const logger = new MemoryLogger();
  const server = recordedServer('26.2', { '/api/server/version': { status: 200, headers: {}, body: '2026.1.3.120000' } });
  const client = new SonarClient({ serverUrl: 'https://sonar.example.com', token: TOKEN, transport: server.transport, logger });
  const names: string[] = [];
  const result = await runAnalysis(
    { kind: 'gate', solution, projectKey: 'k', token: TOKEN, settings: settings(), incremental: { full: false }, ...over },
    { client, runProcess: procs.run, logger, env: { PATH: '' }, onIdentifiers: (n) => names.push(...n) },
    new AbortController().signal,
  );
  return { result, logger, names };
}

const testCalls = (procs: FakeProcesses) => procs.calls.filter((c) => c.args[0] === 'test');
const beginProperty = (procs: FakeProcesses, name: string) => {
  const arg = procs.argsOf('begin')[0].find((a) => a.startsWith(`/d:${name}=`));
  return arg?.slice(`/d:${name}=`.length).split(',');
};
const slash = (p: string) => p.split(path.sep).join('/');

describe('incremental coverage in the gate run', () => {
  it('first run is full; after adding a test only that test runs, begin gets the exact report list, the cache is committed after end', async () => {
    const events: string[] = [];
    const first = processes({}, events);
    const { result: r1 } = await gate(first);
    expect(r1.incremental).toMatchObject({ mode: 'full', committed: true });
    expect(r1.incremental?.fullReason).toMatch(/no coverage cache yet/);
    expect(r1.incremental?.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:runNewProject', 'T2:runNewProject']);
    // One dotnet test per test project (not the solution), into the cache's run folders, no filter.
    const runs1 = testCalls(first);
    expect(runs1.map((c) => c.args[1])).toEqual([file('tests/T1/T1.csproj'), file('tests/T2/T2.csproj')]);
    for (const call of runs1) {
      expect(call.args.slice(0, 5)).toEqual(['test', call.args[1], '--no-build', '--results-directory', expect.stringContaining(path.join('.foreshock', 'cache', 'runs'))]);
      expect(call.args).toEqual(expect.arrayContaining(['--collect', 'XPlat Code Coverage;Format=opencover', '--logger', 'trx']));
      expect(call.args).not.toContain('--filter');
      expect(call.env?.SONARQUBE_SCANNER_PARAMS).toBeUndefined();
    }
    const reports1 = runs1.map((c) => slash(path.join(c.args[4], 'coverage.opencover.xml')));
    expect(beginProperty(first, 'sonar.cs.opencover.reportsPaths')).toEqual(reports1);
    expect(beginProperty(first, 'sonar.cs.vstest.reportsPaths')).toEqual(runs1.map((c) => `${slash(c.args[4])}/*.trx`));
    // Committed after end, not before.
    expect(events.at(-1)).toBe('end (cache committed: no)');
    expect(fs.existsSync(path.join(coverageCacheDirectory(solution), 'state.json'))).toBe(true);
    reports1.forEach((r) => expect(fs.existsSync(r)).toBe(true));
    expect(fs.readFileSync(file('.foreshock/.gitignore'), 'utf8')).toMatch(/^\*$/m);
    expect(fs.existsSync(file('.foreshock/cache.lock'))).toBe(false);
    expect(git(dir, 'status', '--porcelain')).toBe('');

    writeFile(file('tests/T1/CalcTests.cs'), fs.readFileSync(file('tests/T1/CalcTests.cs'), 'utf8').replace('Calc.Add(1, 2));\n', `Calc.Add(1, 2));\n${NEW_TEST}`));
    const second = processes();
    const { result: r2, logger, names } = await gate(second);
    expect(r2.incremental?.mode).toBe('incremental');
    expect(r2.incremental?.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:runNewTests', 'T2:reuse']);
    expect(r2.incremental?.projects[0].newTests).toEqual(['Sample.Tests.CalcTests.Subtracts']);
    const runs2 = testCalls(second);
    expect(runs2).toHaveLength(1);
    expect(runs2[0].args.slice(0, 7)).toEqual(['test', file('tests/T1/T1.csproj'), '--no-build', '--results-directory', expect.stringContaining(path.join('.foreshock', 'cache', 'runs')), '--filter', 'FullyQualifiedName~Sample.Tests.CalcTests.Subtracts']);
    // Cached reports of both projects plus the new run's report, nothing else.
    const newReport = slash(path.join(runs2[0].args[4], 'coverage.opencover.xml'));
    expect(beginProperty(second, 'sonar.cs.opencover.reportsPaths')).toEqual([reports1[0], newReport, reports1[1]]);
    expect(beginProperty(second, 'sonar.cs.vstest.reportsPaths')).toHaveLength(3);
    expect(r2.incremental?.committed).toBe(true);
    expect(describeIncremental(r2.incremental!)).toBe('incremental: 1 project ran (1 new test), 1 reused');
    expect(logger.text).toContain('Coverage plan: T1: run new tests only.');
    expect(logger.text).toContain('Tests: incremental: 1 project ran (1 new test), 1 reused.');
    expect(names).toEqual(expect.arrayContaining(['Lib', 'Sample.Tests', 'Sample.Tests.CalcTests.Subtracts', 'CalcTests', 'Subtracts']));

    // Nothing changed: nothing runs, every report is reused.
    const third = processes();
    const { result: r3 } = await gate(third);
    expect(testCalls(third)).toEqual([]);
    expect(r3.incremental?.projects.map((p) => p.action)).toEqual(['reuse', 'reuse']);
    expect(beginProperty(third, 'sonar.cs.opencover.reportsPaths')).toEqual([reports1[0], newReport, reports1[1]]);
    expect(r3.tests).toBeUndefined();
  });

  it('combines the user\'s own --filter with the filter for new tests', async () => {
    const over = { settings: settings({ testArguments: ['--filter', 'Category!=Slow', '--blame'] }) };
    const first = processes();
    await gate(first, over);
    expect(testCalls(first)[0].args).toEqual(expect.arrayContaining(['--filter', 'Category!=Slow', '--blame']));
    writeFile(file('tests/T1/CalcTests.cs'), fs.readFileSync(file('tests/T1/CalcTests.cs'), 'utf8').replace('Calc.Add(1, 2));\n', `Calc.Add(1, 2));\n${NEW_TEST}`));
    const second = processes();
    await gate(second, over);
    const args = testCalls(second)[0].args;
    expect(args.filter((a) => a === '--filter')).toHaveLength(1);
    expect(args[args.indexOf('--filter') + 1]).toBe('(Category!=Slow)&(FullyQualifiedName~Sample.Tests.CalcTests.Subtracts)');
  });

  it('escalates a filtered run without a report (or without a selected test) to a whole-project run', async () => {
    await gate(processes());
    writeFile(file('tests/T1/CalcTests.cs'), fs.readFileSync(file('tests/T1/CalcTests.cs'), 'utf8').replace('Calc.Add(1, 2));\n', `Calc.Add(1, 2));\n${NEW_TEST}`));
    const events: string[] = [];
    const procs = processes({ noReport: (o) => o.args.includes('--filter') }, events);
    const { result, logger } = await gate(procs);
    expect(events.filter((e) => e.startsWith('test'))).toEqual(['test T1.csproj filtered', 'test T1.csproj']);
    const [filtered, whole] = testCalls(procs);
    // Same results folder (its report path was already given to begin).
    expect(whole.args[4]).toBe(filtered.args[4]);
    expect(result.incremental?.projects[0]).toMatchObject({ name: 'T1', action: 'rerunProject', escalated: true });
    expect(result.incremental?.projects[0].problem).toBeUndefined();
    expect(logger.text).toMatch(/T1: Its filtered run produced no usable coverage report/);
    expect(result.warnings.filter((w) => w.includes('incomplete'))).toEqual([]);
    // The commit keeps only the fresh whole-project report for T1.
    const state = JSON.parse(fs.readFileSync(path.join(coverageCacheDirectory(solution), 'state.json'), 'utf8'));
    const t1 = Object.values(state.projects as Record<string, { project: string; reports: { path: string }[] }>).find((p) => p.project.endsWith('T1.csproj'))!;
    expect(t1.reports.map((r) => r.path)).toEqual([path.join(filtered.args[4], 'coverage.opencover.xml')]);

    // A filter that selects no test escalates too.
    writeFile(file('tests/T1/CalcTests.cs'), fs.readFileSync(file('tests/T1/CalcTests.cs'), 'utf8').replace('Calc.Sub(3, 2));\n', 'Calc.Sub(3, 2));\n\n    [Fact]\n    public void Third() { }\n'));
    const none = processes({ output: (o) => (o.args.includes('--filter') ? 'No test matches the given testcase filter `FullyQualifiedName~X` in /t/T1.dll' : 'Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3, Duration: 1 s - T1.dll (net8.0)') });
    const { result: again } = await gate(none);
    expect(testCalls(none).map((c) => c.args.includes('--filter'))).toEqual([true, false]);
    expect(again.incremental?.projects[0]).toMatchObject({ action: 'rerunProject', escalated: true });
  });

  it('a project whose run did not complete is not cached and runs again next time', async () => {
    const procs = processes({ exitCode: (o) => (o.args[1].endsWith('T2.csproj') ? 1 : 0), output: (o) => (o.args[1].endsWith('T2.csproj') ? 'The active test run was aborted. Reason: Test host process crashed' : 'Passed!  - Failed:     0, Passed:     1, Skipped:     0, Total:     1, Duration: 1 s - T1.dll') });
    const { result } = await gate(procs);
    expect(result.incremental?.projects[1].problem).toBe('the test run did not complete');
    expect(result.incremental?.dropped).toEqual([{ name: 'T2', reason: 'its last test run did not complete.' }]);
    const next = processes();
    const { result: again } = await gate(next);
    expect(again.incremental?.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:reuse', 'T2:runNewProject']);
    expect(again.incremental?.projects[1].reason).toMatch(/did not complete/);
  });

  it('failed tests still count as a completed run', async () => {
    const procs = processes({ exitCode: () => 1, output: () => 'Failed!  - Failed:     1, Passed:     0, Skipped:     0, Total:     1, Duration: 1 s - T.dll' });
    const { result } = await gate(procs);
    expect(result.incremental?.dropped).toEqual([]);
    expect(result.warnings.some((w) => w.includes('test(s) failed'))).toBe(true);
  });

  it('"Run All Tests" ignores the cache and refills it', async () => {
    await gate(processes());
    const procs = processes();
    const { result } = await gate(procs, { incremental: { full: true } });
    expect(testCalls(procs)).toHaveLength(2);
    expect(result.incremental).toMatchObject({ mode: 'full', fullReason: 'A full run was requested.', committed: true });
    const next = processes();
    await gate(next);
    expect(testCalls(next)).toEqual([]);
  });

  it('"Clear Coverage Cache" removes the cache, so the next run is full', async () => {
    await gate(processes());
    expect(clearCoverageCache(solution)).toBe(true);
    expect(fs.existsSync(coverageCacheDirectory(solution))).toBe(false);
    expect(clearCoverageCache(solution)).toBe(false);
    const procs = processes();
    const { result } = await gate(procs);
    expect(testCalls(procs)).toHaveLength(2);
    expect(result.incremental?.mode).toBe('full');
  });

  it('stops before the scanner while another window holds the cache lock; takes over a stale lock', async () => {
    const held = acquireCacheLock(solution);
    const procs = processes();
    await expect(gate(procs)).rejects.toMatchObject({ code: 'cacheLocked', args: [String(process.pid), file('.foreshock/cache.lock')] });
    expect(procs.argsOf('begin')).toEqual([]);
    expect(() => clearCoverageCache(solution)).not.toThrow(); // nothing to clear yet
    held.release();
    expect(fs.existsSync(file('.foreshock/cache.lock'))).toBe(false);

    // A lock left by a process that no longer exists.
    writeFile(file('.foreshock/cache.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, host: 'h', startedAt: '2026-01-01T00:00:00Z' }));
    const lock = acquireCacheLock(solution, { host: 'h', isAlive: () => false });
    expect(JSON.parse(fs.readFileSync(lock.file, 'utf8')).pid).toBe(process.pid);
    expect(() => acquireCacheLock(solution)).toThrow(expect.objectContaining({ code: 'cacheLocked' }));
    lock.release();
    // Another machine's recent lock is respected; a day-old one is not.
    writeFile(file('.foreshock/cache.lock'), JSON.stringify({ pid: 1, host: 'other', startedAt: '2026-01-01T00:00:00Z' }));
    expect(() => acquireCacheLock(solution)).toThrow(expect.objectContaining({ code: 'cacheLocked' }));
    const later = acquireCacheLock(solution, { now: () => new Date(Date.now() + 25 * 3600 * 1000) });
    later.release();
  });

  it('keeps full solution runs for dotnet-coverage and says why', async () => {
    const procs = processes();
    procs.on(has('coverage', 'collect'), { exitCode: 0, output: 'Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 1 s - T.dll' });
    const { result, logger } = await gate(procs, { settings: settings({ coverageTool: 'dotnet-coverage' }) });
    expect(result.incremental).toBeUndefined();
    expect(result.incrementalUnavailable).toMatch(/coverlet \(OpenCover reports\) only/);
    expect(logger.text).toMatch(/Tests: one full run of the solution, because incremental coverage works with coverlet/);
    expect(procs.calls.filter((c) => c.args[0] === 'coverage')).toHaveLength(1);
    expect(fs.existsSync(coverageCacheDirectory(solution))).toBe(false);
  });

  it('leaves the pull request parameters alone: only test runs and report paths differ', async () => {
    const v01 = processes();
    await gate(v01, { incremental: undefined });
    const v02 = processes();
    await gate(v02);
    const withoutReports = (args: readonly string[]) => args.filter((a) => !/reportsPaths=/.test(a));
    expect(withoutReports(v02.argsOf('begin')[0])).toEqual(withoutReports(v01.argsOf('begin')[0]));
    expect(v02.argsOf('begin')[0]).toEqual(expect.arrayContaining(['/d:sonar.pullrequest.key=foreshock-feature-tests', '/d:sonar.pullrequest.branch=feature/tests', '/d:sonar.pullrequest.base=master']));
    expect(v01.argsOf('test')[0][1]).toBe(solution);
  });

  it('runs test projects without coverlet whole, every time, without the collector', async () => {
    writeFile(file('tests/T3/T3.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" /></ItemGroup></Project>');
    fs.appendFileSync(solution, 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "T3", "tests\\T3\\T3.csproj", "{4}"\nEndProject\n');
    await gate(processes());
    const procs = processes();
    const { result } = await gate(procs);
    expect(result.incremental?.projects.map((p) => p.name)).toEqual(['T1', 'T2']);
    const calls = testCalls(procs);
    expect(calls.map((c) => path.basename(c.args[1]))).toEqual(['T3.csproj']);
    expect(calls[0].args).not.toContain('--collect');
    expect(result.warnings.some((w) => w.includes('do not reference coverlet.collector'))).toBe(true);
  });

  it('reruns the whole project for new tests in Microsoft.Testing.Platform mode', async () => {
    writeFile(file('tests/T1/T1.csproj'), SDK_TEST('  <PropertyGroup><TestingPlatformDotnetTestSupport>true</TestingPlatformDotnetTestSupport></PropertyGroup>\n'));
    await gate(processes());
    writeFile(file('tests/T1/CalcTests.cs'), fs.readFileSync(file('tests/T1/CalcTests.cs'), 'utf8').replace('Calc.Add(1, 2));\n', `Calc.Add(1, 2));\n${NEW_TEST}`));
    const procs = processes();
    const { result, logger } = await gate(procs);
    expect(result.incremental?.projects[0]).toMatchObject({ action: 'rerunProject' });
    expect(result.incremental?.projects[0].reason).toMatch(/does not support filtering/);
    expect(testCalls(procs)[0].args).not.toContain('--filter');
    expect(logger.text).toContain('T1.csproj: Microsoft.Testing.Platform mode');
  });

  it('a changed setting (build arguments) makes a full run', async () => {
    await gate(processes());
    const procs = processes();
    const { result } = await gate(procs, { settings: settings({ buildArguments: ['-c', 'Release'] }) });
    expect(result.incremental?.fullReason).toBe('Full run: the build, test or coverage settings changed.');
    expect(testCalls(procs)[0].args).toEqual(expect.arrayContaining(['--configuration', 'Release']));
  });
});

describe('incremental glue helpers', () => {
  it('runs test projects side by side, never more than the limit at once', async () => {
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    await runWithLimit([1, 2, 3, 4, 5], 2, async (n) => {
      started.push(n);
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5 + (n % 2) * 5));
      active--;
    });
    expect(peak).toBe(2);
    expect(started.sort()).toEqual([1, 2, 3, 4, 5]);
    let ran = 0;
    await runWithLimit([], 4, async () => void ran++);
    expect(ran).toBe(0);
  });

  it('splits the user\'s --filter from the other test arguments', () => {
    expect(splitUserFilter(['--filter', 'A=1', '--blame'])).toEqual({ filters: ['A=1'], rest: ['--blame'] });
    expect(splitUserFilter(['--filter:B', '--filter=C'])).toEqual({ filters: ['B', 'C'], rest: [] });
  });

  it('adds a user filter to whole-project runs too', () => {
    const project = { key: 'k', project: '/s/T.csproj', name: 'T', action: 'rerunProject' as const, reason: '', resultsDirectory: '/c/r', keptReports: [], pending: { inputs: {}, testFiles: {} } };
    expect(projectTestArguments(project, 'X=1')).toEqual(['test', '/s/T.csproj', '--no-build', '--results-directory', '/c/r', '--filter', 'X=1']);
    expect(projectTestArguments({ ...project, action: 'reuse' }, 'X=1')).toEqual([]);
  });

  it('detects Microsoft.Testing.Platform mode conservatively', () => {
    const { dir: d, cleanup: done } = tempDir();
    try {
      const project = path.join(d, 'p', 'T.csproj');
      writeFile(project, '<Project Sdk="Microsoft.NET.Sdk"><!-- <TestingPlatformDotnetTestSupport>true</TestingPlatformDotnetTestSupport> --></Project>');
      expect(usesTestingPlatform(project, d)).toBe(false);
      writeFile(project, '<Project Sdk="MSTest.Sdk/3.8.0"></Project>');
      expect(usesTestingPlatform(project, d)).toBe(true);
      writeFile(project, '<Project Sdk="MSTest.Sdk/3.8.0"><PropertyGroup><UseVSTest>true</UseVSTest></PropertyGroup></Project>');
      expect(usesTestingPlatform(project, d)).toBe(false);
      writeFile(path.join(d, 'Directory.Build.props'), '<Project><PropertyGroup><TestingPlatformDotnetTestSupport>true</TestingPlatformDotnetTestSupport></PropertyGroup></Project>');
      expect(usesTestingPlatform(project, d)).toBe(true);
      fs.rmSync(path.join(d, 'Directory.Build.props'));
      writeFile(path.join(d, 'global.json'), '{ "test": { "runner": "Microsoft.Testing.Platform" } }');
      expect(usesTestingPlatform(project, d)).toBe(true);
    } finally {
      done();
    }
  });

  it('counts a run as completed when it exited normally, failed tests included', () => {
    const base: RunResult = { exitCode: 0, signal: null, output: '', durationMs: 1, cancelled: false, timedOut: false };
    expect(runCompleted(base, undefined)).toBe(true);
    expect(runCompleted({ ...base, exitCode: 1 }, { total: 2, passed: 1, failed: 1, skipped: 0 })).toBe(true);
    expect(runCompleted({ ...base, exitCode: 1 }, undefined)).toBe(false);
    expect(runCompleted({ ...base, exitCode: 1, output: 'Test Run Aborted.' }, { total: 2, passed: 1, failed: 1, skipped: 0 })).toBe(false);
    expect(runCompleted({ ...base, cancelled: true }, undefined)).toBe(false);
  });

  it('lists identifying names: projects, test namespaces, classes and methods', () => {
    const names = identifyingNames(['/s/src/Acme.Billing/Acme.Billing.csproj'], {
      mode: 'incremental',
      projects: [{ name: 'Acme.Billing.Tests', project: '/s/t.csproj', action: 'runNewTests', reason: '', newTests: ['Acme.Billing.Tests.InvoiceTests.Adds', 'Acme.Billing.Tests.TaxTests (new class)'] }],
      removed: [],
      dropped: [],
      committed: true,
    });
    expect(names).toEqual(expect.arrayContaining(['Acme.Billing', 'Acme', 'Billing', 'Acme.Billing.Tests', 'Acme.Billing.Tests.InvoiceTests.Adds', 'InvoiceTests', 'TaxTests', 'Adds']));
    expect(names).not.toContain('Tests');
  });
});
