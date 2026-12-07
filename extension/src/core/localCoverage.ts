/**
 * "Run Tests & Check Coverage (local)": the new-code coverage of the pull request computed on this
 * machine with SonarQube's formula (DESIGN.md "Local coverage"), from coverlet's OpenCover reports,
 * the new lines from git and the project's quality gate and exclusions read from the server.
 */
import * as fs from 'fs';
import * as path from 'path';
import { addCounts, coverageTenths, fileMetrics, isBelowThreshold, neededForThreshold, ZERO_COUNTS, type CoverageCounts, type CoverageMetric, type FileMetrics, LOCAL_COVERAGE_METRICS } from './coverageMetrics';
import { isNewLine, type NewCode } from './newCode';
import { addOpenCoverReport, resolveReportPath, type CoverageByFile, type FileCoverage } from './openCover';
import { isInside, pathKey } from './paths';
import { matchingPattern, splitPatterns } from './sonarGlob';
import type { GateDefinition } from './sonarClient';

// ---------------------------------------------------------------------------------------------
// Policy: threshold and exclusions from the server.

export const POLICY_SETTING_KEYS = ['sonar.coverage.exclusions', 'sonar.exclusions', 'sonar.test.exclusions', 'sonar.qualitygate.ignoreSmallChanges'];

export interface CoverageCondition {
  metric: CoverageMetric;
  /** `LT`: fails below the threshold. */
  op: string;
  threshold: number;
}

export interface CoveragePolicy {
  /** Name of the project's quality gate; undefined when it could not be read. */
  gateName?: string;
  /** The gate's conditions on new-code coverage metrics. */
  conditions: CoverageCondition[];
  /** Other coverage conditions of the gate (overall `coverage`, ...): pull request analysis does not evaluate them. */
  otherCoverageConditions: string[];
  exclusions: string[];
  coverageExclusions: string[];
  /** `sonar.qualitygate.ignoreSmallChanges` (default on). */
  ignoreSmallChanges: boolean;
  /** Where the exclusions came from (server, overridden by foreshock.scannerProperties). */
  exclusionSource: { exclusions: 'server' | 'settings'; coverageExclusions: 'server' | 'settings' };
  /** Why the server could not be read (the figure is still computed). */
  problem?: string;
}

/** Is the metric a coverage metric (`coverage`, `new_line_coverage`, `uncovered_lines`, ...)? */
export function isCoverageMetric(metric: string): boolean {
  return /(^|_)(coverage|uncovered_lines|uncovered_conditions|lines_to_cover|conditions_to_cover)$/.test(metric);
}

/** The policy from the gate definition and the settings; `foreshock.scannerProperties` win like on the scanner command line. */
export function buildPolicy(gate: GateDefinition | undefined, settings: Map<string, string | string[]>, scannerProperties: Record<string, string>, problem?: string): CoveragePolicy {
  const conditions: CoverageCondition[] = [];
  const other: string[] = [];
  for (const condition of gate?.conditions ?? []) {
    if ((LOCAL_COVERAGE_METRICS as readonly string[]).includes(condition.metric) && condition.op === 'LT' && Number.isFinite(Number(condition.error))) {
      conditions.push({ metric: condition.metric as CoverageMetric, op: condition.op, threshold: Number(condition.error) });
    } else if (isCoverageMetric(condition.metric)) {
      other.push(`${condition.metric} ${condition.op} ${condition.error}`);
    }
  }
  const pick = (key: string): { patterns: string[]; source: 'server' | 'settings' } =>
    scannerProperties[key] !== undefined ? { patterns: splitPatterns(scannerProperties[key]), source: 'settings' } : { patterns: splitPatterns(settings.get(key)), source: 'server' };
  const exclusions = pick('sonar.exclusions');
  const coverageExclusions = pick('sonar.coverage.exclusions');
  const small = scannerProperties['sonar.qualitygate.ignoreSmallChanges'] ?? settings.get('sonar.qualitygate.ignoreSmallChanges');
  return {
    gateName: gate?.name || undefined,
    conditions,
    otherCoverageConditions: other,
    exclusions: exclusions.patterns,
    coverageExclusions: coverageExclusions.patterns,
    ignoreSmallChanges: String(small ?? 'true').toLowerCase() !== 'false',
    exclusionSource: { exclusions: exclusions.source, coverageExclusions: coverageExclusions.source },
    problem,
  };
}

// ---------------------------------------------------------------------------------------------
// Lines of code (for the server's small-change rule).

/**
 * Lines that hold C# code (not blank, not only comments, not a preprocessor directive); multi-line
 * string literals count on every line. An approximation of the server's `ncloc`, used only for the
 * rule that ignores coverage conditions on changes with fewer than 20 new lines of code.
 */
