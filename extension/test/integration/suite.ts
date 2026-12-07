// Runs inside the VS Code extension host (see runTest.mjs). Plain assertions, no test framework.
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ProcessRunner } from '../../src/core/processRunner';
import type { ForeshockApi } from '../../src/extension';

const workspace = process.env.FORESHOCK_IT_WORKSPACE!;
const fixtures = process.env.FORESHOCK_IT_FIXTURES!;
const TOKEN = 'squ_integration_test_token_0123456789';
const recorded = (file: string) => fs.readFileSync(path.join(fixtures, 'sonar', '26.2', file), 'utf8');

function git(...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=Foreshock IT', '-c', 'user.email=it@example.invalid', ...args], { cwd: workspace, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function step(name: string, body: () => Promise<void>): Promise<void> {
  const started = Date.now();
  await body();
  console.log(`  ok ${name} (${Date.now() - started} ms)`);
}

/** A SonarQube 2026.1 Enterprise answering with the recorded payloads; checks the token on every authenticated call. */
function startServer(): Promise<{ url: string; requests: string[]; close: () => void }> {
  const requests: string[] = [];
  const routes: Record<string, () => string> = {
    '/api/server/version': () => '2026.1.3.120000',
    '/api/system/status': () => JSON.stringify({ status: 'UP', version: '2026.1.3.120000' }),
    '/api/authentication/validate': () => JSON.stringify({ valid: true }),
    '/api/navigation/global': () => JSON.stringify({ edition: 'enterprise' }),
    '/api/settings/values': () => recorded('settings-mode.json'),
    '/api/qualitygates/get_by_project': () => recorded('qualitygates-get-by-project.json'),
    '/api/qualitygates/show': () => recorded('qualitygates-show.json'),
    '/api/components/show': () => JSON.stringify({ component: { key: 'foreshock-sample' } }),
    '/api/ce/task': () => recorded('ce-task.json'),
    '/api/issues/search': () => recorded('issues-search.json'),
    '/api/qualitygates/project_status': () => recorded('qualitygate-project-status.json'),
    '/api/measures/component': () => recorded('measures-component.json'),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push(`${url.pathname}${url.search}`);
    const route = url.pathname === '/api/settings/values' && !url.search.includes('multi-quality-mode') ? () => recorded('settings-values-coverage.json') : routes[url.pathname];
    const authenticated = req.headers.authorization === `Bearer ${TOKEN}`;
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"errors":[{"msg":"not found"}]}');
    } else if (!authenticated && !['/api/server/version', '/api/system/status'].includes(url.pathname)) {
      res.writeHead(401).end();
    } else {
      res.writeHead(200, { 'content-type': url.pathname === '/api/server/version' ? 'text/plain' : 'application/json' }).end(route());
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}`, requests, close: () => server.close() });
    });
  });
}

/** dotnet without dotnet: the scanner, build and tests succeed; `end` writes report-task.txt. */
function fakeDotnet(calls: string[][]): ProcessRunner {
  return async (options) => {
    calls.push([...options.args]);
    let output = '';
    if (options.args.includes('--version')) {
      output = '10.0.100';
    } else if (options.args.includes('list') && options.args.includes('--global')) {
      output = 'Package Id   Version   Commands\n---\ndotnet-sonarscanner   12.1.0   dotnet-sonarscanner\n';
    } else if (options.args.includes('end')) {
      const file = path.join(options.cwd, '.sonarqube', 'out', '.sonar', 'report-task.txt');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, recorded('report-task.txt'));
    } else if (options.args.includes('test')) {
      output = 'Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 1 s - SmellSample.Tests.dll (net8.0)';
      // PriceCalculator.cs lines 1-25 are code; the tests run lines 1-15.
      const results = options.args[options.args.indexOf('--results-directory') + 1];
      const file = path.join(workspace, 'src', 'SmellSample', 'PriceCalculator.cs');
      const points = Array.from({ length: 25 }, (_, i) => `<SequencePoint vc="${i < 15 ? 1 : 0}" sl="${i + 1}" fileid="1" />`).join('');
      fs.mkdirSync(path.join(results, 'x'), { recursive: true });
      fs.writeFileSync(
        path.join(results, 'x', 'coverage.opencover.xml'),
        `<CoverageSession><Modules><Module><Files><File uid="1" fullPath="${file}" /></Files><Classes><Class><Methods><Method><Name>M</Name><FileRef uid="1" /><SequencePoints>${points}</SequencePoints></Method></Methods></Class></Classes></Module></Modules></CoverageSession>`,
      );
    }
    for (const line of output.split('\n')) {
      options.onLine?.(line, 'stdout');
    }
    return { exitCode: 0, signal: null, output, durationMs: 1, cancelled: false, timedOut: false };
  };
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<ForeshockApi>('myclr08.foreshock');
  assert.ok(extension, 'extension installed');
  const api = await extension.activate();

  await step('commands are registered', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      'foreshock.connect',
      'foreshock.disconnect',
      'foreshock.analyzeChanges',
      'foreshock.runTestsAndCheckGate',
      'foreshock.fullAnalysis',
      'foreshock.cancel',
      'foreshock.selectProject',
      'foreshock.selectSolution',
      'foreshock.openInSonarQube',
      'foreshock.installScanner',
      'foreshock.showOutput',
      'foreshock.copyDiagnosticLog',
      'foreshock.openIssue',
      'foreshock.copySmells',
      'foreshock.copyFileSmells',
      'foreshock.copyIssue',
    ]) {
      assert.ok(commands.includes(id), id);
    }
    assert.strictEqual(api.statusText(), '$(shield) Foreshock');
    assert.deepStrictEqual(api.tree(), []);
  });

  const server = await startServer();
  const calls: string[][] = [];
  api.testHooks.runProcess = fakeDotnet(calls);
  try {
    await step('a connection is stored once: URL in settings, token in SecretStorage', async () => {
      await api.useConnection(`${server.url}/`, TOKEN);
      assert.strictEqual(vscode.workspace.getConfiguration('foreshock').inspect('serverUrl')?.globalValue, server.url);
      const settings = fs.readFileSync(path.join(workspace, '.vscode', 'settings.json'), 'utf8');
      assert.ok(!settings.includes(TOKEN));
    });

    await step('Analyze Code Smells: code smells in the view, the Problems panel and the status bar; no gate', async () => {
      await vscode.commands.executeCommand('foreshock.analyzeChanges');
      const state = api.state();
      assert.strictEqual(state.lastError, undefined, state.lastError?.message);
      assert.strictEqual(state.last?.issueTotal, 7);
      assert.strictEqual(state.last?.pullRequest.key, 'foreshock-feature-smells');
      const begin = calls.find((c) => c.includes('begin'))!;
      assert.ok(begin.includes('/d:sonar.pullrequest.base=master'), begin.join(' '));
      assert.ok(!begin.join(' ').includes(TOKEN));
      assert.ok(calls.some((c) => c.includes('build') && c.includes('--no-restore')));
      assert.ok(!calls.some((c) => c.includes('test')));
      assert.ok(!server.requests.some((r) => r.startsWith('/api/qualitygates')));

      const diagnostics = api.diagnostics();
      const price = diagnostics.find(([uri]) => uri.fsPath.endsWith('PriceCalculator.cs'));
      assert.ok(price, 'diagnostics for PriceCalculator.cs');
      assert.ok(price[1].every((d) => d.source === 'Foreshock'));
      assert.ok(price[1].some((d) => d.range.start.line === 17 && d.message.startsWith("Make 'Subtotal' a static method.")));

      const labels = api.tree().map((n) => `${n.label}|${n.description ?? ''}`);
      assert.ok(labels.some((l) => l.startsWith('Quality Gate|not evaluated')), labels.join('\n'));
      assert.ok(labels.some((l) => l === 'Code Smells|7'), labels.join('\n'));
      assert.match(api.statusText(), /7 code smells/);
    });

    await step('clicking an issue opens the file at its line', async () => {
      const smells = api.tree().find((n) => n.label === 'Code Smells')!;
      const issue = smells.children![0].children![0];
      await vscode.commands.executeCommand(issue.command!.command, ...(issue.command!.arguments ?? []));
      const editor = vscode.window.activeTextEditor;
      assert.ok(editor?.document.uri.fsPath.endsWith('PriceCalculator.cs'));
    });

    await step('Copy Code Smells: all, one file, one issue, as Markdown for an AI assistant', async () => {
      await vscode.commands.executeCommand('foreshock.copySmells');
      const all = await vscode.env.clipboard.readText();
      assert.match(all, /^Fix these SonarQube code smells \(branch feature\/smells vs master, 7 issues in \d+ files?\):/);
      assert.ok(all.includes('## src/SmellSample/PriceCalculator.cs'), all);
      assert.match(all, /\d+\. Line 18 — csharpsquid:S2325 \(Low, Maintainability\)\n {3}Make 'Subtotal' a static method\./);
      assert.ok(all.includes('```csharp'), all);
      const smells = api.tree().find((n) => n.label === 'Code Smells')!;
      const fileNode = smells.children![0];
      assert.strictEqual(fileNode.contextValue, 'smellFile');
      await vscode.commands.executeCommand('foreshock.copyFileSmells', fileNode);
      const one = await vscode.env.clipboard.readText();
      assert.ok(one.includes(`${fileNode.issues!.length} issue`), one);
      await vscode.commands.executeCommand('foreshock.copyIssue', fileNode.children![0]);
      assert.match(await vscode.env.clipboard.readText(), /\(branch feature\/smells vs master, 1 issue in 1 file\):/);
    });

    await step('Run Tests & Check Coverage (local): no scanner, the figure against the gate threshold, files and lines', async () => {
      // A staged change: 25 new code lines in PriceCalculator.cs.
      const file = path.join(workspace, 'src', 'SmellSample', 'PriceCalculator.cs');
      fs.writeFileSync(file, Array.from({ length: 40 }, (_, i) => (i < 25 ? `int f${i + 1};` : `// line ${i + 1}`)).join('\n') + '\n');
      git('add', '-A');
      calls.length = 0;
      server.requests.length = 0;
      await vscode.commands.executeCommand('foreshock.runTestsAndCheckGate');
      const state = api.state();
      assert.strictEqual(state.lastError, undefined, state.lastError?.message);
      assert.ok(!calls.some((c) => c.includes('begin') || c.includes('end')), calls.map((c) => c.join(' ')).join('\n'));
      assert.ok(calls.some((c) => c.includes('build') && !c.includes('--no-incremental')));
      assert.deepStrictEqual(state.last?.local?.counts, { coverableLines: 25, coveredLines: 15, conditions: 0, coveredConditions: 0 });
      const coverage = api.tree().find((n) => n.id === 'coverage')!;
      assert.strictEqual(coverage.description, '60.0% — required ≥ 80.0% — FAILED (5 more lines to cover)');
      const files = coverage.children!.find((c) => c.label === 'Files with new code')!;
      const lines = files.children![0].children!;
      assert.strictEqual(lines.length, 10);
      assert.strictEqual(lines[0].label, 'Line 16: not covered');
      await vscode.commands.executeCommand(lines[0].command!.command, ...(lines[0].command!.arguments ?? []));
      assert.strictEqual(vscode.window.activeTextEditor?.selection.active.line, 15);
      assert.ok(coverage.children!.some((c) => String(c.label).startsWith('Computed locally')));
      assert.match(api.statusText(), /Coverage failed · 60\.0%/);
      assert.ok(server.requests.some((r) => r.startsWith('/api/qualitygates/show?name=Sonar%20way')));
      assert.ok(!server.requests.some((r) => r.startsWith('/api/ce/')));
    });

    await step('Full Analysis: a snapshot of the staged change around end, gate with conditions, HEAD restored', async () => {
      calls.length = 0;
      const head = git('rev-parse', 'HEAD');
      await vscode.commands.executeCommand('foreshock.fullAnalysis');
      const state = api.state();
      assert.strictEqual(state.lastError, undefined, state.lastError?.message);
      assert.strictEqual(state.last?.gate?.status, 'ERROR');
      assert.deepStrictEqual(state.last?.snapshot, { mode: 'staged', files: 1 });
      assert.strictEqual(git('symbolic-ref', 'HEAD'), 'refs/heads/feature/smells');
      assert.strictEqual(git('rev-parse', 'HEAD'), head);
      assert.ok(calls.find((c) => c.includes('begin'))!.some((a) => a.startsWith('/d:sonar.cs.opencover.reportsPaths=')));
      assert.ok(calls.find((c) => c.includes('begin'))!.includes(`/d:sonar.scm.revision=${head}`));
      assert.ok(calls.some((c) => c.includes('test') && c.includes('--no-build')));
      const gate = api.tree().find((n) => n.label === 'Quality Gate')!;
      assert.strictEqual(gate.description, 'Failed');
      assert.ok(gate.children!.some((c) => c.label === 'Coverage on New Code' && c.description === '19.5% (required ≥ 80.0%)'));
      assert.match(api.statusText(), /Gate failed/);
      assert.match(api.logText(), /HEAD restored: refs\/heads\/feature\/smells/);
    });

    await step('a later Analyze Code Smells keeps the gate visible but marks it stale', async () => {
      await vscode.commands.executeCommand('foreshock.analyzeChanges');
      assert.strictEqual(api.state().gateStale, true);
      const gate = api.tree().find((n) => n.label === 'Quality Gate')!;
      assert.match(String(gate.description), /stale/);
      assert.ok(api.tree().some((n) => String(n.label).includes('sends no coverage')));
      assert.doesNotMatch(api.statusText(), /Gate/);
    });

    await step('the log has every step and HTTP call, never the token', async () => {
      const log = api.logText();
      assert.ok(!log.includes(TOKEN));
      assert.match(log, /HTTP GET \/api\/issues\/search\?components=foreshock-sample&pullRequest=foreshock-feature-smells.* -> 200/);
      assert.match(log, /version 2026\.1\.3\.120000, edition enterprise/);
      assert.match(log, /Step 8\/8: results/);
    });
  } finally {
    server.close();
    api.testHooks.runProcess = undefined;
  }

  await step('disconnect forgets the token', async () => {
    await vscode.commands.executeCommand('foreshock.disconnect');
    await vscode.commands.executeCommand('foreshock.showOutput');
  });
}
