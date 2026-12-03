import * as fs from 'fs';
import * as path from 'path';
import type { CoverageTool } from './coverage';
import type { ProcessRunner } from './processRunner';
import { dotnetEnvironment } from './processRunner';
import { parseVersion, type Version } from './serverVersion';

/** How to start SonarScanner for .NET. */
export interface ScannerInvocation {
  command: string;
  /** Arguments before `begin`/`end` (`sonarscanner`, or the dll path). */
  prefix: string[];
  source: 'global-tool' | 'local-tool' | 'setting';
  version?: Version;
}

export interface Command {
  command: string;
  args: string[];
}

/** Rows of `dotnet tool list [-g]`: package id (lower case) -> version. */
export function parseToolList(output: string): Map<string, string> {
  const tools = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9][\w.-]*)\s+(\d+\.\d+[\w.+-]*)\s+\S/.exec(line);
    if (match && !/^package$/i.test(match[1])) {
      tools.set(match[1].toLowerCase(), match[2]);
    }
  }
  return tools;
}

/**
 * `foreshock.scannerPath`: a `SonarScanner.MSBuild.dll` (.NET build, run with dotnet), a
 * `SonarScanner.MSBuild.exe` (.NET Framework build, Windows) or the folder that contains one of them
 * (the unzipped download).
 */
export function invocationFromPath(scannerPath: string, dotnetPath: string, platform: NodeJS.Platform = process.platform): ScannerInvocation | undefined {
  const target = path.resolve(scannerPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return undefined;
  }
  if (stat.isDirectory()) {
    // The unzipped download, or a `dotnet tool install --tool-path` folder (its launcher).
    const candidates = ['SonarScanner.MSBuild.dll', ...(platform === 'win32' ? ['SonarScanner.MSBuild.exe', 'dotnet-sonarscanner.exe'] : ['dotnet-sonarscanner'])];
    for (const name of candidates) {
      const file = path.join(target, name);
      if (fs.existsSync(file)) {
        return invocationFromPath(file, dotnetPath, platform);
      }
    }
    return undefined;
  }
  if (target.toLowerCase().endsWith('.dll')) {
    return { command: dotnetPath, prefix: [target], source: 'setting' };
  }
  return { command: target, prefix: [], source: 'setting' };
}

export interface ToolLookup {
  scanner?: ScannerInvocation;
  /** dotnet-coverage is installed (global or local tool). */
  dotnetCoverage: boolean;
  /** What was looked at (for the error message and the log). */
  tried: string[];
}

/** Finds the scanner (setting, then local tool manifest, then global tool) and dotnet-coverage. */
export async function lookupTools(options: { dotnetPath: string; scannerPath: string; cwd: string; run: ProcessRunner; signal?: AbortSignal }): Promise<ToolLookup> {
  const tried: string[] = [];
  const list = async (global: boolean) => {
    const args = ['tool', 'list', ...(global ? ['--global'] : [])];
    tried.push(`${options.dotnetPath} ${args.join(' ')}`);
    const result = await options.run({ command: options.dotnetPath, args, cwd: options.cwd, env: dotnetEnvironment(), signal: options.signal, timeoutMs: 60000 });
    if (result.spawnError) {
      throw result.spawnError;
    }
    return result.exitCode === 0 ? parseToolList(result.output) : new Map<string, string>();
  };
  const local = await list(false);
  const global = await list(true);
  const dotnetCoverage = local.has('dotnet-coverage') || global.has('dotnet-coverage') || onPath('dotnet-coverage');

  if (options.scannerPath.trim()) {
    tried.unshift(`foreshock.scannerPath = ${options.scannerPath}`);
    return { scanner: invocationFromPath(options.scannerPath.trim(), options.dotnetPath), dotnetCoverage, tried };
  }
  const localVersion = local.get('dotnet-sonarscanner');
  if (localVersion) {
    return { scanner: { command: options.dotnetPath, prefix: ['sonarscanner'], source: 'local-tool', version: parseVersion(localVersion) }, dotnetCoverage, tried };
  }
  const globalVersion = global.get('dotnet-sonarscanner');
  if (globalVersion) {
    return { scanner: { command: options.dotnetPath, prefix: ['sonarscanner'], source: 'global-tool', version: parseVersion(globalVersion) }, dotnetCoverage, tried };
  }
  return { dotnetCoverage, tried };
}

export interface PullRequest {
  key: string;
  branch: string;
  base: string;
}

export type TokenTransport = 'environment' | 'argument';

export interface ScannerSettings {
  projectKey: string;
  serverUrl: string;
  token: string;
  tokenProperty: 'sonar.token' | 'sonar.login';
  tokenTransport: TokenTransport;
  /** Undefined: a plain (main branch) analysis, only for local verification against a Community server. */
  pullRequest?: PullRequest;
  /** Extra `/d:` properties (foreshock.scannerProperties and the coverage report paths). */
  properties: Record<string, string>;
}

