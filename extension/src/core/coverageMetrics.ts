/**
 * SonarQube's coverage formula on new lines only (ported from Aftershock, MIT, same author; the
 * rounding follows the server instead of rounding down):
 *
 *     Coverage = (CT + CF + LC) / (2*B + EL)
 *
 * EL = coverable new lines (new lines with a sequence point), LC = those with hits, 2*B = conditions
 * on new lines, CT + CF = covered conditions. All arithmetic is on integers. The server stores the
 * percentage rounded half up to one decimal and evaluates the quality gate with that value, so the
 * verdict and "N more to cover" use the same rounding.
 */
import { lineConditions, type FileCoverage } from './openCover';
import { isNewLine, type NewLines } from './newCode';

export interface CoverageCounts {
  /** EL: `new_lines_to_cover` */
  coverableLines: number;
  /** LC */
  coveredLines: number;
  /** 2*B: `new_conditions_to_cover` */
  conditions: number;
  /** CT + CF */
  coveredConditions: number;
}

export const ZERO_COUNTS: Readonly<CoverageCounts> = Object.freeze({ coverableLines: 0, coveredLines: 0, conditions: 0, coveredConditions: 0 });

export function addCounts(a: CoverageCounts, b: CoverageCounts): CoverageCounts {
  return {
    coverableLines: a.coverableLines + b.coverableLines,
    coveredLines: a.coveredLines + b.coveredLines,
    conditions: a.conditions + b.conditions,
    coveredConditions: a.coveredConditions + b.coveredConditions,
  };
}

/** The coverage metrics a quality gate condition can use, as numerator / denominator. */
export type CoverageMetric = 'new_coverage' | 'new_line_coverage' | 'new_branch_coverage';

export const LOCAL_COVERAGE_METRICS: readonly CoverageMetric[] = ['new_coverage', 'new_line_coverage', 'new_branch_coverage'];

export function fraction(c: CoverageCounts, metric: CoverageMetric = 'new_coverage'): { numerator: number; denominator: number } {
  switch (metric) {
    case 'new_line_coverage':
      return { numerator: c.coveredLines, denominator: c.coverableLines };
    case 'new_branch_coverage':
      return { numerator: c.coveredConditions, denominator: c.conditions };
    default:
      return { numerator: c.coveredConditions + c.coveredLines, denominator: c.conditions + c.coverableLines };
  }
}

/** Tenths of a percent, rounded half up like the server; undefined ("n/a") when nothing is coverable. */
export function coverageTenths(c: CoverageCounts, metric: CoverageMetric = 'new_coverage'): number | undefined {
  const { numerator, denominator } = fraction(c, metric);
  if (denominator === 0) {
    return undefined;
  }
  // floor(1000 n / d + 1/2) = floor((2000 n + d) / (2 d))
  return Number((2000n * BigInt(numerator) + BigInt(denominator)) / (2n * BigInt(denominator)));
}

/** "87.0%", "84.9%", "n/a". */
export function formatCoverage(c: CoverageCounts, metric: CoverageMetric = 'new_coverage'): string {
  const tenths = coverageTenths(c, metric);
  return tenths === undefined ? 'n/a' : `${(tenths / 10).toFixed(1)}%`;
}

/** A threshold such as 85 or 82.5 as tenths, rounded up (the smallest one-decimal value that is not below it). */
function thresholdTenths(percent: number): bigint {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  // Up to six decimals are honoured; the string form avoids binary floating-point noise.
  const [whole, decimals = ''] = clamped.toFixed(6).split('.');
  const micro = BigInt(whole) * 1000000n + BigInt(decimals.padEnd(6, '0'));
  return (micro + 99999n) / 100000n;
}

/**
 * How many more lines or conditions must be covered so that the server's rounded value is not below
 * `thresholdPercent` (a `LT` condition passes): the smallest k with round(1000 (n + k) / d) >= T,
 * that is k = ceil((2 d T - d) / 2000) - n, never negative.
 */
export function neededForThreshold(c: CoverageCounts, thresholdPercent: number, metric: CoverageMetric = 'new_coverage'): number {
  const { numerator, denominator } = fraction(c, metric);
  if (denominator === 0) {
    return 0;
  }
  const d = BigInt(denominator);
  const top = 2n * d * thresholdTenths(thresholdPercent) - d;
  const required = top <= 0n ? 0n : (top + 1999n) / 2000n;
  const missing = required - BigInt(numerator);
  return missing > 0n ? Number(missing) : 0;
}

/** Whether the (rounded) coverage is below the threshold; false for "n/a" (the server has no value then). */
export function isBelowThreshold(c: CoverageCounts, thresholdPercent: number, metric: CoverageMetric = 'new_coverage'): boolean {
  return neededForThreshold(c, thresholdPercent, metric) > 0;
}

export interface PartialLine {
  line: number;
  covered: number;
  total: number;
}

export interface FileMetrics {
  counts: CoverageCounts;
  /** New coverable lines with no hits. */
  uncoveredLines: number[];
  /** New lines that ran but miss some conditions. */
  partialLines: PartialLine[];
}

/** The new-code counts of one file. Lines without a sequence point are not coverable (their conditions still count). */
export function fileMetrics(newLines: NewLines, coverage: FileCoverage): FileMetrics {
  const counts: CoverageCounts = { ...ZERO_COUNTS };
  const uncoveredLines: number[] = [];
  const partialLines: PartialLine[] = [];
  for (const number of [...coverage.keys()].sort((a, b) => a - b)) {
    if (!isNewLine(newLines, number)) {
      continue;
    }
    const line = coverage.get(number)!;
    const conditions = lineConditions(line);
    counts.conditions += conditions.total;
    counts.coveredConditions += conditions.covered;
    if (!line.coverable) {
      continue;
    }
    counts.coverableLines++;
    if (line.hits > 0) {
      counts.coveredLines++;
      if (conditions.covered < conditions.total) {
        partialLines.push({ line: number, covered: conditions.covered, total: conditions.total });
      }
    } else {
      uncoveredLines.push(number);
    }
  }
  return { counts, uncoveredLines, partialLines };
}