export function codeLines(text: string): Set<number> {
  const result = new Set<number>();
  let line = 1;
  let state: 'code' | 'block' | 'verbatim' | 'raw' = 'code';
  let rawQuotes = 0;
  let lineStart = true;
  let directive = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') {
      line++;
      lineStart = true;
      directive = false;
      if (state === 'verbatim' || state === 'raw') {
        result.add(line); // a multi-line string spans this line
      }
      continue;
    }
    if (state === 'block') {
      if (c === '*' && text[i + 1] === '/') {
        state = 'code';
        i++;
      }
      continue;
    }
    if (state === 'verbatim') {
      result.add(line);
      if (c === '"') {
        if (text[i + 1] === '"') {
          i++;
        } else {
          state = 'code';
        }
      }
      continue;
    }
    if (state === 'raw') {
      result.add(line);
      if (c === '"' && text.startsWith('"'.repeat(rawQuotes), i)) {
        i += rawQuotes - 1;
        state = 'code';
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\uFEFF') {
      continue;
    }
    if (directive) {
      continue;
    }
    if (lineStart && c === '#') {
      directive = true;
      lineStart = false;
      continue;
    }
    lineStart = false;
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      state = 'block';
      i++;
      continue;
    }
    result.add(line);
    if (c === '"' && text.startsWith('"""', i)) {
      let n = 0;
      while (text[i + n] === '"') {
        n++;
      }
      rawQuotes = n;
      state = 'raw';
      i += n - 1;
    } else if (c === '"' && (text[i - 1] === '@' || (text[i - 1] === '$' && text[i - 2] === '@'))) {
      state = 'verbatim';
    } else if (c === '"' || c === "'") {
      // A regular string or char literal ends on this line.
      for (i++; i < text.length && text[i] !== c && text[i] !== '\n'; i++) {
        if (text[i] === '\\') {
          i++;
        }
      }
      if (text[i] === '\n') {
        i--;
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// The computation.

export interface LocalCoverageInput {
  repository: string;
  solution: string;
  /** Every project of the solution. */
  projects: readonly string[];
  /** Its test projects (their files are test code: no coverage, no lines of code). */
  testProjects: readonly string[];
  newCode: NewCode;
  /** OpenCover reports of this run. */
  reports: readonly string[];
  policy: Pick<CoveragePolicy, 'exclusions' | 'coverageExclusions'>;
  /** Verification only: every line of every file counts as new (the overall coverage). */
  allLinesNew?: boolean;
  readText?: (file: string) => string | undefined;
}

export interface LocalFileResult {
  path: string;
  relativePath: string;
  metrics: FileMetrics;
}

export interface LocalCoverageResult {
  counts: CoverageCounts;
  /** New-code files with lines to cover, the most uncovered first. */
  files: LocalFileResult[];
  /** New files left out, with the pattern that excluded them. */
  excluded: { relativePath: string; pattern: string; kind: 'exclusions' | 'coverageExclusions' }[];
  /** Main projects with new code but no line in any coverage report (no test project loads them). */
  projectsWithoutCoverage: string[];
  /** New lines of code in main files (approximation of the server's `new_lines`). */
  newLinesOfCode: number;
  reportCount: number;
}

function readFileText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The innermost project folder that contains the file. */
function owningProject(file: string, projects: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const project of projects) {
    const dir = path.dirname(project);
    if (isInside(file, dir) && (!best || path.dirname(best).length < dir.length)) {
      best = project;
    }
  }
  return best;
}

const BUILD_OUTPUT = /(^|[/\\])(bin|obj)([/\\]|$)/i;

export function computeLocalCoverage(input: LocalCoverageInput): LocalCoverageResult {
  const read = input.readText ?? readFileText;
  const solutionDir = path.dirname(input.solution);
  const roots = [input.repository, solutionDir];
  const coverage: CoverageByFile = new Map();
  for (const report of input.reports) {
    const text = read(report);
    if (text !== undefined) {
      addOpenCoverReport(text, coverage);
    }
  }
  // Report paths -> local files (merging entries that resolve to the same file).
  const byKey = new Map<string, FileCoverage>();
  for (const [fullPath, lines] of coverage) {
    const key = pathKey(resolveReportPath(fullPath, roots));
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, lines);
      continue;
    }
    for (const [number, line] of lines) {
      const into = existing.get(number);
      if (!into) {
        existing.set(number, line);
        continue;
      }
      into.coverable ||= line.coverable;
      into.hits += line.hits;
      for (const [k, visited] of line.branches ?? []) {
        into.branches ??= new Map();
        into.branches.set(k, (into.branches.get(k) ?? false) || visited);
      }
    }
  }
  const coveredProjects = new Set<string>();
  for (const key of byKey.keys()) {
    const project = owningProject(key, input.projects);
    if (project) {
      coveredProjects.add(pathKey(project));
    }
  }

  const testDirs = input.testProjects.map((p) => path.dirname(p));
  const mainProjects = input.projects.filter((p) => !input.testProjects.some((t) => pathKey(t) === pathKey(p)));
  const candidates = input.allLinesNew
    ? [...byKey.keys()].map((key) => ({ path: key, relativePath: path.relative(input.repository, key).split(path.sep).join('/'), lines: 'all' as const }))
    : [...input.newCode.files.values()];

  let counts: CoverageCounts = { ...ZERO_COUNTS };
  let newLinesOfCode = 0;
  const files: LocalFileResult[] = [];
  const excluded: LocalCoverageResult['excluded'] = [];
  const withoutCoverage = new Set<string>();
  for (const file of candidates) {
    if (testDirs.some((dir) => isInside(file.path, dir)) || BUILD_OUTPUT.test(path.relative(solutionDir, file.path))) {
      continue;
    }
    const project = owningProject(file.path, mainProjects);
    if (!project) {
      continue; // not part of the solution: the scanner does not analyze it
    }
    const relative = [path.relative(solutionDir, file.path), path.relative(path.dirname(project), file.path)];
    const excludedBy = matchingPattern(input.policy.exclusions, relative, file.path);
    if (excludedBy) {
      excluded.push({ relativePath: file.relativePath, pattern: excludedBy, kind: 'exclusions' });
      continue;
    }
    const text = read(file.path);
    if (text !== undefined) {
      for (const line of codeLines(text)) {
        if (isNewLine(file.lines, line)) {
          newLinesOfCode++;
        }
      }
    }
    const coverageExcludedBy = matchingPattern(input.policy.coverageExclusions, relative, file.path);
    if (coverageExcludedBy) {
      excluded.push({ relativePath: file.relativePath, pattern: coverageExcludedBy, kind: 'coverageExclusions' });
      continue;
    }
    const lines = byKey.get(pathKey(file.path));
    if (!lines) {
      if (!coveredProjects.has(pathKey(project))) {
        withoutCoverage.add(project);
      }
      continue;
    }
    const metrics = fileMetrics(file.lines, lines);
    if (metrics.counts.coverableLines + metrics.counts.conditions === 0) {
      continue;
    }
    counts = addCounts(counts, metrics.counts);
    files.push({ path: file.path, relativePath: file.relativePath, metrics });
  }
  files.sort((a, b) => b.metrics.uncoveredLines.length + b.metrics.partialLines.length - (a.metrics.uncoveredLines.length + a.metrics.partialLines.length) || a.relativePath.localeCompare(b.relativePath));
  return { counts, files, excluded, projectsWithoutCoverage: [...withoutCoverage], newLinesOfCode, reportCount: input.reports.length };
}

