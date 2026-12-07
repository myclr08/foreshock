// Worked examples ported from Aftershock (MIT, same author), adapted to the server's rounding.
import { describe, expect, it } from 'vitest';
import { coverageTenths, fileMetrics, formatCoverage, isBelowThreshold, neededForThreshold, type CoverageCounts } from '../../src/core/coverageMetrics';
import type { FileCoverage, LineCoverage } from '../../src/core/openCover';

const counts = (coverableLines: number, coveredLines: number, conditions: number, coveredConditions: number): CoverageCounts => ({ coverableLines, coveredLines, conditions, coveredConditions });

/** A line with `covered` of `total` conditions (branch points). */
const line = (hits: number, covered = 0, total = 0, coverable = true): LineCoverage => ({
  coverable,
  hits,
  branches: total > 0 ? new Map(Array.from({ length: total }, (_, i) => [`m|${i}`, i < covered])) : undefined,
});

describe("Sonar's new-code coverage formula", () => {
  it('worked example: EL 40, LC 30, 2B 10, CT+CF 6 -> 72%, 7 more for 85%', () => {
    const c = counts(40, 30, 10, 6);
    expect(coverageTenths(c)).toBe(720);
    expect(formatCoverage(c)).toBe('72.0%');
    // round(1000 * 43 / 50) = 860 >= 850, round(1000 * 42 / 50) = 840 < 850
    expect(neededForThreshold(c, 85)).toBe(7);
    expect(isBelowThreshold(c, 85)).toBe(true);
  });

  it('a new method with one branch, one path tested: 6 / 8 = 75%, 1 more for 85%', () => {
    const c = counts(6, 5, 2, 1);
    expect(coverageTenths(c)).toBe(750);
    expect(neededForThreshold(c, 85)).toBe(1);
  });

  it('everything covered: 100%, nothing needed', () => {
    const c = counts(6, 6, 2, 2);
    expect(formatCoverage(c)).toBe('100.0%');
    expect(neededForThreshold(c, 85)).toBe(0);
    expect(isBelowThreshold(c, 85)).toBe(false);
  });

  it('no coverable new lines is "n/a", not 0% or 100%, and needs nothing', () => {
    const c = counts(0, 0, 0, 0);
    expect(coverageTenths(c)).toBeUndefined();
    expect(formatCoverage(c)).toBe('n/a');
    expect(neededForThreshold(c, 85)).toBe(0);
    expect(isBelowThreshold(c, 85)).toBe(false);
  });

  it('nothing covered: 0%, the whole target is needed', () => {
    // round(1000 k / 14) >= 850 -> k >= 11.893 -> 12
    expect(neededForThreshold(counts(10, 0, 4, 0), 85)).toBe(12);
  });

  it('rounds half up to one decimal like the server, and evaluates the gate with that value', () => {
    // 2124 / 2500 = 84.96% -> 85.0%: the server shows 85.0 and an "LT 85" condition passes.
    const c = counts(2500, 2124, 0, 0);
    expect(coverageTenths(c)).toBe(850);
    expect(formatCoverage(c)).toBe('85.0%');
    expect(isBelowThreshold(c, 85)).toBe(false);
    // 84.94% -> 84.9%: fails, and one more line reaches 84.98% -> 85.0%.
    const d = counts(5000, 4247, 0, 0);
    expect(formatCoverage(d)).toBe('84.9%');
    expect(neededForThreshold(d, 85)).toBe(1);
    // 2/3 -> 66.7% (66.666...), 1/3 -> 33.3%, 1/8 -> 12.5% (exact half stays)
    expect(formatCoverage(counts(3, 2, 0, 0))).toBe('66.7%');
    expect(formatCoverage(counts(3, 1, 0, 0))).toBe('33.3%');
    expect(formatCoverage(counts(8, 1, 0, 0))).toBe('12.5%');
    expect(formatCoverage(counts(16, 1, 0, 0))).toBe('6.3%');
  });

  it('exact integer arithmetic at the threshold (no floating-point surprise)', () => {
    expect(neededForThreshold(counts(20, 17, 0, 0), 85)).toBe(0);
    expect(neededForThreshold(counts(10, 7, 0, 0), 70)).toBe(0);
    expect(neededForThreshold(counts(10, 6, 0, 0), 70)).toBe(1);
    expect(neededForThreshold(counts(100, 28, 0, 0), 29)).toBe(1);
    expect(neededForThreshold(counts(100, 29, 0, 0), 29)).toBe(0);
  });

  it('decimal thresholds and the edges 0 and 100', () => {
    expect(neededForThreshold(counts(40, 30, 0, 0), 82.5)).toBe(3);
    // 82.55 needs a rounded value of at least 82.6
    expect(neededForThreshold(counts(1000, 825, 0, 0), 82.55)).toBe(1);
    expect(neededForThreshold(counts(40, 0, 0, 0), 0)).toBe(0);
    expect(neededForThreshold(counts(40, 39, 0, 0), 100)).toBe(1);
    // 1999 / 2000 = 99.95% -> 100.0%: the server rounds it up to the target.
    expect(neededForThreshold(counts(2000, 1999, 0, 0), 100)).toBe(0);
    expect(neededForThreshold(counts(40, 39, 0, 0), 150)).toBe(1);
    expect(neededForThreshold(counts(40, 0, 0, 0), -5)).toBe(0);
  });

  it('conditions count like lines; line and condition coverage separately', () => {
    const c = counts(5, 5, 4, 1);
    expect(formatCoverage(c)).toBe('66.7%');
    expect(neededForThreshold(c, 85)).toBe(2);
    expect(formatCoverage(c, 'new_line_coverage')).toBe('100.0%');
    expect(formatCoverage(c, 'new_branch_coverage')).toBe('25.0%');
    expect(neededForThreshold(c, 80, 'new_branch_coverage')).toBe(3);
    expect(formatCoverage(counts(5, 5, 0, 0), 'new_branch_coverage')).toBe('n/a');
  });
});

