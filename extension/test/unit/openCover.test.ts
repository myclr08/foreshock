import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { addOpenCoverReport, findOpenCoverReports, lineConditions, resolveReportPath } from '../../src/core/openCover';
import { fixture, tempDir, writeFile } from './helpers';

/** A minimal coverlet report: one method with the given sequence and branch points. */
function report(file: string, points: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<CoverageSession><Modules><Module hash="x"><ModuleName>Lib</ModuleName>
<Files><File uid="1" fullPath="${file}" /></Files>
<Classes><Class><FullName>Lib.Calc</FullName><Methods>
<Method><Name>System.Int32 Lib.Calc::Max(System.Int32,System.Int32)</Name><FileRef uid="1" />${points}</Method>
</Methods></Class></Classes></Module></Modules></CoverageSession>`;
}

describe('OpenCover reports', () => {
  it('reads coverlet output: a sequence point counts for its start line, a branch point is a condition of its line', () => {
    const coverage = addOpenCoverReport(fixture('opencover', 'coverlet-sample.xml'));
    const price = coverage.get('/repo/src/SmellSample/PriceCalculator.cs')!;
    expect([...price.keys()].sort((a, b) => a - b)).toEqual([8, 9, 10, 11, 12, 15, 16, 19, 22, 23, 24, 25, 28]);
    expect([...price.values()].every((l) => l.coverable && l.hits === 0)).toBe(true);
    expect(lineConditions(price.get(10)!)).toEqual({ covered: 0, total: 4 });
    const text = coverage.get('/repo/src/SmellSample/TextUtils.cs')!;
    expect([...text.values()].every((l) => l.hits > 0)).toBe(true);
    expect(lineConditions(text.get(9)!)).toEqual({ covered: 2, total: 2 });
  });

  it('merges reports exactly: a condition is covered when any report visits that branch point', () => {
    const branch = (path0: number, path1: number) =>
      `<SequencePoints><SequencePoint vc="1" sl="5" el="5" fileid="1" /></SequencePoints><BranchPoints><BranchPoint vc="${path0}" path="0" offset="7" offsetend="9" sl="5" fileid="1" /><BranchPoint vc="${path1}" path="1" offset="7" offsetend="20" sl="5" fileid="1" /></BranchPoints>`;
    const merged = addOpenCoverReport(report('/w/Calc.cs', branch(1, 0)));
    addOpenCoverReport(report('/w/Calc.cs', branch(0, 3)), merged);
    // Each report covers one of the two conditions: together both (Cobertura's counts could not tell 1/2 + 1/2 apart from the same condition twice).
    expect(lineConditions(merged.get('/w/Calc.cs')!.get(5)!)).toEqual({ covered: 2, total: 2 });
    const same = addOpenCoverReport(report('/w/Calc.cs', branch(1, 0)));
    addOpenCoverReport(report('/w/Calc.cs', branch(1, 0)), same);
    expect(lineConditions(same.get('/w/Calc.cs')!.get(5)!)).toEqual({ covered: 1, total: 2 });
  });

  it('skips modules coverlet did not instrument and rejects other XML', () => {
    const skipped = report('/w/Calc.cs', '<SequencePoints><SequencePoint vc="1" sl="5" fileid="1" /></SequencePoints>').replace('<Module hash="x">', '<Module hash="x" skippedDueTo="Filter">');
    expect(addOpenCoverReport(skipped).size).toBe(0);
    expect(() => addOpenCoverReport('<coverage line-rate="1"></coverage>')).toThrow(/not an OpenCover report/);
  });

  it('maps deterministic paths (/_/...) below the repository, and finds the reports of a results folder', () => {
    const { dir, cleanup } = tempDir();
    try {
      writeFile(path.join(dir, 'src', 'Lib', 'Calc.cs'), '');
      expect(resolveReportPath('/_/src/Lib/Calc.cs', [path.join(dir, 'missing'), dir])).toBe(path.join(dir, 'src', 'Lib', 'Calc.cs'));
      expect(resolveReportPath('/_1/src/Lib/Calc.cs', [dir])).toBe(path.join(dir, 'src', 'Lib', 'Calc.cs'));
      expect(resolveReportPath('C:\\a\\Calc.cs', [dir])).toBe('C:\\a\\Calc.cs');
      writeFile(path.join(dir, 'results', 'guid-1', 'coverage.opencover.xml'), '');
      writeFile(path.join(dir, 'results', 'guid-2', 'coverage.opencover.xml'), '');
      writeFile(path.join(dir, 'results', 'guid-2', 'coverage.cobertura.xml'), '');
      expect(findOpenCoverReports(path.join(dir, 'results'))).toEqual([path.join(dir, 'results', 'guid-1', 'coverage.opencover.xml'), path.join(dir, 'results', 'guid-2', 'coverage.opencover.xml')]);
    } finally {
      cleanup();
    }
  });
});
