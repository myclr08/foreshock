import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { displayPath, formatSmells, groupByFile, htmlToText, ruleDescriptionText, severityText, splitLines, stampOf, type CopyContext, type CopyIssue } from '../../src/core/copySmells';

const repo = path.resolve('/repo');
const local = (relative: string) => path.join(repo, ...relative.split('/'));

const issue = (over: Partial<CopyIssue> & { key: string }): CopyIssue => ({
  rule: 'csharpsquid:S1481',
  ruleName: 'Unused local variables should be removed',
  message: "Remove the unused local variable 'x'.",
  component: 'proj:src/Orders/PriceCalculator.cs',
  path: 'src/Orders/PriceCalculator.cs',
  impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }],
  severity: 'MINOR',
  type: 'CODE_SMELL',
  ...over,
});

const CALCULATOR = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');

function context(files: Record<string, string | undefined>, over: Partial<CopyContext> = {}): CopyContext {
  return {
    branch: 'feature/x',
    base: 'master',
    mode: 'MQR',
    repository: repo,
    readFile: (file) => files[path.relative(repo, file).split(path.sep).join('/')],
    ...over,
  };
}

describe('formatSmells', () => {
  it('groups by file, orders by file then line, numbers the issues, shows ranges, rule names and source lines', () => {
    const issues: CopyIssue[] = [
      issue({ key: 'b', line: 42, textRange: { startLine: 42, endLine: 45, startOffset: 4, endOffset: 5 }, rule: 'csharpsquid:S3776', ruleName: 'Cognitive Complexity of methods should not be too high', message: 'Refactor this method to reduce its Cognitive Complexity from 22 to the 15 allowed.', impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'HIGH' }], localPath: local('src/Orders/PriceCalculator.cs') }),
      issue({ key: 'a', line: 9, textRange: { startLine: 9, endLine: 9, startOffset: 0, endOffset: 3 }, localPath: local('src/Orders/PriceCalculator.cs') }),
      issue({ key: 'c', component: 'proj:src/A.cs', path: 'src/A.cs', line: 1, textRange: { startLine: 1, endLine: 1, startOffset: 0, endOffset: 1 }, rule: 'external_roslyn:CA1822', ruleName: undefined, message: 'Member can be static', impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'INFO' }], localPath: local('src/A.cs') }),
    ];
    const text = formatSmells(issues, context({ 'src/Orders/PriceCalculator.cs': CALCULATOR, 'src/A.cs': 'class A { void M() {} }\n' }));
    expect(text).toBe(
      [
        'Fix these SonarQube code smells (branch feature/x vs master, 3 issues in 2 files):',
        '',
        '## src/A.cs',
        '',
        '1. Line 1 — external_roslyn:CA1822 (Info, Maintainability)',
        '   Member can be static',
        '   ```csharp',
        '   1 | class A { void M() {} }',
        '   ```',
        '',
        '## src/Orders/PriceCalculator.cs',
        '',
        '2. Line 9 — csharpsquid:S1481 (Low, Maintainability)',
        "   Remove the unused local variable 'x'.",
        '   Rule: Unused local variables should be removed',
        '   ```csharp',
        '   9 | line 9',
        '   ```',
        '',
        '3. Lines 42-45 — csharpsquid:S3776 (High, Maintainability)',
        '   Refactor this method to reduce its Cognitive Complexity from 22 to the 15 allowed.',
        '   Rule: Cognitive Complexity of methods should not be too high',
        '   ```csharp',
        '   42 | line 42',
        '   43 | line 43',
        '   44 | line 44',
        '   45 | line 45',
        '   ```',
        '',
      ].join('\n'),
    );
  });

  it('cuts long ranges, reads CRLF files, says when a file is missing or changed since the analysis', () => {
    const crlf = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`).join('\r\n');
    const long = issue({ key: 'l', line: 2, textRange: { startLine: 2, endLine: 30, startOffset: 0, endOffset: 1 }, localPath: local('src/Orders/PriceCalculator.cs') });
    const text = formatSmells([long], context({ 'src/Orders/PriceCalculator.cs': crlf }, { stamps: { 'src/Orders/PriceCalculator.cs': stampOf(crlf) } }));
    expect(text).toContain('    2 | row 2\n');
    expect(text).toContain('   16 | row 16\n   ```\n   (14 more lines of this range not shown)');
    expect(text).not.toContain('\r');
    expect(text).not.toContain('file changed since the analysis');

    const changed = formatSmells([long], context({ 'src/Orders/PriceCalculator.cs': crlf + '\r\nrow 41' }, { stamps: { 'src/Orders/PriceCalculator.cs': stampOf(crlf) } }));
    expect(changed).toContain('## src/Orders/PriceCalculator.cs\n\n(file changed since the analysis; lines may have moved)\n\n1. Lines 2-30');

    const missing = formatSmells([issue({ key: 'm', line: 3, localPath: undefined })], context({}));
    expect(missing).toContain('## src/Orders/PriceCalculator.cs\n\n(The file was not found locally; no source lines.)\n\n1. Line 3 — csharpsquid:S1481');
    expect(missing).not.toContain('```');

    const past = formatSmells([issue({ key: 'p', line: 99, localPath: local('src/Orders/PriceCalculator.cs') })], context({ 'src/Orders/PriceCalculator.cs': 'one\ntwo' }));
    expect(past).toContain('(line 99 is past the end of the file, which has 2 lines now)');
  });

  it('file-level issues, Standard Experience severities, the total on the server, longer fences around backticks', () => {
    const fileLevel = issue({ key: 'f', line: undefined, textRange: undefined, localPath: local('src/Orders/PriceCalculator.cs') });
    const ticks = issue({ key: 't', line: 1, severity: 'CRITICAL', localPath: local('src/Orders/PriceCalculator.cs') });
    const text = formatSmells([ticks, fileLevel], context({ 'src/Orders/PriceCalculator.cs': 'var s = ```;' }, { mode: 'STANDARD', total: 1500 }));
    expect(text).toContain('(1500 code smells in total on the server; 2 are listed here.)');
    expect(text).toContain('1. File level — csharpsquid:S1481 (Minor, Code Smell)');
    expect(text).toContain('2. Line 1 — csharpsquid:S1481 (Critical, Code Smell)\n');
    expect(text).toContain('   ````csharp\n   1 | var s = ```;\n   ````');
    expect(formatSmells([ticks], context({}))).toMatch(/^Fix these SonarQube code smells \(branch feature\/x vs master, 1 issue in 1 file\):/);
  });

  it('appends the rule descriptions once per rule', () => {
    const text = formatSmells(
      [issue({ key: 'a', line: 1 }), issue({ key: 'b', line: 2 })],
      context({}, { ruleDescriptions: new Map([['csharpsquid:S1481', 'Why is this an issue?\nUnused locals are noise.']]) }),
    );
    expect(text.match(/### csharpsquid:S1481 — Unused local variables should be removed/g)).toHaveLength(1);
    expect(text.trimEnd().endsWith('Unused locals are noise.')).toBe(true);
  });
});

