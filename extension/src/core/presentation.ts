import type { GateCondition, IssueMode, SonarIssue } from './sonarClient';

/** Display names of the metrics quality gates usually check (others show their key). */
const METRIC_NAMES: Record<string, string> = {
  new_coverage: 'Coverage on New Code',
  new_line_coverage: 'Line Coverage on New Code',
  new_branch_coverage: 'Condition Coverage on New Code',
  new_lines_to_cover: 'Lines to Cover on New Code',
  new_uncovered_lines: 'Uncovered Lines on New Code',
  new_uncovered_conditions: 'Uncovered Conditions on New Code',
  new_duplicated_lines_density: 'Duplicated Lines on New Code (%)',
  new_duplicated_lines: 'Duplicated Lines on New Code',
  new_violations: 'Issues on New Code',
  new_code_smells: 'Code Smells on New Code',
  new_bugs: 'Bugs on New Code',
  new_vulnerabilities: 'Vulnerabilities on New Code',
  new_maintainability_rating: 'Maintainability Rating on New Code',
  new_reliability_rating: 'Reliability Rating on New Code',
  new_security_rating: 'Security Rating on New Code',
  new_security_review_rating: 'Security Review Rating on New Code',
  new_security_hotspots_reviewed: 'Security Hotspots Reviewed on New Code',
  new_software_quality_maintainability_rating: 'Maintainability Rating on New Code',
  new_software_quality_reliability_rating: 'Reliability Rating on New Code',
  new_software_quality_security_rating: 'Security Rating on New Code',
  new_software_quality_maintainability_issues: 'Maintainability Issues on New Code',
  new_software_quality_reliability_issues: 'Reliability Issues on New Code',
  new_software_quality_security_issues: 'Security Issues on New Code',
  new_software_quality_blocker_issues: 'Blocker Issues on New Code',
  new_software_quality_high_issues: 'High Severity Issues on New Code',
  new_accepted_issues: 'Accepted Issues on New Code',
  coverage: 'Coverage',
  duplicated_lines_density: 'Duplicated Lines (%)',
};

export function metricName(key: string): string {
  return METRIC_NAMES[key] ?? key;
}

function isRating(key: string): boolean {
  return /_rating$/.test(key);
}

function isPercent(key: string): boolean {
  return /coverage$|_density$|hotspots_reviewed$/.test(key);
}

/** "85.0%" for percentages, "A".."E" for ratings, the plain value otherwise. */
export function formatMeasure(key: string, value: string | undefined): string {
  if (value === undefined || value === '') {
    return '—';
  }
  const number = Number(value);
  if (isRating(key) && Number.isFinite(number) && number >= 1 && number <= 5) {
    return 'ABCDE'[Math.round(number) - 1];
  }
  if (isPercent(key) && Number.isFinite(number)) {
    return `${number.toFixed(1)}%`;
  }
  return value;
}

export interface ConditionView {
  metricKey: string;
  name: string;
  actual: string;
  /** "≥ 80.0%" or "≤ A" etc.: what the value must be to pass. */
  required: string;
  passed: boolean;
  /** No value was measured (for example coverage without a coverage report). */
  noValue: boolean;
  status: string;
}

/** A gate condition as "actual vs required" (comparator GT fails above the threshold, LT below). */
export function describeCondition(condition: GateCondition): ConditionView {
  const threshold = formatMeasure(condition.metricKey, condition.errorThreshold);
  // GT: the condition fails when the value is greater than the threshold, so it must be <= threshold.
  const required = condition.comparator === 'GT' ? `≤ ${threshold}` : condition.comparator === 'LT' ? `≥ ${threshold}` : `${condition.comparator} ${threshold}`;
  return {
    metricKey: condition.metricKey,
    name: metricName(condition.metricKey),
    actual: formatMeasure(condition.metricKey, condition.actualValue),
    required,
    passed: condition.status === 'OK',
    noValue: condition.status === 'NO_VALUE' || condition.actualValue === undefined,
    status: condition.status,
  };
}

const RANK: Record<string, number> = {
  BLOCKER: 5,
  CRITICAL: 4,
  HIGH: 4,
  MAJOR: 3,
  MEDIUM: 3,
  MINOR: 2,
  LOW: 2,
  INFO: 1,
};

export interface SeverityView {
  /** BLOCKER/HIGH/MEDIUM/LOW/INFO in MQR mode, BLOCKER/CRITICAL/MAJOR/MINOR/INFO in Standard Experience. */
  label: string;
  /** 1 (info) .. 5 (blocker), for sorting and the Problems panel severity. */
  rank: number;
  /** "Maintainability" (MQR) or "Code Smell" (Standard Experience). */
  quality?: string;
}

function title(text: string): string {
  return text
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * The severity to show for an issue: in MQR mode (or when the mode is unknown and impacts exist) the
 * highest impact severity, preferring the maintainability impact; in Standard Experience the legacy
 * severity.
 */
export function severityOf(issue: SonarIssue, mode: IssueMode | undefined): SeverityView {
  const useImpacts = issue.impacts.length > 0 && mode !== 'STANDARD';
  if (useImpacts) {
    const maintainability = issue.impacts.filter((i) => i.softwareQuality === 'MAINTAINABILITY');
    const candidates = maintainability.length > 0 ? maintainability : issue.impacts;
    const top = [...candidates].sort((a, b) => (RANK[b.severity] ?? 0) - (RANK[a.severity] ?? 0))[0];
    return { label: top.severity, rank: RANK[top.severity] ?? 3, quality: title(top.softwareQuality) };
  }
  const severity = issue.severity ?? 'MAJOR';
  return { label: severity, rank: RANK[severity] ?? 3, quality: issue.type ? title(issue.type) : undefined };
}

/** A local coverage verdict condition: name, "78.3%", "≥ 85.0%". */
export function describeLocalCondition(condition: { metric: string; threshold: number; actualTenths?: number }): { name: string; actual: string; required: string } {
  return {
    name: metricName(condition.metric),
    actual: condition.actualTenths === undefined ? 'n/a' : `${(condition.actualTenths / 10).toFixed(1)}%`,
    required: `≥ ${formatMeasure(condition.metric, String(condition.threshold))}`,
  };
}