/** Properties Foreshock sets itself; foreshock.scannerProperties cannot override them. */
export const RESERVED_PROPERTIES = ['sonar.host.url', 'sonar.token', 'sonar.login', 'sonar.password', 'sonar.projectKey', 'sonar.pullrequest.key', 'sonar.pullrequest.branch', 'sonar.pullrequest.base', 'sonar.branch.name'];

export function beginArgs(scanner: ScannerInvocation, settings: ScannerSettings): string[] {
  const args = [...scanner.prefix, 'begin', `/k:${settings.projectKey}`, `/d:sonar.host.url=${settings.serverUrl}`];
  if (settings.pullRequest) {
    args.push(`/d:sonar.pullrequest.key=${settings.pullRequest.key}`, `/d:sonar.pullrequest.branch=${settings.pullRequest.branch}`, `/d:sonar.pullrequest.base=${settings.pullRequest.base}`);
  }
  for (const [key, value] of Object.entries(settings.properties)) {
    if (!RESERVED_PROPERTIES.includes(key)) {
      args.push(`/d:${key}=${value}`);
    }
  }
  if (settings.tokenTransport === 'argument') {
    args.push(`/d:${settings.tokenProperty}=${settings.token}`);
  }
  return args;
}

export function endArgs(scanner: ScannerInvocation, settings: Pick<ScannerSettings, 'token' | 'tokenProperty' | 'tokenTransport'>): string[] {
  const args = [...scanner.prefix, 'end'];
  if (settings.tokenTransport === 'argument') {
    args.push(`/d:${settings.tokenProperty}=${settings.token}`);
  }
  return args;
}

/**
 * Environment of the scanner steps (sonar-flow.md 2). The token travels in
 * `SONARQUBE_SCANNER_PARAMS` (JSON properties read by both `begin` and `end` of SonarScanner for
 * .NET), never on the command line; an existing value is merged. An inherited `SONAR_TOKEN` is
 * removed: `begin` ignores it but `end` falls back to it, which would hide token mistakes.
 */
export function scannerEnvironment(base: NodeJS.ProcessEnv, settings: Pick<ScannerSettings, 'token' | 'tokenProperty' | 'tokenTransport'>): NodeJS.ProcessEnv {
  const env = dotnetEnvironment(base);
  delete env.SONAR_TOKEN;
  let params: Record<string, string> = {};
  if (base.SONARQUBE_SCANNER_PARAMS) {
    try {
      const parsed = JSON.parse(base.SONARQUBE_SCANNER_PARAMS) as unknown;
      if (parsed && typeof parsed === 'object') {
        params = parsed as Record<string, string>;
      }
    } catch {
      // Not JSON: replaced.
    }
  }
  delete params['sonar.token'];
  delete params['sonar.login'];
  if (settings.tokenTransport === 'environment') {
    params[settings.tokenProperty] = settings.token;
  }
  if (Object.keys(params).length > 0) {
    env.SONARQUBE_SCANNER_PARAMS = JSON.stringify(params);
  } else {
    delete env.SONARQUBE_SCANNER_PARAMS;
  }
  return env;
}

/** `-c Release` / `--configuration Release` / `--configuration:Release` / `-p:Configuration=Release` in build arguments. */
export function configurationOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '-c' || arg === '--configuration') && i + 1 < args.length) {
      return args[i + 1];
    }
    const inline = /^(?:--configuration|-c)[:=](.+)$/.exec(arg) ?? /^[-/]p(?:roperty)?:Configuration=(.+)$/i.exec(arg);
    if (inline) {
      return inline[1];
    }
  }
  return undefined;
}

export function buildCommand(dotnetPath: string, solution: string, buildArguments: readonly string[]): Command {
  // --no-incremental: the scanner forces a recompile anyway (sonar-flow.md 4); this keeps it so.
  return { command: dotnetPath, args: ['build', solution, '--no-restore', '--no-incremental', '-nologo', ...buildArguments] };
}

/** One `dotnet test` invocation: a solution or a single test project, with its own results folder. */
export interface TestTarget {
  /** Solution or test project file. */
  path: string;
  /** Deterministic results folder of this invocation (TRX and coverage files). */
  resultsDirectory: string;
  /** Optional VSTest `--filter` expression. */
  filter?: string;
}

export interface TestPlan {
  /** Run in order; all of them run even when one has failing tests. */
  commands: Command[];
  /** Scanner properties (for `begin`) that point at the reports these runs write. */
  properties: Record<string, string>;
  /** Where coverage reports are expected (files, or patterns when the tool picks the file names). */
  coverageReports: string[];
}

/** Forward slashes: the scanner reads these paths as patterns. */
export function scannerPath(p: string): string {
  return p.split(path.sep).join('/');
}

