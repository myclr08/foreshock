// Opt-in: the real flow (scanner, dotnet build/test, Web API) against a real SonarQube server.
//
//   FORESHOCK_SONAR_URL=http://127.0.0.1:9000 \
//   FORESHOCK_SONAR_TOKEN=<user token with Browse + Execute Analysis> \
//   FORESHOCK_SONAR_PROJECT=<project key> \
//   FORESHOCK_SAMPLE_REPO=<git repository with one restored .sln/.slnx, on a branch, base branch present> \
//   npm run test:live
//
// Optional: FORESHOCK_SONAR_NOSCAN_TOKEN (a token without Execute Analysis: expects that error),
// FORESHOCK_BASE_BRANCH (default master), FORESHOCK_LIVE_INCREMENTAL=1 (incremental coverage: adds a
// test to FORESHOCK_LIVE_TEST_FILE in the sample repository, so use a scratch copy). On a Community server (no pull request analysis) the
// runs analyze without pull request parameters, which replaces the project's main analysis: use a
// throwaway project.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { runAnalysis, type RunInput, type RunSettings } from '../../src/core/analysis';
import { ForeshockError } from '../../src/core/errors';
import { clearCoverageCache } from '../../src/core/incrementalCoverage';
import { MemoryLogger } from '../../src/core/logger';
import { runProcess } from '../../src/core/processRunner';
import { findSolutions } from '../../src/core/solution';
import { SonarClient } from '../../src/core/sonarClient';

const env = process.env;
const enabled = !!(env.FORESHOCK_SONAR_URL && env.FORESHOCK_SONAR_TOKEN && env.FORESHOCK_SONAR_PROJECT && env.FORESHOCK_SAMPLE_REPO);

const settings: RunSettings = {
  baseBranch: env.FORESHOCK_BASE_BRANCH || 'master',
  pullRequestKey: '',
  dotnetPath: 'dotnet',
  scannerPath: env.FORESHOCK_SCANNER_PATH || '',
  coverageTool: 'auto',
  buildArguments: [],
  testArguments: [],
  scannerProperties: {},
  tokenTransport: 'environment',
  analysisTimeoutSeconds: 600,
  keepScannerFiles: false,
};

async function live(kind: RunInput['kind'], token: string, forcePullRequest = false, incremental?: RunInput['incremental']) {
  const logger = new MemoryLogger((line) => {
    if (env.FORESHOCK_LIVE_VERBOSE) {
      console.log(line);
    }
  });
  const client = new SonarClient({ serverUrl: env.FORESHOCK_SONAR_URL!, token, logger });
  const edition = (await client.serverInfo()).edition;
  const solution = findSolutions(env.FORESHOCK_SAMPLE_REPO!)[0];
  expect(solution, 'a solution in FORESHOCK_SAMPLE_REPO').toBeDefined();
  const result = await runAnalysis(
    { kind, solution, projectKey: env.FORESHOCK_SONAR_PROJECT!, token, settings, withoutPullRequest: edition === 'community' && !forcePullRequest, incremental },
    { client, runProcess, logger, onOutput: (line) => logger.debug(line) },
    new AbortController().signal,
  ).catch((error: unknown) => {
    if (env.FORESHOCK_LIVE_VERBOSE) {
      console.log(logger.text);
    }
    throw error;
  });
  expect(logger.text).not.toContain(token);
  return { result, logger, edition };
}

