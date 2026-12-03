import { describe, expect, it } from 'vitest';
import { SonarApiError } from '../../src/core/errors';
import { MemoryLogger } from '../../src/core/logger';
import { normalizeServerUrl, SonarClient } from '../../src/core/sonarClient';
import { FakeServer, json, recordedServer } from './helpers';

const TOKEN = 'squ_unit_test_token_0123456789';

function client(server: FakeServer, logger = new MemoryLogger()) {
  return { client: new SonarClient({ serverUrl: 'https://sonar.example.com/', token: TOKEN, transport: server.transport, logger }), logger };
}

describe('SonarClient', () => {
  it('normalizes the server URL', () => {
    expect(normalizeServerUrl(' https://h/sonar/// ')).toBe('https://h/sonar');
  });

  it('2026.1: Bearer auth, MQR mode, edition, impacts-based issue query (recorded 26.2 payloads)', async () => {
    const server = recordedServer('26.2', { '/api/server/version': { status: 200, headers: {}, body: '2026.1.3.12345' } });
    const { client: c, logger } = client(server);
    const info = await c.serverInfo();
    expect(info).toMatchObject({ version: { major: 2026, minor: 1, patch: 3 }, edition: 'enterprise', status: 'UP', mode: 'MQR' });
    expect(server.calls('/api/server/version')[0].headers.Authorization).toBeUndefined();
    expect(server.calls('/api/navigation/global')[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);

    const page = await c.pullRequestCodeSmells('foreshock-sample', 'foreshock-feature-smells');
    const params = server.calls('/api/issues/search')[0].params;
    expect(Object.fromEntries(params)).toEqual({
      components: 'foreshock-sample',
      pullRequest: 'foreshock-feature-smells',
      ps: '500',
      p: '1',
      s: 'FILE_LINE',
      additionalFields: 'rules',
      impactSoftwareQualities: 'MAINTAINABILITY',
      issueStatuses: 'OPEN,CONFIRMED',
    });
    expect(page.total).toBe(7);
    expect(page.truncated).toBe(false);
    expect(page.issues[0]).toMatchObject({
      rule: 'csharpsquid:S2325',
      ruleName: 'Methods and properties that don\'t access instance data should be static',
      path: 'src/SmellSample/PriceCalculator.cs',
      line: 18,
      textRange: { startLine: 18, endLine: 18, startOffset: 19, endOffset: 27 },
      severity: 'MINOR',
      impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }],
      cleanCodeAttribute: 'CLEAR',
      status: 'OPEN',
    });
    // Logged: method, path, status and timing; never the token.
    expect(logger.text).toMatch(/HTTP GET \/api\/issues\/search\?components=foreshock-sample&.* -> 200 \(\d+ ms\)/);
    expect(logger.text).not.toContain(TOKEN);
  });

  it('Standard Experience mode on 2025.1+ (v2 API, then the setting as a fallback)', async () => {
    const v2 = recordedServer('26.2', { '/api/v2/clean-code-policy/mode': json({ mode: 'STANDARD_EXPERIENCE', modified: true }) });
    expect((await client(v2).client.serverInfo()).mode).toBe('STANDARD');
    expect(v2.calls('/api/settings/values')).toHaveLength(0);
    const setting = recordedServer('26.2', {
      '/api/v2/clean-code-policy/mode': json({}, 404),
      '/api/settings/values': json({ settings: [{ key: 'sonar.multi-quality-mode.enabled', value: 'false' }] }),
    });
    expect((await client(setting).client.serverInfo()).mode).toBe('STANDARD');
  });

  it('reads the gate of one analysis by analysisId', async () => {
    const server = recordedServer('26.2');
    await client(server).client.pullRequestGate('p', 'pr', undefined, 'AZ-analysis');
    expect(Object.fromEntries(server.calls('/api/qualitygates/project_status')[0].params)).toEqual({ analysisId: 'AZ-analysis' });
  });

  it('9.9: Basic auth, types=CODE_SMELL, componentKeys, resolved=false, no mode call', async () => {
    const server = recordedServer('9.9');
    const { client: c } = client(server);
    const info = await c.serverInfo();
    expect(info.mode).toBe('STANDARD');
    expect(server.calls('/api/settings/values')).toHaveLength(0);
    expect(server.calls('/api/navigation/global')[0].headers.Authorization).toBe(`Basic ${Buffer.from(`${TOKEN}:`).toString('base64')}`);
    const page = await c.pullRequestCodeSmells('legacy-app', 'foreshock-feature-billing');
    const params = Object.fromEntries(server.calls('/api/issues/search')[0].params);
    expect(params).toMatchObject({ componentKeys: 'legacy-app', types: 'CODE_SMELL', resolved: 'false' });
    expect(params.impactSoftwareQualities).toBeUndefined();
    expect(page.issues.map((i) => [i.path, i.line, i.severity, i.impacts.length])).toEqual([
      ['src/Billing/Invoice.cs', 12, 'CRITICAL', 0],
      ['src/Billing/Invoice.cs', 30, 'MINOR', 0],
      ['src/Billing/Tax.cs', 4, 'INFO', 0],
    ]);
  });

  it('10.4: impacts and issue statuses, no modes yet', async () => {
    const server = recordedServer('10.4');
    const { client: c } = client(server);
    const info = await c.serverInfo();
    expect(info.mode).toBeUndefined();
    const page = await c.pullRequestCodeSmells('shop', 'foreshock-fix-cart');
    expect(page.issues[1]).toMatchObject({ status: 'CONFIRMED', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }, { softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }] });
  });

  it('reads gate conditions and measures in both payload shapes (period.value and value)', async () => {
    for (const [version, coverage] of [['9.9', '45.5'], ['10.4', '91.3'], ['26.2', '19.5']] as const) {
      const { client: c } = client(recordedServer(version));
      await c.fetchVersion();
      const gate = await c.pullRequestGate('p', 'pr');
      expect(gate.conditions.find((x) => x.metricKey === 'new_coverage')?.actualValue).toBe(coverage);
      const measures = await c.pullRequestMeasures('p', 'pr', ['new_coverage', 'new_lines_to_cover']);
      expect(measures.get('new_coverage')).toBe(coverage);
    }
    const { client: c } = client(recordedServer('10.4'));
    expect((await c.pullRequestGate('p', 'pr')).ignoredConditions).toBe(true);
  });

  it('pages through issues and stops at the maximum', async () => {
    const server = new FakeServer().on('/api/issues/search', (_r, url) => {
      const page = Number(url.searchParams.get('p'));
      const size = Number(url.searchParams.get('ps'));
      const issues = Array.from({ length: size }, (_, i) => ({ key: `k${page}-${i}`, rule: 'r', component: 'p:F.cs', message: 'm' }));
      return json({ paging: { pageIndex: page, pageSize: size, total: 1200 }, issues, components: [] });
    });
    const { client: c } = client(server);
    const result = await c.pullRequestCodeSmells('p', 'pr', { max: 1000 });
    expect(server.calls('/api/issues/search')).toHaveLength(2);
    expect(result.issues).toHaveLength(1000);
    expect(result.total).toBe(1200);
    expect(result.truncated).toBe(true);
    expect(result.issues[0].path).toBe('F.cs');
  });

  it('waits for the background task', async () => {
    const statuses = ['PENDING', 'IN_PROGRESS', 'SUCCESS'];
    const server = new FakeServer().on('/api/ce/task', () => json({ task: { id: 't', status: statuses.shift() ?? 'SUCCESS', warnings: ['w'] } }));
    const { client: c } = client(server);
    const seen: string[] = [];
    const task = await c.waitForTask('t', { timeoutMs: 10000, pollMs: 5, onStatus: (s) => seen.push(s) });
    expect(task).toMatchObject({ status: 'SUCCESS', warnings: ['w'] });
    expect(seen).toEqual(['PENDING', 'IN_PROGRESS', 'SUCCESS']);
    expect(Object.fromEntries(server.calls('/api/ce/task')[0].params)).toEqual({ id: 't', additionalFields: 'warnings' });
  });

  it('gives up waiting after the timeout and honours cancellation', async () => {
    const server = new FakeServer().on('/api/ce/task', json({ task: { id: 't', status: 'PENDING' } }));
    const { client: c } = client(server);
    expect((await c.waitForTask('t', { timeoutMs: 30, pollMs: 10 })).status).toBe('PENDING');
    const controller = new AbortController();
    const waiting = c.waitForTask('t', { timeoutMs: 60000, pollMs: 50, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('raises SonarApiError with the server message', async () => {
    const server = new FakeServer().on('/api/issues/search', json({ errors: [{ msg: 'Insufficient privileges' }] }, 403));
    const { client: c, logger } = client(server);
    const error = await c.pullRequestCodeSmells('p', 'pr').catch((e) => e);
    expect(error).toBeInstanceOf(SonarApiError);
    expect(error).toMatchObject({ status: 403, serverMessage: 'Insufficient privileges' });
    expect(logger.text).toContain('server says: Insufficient privileges');
  });

  it('validates tokens: {valid:false} with HTTP 200 (recorded behaviour)', async () => {
    const server = new FakeServer().on('/api/authentication/validate', json({ valid: false }));
    expect(await client(server).client.validateToken()).toBe(false);
  });

  it('retries the version with authentication when the server forces it', async () => {
    const server = new FakeServer().on('/api/server/version', (request) =>
      request.headers.Authorization ? { status: 200, headers: {}, body: '9.9.1' } : json({ errors: [{ msg: 'Unauthorized' }] }, 401),
    );
    const { client: c } = client(server);
    expect((await c.fetchVersion())?.raw).toBe('9.9.1');
    expect(server.calls('/api/server/version')[1].headers.Authorization).toMatch(/^Basic /);
  });

  it('treats an unknown edition, a forbidden mode setting and a missing project gracefully', async () => {
    const server = recordedServer('26.2', {
      '/api/navigation/global': json({}),
      '/api/settings/values': json({ errors: [{ msg: 'no' }] }, 403),
      '/api/v2/clean-code-policy/mode': json({ errors: [{ msg: 'no' }] }, 403),
      '/api/components/show': json({ errors: [{ msg: 'not found' }] }, 404),
    });
    const { client: c } = client(server);
    expect(await c.serverInfo()).toMatchObject({ edition: undefined, mode: undefined });
    expect(await c.projectExists('nope')).toBe(false);
  });

  it('searches projects, falling back to api/projects/search', async () => {
    const { client: c } = client(recordedServer('26.2'));
    expect(await c.searchProjects('fore')).toEqual([{ key: 'foreshock-sample', name: 'Foreshock Sample' }]);
    const server = new FakeServer()
      .on('/api/components/search_projects', json({ errors: [{ msg: 'x' }] }, 400))
      .on('/api/projects/search', json({ components: [{ key: 'a', name: 'A' }] }));
    expect(await client(server).client.searchProjects('a"b')).toEqual([{ key: 'a', name: 'A' }]);
  });

  it('builds links to the pull request', () => {
    const c = new SonarClient({ serverUrl: 'https://h/sonar/' });
    expect(c.pullRequestUrl('my key', 'foreshock-a/b')).toBe('https://h/sonar/dashboard?id=my%20key&pullRequest=foreshock-a%2Fb');
    expect(c.issuesUrl('k', 'pr')).toBe('https://h/sonar/project/issues?id=k&pullRequest=pr&resolved=false');
    expect(c.issueUrl('k', undefined, 'AY1')).toBe('https://h/sonar/project/issues?id=k&open=AY1');
  });
});
