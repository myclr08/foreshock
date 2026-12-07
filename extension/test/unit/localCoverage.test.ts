import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { buildPolicy, codeLines, computeLocalCoverage, evaluateCoverage, isCoverageMetric } from '../../src/core/localCoverage';
import type { NewCode, NewLines } from '../../src/core/newCode';
import { pathKey } from '../../src/core/paths';

const root = path.resolve('/w');
const p = (...parts: string[]) => path.join(root, ...parts);

/** A coverlet report for one file: `points` = [line, hits, conditions covered, conditions total]. */
function report(file: string, points: [number, number, number?, number?][]): string {
  const seq = points.map(([l, hits]) => `<SequencePoint vc="${hits}" sl="${l}" el="${l}" fileid="1" />`).join('');
  const branches = points
    .flatMap(([l, , covered = 0, total = 0]) => Array.from({ length: total }, (_, i) => `<BranchPoint vc="${i < covered ? 1 : 0}" path="${i}" offset="${l * 10}" offsetend="${l * 10 + i}" sl="${l}" fileid="1" />`))
    .join('');
  return `<CoverageSession><Modules><Module><Files><File uid="1" fullPath="${file}" /></Files><Classes><Class><Methods><Method><Name>M</Name><FileRef uid="1" /><SequencePoints>${seq}</SequencePoints><BranchPoints>${branches}</BranchPoints></Method></Methods></Class></Classes></Module></Modules></CoverageSession>`;
}

function newCode(files: Record<string, NewLines>): NewCode {
  return {
    mergeBase: 'b'.repeat(40),
    mode: 'staged',
    files: new Map(Object.entries(files).map(([rel, lines]) => [pathKey(p(...rel.split('/'))), { path: p(...rel.split('/')), relativePath: rel, lines }])),
  };
}

const projects = [p('src', 'Lib', 'Lib.csproj'), p('src', 'Other', 'Other.csproj'), p('tests', 'Lib.Tests', 'Lib.Tests.csproj')];
const sources: Record<string, string> = {
  [p('src', 'Lib', 'Calc.cs')]: 'class Calc\n{\n  int Max(int a, int b)\n  {\n    // pick one\n    return a > b ? a : b;\n  }\n}\n',
  [p('src', 'Lib', 'Migrations', 'Init.cs')]: 'class Init { }\n',
  [p('src', 'Lib', 'Gen', 'Api.g.cs')]: 'class Api { }\n',
  [p('src', 'Other', 'Untested.cs')]: 'class U { int X() => 1; }\n',
  [p('tests', 'Lib.Tests', 'CalcTests.cs')]: 'class CalcTests { }\n',
};

function compute(files: Record<string, NewLines>, reports: string[], exclusions: string[] = [], coverageExclusions: string[] = []) {
  const reportFiles = reports.map((_, i) => p('results', `r${i}`, 'coverage.opencover.xml'));
  const texts = new Map<string, string>([...Object.entries(sources), ...reportFiles.map((f, i) => [f, reports[i]] as [string, string])]);
  return computeLocalCoverage({
    repository: root,
    solution: p('App.sln'),
    projects,
    testProjects: [projects[2]],
    newCode: newCode(files),
    reports: reportFiles,
    policy: { exclusions, coverageExclusions },
    readText: (f) => texts.get(f),
  });
}

describe('local new-code coverage', () => {
  const calc = p('src', 'Lib', 'Calc.cs');
  const calcReport = report(calc, [[3, 1], [4, 1], [6, 1, 1, 2], [7, 0]]);

  it('counts the new lines of main files from all reports; test files, other files and lines are left out', () => {
    const result = compute({ 'src/Lib/Calc.cs': [5, 6, 7], 'tests/Lib.Tests/CalcTests.cs': 'all', 'tools/Script.cs': 'all' }, [calcReport]);
    expect(result.counts).toEqual({ coverableLines: 2, coveredLines: 1, conditions: 2, coveredConditions: 1 });
    expect(result.files).toEqual([{ path: calc, relativePath: 'src/Lib/Calc.cs', metrics: { counts: result.counts, uncoveredLines: [7], partialLines: [{ line: 6, covered: 1, total: 2 }] } }]);
    // Lines of code: 6 and 7 (line 5 is a comment).
    expect(result.newLinesOfCode).toBe(2);
    expect(result.projectsWithoutCoverage).toEqual([]);
  });

  it('applies sonar.exclusions (no lines of code either) and sonar.coverage.exclusions (lines of code still count)', () => {
    const result = compute({ 'src/Lib/Migrations/Init.cs': 'all', 'src/Lib/Gen/Api.g.cs': 'all', 'src/Lib/Calc.cs': [6] }, [calcReport, report(p('src', 'Lib', 'Migrations', 'Init.cs'), [[1, 0]]), report(p('src', 'Lib', 'Gen', 'Api.g.cs'), [[1, 0]])], ['**/Migrations/**'], ['Gen/**']);
    expect(result.excluded).toEqual([
      { relativePath: 'src/Lib/Migrations/Init.cs', pattern: '**/Migrations/**', kind: 'exclusions' },
      { relativePath: 'src/Lib/Gen/Api.g.cs', pattern: 'Gen/**', kind: 'coverageExclusions' },
    ]);
    expect(result.counts).toEqual({ coverableLines: 1, coveredLines: 1, conditions: 2, coveredConditions: 1 });
    expect(result.newLinesOfCode).toBe(2);
  });

  it('names main projects with new code that no report covers (the server would count them as uncovered)', () => {
    const result = compute({ 'src/Other/Untested.cs': 'all', 'src/Lib/Calc.cs': [6] }, [calcReport]);
    expect(result.projectsWithoutCoverage).toEqual([projects[1]]);
    expect(result.counts.coverableLines).toBe(1);
  });

  it('verification mode: every line of every reported file is new (the overall coverage)', () => {
    const result = computeLocalCoverage({ repository: root, solution: p('App.sln'), projects, testProjects: [projects[2]], newCode: newCode({}), reports: [p('r.xml')], policy: { exclusions: [], coverageExclusions: [] }, allLinesNew: true, readText: (f) => (f === p('r.xml') ? calcReport : sources[f]) });
    expect(result.counts).toEqual({ coverableLines: 4, coveredLines: 3, conditions: 2, coveredConditions: 1 });
  });
});

