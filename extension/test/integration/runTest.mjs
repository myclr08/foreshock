// Integration test: starts a real VS Code (the oldest supported version, engines.vscode) with the
// extension on a temporary git repository with a small solution, and runs test/integration/suite.ts
// in it. The suite serves recorded SonarQube responses from a local HTTP server and replaces the
// dotnet processes with fakes, so it needs neither a SonarQube server nor the scanner.
//
//   npm run test:integration                 (Windows, macOS)
//   xvfb-run -a npm run test:integration     (Linux, no visible window)
//
// VS Code is downloaded into .vscode-test/ on the first run.
import { runTests } from '@vscode/test-electron';
import { spawnSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..', '..');
const version = process.env.FORESHOCK_VSCODE_VERSION || '1.85.2';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'foreshock-it-')));
const workspace = path.join(root, 'repo');

function write(relative, content) {
  const file = path.join(workspace, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function git(...args) {
  const result = spawnSync('git', ['-c', 'user.name=Foreshock IT', '-c', 'user.email=it@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: workspace, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
}

let exitCode = 0;
try {
  write(
    'SmellSample.sln',
    [
      'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "SmellSample", "src\\SmellSample\\SmellSample.csproj", "{11111111-1111-1111-1111-111111111111}"',
      'EndProject',
      'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "SmellSample.Tests", "tests\\SmellSample.Tests\\SmellSample.Tests.csproj", "{22222222-2222-2222-2222-222222222222}"',
      'EndProject',
      '',
    ].join('\n'),
  );
  write('src/SmellSample/SmellSample.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n');
  write('src/SmellSample/PriceCalculator.cs', Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
  write('src/SmellSample/ShippingRules.cs', Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
  write(
    'tests/SmellSample.Tests/SmellSample.Tests.csproj',
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="coverlet.collector" Version="6.0.4" /></ItemGroup></Project>\n',
  );
  write('.gitignore', '.vscode/\n.sonarqube/\n');
  write('.vscode/settings.json', JSON.stringify({ 'foreshock.projectKey': 'foreshock-sample' }, null, 2));
  git('init', '-q', '-b', 'master');
  git('add', '-A');
  git('commit', '-q', '-m', 'baseline');
  git('switch', '-q', '-c', 'feature/smells');

  await esbuild.build({
    entryPoints: [path.join(here, 'suite.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
    outfile: path.join(extensionRoot, 'out', 'integration', 'suite.js'),
    logLevel: 'warning',
  });

  await runTests({
    version,
    extensionDevelopmentPath: extensionRoot,
    extensionTestsPath: path.join(extensionRoot, 'out', 'integration', 'suite.js'),
    extensionTestsEnv: { FORESHOCK_IT_WORKSPACE: workspace, FORESHOCK_IT_FIXTURES: path.join(extensionRoot, 'test', 'fixtures') },
    launchArgs: [
      workspace,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-gpu',
      '--password-store=basic',
      `--user-data-dir=${path.join(root, 'user-data')}`,
      `--extensions-dir=${path.join(root, 'extensions')}`,
    ],
  });
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
process.exit(exitCode);
