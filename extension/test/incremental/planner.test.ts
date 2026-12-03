import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCacheState, snapshotPath, STATE_FILE, type CacheState } from '../../src/incremental/cache';
import { commitRun, type ProjectRunResult } from '../../src/incremental/commit';
import { escalateToRerun, normalizeSolutionText, planRun, dotnetTestArguments, type Plan, type PlanInput } from '../../src/incremental/planner';
import { coverageReportPaths, finalizeProjectReport, finalizeRunReports, plannedReportPaths } from '../../src/incremental/reports';
import { openCoverReport, tempDir, testClass, writeFile } from './helpers';

const SDK_TEST = (refs: string): string =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />\n    <PackageReference Include="xunit" Version="2.9.3" />\n${refs}\n  </ItemGroup>\n</Project>\n`;
const SDK_LIB = '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n';

const T1_TESTS = `    [Fact]
    public void Adds() => Assert.Equal(3, Calc.Add(1, 2));
`;
const NEW_TEST = `
    [Fact]
    public void Subtracts() => Assert.Equal(1, Calc.Sub(3, 2));
`;

function sln(projects: [string, string][]): string {
  return (
    'Microsoft Visual Studio Solution File, Format Version 12.00\n' +
    projects.map(([name, p], i) => `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${p}", "{0000000${i}-0000-0000-0000-000000000000}"\nEndProject\n`).join('') +
    'Global\n\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n' +
    projects.map((_, i) => `\t\t{0000000${i}-0000-0000-0000-000000000000}.Debug|Any CPU.Build.0 = Debug|Any CPU\n`).join('') +
    '\tEndGlobalSection\nEndGlobal\n'
  );
}

const BASE_PROJECTS: [string, string][] = [
  ['Lib', 'src\\Lib\\Lib.csproj'],
  ['T1', 'tests\\T1\\T1.csproj'],
  ['T2', 'tests\\T2\\T2.csproj'],
];