// ---------------------------------------------------------------------------------------------
// Verdict.

export interface ConditionVerdict {
  metric: CoverageMetric;
  threshold: number;
  /** Tenths of a percent (rounded like the server); undefined when there is nothing to cover. */
  actualTenths?: number;
  passed: boolean;
  /** More lines or conditions to cover to pass. */
  needed: number;
}

export interface CoverageVerdict {
  /** `passed` / `failed`; `noRule` when the gate has no new-code coverage condition; `ignored` when the server would skip the conditions (small change). */
  status: 'passed' | 'failed' | 'noRule' | 'ignored' | 'noValue';
  conditions: ConditionVerdict[];
}

/** Evaluates the gate's coverage conditions like the server (rounded value, small-change rule). */
export function evaluateCoverage(counts: CoverageCounts, policy: Pick<CoveragePolicy, 'conditions' | 'ignoreSmallChanges'>, newLinesOfCode: number): CoverageVerdict {
  const conditions = policy.conditions.map((condition) => {
    const actualTenths = coverageTenths(counts, condition.metric);
    const below = isBelowThreshold(counts, condition.threshold, condition.metric);
    return { metric: condition.metric, threshold: condition.threshold, actualTenths, passed: !below, needed: neededForThreshold(counts, condition.threshold, condition.metric) };
  });
  if (conditions.length === 0) {
    return { status: 'noRule', conditions };
  }
  if (conditions.every((c) => c.actualTenths === undefined)) {
    return { status: 'noValue', conditions };
  }
  if (conditions.every((c) => c.passed)) {
    return { status: 'passed', conditions };
  }
  if (policy.ignoreSmallChanges && newLinesOfCode < 20) {
    return { status: 'ignored', conditions };
  }
  return { status: 'failed', conditions };
}
