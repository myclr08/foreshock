import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  beginArgs,
  buildCommand,
  configurationOf,
  endArgs,
  invocationFromPath,
  javaAvailable,
  lookupTools,
  parseToolList,
  scannerEnvironment,
  testInvocation,
  testPlan,
  type ScannerInvocation,
} from '../../src/core/scanner';
import { FakeProcesses, has, tempDir, writeFile } from './helpers';

const TOOL_LIST = `Package Id                Version      Commands
---------------------------------------------------------------
dotnet-sonarscanner       12.1.0       dotnet-sonarscanner
dotnet-coverage           18.12.0      dotnet-coverage
`;
const global: ScannerInvocation = { command: 'dotnet', prefix: ['sonarscanner'], source: 'global-tool' };
const settings = {
  projectKey: 'billing',
  serverUrl: 'https://sonar.example.com',
  token: 'squ_secret_token_value',
  tokenProperty: 'sonar.token' as const,
  tokenTransport: 'environment' as const,
  pullRequest: { key: 'foreshock-feature-x', branch: 'feature/x', base: 'master' },
  properties: { 'sonar.exclusions': '**/Migrations/**', 'sonar.host.url': 'https://evil.example', 'sonar.pullrequest.key': '7' },
};

describe('scanner commands', () => {
  it('builds begin with pull request parameters and no token on the command line', () => {
    const args = beginArgs(global, settings);
    expect(args).toEqual([
      'sonarscanner',
      'begin',
      '/k:billing',
      '/d:sonar.host.url=https://sonar.example.com',
      '/d:sonar.pullrequest.key=foreshock-feature-x',
      '/d:sonar.pullrequest.branch=feature/x',
      '/d:sonar.pullrequest.base=master',
      '/d:sonar.exclusions=**/Migrations/**',
    ]);
    expect(args.join(' ')).not.toContain(settings.token);
    expect(endArgs(global, settings)).toEqual(['sonarscanner', 'end']);
  });

  it('passes the token as an argument only when asked, with the property of the server version', () => {
    expect(beginArgs(global, { ...settings, tokenTransport: 'argument', tokenProperty: 'sonar.login' }).at(-1)).toBe('/d:sonar.login=squ_secret_token_value');
    expect(endArgs(global, { ...settings, tokenTransport: 'argument' })).toEqual(['sonarscanner', 'end', '/d:sonar.token=squ_secret_token_value']);
    expect(beginArgs(global, { ...settings, pullRequest: undefined }).some((a) => a.includes('pullrequest'))).toBe(false);
  });

  it('puts the token into SONARQUBE_SCANNER_PARAMS (read by begin and end), merging existing parameters, and drops SONAR_TOKEN', () => {
    const env = scannerEnvironment({ PATH: '/bin', SONAR_TOKEN: 'inherited', SONARQUBE_SCANNER_PARAMS: '{"sonar.verbose":"true","sonar.token":"old"}' }, settings);
    expect(env.SONAR_TOKEN).toBeUndefined();
    expect(JSON.parse(env.SONARQUBE_SCANNER_PARAMS!)).toEqual({ 'sonar.verbose': 'true', 'sonar.token': settings.token });
    expect(env.MSBUILDDISABLENODEREUSE).toBe('1');
    const old = scannerEnvironment({ SONARQUBE_SCANNER_PARAMS: 'not json' }, { ...settings, tokenProperty: 'sonar.login' });
    expect(JSON.parse(old.SONARQUBE_SCANNER_PARAMS!)).toEqual({ 'sonar.login': settings.token });
    const argument = scannerEnvironment({ PATH: '/bin', SONAR_TOKEN: 'x', SONARQUBE_SCANNER_PARAMS: '{"sonar.token":"old"}' }, { ...settings, tokenTransport: 'argument' });
    expect(argument.SONAR_TOKEN).toBeUndefined();
    expect(argument.SONARQUBE_SCANNER_PARAMS).toBeUndefined();
  });

  it('builds without restore and repeats the configuration for the tests', () => {
    expect(buildCommand('dotnet', 'S.sln', ['-c', 'Release'])).toEqual({ command: 'dotnet', args: ['build', 'S.sln', '--no-restore', '--no-incremental', '-nologo', '-c', 'Release'] });
    expect(configurationOf(['--configuration:Debug'])).toBe('Debug');
    expect(configurationOf(['-p:Configuration=Release'])).toBe('Release');
    expect(configurationOf(['-v', 'q'])).toBeUndefined();
  });

  it('plans coverlet, dotnet-coverage and plain test runs', () => {
    const dir = path.join('/r', '.sonarqube', 'foreshock-tests');
    const base = { dotnetPath: 'dotnet', solution: 'S.sln', resultsDirectory: dir, buildArguments: ['-c', 'Release'], testArguments: ['--settings', 'a b.runsettings'] };
    const coverlet = testPlan({ ...base, tool: 'coverlet' });
    expect(coverlet.commands).toEqual([
      {
        command: 'dotnet',
        args: ['test', 'S.sln', '--no-build', '--results-directory', dir, '--nologo', '--logger', 'trx', '--configuration', 'Release', '--collect', 'XPlat Code Coverage;Format=opencover', '--settings', 'a b.runsettings'],
      },
    ]);
    const slash = dir.split(path.sep).join('/');
    expect(coverlet.properties).toEqual({ 'sonar.cs.vstest.reportsPaths': `${slash}/**/*.trx`, 'sonar.cs.opencover.reportsPaths': `${slash}/**/coverage.opencover.xml` });

    const dc = testPlan({ ...base, tool: 'dotnet-coverage' });
    expect(dc.commands[0].args.slice(0, 7)).toEqual(['coverage', 'collect', '-f', 'xml', '-o', path.join(dir, 'coverage.xml'), expect.stringContaining('dotnet test S.sln --no-build')]);
    expect(dc.commands[0].args[6]).toContain('"a b.runsettings"');
    expect(dc.properties['sonar.cs.vscoveragexml.reportsPaths']).toBe(`${slash}/coverage.xml`);

    const none = testPlan({ ...base, tool: 'none' });
    expect(Object.keys(none.properties)).toEqual(['sonar.cs.vstest.reportsPaths']);
  });

  it('plans one run per test target with filters, and takes explicit report paths', () => {
    const plan = testPlan({
      dotnetPath: 'dotnet',
      solution: 'S.sln',
      tool: 'coverlet',
      resultsDirectory: '/r/all',
      buildArguments: [],
      testArguments: [],
      targets: [
        { path: 'A.Tests.csproj', resultsDirectory: '/r/a', filter: 'FullyQualifiedName~A' },
        { path: 'B.Tests.csproj', resultsDirectory: '/r/b' },
      ],
      reportPaths: ['/r/merged/coverage.opencover.xml', '/r/b/x.xml'],
    });
    expect(plan.commands.map((c) => c.args.slice(0, 2))).toEqual([['test', 'A.Tests.csproj'], ['test', 'B.Tests.csproj']]);
    expect(plan.commands[0].args).toContain('FullyQualifiedName~A');
    expect(plan.commands[1].args).not.toContain('--filter');
    expect(plan.properties['sonar.cs.opencover.reportsPaths']).toBe('/r/merged/coverage.opencover.xml,/r/b/x.xml');
    expect(plan.properties['sonar.cs.vstest.reportsPaths']).toBe('/r/a/**/*.trx,/r/b/**/*.trx');

    // An explicit empty target list runs nothing (every project reuses its cached coverage).
    const nothing = testPlan({ dotnetPath: 'dotnet', solution: 'S.sln', tool: 'coverlet', resultsDirectory: '/r/all', buildArguments: [], testArguments: [], targets: [], reportPaths: ['/c/a.xml'], trxPaths: ['/c/*.trx'] });
    expect(nothing.commands).toEqual([]);
    expect(nothing.properties).toEqual({ 'sonar.cs.vstest.reportsPaths': '/c/*.trx', 'sonar.cs.opencover.reportsPaths': '/c/a.xml' });
  });

  it('builds one test command from the engine\'s base arguments', () => {
    const command = testInvocation({
      dotnetPath: 'dotnet',
      tool: 'coverlet',
      baseArgs: ['test', '/s/T.csproj', '--no-build', '--results-directory', '/c/runs/1/T', '--filter', 'FullyQualifiedName~A.B.'],
      buildArguments: ['-c', 'Release'],
      testArguments: ['--blame'],
    });
    expect(command.args).toEqual(['test', '/s/T.csproj', '--no-build', '--results-directory', '/c/runs/1/T', '--filter', 'FullyQualifiedName~A.B.', '--nologo', '--logger', 'trx', '--configuration', 'Release', '--collect', 'XPlat Code Coverage;Format=opencover', '--blame']);
  });
});

