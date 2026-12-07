import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/core/http';
import type { ProcessRunner, RunOptions, RunResult } from '../../src/core/processRunner';

export const fixtures = path.join(__dirname, '..', 'fixtures');

export function fixture(...parts: string[]): string {
  return fs.readFileSync(path.join(fixtures, ...parts), 'utf8');
}

/** A fresh temporary folder, removed by the returned cleanup function. */
export function tempDir(prefix = 'foreshock-unit-'): { dir: string; cleanup: () => void } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Is a process alive? (signal 0 only checks.) */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitFor(condition: () => boolean, timeoutMs = 10000, stepMs = 25): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=Foreshock Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** A git repository with one commit on `base` and a checked-out `branch`. */
export function gitRepo(dir: string, base = 'master', branch = 'feature/x'): void {
  git(dir, 'init', '-q', '-b', base);
  writeFile(path.join(dir, 'README.md'), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'switch', '-q', '-c', branch);
}

type Route = (request: HttpRequest, url: URL) => HttpResponse | undefined;

export const json = (body: unknown, status = 200): HttpResponse => ({ status, headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** A fake SonarQube: routes by path; every request is recorded. Unknown paths answer 404. */
export class FakeServer {
  readonly requests: { path: string; params: URLSearchParams; headers: Record<string, string> }[] = [];
  private readonly routes = new Map<string, Route>();

  on(pathname: string, route: Route | HttpResponse): this {
    this.routes.set(pathname, typeof route === 'function' ? route : () => route);
    return this;
  }

  readonly transport: HttpTransport = async (request) => {
    const url = new URL(request.url);
    this.requests.push({ path: url.pathname, params: url.searchParams, headers: request.headers });
    const route = this.routes.get(url.pathname);
    return route?.(request, url) ?? json({ errors: [{ msg: `no route ${url.pathname}` }] }, 404);
  };

  calls(pathname: string) {
    return this.requests.filter((r) => r.path === pathname);
  }
}

/** A server answering like the given recorded version folder (fixtures/sonar/<version>). */
export function recordedServer(version: '9.9' | '10.4' | '26.2', overrides: Partial<Record<string, HttpResponse>> = {}): FakeServer {
  const read = (file: string, fallback: string) => {
    const full = path.join(fixtures, 'sonar', version, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : fixture('sonar', '26.2', fallback);
  };
  const server = new FakeServer()
    .on('/api/server/version', { status: 200, headers: {}, body: read('server-version.txt', 'server-version.txt').trim() })
    .on('/api/system/status', json({ id: 'x', version: read('server-version.txt', 'server-version.txt').trim(), status: 'UP' }))
    .on('/api/authentication/validate', json({ valid: true }))
    .on('/api/navigation/global', json({ edition: 'enterprise' }))
    .on('/api/settings/values', (_request, url) => json(read(url.searchParams.get('keys')?.includes('multi-quality-mode') ? 'settings-mode.json' : 'settings-values-coverage.json', 'settings-values-coverage.json')))
    .on('/api/qualitygates/get_by_project', json(read('qualitygates-get-by-project.json', 'qualitygates-get-by-project.json')))
    .on('/api/qualitygates/show', json(read('qualitygates-show.json', 'qualitygates-show.json')))
    .on('/api/v2/clean-code-policy/mode', json(read('clean-code-policy-mode.json', 'clean-code-policy-mode.json')))
    .on('/api/components/show', json({ component: { key: 'k' } }))
    .on('/api/components/search_projects', json(read('components-search-projects.json', 'components-search-projects.json')))
    .on('/api/issues/search', json(read('issues-search.json', 'issues-search.json')))
    .on('/api/qualitygates/project_status', json(read('qualitygate-project-status.json', 'qualitygate-project-status.json')))
    .on('/api/measures/component', json(read('measures-component.json', 'measures-component.json')))
    .on('/api/ce/task', json(read('ce-task.json', 'ce-task.json')));
  for (const [route, response] of Object.entries(overrides)) {
    if (response) {
      server.on(route, response);
    }
  }
  return server;
}

/** A fake process runner: each call is answered by the first matching handler. */
export class FakeProcesses {
  readonly calls: RunOptions[] = [];
  private readonly handlers: { match: (o: RunOptions) => boolean; answer: (o: RunOptions) => Partial<RunResult> | Promise<Partial<RunResult>> }[] = [];

  on(match: (o: RunOptions) => boolean, answer: Partial<RunResult> | ((o: RunOptions) => Partial<RunResult> | Promise<Partial<RunResult>>)): this {
    this.handlers.push({ match, answer: typeof answer === 'function' ? answer : () => answer });
    return this;
  }

  readonly run: ProcessRunner = async (options) => {
    this.calls.push(options);
    const handler = this.handlers.find((h) => h.match(options));
    const partial = handler ? await handler.answer(options) : { exitCode: 0, output: '' };
    for (const line of (partial.output ?? '').split('\n')) {
      options.onLine?.(line, 'stdout');
    }
    return { exitCode: 0, signal: null, output: '', durationMs: 1, cancelled: false, timedOut: false, ...partial };
  };

  argsOf(word: string): (readonly string[])[] {
    return this.calls.filter((c) => c.args.includes(word)).map((c) => c.args);
  }
}

export const has = (...words: string[]) => (o: RunOptions) => words.every((w) => o.args.includes(w));
