import { describe, expect, it } from 'vitest';
import { environmentHeader, LogBuffer, redactLog } from '../../src/core/diagnosticLog';

describe('diagnostic log', () => {
  const token = 'squ_secretsecretsecret123';
  const log = [
    `HTTP GET /api/issues/search?components=acme-billing&pullRequest=foreshock-feature-JIRA-12 -> 200 (12 ms)`,
    `Server https://sonar.acme.example:8443/sonar: version 2026.1.3, edition enterprise`,
    `> dotnet sonarscanner begin /k:acme-billing /d:sonar.host.url=https://sonar.acme.example:8443/sonar /d:sonar.token=${token}`,
    `Repository C:\\Users\\jdoe\\src\\billing: branch feature/JIRA-12 at abc1234, base master`,
    `(in C:/Users/jdoe/src/billing/src)`,
    `user jdoe`,
  ].join('\n');

  it('always removes the token', () => {
    const copied = redactLog(log, { secrets: [token] });
    expect(copied).not.toContain(token);
    expect(copied).toContain('acme-billing');
  });

  it('optionally replaces everything identifying', () => {
    const copied = redactLog(log, {
      secrets: [token],
      identifying: {
        serverUrl: 'https://sonar.acme.example:8443/sonar',
        projectKey: 'acme-billing',
        pullRequestKey: 'foreshock-feature-JIRA-12',
        branches: ['feature/JIRA-12', 'master'],
        paths: ['C:\\Users\\jdoe\\src\\billing', 'C:\\Users\\jdoe'],
        userName: 'jdoe',
      },
    });
    for (const secret of [token, 'acme', 'jdoe', 'JIRA-12', 'sonar.acme.example']) {
      expect(copied).not.toContain(secret);
    }
    expect(copied).toContain('base master');
    expect(copied).toContain('<server>');
    expect(copied).toContain('/k:<project>');
    expect(copied).toContain('pullRequest=<pr>');
    expect(copied).toContain('<path-1>');
  });

  it('replaces project and test names, dots counting as word boundaries', () => {
    const text = [
      'Coverage plan: Acme.Billing.Tests: run new tests only. Only new tests were added (Acme.Billing.Tests.InvoiceTests.RoundsDown). Filter: FullyQualifiedName~Acme.Billing.Tests.InvoiceTests.RoundsDown',
      'Test file deleted, renamed or moved: tests/Acme.Billing.Tests/InvoiceTests.cs.',
      'Removed <path-1>; see <server>.',
    ].join('\n');
    const copied = redactLog(text, { secrets: [], identifying: { names: ['Acme', 'Acme.Billing.Tests', 'InvoiceTests', 'RoundsDown', 'Acme.Billing.Tests.InvoiceTests.RoundsDown', 'server', 'path'] } });
    for (const secret of ['Acme', 'InvoiceTests', 'RoundsDown']) {
      expect(copied).not.toContain(secret);
    }
    expect(copied).toContain('Coverage plan: <name-');
    expect(copied).toContain('FullyQualifiedName~<name-1>');
    expect(copied).toContain('Removed <path-1>; see <server>.');
  });

  it('keeps the last lines with timestamps', () => {
    const buffer = new LogBuffer(3);
    buffer.add('info', 'a\nb', new Date('2026-01-01T10:00:00.000Z'));
    buffer.add('warn', 'c');
    buffer.add('error', 'd');
    expect(buffer.size).toBe(3);
    expect(buffer.text.split('\n')[0]).toMatch(/^\d\d:\d\d:\d\d\.\d{3} \[info\] b$/);
    expect(environmentHeader('0.1.0', '1.99.0', { coverageTool: 'auto' })).toMatch(/^Foreshock 0\.1\.0, VS Code 1\.99\.0, .*\ncoverageTool: auto$/);
  });
});
