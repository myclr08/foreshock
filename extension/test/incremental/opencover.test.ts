import { describe, expect, it } from 'vitest';
import { describeCoverage, looksLikeOpenCover, looksLikeVsCoverageXml, mergeOpenCover, openCoverLines, reportSourceFiles } from '../../src/incremental/opencover';
import { parseXml, serializeXml } from '../../src/incremental/xml';
import { fixture, openCoverReport } from './helpers';

describe('OpenCover', () => {
  it('lists the source files of OpenCover and VS coverage XML reports', () => {
    const report = openCoverReport('Lib', '/src/Lib/Calc.cs', [[10, 1]]);
    expect(reportSourceFiles(report, 'opencover')).toEqual(['/src/Lib/Calc.cs']);
    const vs = '<results><modules><module><source_files><source_file id="0" path="C:\\src\\A.cs" /><source_file id="1" path="C:\\src\\B &amp; C.cs" /></source_files></module></modules></results>';
    expect(reportSourceFiles(vs, 'vscoveragexml')).toEqual(['C:\\src\\A.cs', 'C:\\src\\B & C.cs']);
  });

  it('recognizes report formats from their first bytes', () => {
    expect(looksLikeOpenCover('<?xml version="1.0"?><CoverageSession>')).toBe(true);
    expect(looksLikeVsCoverageXml('<?xml version="1.0"?><results>')).toBe(true);
    expect(looksLikeVsCoverageXml('<CoverageSession>')).toBe(false);
  });

  it('merges as a union: a line hit in any report is covered, visit counts take the maximum', () => {
    const a = openCoverReport('Lib', '/src/Calc.cs', [[10, 1], [11, 0], [12, 0]], [[11, 4, 0, 1], [11, 4, 1, 0]]);
    const b = openCoverReport('Lib', '/src/Calc.cs', [[10, 3], [11, 0], [12, 2]], [[11, 4, 0, 0], [11, 4, 1, 1]]);
    const merged = mergeOpenCover([a, b]);
    const lines = openCoverLines([merged]).get('/src/Calc.cs');
    expect(lines?.get(10)).toEqual({ hits: 3, branches: 0, coveredBranches: 0 });
    expect(lines?.get(11)).toEqual({ hits: 0, branches: 2, coveredBranches: 2 });
    expect(lines?.get(12)).toEqual({ hits: 2, branches: 0, coveredBranches: 0 });
    const root = parseXml(merged);
    const summary = root.children.find((c) => typeof c !== 'string' && c.name === 'Summary');
    expect(summary && typeof summary !== 'string' ? Object.fromEntries(summary.attributes) : {}).toMatchObject({
      numSequencePoints: '3',
      visitedSequencePoints: '2',
      numBranchPoints: '2',
      visitedBranchPoints: '2',
    });
  });

  it('keeps files of different modules apart and renumbers file ids', () => {
    const merged = mergeOpenCover([openCoverReport('Lib', '/src/A.cs', [[1, 1]]), openCoverReport('Other', '/src/B.cs', [[2, 0]])]);
    expect(describeCoverage(openCoverLines([merged]))).toEqual(['/src/A.cs:1 covered 0/0', '/src/B.cs:2 uncovered 0/0']);
    expect(merged).toContain('<File uid="1" fullPath="/src/A.cs" />');
    expect(merged).toContain('<File uid="2" fullPath="/src/B.cs" />');
    expect(merged).toMatch(/<SequencePoint[^>]*sl="2"[^>]*fileid="2"/);
  });

  it('merging one report keeps its coverage, and merging is idempotent', () => {
    const report = fixture('opencover', 'coverlet-sample.xml');
    const once = mergeOpenCover([report]);
    expect(describeCoverage(openCoverLines([once]))).toEqual(describeCoverage(openCoverLines([report])));
    expect(mergeOpenCover([once, once])).toBe(mergeOpenCover([once]));
  });

  it('rejects non-OpenCover input', () => {
    expect(() => mergeOpenCover(['<results />'])).toThrow(/Not an OpenCover report/);
  });

  it('round-trips XML with entities', () => {
    const xml = parseXml('<a x="1 &amp; 2"><b>t &lt; u</b><![CDATA[<raw>]]><!-- c --></a>');
    expect(serializeXml(xml)).toContain('x="1 &amp; 2"');
    expect(serializeXml(xml)).toContain('t &lt; u');
  });
});