describe('fileMetrics', () => {
  const coverage: FileCoverage = new Map([
    [6, line(3)],
    [7, line(3)],
    [26, line(1)],
    [27, line(1, 1, 2)],
    [28, line(1)],
    [29, line(1)],
    [32, line(0)],
    [33, line(1)],
  ]);

  it('counts only new lines that are in the report', () => {
    const metrics = fileMetrics([24, 25, 26, 27, 28, 29, 30, 31, 32, 33], coverage);
    expect(metrics.counts).toEqual({ coverableLines: 6, coveredLines: 5, conditions: 2, coveredConditions: 1 });
    expect(metrics.uncoveredLines).toEqual([32]);
    expect(metrics.partialLines).toEqual([{ line: 27, covered: 1, total: 2 }]);
  });

  it('untracked files: every line is new', () => {
    expect(fileMetrics('all', coverage).counts).toEqual({ coverableLines: 8, coveredLines: 7, conditions: 2, coveredConditions: 1 });
  });

  it('no new coverable lines: zero counts', () => {
    expect(fileMetrics([1, 2, 3], coverage).counts).toEqual({ coverableLines: 0, coveredLines: 0, conditions: 0, coveredConditions: 0 });
  });

  it('a line that ran with no condition covered is uncovered, not partial; conditions without a sequence point still count', () => {
    const file: FileCoverage = new Map([
      [5, line(0, 0, 2)],
      [9, line(0, 1, 2, false)],
    ]);
    const metrics = fileMetrics([5, 9], file);
    expect(metrics.uncoveredLines).toEqual([5]);
    expect(metrics.partialLines).toEqual([]);
    expect(metrics.counts).toEqual({ coverableLines: 1, coveredLines: 0, conditions: 4, coveredConditions: 1 });
  });
});