describe('coverage rule', () => {
  it('reads the new-code coverage conditions of the gate; foreshock.scannerProperties override the server exclusions', () => {
    const gate = {
      name: 'Company way',
      conditions: [
        { metric: 'new_coverage', op: 'LT', error: '80' },
        { metric: 'new_branch_coverage', op: 'LT', error: '50.5' },
        { metric: 'coverage', op: 'LT', error: '60' },
        { metric: 'new_violations', op: 'GT', error: '0' },
      ],
    };
    const settings = new Map<string, string | string[]>([
      ['sonar.exclusions', ['**/Migrations/**', '**/*.g.cs']],
      ['sonar.coverage.exclusions', '**/Program.cs'],
      ['sonar.qualitygate.ignoreSmallChanges', 'false'],
    ]);
    const policy = buildPolicy(gate, settings, { 'sonar.coverage.exclusions': 'src/Startup.cs, **/Dto/**' });
    expect(policy).toMatchObject({
      gateName: 'Company way',
      conditions: [
        { metric: 'new_coverage', op: 'LT', threshold: 80 },
        { metric: 'new_branch_coverage', op: 'LT', threshold: 50.5 },
      ],
      otherCoverageConditions: ['coverage LT 60'],
      exclusions: ['**/Migrations/**', '**/*.g.cs'],
      coverageExclusions: ['src/Startup.cs', '**/Dto/**'],
      ignoreSmallChanges: false,
      exclusionSource: { exclusions: 'server', coverageExclusions: 'settings' },
    });
    expect(buildPolicy(undefined, new Map(), {}, 'HTTP 403')).toMatchObject({ gateName: undefined, conditions: [], ignoreSmallChanges: true, problem: 'HTTP 403' });
    expect(['coverage', 'new_line_coverage', 'new_uncovered_lines', 'new_conditions_to_cover'].every(isCoverageMetric)).toBe(true);
    expect(['new_duplicated_lines_density', 'test_success_density', 'new_violations'].some(isCoverageMetric)).toBe(false);
  });

  it('passed, failed, no rule, no value, and ignored for small changes like the server', () => {
    const rule = { conditions: [{ metric: 'new_coverage' as const, op: 'LT', threshold: 80 }], ignoreSmallChanges: true };
    const low = { coverableLines: 40, coveredLines: 30, conditions: 10, coveredConditions: 6 };
    expect(evaluateCoverage(low, rule, 50)).toEqual({ status: 'failed', conditions: [{ metric: 'new_coverage', threshold: 80, actualTenths: 720, passed: false, needed: 4 }] });
    expect(evaluateCoverage(low, rule, 19).status).toBe('ignored');
    expect(evaluateCoverage(low, { ...rule, ignoreSmallChanges: false }, 19).status).toBe('failed');
    expect(evaluateCoverage({ ...low, coveredLines: 40, coveredConditions: 10 }, rule, 50).status).toBe('passed');
    expect(evaluateCoverage(low, { conditions: [], ignoreSmallChanges: true }, 50).status).toBe('noRule');
    expect(evaluateCoverage({ coverableLines: 0, coveredLines: 0, conditions: 0, coveredConditions: 0 }, rule, 50).status).toBe('noValue');
  });
});

describe('lines of code', () => {
  it('skips blank lines, comments and directives; strings and code count', () => {
    const text = [
      '#region Usings', // 1
      'using System; // trailing', // 2
      '', // 3
      '/* block', // 4
      '   still comment */', // 5
      'class A { /* inline */ }', // 6
      '  // only a comment', // 7
      'string s = "// not a comment";', // 8
      'string v = @"line one', // 9
      '', // 10 (inside a verbatim string)
      'end";', // 11
      'string r = """', // 12
      '  raw /* text */', // 13
      '  """;', // 14
      "char c = '\\'';", // 15
      '#endregion', // 16
    ];
    for (const eol of ['\n', '\r\n']) {
      expect([...codeLines(text.join(eol))].sort((a, b) => a - b)).toEqual([2, 6, 8, 9, 10, 11, 12, 13, 14, 15]);
    }
  });
});