describe('planner and commit', () => {
  let dir: string;
  let cleanup: () => void;
  let cacheDir: string;
  let solution: string;
  const settings = { coverageTool: 'coverlet', testArguments: [] as string[], sdk: '10.0.108' };

  const input = (extra: Partial<PlanInput> = {}): PlanInput => ({ solution, cacheDir, coverageFormat: 'opencover', settings, ...extra });
  const file = (rel: string): string => path.join(dir, rel);
  const byName = (plan: Plan, name: string) => {
    const project = plan.projects.find((p) => p.name === name);
    if (!project) throw new Error(`no project ${name}`);
    return project;
  };

  /** Pretends to run `dotnet test`: writes a coverlet-style report into a GUID folder of each run's results directory. */
  async function simulateRun(plan: Plan, options: { completed?: Record<string, boolean>; noReport?: string[] } = {}): Promise<ProjectRunResult[]> {
    const results: ProjectRunResult[] = [];
    for (const project of plan.projects) {
      if (project.action === 'reuse') continue;
      if (!options.noReport?.includes(project.name)) {
        const hits = project.action === 'runNewTests' ? 2 : 1;
        writeFile(path.join(project.resultsDirectory!, 'f00d-guid', 'coverage.opencover.xml'), openCoverReport('Lib', file('src/Lib/Calc.cs'), [[3, hits]]));
      }
      results.push({ key: project.key, completed: options.completed?.[project.name] ?? true });
    }
    await finalizeRunReports(plan);
    return results;
  }

  async function runAndCommit(plan: Plan): Promise<CacheState> {
    return (await commitRun(plan, await simulateRun(plan))).state;
  }

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    cacheDir = path.join(dir, '.foreshock', 'cache');
    solution = file('App.sln');
    writeFile(solution, sln(BASE_PROJECTS));
    writeFile(file('Directory.Build.props'), '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>');
    writeFile(file('src/Lib/Lib.csproj'), SDK_LIB);
    writeFile(file('src/Lib/Calc.cs'), 'namespace Lib;\npublic static class Calc\n{\n    public static int Add(int a, int b) => a + b;\n}\n');
    writeFile(file('tests/T1/T1.csproj'), SDK_TEST('    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />'));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS));
    writeFile(file('tests/T1/data/input.json'), '{"a": 1}');
    writeFile(file('tests/T2/T2.csproj'), SDK_TEST('    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />'));
    writeFile(file('tests/T2/MoreTests.cs'), testClass('    [Fact] public void Works() { }\n', 'public class MoreTests'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it('first run: every test project runs; the commit caches reports, hashes and snapshots', async () => {
    const plan = await planRun(input());
    expect(plan.mode).toBe('full');
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:runNewProject', 'T2:runNewProject']);
    expect(plan.projects[0].reason).toMatch(/no coverage cache yet/);
    expect(plannedReportPaths(plan)).toEqual(plan.projects.map((p) => p.runReport));
    const state = await runAndCommit(plan);
    expect(Object.keys(state.projects)).toHaveLength(2);
    const paths = coverageReportPaths(state);
    expect(paths).toHaveLength(2);
    paths.forEach((p) => expect(fs.existsSync(p)).toBe(true));
    const t1 = Object.values(state.projects).find((p) => p.project.endsWith('T1.csproj'))!;
    expect(Object.keys(t1.testFiles)).toEqual(['tests/T1/CalcTests.cs']);
    expect(Object.keys(t1.inputs)).toEqual(expect.arrayContaining(['src/Lib/Calc.cs', 'src/Lib/Lib.csproj', 'tests/T1/T1.csproj', 'tests/T1/data/input.json']));
    expect(fs.existsSync(snapshotPath(cacheDir, t1.testFiles['tests/T1/CalcTests.cs']))).toBe(true);
    expect(t1.reports[0].sources).toEqual({ [file('src/Lib/Calc.cs')]: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await loadCacheState(cacheDir)).state?.runId).toBe(plan.runId);
  });

  it('rule 1: nothing changed → reuse everything', async () => {
    const first = await runAndCommit(await planRun(input()));
    const plan = await planRun(input());
    expect(plan.mode).toBe('incremental');
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:reuse', 'T2:reuse']);
    expect(plan.projects[0].reason).toMatch(/Nothing in its reference closure changed/);
    expect(plannedReportPaths(plan).sort()).toEqual(coverageReportPaths(first).sort());
    expect(dotnetTestArguments(plan.projects[0])).toEqual([]);
    const second = await runAndCommit(plan);
    expect(coverageReportPaths(second)).toEqual(coverageReportPaths(first));
  });

  it('rule 2: production code change → every test project that references it reruns', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('src/Lib/Calc.cs'), fs.readFileSync(file('src/Lib/Calc.cs'), 'utf8').replace('a + b', 'b + a'));
    const plan = await planRun(input());
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:rerunProject', 'T2:rerunProject']);
    expect(plan.projects[0].reason).toMatch(/Production code or project files .*src\/Lib\/Calc\.cs/);
    expect(plan.projects[0].keptReports).toEqual([]);
    const state = await runAndCommit(plan);
    // Old run folders are gone; only the new reports remain.
    expect(coverageReportPaths(state).every((p) => p.includes(plan.runId))).toBe(true);
    expect(fs.readdirSync(path.join(cacheDir, 'runs'))).toEqual([plan.runId]);
  });

  it('rule 2: a change in a project only one test project references reruns just that one', async () => {
    writeFile(file('src/Other/Other.csproj'), SDK_LIB);
    writeFile(file('src/Other/Thing.cs'), 'namespace Other; public class Thing { }');
    writeFile(file('tests/T2/T2.csproj'), SDK_TEST('    <ProjectReference Include="..\\..\\src\\Other\\Other.csproj" />'));
    await runAndCommit(await planRun(input()));
    writeFile(file('src/Other/Thing.cs'), 'namespace Other; public class Thing { public int X; }');
    const plan = await planRun(input());
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:reuse', 'T2:rerunProject']);
  });

  it('rule 2: non-code inputs of the test project (test data, project file) → rerun', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/data/input.json'), '{"a": 2}');
    expect(byName(await planRun(input()), 'T1').action).toBe('rerunProject');
    expect(byName(await planRun(input()), 'T1').reason).toMatch(/data\/input\.json/);
  });

  it('rule 3: only a new test method → runNewTests with a filter; the new report is added next to the cached one', async () => {
    const first = await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    const plan = await planRun(input());
    const t1 = byName(plan, 'T1');
    expect(t1.action).toBe('runNewTests');
    expect(t1.filter).toBe('FullyQualifiedName~Sample.Tests.CalcTests.Subtracts');
    expect(t1.reason).toMatch(/Only new tests were added \(Sample\.Tests\.CalcTests\.Subtracts\)/);
    expect(byName(plan, 'T2').action).toBe('reuse');
    expect(dotnetTestArguments(t1)).toEqual(['test', file('tests/T1/T1.csproj'), '--no-build', '--results-directory', t1.resultsDirectory, '--filter', t1.filter]);
    const firstT1Reports = Object.values(first.projects).find((p) => p.project.endsWith('T1.csproj'))!.reports.map((r) => r.path);
    expect(plannedReportPaths(plan)).toEqual(expect.arrayContaining([...firstT1Reports, t1.runReport]));
    const state = await runAndCommit(plan);
    const cached = state.projects[t1.key];
    expect(cached.reports.map((r) => r.path)).toEqual([...firstT1Reports, t1.runReport]);
    cached.reports.forEach((r) => expect(fs.existsSync(r.path)).toBe(true));
    // Next time: nothing changed.
    expect(byName(await planRun(input()), 'T1').action).toBe('reuse');
  });

  it('rule 3: a new test file with a new class → runNewTests for that class', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/Sub/NewTests.cs'), testClass('    [Fact] public void A() { }\n', 'public class NewTests', 'Sample.Tests.Sub'));
    const t1 = byName(await planRun(input()), 'T1');
    expect(t1.action).toBe('runNewTests');
    expect(t1.filter).toBe('FullyQualifiedName~Sample.Tests.Sub.NewTests.');
  });

  it('rule 3: an edit inside a test body → rerunProject with the reason', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS.replace('Add(1, 2)', 'Add(2, 1)') + NEW_TEST));
    const t1 = byName(await planRun(input()), 'T1');
    expect(t1.action).toBe('rerunProject');
    expect(t1.reason).toMatch(/tests\/T1\/CalcTests\.cs: existing member 'Adds'/);
  });

  it('rule 3: comment-only change → reuse; the new snapshot is committed', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), '// header comment\n' + testClass(T1_TESTS));
    const plan = await planRun(input());
    expect(byName(plan, 'T1').action).toBe('reuse');
    expect(byName(plan, 'T1').reason).toMatch(/Only comments, formatting or non-test members changed/);
    const state = await runAndCommit(plan);
    const hash = state.projects[byName(plan, 'T1').key].testFiles['tests/T1/CalcTests.cs'];
    expect(fs.readFileSync(snapshotPath(cacheDir, hash), 'utf8')).toContain('// header comment');
    // A later real addition is compared against the new snapshot.
    writeFile(file('tests/T1/CalcTests.cs'), '// header comment\n' + testClass(T1_TESTS + NEW_TEST));
    expect(byName(await planRun(input()), 'T1').action).toBe('runNewTests');
  });

  it('rule 3: deleted, renamed or moved test file → rerunProject', async () => {
    await runAndCommit(await planRun(input()));
    fs.renameSync(file('tests/T1/CalcTests.cs'), file('tests/T1/CalcTests2.cs'));
    const t1 = byName(await planRun(input()), 'T1');
    expect(t1.action).toBe('rerunProject');
    expect(t1.reason).toMatch(/Test file deleted, renamed or moved: tests\/T1\/CalcTests\.cs/);
  });

  it('rule 3: a new test project → runNewProject, the others reuse (solution edit tolerated)', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T3/T3.csproj'), SDK_TEST(''));
    writeFile(file('tests/T3/T3Tests.cs'), testClass('    [Fact] public void X() { }\n', 'public class T3Tests'));
    writeFile(solution, sln([...BASE_PROJECTS, ['T3', 'tests\\T3\\T3.csproj']]));
    const plan = await planRun(input());
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:reuse', 'T2:reuse', 'T3:runNewProject']);
    expect(byName(plan, 'T3').reason).toBe('New test project; running it.');
  });

  it('rule 3: a removed test project → its reports are dropped', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(solution, sln(BASE_PROJECTS.slice(0, 2)));
    const plan = await planRun(input());
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:reuse']);
    expect(plan.removedProjects.map((p) => path.basename(p.project))).toEqual(['T2.csproj']);
    const state = await runAndCommit(plan);
    expect(Object.keys(state.projects)).toHaveLength(1);
    expect(coverageReportPaths(state)).toHaveLength(1);
    expect(fs.readdirSync(path.join(cacheDir, 'runs', state.projects[plan.projects[0].key].reports[0].runId))).toHaveLength(1);
  });

  it('solution changes beyond adding or removing projects → full run', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(solution, sln(BASE_PROJECTS).replace('Debug|Any CPU.Build.0', 'Release|Any CPU.Build.0'));
    const plan = await planRun(input());
    expect(plan.mode).toBe('full');
    expect(plan.fullReason).toMatch(/solution file changed/);
  });

  it('normalizes .sln and .slnx text for added projects', () => {
    const before = sln(BASE_PROJECTS);
    const after = sln([...BASE_PROJECTS, ['T3', 'tests\\T3\\T3.csproj']]);
    expect(normalizeSolutionText('/w/App.sln', before, [])).toBe(normalizeSolutionText('/w/App.sln', after, [path.resolve('/w/tests/T3/T3.csproj')]));
    const slnx = '<Solution>\n  <Project Path="a/A.csproj" />\n</Solution>';
    expect(normalizeSolutionText('/w/App.slnx', slnx.replace('</Solution>', '  <Project Path="b\\B.csproj" />\n</Solution>'), [path.resolve('/w/b/B.csproj')])).toBe(normalizeSolutionText('/w/App.slnx', slnx, []));
  });

  it('rule 4: a filter longer than the safe limit → rerunProject', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    const t1 = byName(await planRun(input({ maxFilterLength: 20 })), 'T1');
    expect(t1.action).toBe('rerunProject');
    expect(t1.reason).toMatch(/longer than the safe limit \(20\)/);
  });

  it('a runner without filter support reruns the project', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    expect(byName(await planRun(input({ filterSupported: false })), 'T1').reason).toMatch(/does not support filtering/);
  });

  it('rule 6: full mode ignores the cache', async () => {
    await runAndCommit(await planRun(input()));
    const plan = await planRun(input({ full: true }));
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:rerunProject', 'T2:rerunProject']);
    expect(plan.fullReason).toBe('A full run was requested.');
    expect(plannedReportPaths(plan)).toEqual(plan.projects.map((p) => p.runReport));
  });

  it('rule 6: different settings, coverage format or solution → full run', async () => {
    await runAndCommit(await planRun(input()));
    expect((await planRun(input({ settings: { ...settings, coverageTool: 'dotnet-coverage' } }))).fullReason).toMatch(/settings changed/);
    expect((await planRun(input({ coverageFormat: 'vscoveragexml' }))).fullReason).toMatch(/coverage format changed/);
    writeFile(file('Other.sln'), sln(BASE_PROJECTS));
    expect((await planRun(input({ solution: file('Other.sln') }))).fullReason).toMatch(/another solution/);
  });

  it('rule 6: global build inputs (Directory.Build.props, global.json) → full run', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('global.json'), '{"sdk": {"version": "10.0.108"}}');
    const plan = await planRun(input());
    expect(plan.mode).toBe('full');
    expect(plan.fullReason).toMatch(/global\.json/);
    await runAndCommit(plan);
    writeFile(file('Directory.Build.props'), '<Project><PropertyGroup><Nullable>disable</Nullable></PropertyGroup></Project>');
    expect((await planRun(input())).fullReason).toMatch(/Directory\.Build\.props/);
  });

  it('rule 6: unreadable or damaged cache → full run', async () => {
    await runAndCommit(await planRun(input()));
    fs.writeFileSync(path.join(cacheDir, STATE_FILE), '{ not json');
    expect((await planRun(input())).fullReason).toMatch(/unreadable/);
    fs.writeFileSync(path.join(cacheDir, STATE_FILE), JSON.stringify({ version: 1 }));
    expect((await planRun(input())).fullReason).toMatch(/incomplete or damaged/);
    fs.writeFileSync(path.join(cacheDir, STATE_FILE), JSON.stringify({ version: 99 }));
    expect((await planRun(input())).fullReason).toMatch(/another version/);
  });

  it('rule 6: missing or modified cached report → rerun that project only', async () => {
    const state = await runAndCommit(await planRun(input()));
    const t1 = Object.values(state.projects).find((p) => p.project.endsWith('T1.csproj'))!;
    fs.rmSync(t1.reports[0].path);
    const plan = await planRun(input());
    expect(plan.projects.map((p) => `${p.name}:${p.action}`)).toEqual(['T1:rerunProject', 'T2:reuse']);
    expect(byName(plan, 'T1').reason).toMatch(/Cache inconsistency: .*missing/);
    const t2 = Object.values(state.projects).find((p) => p.project.endsWith('T2.csproj'))!;
    fs.appendFileSync(t2.reports[0].path, '<!-- edited -->');
    expect(byName(await planRun(input()), 'T2').reason).toMatch(/was modified/);
  });

  it('rule 6: damaged snapshot → rerun', async () => {
    const state = await runAndCommit(await planRun(input()));
    const t1 = Object.values(state.projects).find((p) => p.project.endsWith('T1.csproj'))!;
    fs.writeFileSync(snapshotPath(cacheDir, t1.testFiles['tests/T1/CalcTests.cs']), 'garbage');
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    expect(byName(await planRun(input()), 'T1').reason).toMatch(/snapshot of tests\/T1\/CalcTests\.cs is missing or damaged/);
  });

  it('a source file listed in a cached report changed (even outside the closure) → rerun', async () => {
    writeFile(file('shared/Linked.cs'), 'class Linked {}');
    const plan = await planRun(input());
    const results = await simulateRun(plan);
    // Make T2's report list an extra file outside every closure.
    const t2 = byName(plan, 'T2');
    fs.writeFileSync(t2.runReport!, openCoverReport('Lib', file('shared/Linked.cs'), [[1, 1]]));
    await commitRun(plan, results);
    writeFile(file('shared/Linked.cs'), 'class Linked { int x; }');
    const next = await planRun(input());
    expect(byName(next, 'T2').action).toBe('rerunProject');
    expect(byName(next, 'T2').reason).toMatch(/lists .*Linked\.cs, which changed/);
    expect(byName(next, 'T1').action).toBe('reuse');
  });

  it('an unresolvable ProjectReference → always rerun', async () => {
    writeFile(file('tests/T2/T2.csproj'), SDK_TEST('    <ProjectReference Include="$(RepoRoot)/src/Lib/Lib.csproj" />'));
    await runAndCommit(await planRun(input()));
    const t2 = byName(await planRun(input()), 'T2');
    expect(t2.action).toBe('rerunProject');
    expect(t2.reason).toMatch(/Always rerun: .*\$\(RepoRoot\)/);
  });

  it('a file excluded from compilation is not a test file: changing it reruns', async () => {
    writeFile(file('tests/T1/T1.csproj'), SDK_TEST('    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />\n    <Compile Remove="Scratch.cs" />'));
    writeFile(file('tests/T1/Scratch.cs'), testClass(''));
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/Scratch.cs'), testClass(NEW_TEST));
    expect(byName(await planRun(input()), 'T1').reason).toMatch(/Production code or project files .*Scratch\.cs/);
  });

  it('too many accumulated reports → consolidating rerun', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    await runAndCommit(await planRun(input()));
    const plan = await planRun(input({ maxReportsPerProject: 2 }));
    expect(byName(plan, 'T1').action).toBe('rerunProject');
    expect(byName(plan, 'T1').reason).toMatch(/2 accumulated coverage reports/);
  });

  it('commit: an incomplete run is not cached and runs next time with the reason', async () => {
    const plan = await planRun(input());
    const outcome = await commitRun(plan, await simulateRun(plan, { completed: { T1: false } }));
    expect(outcome.dropped).toEqual([{ key: byName(plan, 'T1').key, reason: 'its last test run did not complete.' }]);
    expect(Object.keys(outcome.state.projects)).toEqual([byName(plan, 'T2').key]);
    const next = await planRun(input());
    expect(byName(next, 'T1').action).toBe('runNewProject');
    expect(byName(next, 'T1').reason).toBe('No cached coverage: its last test run did not complete.');
  });

  it('commit: a run without a report is not cached; missing results are not cached either', async () => {
    const plan = await planRun(input());
    const results = await simulateRun(plan, { noReport: ['T2'] });
    const outcome = await commitRun(plan, results.filter((r) => r.key !== byName(plan, 'T1').key));
    expect(outcome.dropped.map((d) => d.reason)).toEqual(['its last test run was not recorded.', expect.stringMatching(/produced no coverage report/)]);
    expect(outcome.state.projects).toEqual({});
  });

  it('commit: a file that changed while the tests ran is not cached', async () => {
    const plan = await planRun(input());
    const results = await simulateRun(plan);
    writeFile(file('src/Lib/Calc.cs'), 'namespace Lib; public static class Calc { }');
    const outcome = await commitRun(plan, results);
    expect(outcome.dropped.map((d) => d.reason)).toEqual(['src/Lib/Calc.cs changed while the tests were running.', 'src/Lib/Calc.cs changed while the tests were running.']);
  });

  it('commit is atomic: a failure before the rename leaves the previous state and its reports intact', async () => {
    const first = await runAndCommit(await planRun(input()));
    const before = fs.readFileSync(path.join(cacheDir, STATE_FILE), 'utf8');
    writeFile(file('src/Lib/Calc.cs'), 'namespace Lib; public static class Calc { public static int X; }');
    const plan = await planRun(input());
    const results = await simulateRun(plan);
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(commitRun(plan, results)).rejects.toThrow('disk full');
    rename.mockRestore();
    expect(fs.readFileSync(path.join(cacheDir, STATE_FILE), 'utf8')).toBe(before);
    expect(fs.readdirSync(cacheDir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    coverageReportPaths(first).forEach((p) => expect(fs.existsSync(p)).toBe(true));
    expect((await loadCacheState(cacheDir)).state?.runId).toBe(first.runId);
  });

  it('a stray temporary state file from a crash is ignored and cleaned up', async () => {
    const first = await runAndCommit(await planRun(input()));
    fs.writeFileSync(path.join(cacheDir, `${STATE_FILE}.tmp-123-abcd`), '{"partial":');
    expect((await loadCacheState(cacheDir)).state?.runId).toBe(first.runId);
    await runAndCommit(await planRun(input()));
    expect(fs.readdirSync(cacheDir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('escalateToRerun turns a filtered run into a whole-project run with the same report path', async () => {
    await runAndCommit(await planRun(input()));
    writeFile(file('tests/T1/CalcTests.cs'), testClass(T1_TESTS + NEW_TEST));
    const plan = await planRun(input());
    const t1 = byName(plan, 'T1');
    writeFile(path.join(t1.resultsDirectory!, 'junk.txt'), 'x');
    const escalated = await escalateToRerun(plan, t1.key, 'The filtered run produced no report.');
    const e1 = byName(escalated, 'T1');
    expect(e1.action).toBe('rerunProject');
    expect(e1.filter).toBeUndefined();
    expect(e1.runReport).toBe(t1.runReport);
    expect(e1.keptReports).toEqual([]);
    expect(fs.readdirSync(t1.resultsDirectory!)).toEqual([]);
    const state = await runAndCommit(escalated);
    expect(state.projects[t1.key].reports.map((r) => r.path)).toEqual([t1.runReport]);
  });

  it('finalize: several reports (multi-targeting) are merged; none is a problem', async () => {
    const plan = await planRun(input());
    const t1 = byName(plan, 'T1');
    writeFile(path.join(t1.resultsDirectory!, 'g1', 'coverage.opencover.xml'), openCoverReport('Lib', file('src/Lib/Calc.cs'), [[3, 1], [4, 0]]));
    writeFile(path.join(t1.resultsDirectory!, 'g2', 'coverage.opencover.xml'), openCoverReport('Lib', file('src/Lib/Calc.cs'), [[3, 0], [4, 1]]));
    writeFile(path.join(t1.resultsDirectory!, 'g2', 'other.xml'), '<results></results>');
    expect(await finalizeProjectReport(t1, 'opencover')).toEqual({ key: t1.key, report: t1.runReport });
    const merged = fs.readFileSync(t1.runReport!, 'utf8');
    expect(merged.match(/<SequencePoint [^>]*vc="1"/g)).toHaveLength(2);
    const t2 = byName(plan, 'T2');
    expect((await finalizeProjectReport(t2, 'opencover')).problem).toMatch(/no OpenCover report/);
  });
});