describe.skipIf(!enabled)('live SonarQube', () => {
  it('Analyze Changes', async () => {
    const { result, edition } = await live('smells', env.FORESHOCK_SONAR_TOKEN!);
    console.log(`smells: ${result.issueTotal} code smells on ${edition} ${result.server.version?.raw} in ${result.durationMs} ms`);
    expect(result.task.status).toBe('SUCCESS');
    for (const issue of result.issues) {
      expect(issue.localPath, issue.path).toBeDefined();
      expect(path.isAbsolute(issue.localPath!)).toBe(true);
    }
    expect(result.gate).toBeUndefined();
  });

  it('Run Tests & Check Quality Gate', async () => {
    const { result } = await live('gate', env.FORESHOCK_SONAR_TOKEN!);
    console.log(`gate: ${result.gate?.status}, ${JSON.stringify(result.measures)}, tests ${JSON.stringify(result.tests)}, coverage ${result.coverageTool}`);
    expect(result.task.status).toBe('SUCCESS');
    expect(result.gate).toBeDefined();
    expect(result.coverageTool).not.toBe('none');
    expect(result.warnings.filter((w) => w.startsWith('No coverage report'))).toEqual([]);
    // The overall coverage proves the report arrived (a first analysis has no new code).
    expect(Number(result.measures?.coverage)).toBeGreaterThan(0);
  });

  it.skipIf(!env.FORESHOCK_LIVE_INCREMENTAL || !env.FORESHOCK_LIVE_TEST_FILE)('incremental coverage: only the new test runs, the server measures equal a forced full run', async () => {
    const solution = findSolutions(env.FORESHOCK_SAMPLE_REPO!)[0];
    clearCoverageCache(solution);
    const token = env.FORESHOCK_SONAR_TOKEN!;
    const coverage = (m?: Record<string, string>) => ({ coverage: m?.coverage, new_coverage: m?.new_coverage, new_lines_to_cover: m?.new_lines_to_cover, new_uncovered_lines: m?.new_uncovered_lines, new_uncovered_conditions: m?.new_uncovered_conditions });
    const timing = (r: { durationMs: number; steps: { step: string; durationMs: number }[] }) => `${r.durationMs} ms total, test step ${r.steps.find((s) => s.step === 'test')?.durationMs} ms`;

    const first = (await live('gate', token, false, { full: false })).result;
    expect(first.incremental?.mode).toBe('full');
    console.log(`run 1 (empty cache, full): ${JSON.stringify(coverage(first.measures))}, tests ${JSON.stringify(first.tests)}, ${timing(first)}`);

    const testFile = path.resolve(env.FORESHOCK_SAMPLE_REPO!, env.FORESHOCK_LIVE_TEST_FILE!);
    const original = fs.readFileSync(testFile, 'utf8');
    const last = original.lastIndexOf('}');
    fs.writeFileSync(testFile, `${original.slice(0, last)}\n    [Fact]\n    public void Europe_light_parcel_cost() =>\n        Assert.Equal(11m, ShippingRules.Cost(Region.Europe, 0.5m, false, false, 1));\n${original.slice(last)}`);
    try {
      const second = (await live('gate', token, false, { full: false })).result;
      console.log(`run 2 (one new test, incremental): ${JSON.stringify(coverage(second.measures))}, tests ${JSON.stringify(second.tests)}, ${timing(second)}`);
      console.log(`  plan: ${second.incremental?.projects.map((p) => `${p.name}=${p.action}`).join(', ')}`);
      expect(second.incremental?.mode).toBe('incremental');
      expect(second.incremental?.projects.filter((p) => p.action === 'runNewTests').map((p) => p.newTests)).toEqual([[expect.stringMatching(/Europe_light_parcel_cost$/)]]);
      expect(second.incremental?.projects.filter((p) => p.action !== 'reuse' && p.action !== 'runNewTests')).toEqual([]);
      expect(second.tests?.total).toBe(1);

      const full = (await live('gate', token, false, { full: true })).result;
      console.log(`run 3 (same state, forced full): ${JSON.stringify(coverage(full.measures))}, tests ${JSON.stringify(full.tests)}, ${timing(full)}`);
      expect(full.incremental?.mode).toBe('full');
      expect(coverage(second.measures)).toEqual(coverage(full.measures));
      expect(Number(second.measures?.coverage)).toBeGreaterThan(Number(first.measures?.coverage));
    } finally {
      fs.writeFileSync(testFile, original);
    }
  });

  it('stops before the build when a Community server cannot analyze pull requests', async () => {
    const client = new SonarClient({ serverUrl: env.FORESHOCK_SONAR_URL!, token: env.FORESHOCK_SONAR_TOKEN! });
    if ((await client.serverInfo()).edition !== 'community') {
      return;
    }
    const error = await live('smells', env.FORESHOCK_SONAR_TOKEN!, true).catch((e: unknown) => e);
    expect((error as ForeshockError).code).toBe('communityEdition');
  });

  it.skipIf(!env.FORESHOCK_SONAR_NOSCAN_TOKEN)('reports a token without Execute Analysis', async () => {
    const error = await live('smells', env.FORESHOCK_SONAR_NOSCAN_TOKEN!).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForeshockError);
    expect((error as ForeshockError).code).toBe('noExecuteAnalysis');
  });
});