/** Quotes one argument for dotnet-coverage's command string. */
function quoteForCommandString(arg: string): string {
  return /[\s"]/.test(arg) || arg === '' ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

const REPORT_PROPERTY: Record<Exclude<CoverageTool, 'none'>, string> = {
  coverlet: 'sonar.cs.opencover.reportsPaths',
  'dotnet-coverage': 'sonar.cs.vscoveragexml.reportsPaths',
};

/**
 * One `dotnet test` command from its base arguments (`test <path> --no-build --results-directory
 * <dir> [--filter ...]`, as the incremental engine's `dotnetTestArguments` returns them): adds TRX
 * results, the build's configuration (or `--no-build` would look for the default one), the
 * coverage collection and the user's test arguments.
 */
export function testInvocation(options: { dotnetPath: string; tool: CoverageTool; baseArgs: readonly string[]; buildArguments: readonly string[]; testArguments: readonly string[] }): Command {
  const dirIndex = options.baseArgs.indexOf('--results-directory');
  const dir = dirIndex >= 0 ? options.baseArgs[dirIndex + 1] : undefined;
  const testArgs = [...options.baseArgs, '--nologo', '--logger', 'trx'];
  const configuration = configurationOf(options.buildArguments);
  if (configuration && !configurationOf(options.testArguments)) {
    testArgs.push('--configuration', configuration);
  }
  if (options.tool === 'coverlet') {
    testArgs.push('--collect', COVERLET_COLLECTOR, ...options.testArguments);
    return { command: options.dotnetPath, args: testArgs };
  }
  testArgs.push(...options.testArguments);
  if (options.tool === 'dotnet-coverage' && dir) {
    const inner = [options.dotnetPath, ...testArgs].map(quoteForCommandString).join(' ');
    return { command: options.dotnetPath, args: ['coverage', 'collect', '-f', 'xml', '-o', path.join(dir, 'coverage.xml'), inner] };
  }
  return { command: options.dotnetPath, args: testArgs };
}

/** The coverlet data collector, with OpenCover output. */
export const COVERLET_COLLECTOR = 'XPlat Code Coverage;Format=opencover';

/**
 * `dotnet test --no-build` with TRX results and the chosen coverage collection, one invocation per
 * target (default: the whole solution in `resultsDirectory`; an explicit empty list runs nothing).
 * `reportPaths` replaces the default coverage report patterns (for callers that know the exact
 * files, for example per-project runs merged elsewhere); `trxPaths` likewise for the TRX patterns.
 */
export function testPlan(options: {
  dotnetPath: string;
  solution: string;
  tool: CoverageTool;
  resultsDirectory: string;
  buildArguments: readonly string[];
  testArguments: readonly string[];
  targets?: readonly TestTarget[];
  reportPaths?: readonly string[];
  trxPaths?: readonly string[];
}): TestPlan {
  const targets = options.targets ?? [{ path: options.solution, resultsDirectory: options.resultsDirectory }];
  const commands: Command[] = [];
  const trx: string[] = [];
  const coverageReports: string[] = [];

  for (const target of targets) {
    const dir = target.resultsDirectory;
    const baseArgs = ['test', target.path, '--no-build', '--results-directory', dir, ...(target.filter ? ['--filter', target.filter] : [])];
    commands.push(testInvocation({ dotnetPath: options.dotnetPath, tool: options.tool, baseArgs, buildArguments: options.buildArguments, testArguments: options.testArguments }));
    trx.push(`${scannerPath(dir)}/**/*.trx`);
    if (options.tool === 'coverlet') {
      coverageReports.push(`${scannerPath(dir)}/**/coverage.opencover.xml`);
    } else if (options.tool === 'dotnet-coverage') {
      coverageReports.push(scannerPath(path.join(dir, 'coverage.xml')));
    }
  }

  const properties: Record<string, string> = {};
  const trxPaths = options.trxPaths ? options.trxPaths.map(scannerPath) : trx;
  if (trxPaths.length > 0) {
    properties['sonar.cs.vstest.reportsPaths'] = trxPaths.join(',');
  }
  const reports = options.reportPaths && options.reportPaths.length > 0 ? options.reportPaths.map(scannerPath) : coverageReports;
  if (options.tool !== 'none' && reports.length > 0) {
    properties[REPORT_PROPERTY[options.tool]] = reports.join(',');
  }
  return { commands, properties, coverageReports: reports };
}

/** Is an executable on PATH (`dotnet <name-without-dotnet->` finds `dotnet-<name>` there)? */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const pathVar = env.PATH ?? env.Path ?? '';
  const names = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
  return pathVar.split(path.delimiter).some((directory) => directory && names.some((n) => fs.existsSync(path.join(directory, n))));
}

/** Is a Java runtime available (JAVA_HOME/bin/java or java on PATH)? */
export function javaAvailable(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const exe = platform === 'win32' ? 'java.exe' : 'java';
  if (env.JAVA_HOME) {
    const candidate = path.join(env.JAVA_HOME, 'bin', exe);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const directory of pathVar.split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = path.join(directory, exe);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