describe('helpers', () => {
  it('repository-relative paths with / from the local file, else the server path (Windows separators too)', () => {
    expect(displayPath(issue({ key: 'x', localPath: local('src/Orders/PriceCalculator.cs') }), repo)).toBe('src/Orders/PriceCalculator.cs');
    expect(displayPath(issue({ key: 'x', path: 'src\\Win\\A.cs' }), repo)).toBe('src/Win/A.cs');
    expect(displayPath(issue({ key: 'x', path: undefined, component: 'proj:sub/B.cs' }), repo)).toBe('sub/B.cs');
    // The local file is outside the repository (a solution folder elsewhere): the server path.
    expect(displayPath(issue({ key: 'x', localPath: path.resolve('/elsewhere/A.cs'), path: 'A.cs' }), repo)).toBe('A.cs');
  });

  it('groups files in path order and issues by line and column', () => {
    const groups = groupByFile(
      [
        issue({ key: '2', path: 'b.cs', component: 'p:b.cs', line: 5 }),
        issue({ key: '1', path: 'a.cs', component: 'p:a.cs', line: 7, textRange: { startLine: 7, endLine: 7, startOffset: 9, endOffset: 10 } }),
        issue({ key: '0', path: 'a.cs', component: 'p:a.cs', line: 7, textRange: { startLine: 7, endLine: 7, startOffset: 2, endOffset: 3 } }),
      ],
      repo,
    );
    expect(groups.map((g) => [g.file, g.issues.map((i) => i.key)])).toEqual([
      ['a.cs', ['0', '1']],
      ['b.cs', ['2']],
    ]);
  });

  it('severity text per mode', () => {
    expect(severityText(issue({ key: 'x', impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'BLOCKER' }] }), 'MQR')).toBe('Blocker, Maintainability');
    expect(severityText(issue({ key: 'x', severity: 'MAJOR' }), 'STANDARD')).toBe('Major, Code Smell');
  });

  it('splits lines like an editor and stamps content', () => {
    expect(splitLines('\uFEFFa\r\nb\rc\nd')).toEqual(['a', 'b', 'c', 'd']);
    expect(stampOf('a\nb')).toEqual({ sha1: 'fcd127ffa1016069006ad91f3f361248f9bdf272', lines: 2 });
    expect(stampOf('a\nb').sha1).not.toBe(stampOf('a\nc').sha1);
  });

  it('turns rule description HTML into plain text', () => {
    expect(htmlToText('<p>Unused <code>locals</code> &amp; parameters.</p><ul><li>one</li><li>two</li></ul><pre>int x = 1;\nreturn;</pre><p>End&nbsp;&#8212;&#x21;</p>')).toBe(
      'Unused locals & parameters.\n\n- one\n- two\n\nint x = 1;\nreturn;\n\nEnd —!',
    );
    expect(
      ruleDescriptionText([
        { key: 'resources', content: '<a href="x">docs</a>' },
        { key: 'how_to_fix', content: '<p>Remove it.</p>', context: { displayName: 'ASP.NET' } },
        { key: 'root_cause', content: '<p>It is noise.</p>' },
      ]),
    ).toBe('Why is this an issue?\nIt is noise.\n\nHow to fix it (ASP.NET)\nRemove it.');
    expect(ruleDescriptionText([], '<p>Old style.</p>')).toBe('Old style.');
    expect(ruleDescriptionText(undefined)).toBeUndefined();
  });
});
