import { describe, expect, it } from 'vitest';
import { describeCondition, formatMeasure, metricName, severityOf } from '../../src/core/presentation';
import type { SonarIssue } from '../../src/core/sonarClient';

const issue = (over: Partial<SonarIssue>): SonarIssue => ({ key: 'k', rule: 'r', message: 'm', component: 'c', impacts: [], ...over });

describe('presentation', () => {
  it('names and formats metrics', () => {
    expect(metricName('new_coverage')).toBe('Coverage on New Code');
    expect(metricName('custom_metric')).toBe('custom_metric');
    expect(formatMeasure('new_coverage', '19.5')).toBe('19.5%');
    expect(formatMeasure('new_maintainability_rating', '2')).toBe('B');
    expect(formatMeasure('new_violations', '5')).toBe('5');
    expect(formatMeasure('new_coverage', undefined)).toBe('—');
  });

  it('describes conditions as actual vs required', () => {
    expect(describeCondition({ metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '19.5', status: 'ERROR' })).toMatchObject({
      actual: '19.5%',
      required: '≥ 80.0%',
      passed: false,
      noValue: false,
    });
    expect(describeCondition({ metricKey: 'new_violations', comparator: 'GT', errorThreshold: '0', actualValue: '0', status: 'OK' })).toMatchObject({ required: '≤ 0', passed: true });
    expect(describeCondition({ metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', status: 'NO_VALUE' })).toMatchObject({ noValue: true, passed: false });
  });

  it('uses impacts in MQR mode (preferring maintainability) and legacy severities in Standard Experience', () => {
    const both = issue({ severity: 'MAJOR', type: 'BUG', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }, { softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }] });
    expect(severityOf(both, 'MQR')).toEqual({ label: 'LOW', rank: 2, quality: 'Maintainability' });
    expect(severityOf(both, 'STANDARD')).toEqual({ label: 'MAJOR', rank: 3, quality: 'Bug' });
    expect(severityOf(both, undefined).label).toBe('LOW');
    expect(severityOf(issue({ severity: 'CRITICAL', type: 'CODE_SMELL' }), undefined)).toEqual({ label: 'CRITICAL', rank: 4, quality: 'Code Smell' });
    expect(severityOf(issue({ impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'BLOCKER' }] }), 'MQR').rank).toBe(5);
  });
});