describe('finding the scanner', () => {
  it('parses dotnet tool list', () => {
    expect([...parseToolList(TOOL_LIST)]).toEqual([
      ['dotnet-sonarscanner', '12.1.0'],
      ['dotnet-coverage', '18.12.0'],
    ]);
  });

  it('prefers the setting, then a local tool, then the global tool', async () => {
    const processes = new FakeProcesses().on(has('--global'), { output: TOOL_LIST }).on(has('list'), { output: 'Package Id  Version  Commands  Manifest\n' });
    const found = await lookupTools({ dotnetPath: 'dotnet', scannerPath: '', cwd: '/r', run: processes.run });
    expect(found.scanner).toMatchObject({ command: 'dotnet', prefix: ['sonarscanner'], source: 'global-tool', version: { major: 12, minor: 1 } });
    expect(found.dotnetCoverage).toBe(true);

    const local = new FakeProcesses().on(has('--global'), { output: '' }).on(has('list'), { output: 'dotnet-sonarscanner      6.2.0        dotnet-sonarscanner      /r/.config/dotnet-tools.json\n' });
    expect((await lookupTools({ dotnetPath: 'dotnet', scannerPath: '', cwd: '/r', run: local.run })).scanner).toMatchObject({ source: 'local-tool', version: { major: 6 } });

    const none = new FakeProcesses().on(has('list'), { output: '' });
    const missing = await lookupTools({ dotnetPath: 'dotnet', scannerPath: '', cwd: '/r', run: none.run });
    expect(missing.scanner).toBeUndefined();
    expect(missing.tried).toEqual(['dotnet tool list', 'dotnet tool list --global']);
  });

  it('accepts a dll, an exe or the unzipped folder as scannerPath', () => {
    const { dir, cleanup } = tempDir();
    try {
      writeFile(path.join(dir, 'net', 'SonarScanner.MSBuild.dll'), '');
      writeFile(path.join(dir, 'fx', 'SonarScanner.MSBuild.exe'), '');
      writeFile(path.join(dir, 'toolpath', process.platform === 'win32' ? 'dotnet-sonarscanner.exe' : 'dotnet-sonarscanner'), '');
      expect(invocationFromPath(path.join(dir, 'toolpath'), 'dotnet')?.command).toBe(path.join(dir, 'toolpath', process.platform === 'win32' ? 'dotnet-sonarscanner.exe' : 'dotnet-sonarscanner'));
      expect(invocationFromPath(path.join(dir, 'net'), 'dotnet')).toEqual({ command: 'dotnet', prefix: [path.join(dir, 'net', 'SonarScanner.MSBuild.dll')], source: 'setting' });
      expect(invocationFromPath(path.join(dir, 'fx'), 'dotnet', 'win32')).toEqual({ command: path.join(dir, 'fx', 'SonarScanner.MSBuild.exe'), prefix: [], source: 'setting' });
      expect(invocationFromPath(path.join(dir, 'fx'), 'dotnet', 'linux')).toBeUndefined();
      expect(invocationFromPath(path.join(dir, 'missing'), 'dotnet')).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('finds Java in JAVA_HOME or PATH', () => {
    const { dir, cleanup } = tempDir();
    try {
      const exe = process.platform === 'win32' ? 'java.exe' : 'java';
      writeFile(path.join(dir, 'jdk', 'bin', exe), '');
      expect(javaAvailable({ JAVA_HOME: path.join(dir, 'jdk') })).toBe(path.join(dir, 'jdk', 'bin', exe));
      expect(javaAvailable({ PATH: path.join(dir, 'jdk', 'bin') })).toBe(path.join(dir, 'jdk', 'bin', exe));
      expect(javaAvailable({ PATH: dir })).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
