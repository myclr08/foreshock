import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyzedProjects, ignorableReason, missingAnalyses, msbuildEscape, parsePullRequestCache, planBuild, traversalProject } from '../../src/core/buildScope';
import { changedFiles, type ChangedFile } from '../../src/core/newCode';
import { loadProjectGraph } from '../../src/core/projectGraph';
import { git, gitRepo, tempDir, writeFile } from './helpers';

const SDK = (body = ''): string => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>\n`;

let dir: string;
let cleanup: () => void;
const p = (...parts: string[]) => path.join(dir, ...parts);
const change = (relativePath: string, deleted = false): ChangedFile => ({ path: p(...relativePath.split('/')), relativePath, deleted });

beforeEach(() => {
  ({ dir, cleanup } = tempDir());
  // Abstractions <- Domain <- Api; Domain.Tests -> Domain; Api.Tests -> Api.
  const projects: [string, string][] = [
    ['src/Abstractions/Abstractions.csproj', SDK()],
    ['src/Domain/Domain.csproj', SDK('<ItemGroup><ProjectReference Include="..\\Abstractions\\Abstractions.csproj" /></ItemGroup>')],
    ['src/Api/Api.csproj', SDK('<ItemGroup><ProjectReference Include="../Domain/Domain.csproj" /></ItemGroup>')],
    ['src/Tools/Tools.csproj', SDK()],
    ['tests/Domain.Tests/Domain.Tests.csproj', SDK('<ItemGroup><PackageReference Include="xunit" Version="2" /><ProjectReference Include="../../src/Domain/Domain.csproj" /></ItemGroup>')],
    ['tests/Api.Tests/Api.Tests.csproj', SDK('<ItemGroup><PackageReference Include="NUnit" Version="4" /><ProjectReference Include="../../src/Api/Api.csproj" /></ItemGroup>')],
  ];
  writeFile(p('App.sln'), projects.map(([file]) => `Project("{X}") = "${path.basename(file, '.csproj')}", "${file.replace(/\//g, '\\')}", "{${file}}"\nEndProject`).join('\n'));
  for (const [file, text] of projects) {
    writeFile(p(file), text);
  }
});

afterEach(() => cleanup());

const plan = (files: ChangedFile[], testProjects: 'changed' | 'never' = 'changed') => planBuild({ graph: loadProjectGraph(p('App.sln')), files, repository: dir, testProjects });

describe('planBuild', () => {
  it('analyzes only the projects owning changed files, dependencies in earlier layers (also through unchanged projects)', () => {
    const result = plan([change('src/Api/Controllers/Orders.cs'), change('src/Abstractions/IClock.cs'), change('README.md'), change('.github/workflows/ci.yml')]);
    expect(result.scope).toBe('changed');
    expect(result.totalProjects).toBe(6);
    expect(result.projects.map((x) => [x.name, x.layer, x.changedFiles])).toEqual([
      ['Abstractions', 0, ['src/Abstractions/IClock.cs']],
      ['Api', 1, ['src/Api/Controllers/Orders.cs']],
    ]);
    expect(result.layers).toEqual([[p('src/Abstractions/Abstractions.csproj')], [p('src/Api/Api.csproj')]]);
    expect(result.ignoredFiles.map((f) => f.file)).toEqual(['README.md', '.github/workflows/ci.yml']);
  });

  it('builds independent projects in one layer; deleted files and project files count', () => {
    const result = plan([change('src/Tools/Gone.cs', true), change('src/Domain/Domain.csproj')]);
    expect(result.layers).toEqual([[p('src/Domain/Domain.csproj'), p('src/Tools/Tools.csproj')]]);
  });

  it('includes test projects only for their own files, or never', () => {
    const result = plan([change('src/Domain/Order.cs'), change('tests/Api.Tests/OrderTests.cs')]);
    expect(result.projects.map((x) => `${x.name}${x.test ? ' (test)' : ''}`)).toEqual(['Domain', 'Api.Tests (test)']);
    const never = plan([change('src/Domain/Order.cs'), change('tests/Api.Tests/OrderTests.cs')], 'never');
    expect(never.projects.map((x) => x.name)).toEqual(['Domain']);
    expect(never.skippedTests.map((x) => x.name)).toEqual(['Api.Tests']);
    expect(plan([change('tests/Api.Tests/OrderTests.cs')], 'never')).toMatchObject({ scope: 'full', reason: { code: 'noProjects' } });
  });

  it('falls back to the full build for global inputs, unmapped files, unresolvable paths and no projects', () => {
    expect(plan([change('src/Domain/Order.cs'), change('Directory.Build.props')])).toMatchObject({ scope: 'full', reason: { code: 'globalInput', file: 'Directory.Build.props' } });
    expect(plan([change('App.sln')])).toMatchObject({ scope: 'full', reason: { code: 'globalInput' } });
    expect(plan([change('src/.editorconfig')])).toMatchObject({ scope: 'full', reason: { code: 'globalInput' } });
    expect(plan([change('shared/Orphan.cs')])).toMatchObject({ scope: 'full', reason: { code: 'unmappedFile', file: 'shared/Orphan.cs' } });
    expect(plan([change('build/common.props')])).toMatchObject({ scope: 'full', reason: { code: 'unmappedFile' } });
    expect(plan([change('README.md')])).toMatchObject({ scope: 'full', reason: { code: 'noProjects' } });
    expect(plan([])).toMatchObject({ scope: 'full', reason: { code: 'noProjects' } });
    writeFile(p('src/Tools/Tools.csproj'), SDK('<ItemGroup><Compile Include="$(Generated)/*.cs" /></ItemGroup>'));
    expect(plan([change('src/Domain/Order.cs')])).toMatchObject({ scope: 'full', reason: { code: 'unresolved', value: '$(Generated)/*.cs' } });
  });

  it('ignores an unresolved reference outside the changed projects and their dependencies, not inside', () => {
    writeFile(p('src/Tools/Tools.csproj'), SDK('<ItemGroup><ProjectReference Include="$(Elsewhere)/X.csproj" /></ItemGroup>'));
    expect(plan([change('src/Domain/Order.cs')]).scope).toBe('changed');
    expect(plan([change('src/Tools/Tool.cs')])).toMatchObject({ scope: 'full', reason: { code: 'unresolved' } });
  });

  it('leaves out files of projects that are not in the solution', () => {
    writeFile(p('samples/Demo/Demo.csproj'), SDK());
    const result = plan([change('samples/Demo/Program.cs'), change('src/Domain/Order.cs')]);
    expect(result.scope).toBe('changed');
    expect(result.ignoredFiles).toEqual([{ file: 'samples/Demo/Program.cs', reason: 'belongs to Demo.csproj, which is not part of the solution' }]);
  });
});

describe('ignorableReason', () => {
  it('knows documentation, CI and editor files; not source or build files', () => {
    expect(ignorableReason('docs/guide.md')).toBe('not a build input');
    expect(ignorableReason('LICENSE')).toBe('not a build input');
    expect(ignorableReason('.gitignore')).toBe('not a build input');
    expect(ignorableReason('.github/dependabot.json')).toBe('in .github/');
    expect(ignorableReason('src/A/bin/Debug/x.dll')).toBe('in bin/');
    expect(ignorableReason('stylecop.json')).toBeUndefined();
    expect(ignorableReason('rules.ruleset')).toBeUndefined();
    expect(ignorableReason('Shared.cs')).toBeUndefined();
  });
});

describe('traversal project and the scanner output', () => {
  it('builds layers in order with BuildProjectReferences=false and the solution properties, escaped', () => {
    const text = traversalProject([[p('src/A;1/A.csproj'), p('src/B/B.csproj')], [p('src/C/C.csproj')]], p('App.sln'));
    expect(text).toContain(`<ForeshockLayer0 Include="${p('src/A%3B1/A.csproj')}" />`);
    expect(text).toContain(`<ForeshockLayer1 Include="${p('src/C/C.csproj')}" />`);
    expect(text.indexOf('@(ForeshockLayer0)')).toBeLessThan(text.indexOf('@(ForeshockLayer1)'));
    expect(text).toContain(`BuildInParallel="true" Properties="BuildProjectReferences=false;SolutionDir=${msbuildEscape(dir + path.sep)};`);
    expect(text).toContain('SolutionName=App;SolutionFileName=App.sln;SolutionExt=.sln');
    expect(msbuildEscape("a;b%c$d@e'f*g?h")).toBe('a%3Bb%25c%24d%40e%27f%2Ag%3Fh');
  });

  it('reads ProjectInfo.xml and tells which changed projects have no analyzer report', () => {
    const scanner = p('.sonarqube');
    const info = (n: number, project: string, report: string) =>
      writeFile(
        path.join(scanner, 'out', String(n), 'ProjectInfo.xml'),
        `<ProjectInfo><FullPath>${project}</FullPath><AnalysisSettings><Property Name="sonar.cs.roslyn.reportFilePaths">${report}</Property></AnalysisSettings></ProjectInfo>`,
      );
    info(0, p('src/Domain/Domain.csproj'), path.join(scanner, 'out', '0', 'Issues.json'));
    writeFile(path.join(scanner, 'out', '0', 'Issues.json'), '{}');
    info(1, p('src/Api/Api.csproj'), path.join(scanner, 'out', '1', 'Issues.json'));
    expect(analyzedProjects(scanner).map((x) => [path.basename(x.project), x.analyzed])).toEqual([
      ['Domain.csproj', true],
      ['Api.csproj', false],
    ]);
    const result = plan([change('src/Domain/Order.cs'), change('src/Api/Program.cs'), change('src/Tools/T.cs')]);
    expect(missingAnalyses(result, scanner)).toEqual(['Tools', 'Api']);
    expect(analyzedProjects(p('nothing'))).toEqual([]);
  });

  it('parses what the scanner says about the incremental PR analysis cache', () => {
    expect(parsePullRequestCache('12:00:00.123  Using cache base path: /repo\n12:00:00.200  Downloading cache. Project key: k, branch: master.\n12:00:00.300  Incremental PR analysis: 40 files out of 68 are unchanged.\n')).toEqual({
      status: 'used',
      unchanged: 40,
      total: 68,
      basePath: '/repo',
      lines: ['Using cache base path: /repo', 'Downloading cache. Project key: k, branch: master.', 'Incremental PR analysis: 40 files out of 68 are unchanged.'],
    });
    expect(parsePullRequestCache('Cache data is empty. A full analysis will be performed.').status).toBe('empty');
    expect(parsePullRequestCache('Incremental PR analysis: Base branch parameter was not provided.').status).toBe('disabled');
    expect(parsePullRequestCache('Cannot determine project base path. Incremental PR analysis is disabled.').status).toBe('disabled');
    expect(parsePullRequestCache('Incremental PR analysis: an error occurred while retrieving the cache entries! boom').status).toBe('error');
    expect(parsePullRequestCache('Pre-processing succeeded.')).toEqual({ status: 'unknown', lines: [] });
  });
});

describe('changedFiles', () => {
  beforeEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    gitRepo(dir);
    writeFile(p('src/A.cs'), 'a\n');
    writeFile(p('src/Old.cs'), 'old\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'files');
    git(dir, 'branch', '-f', 'master');
  });

  it('lists every type of file per mode; renames as old (deleted) and new path', async () => {
    const base = git(dir, 'rev-parse', 'master');
    git(dir, 'mv', 'src/Old.cs', 'src/New.cs');
    git(dir, 'commit', '-q', '-m', 'rename');
    writeFile(p('docs/notes.md'), 'x\n');
    git(dir, 'add', 'docs/notes.md');
    writeFile(p('src/A.cs'), 'changed\n');
    writeFile(p('src/Untracked.cs'), 'u\n');
    const list = async (mode: 'committed' | 'staged' | 'all') => (await changedFiles(dir, base, mode)).map((f) => `${f.relativePath}${f.deleted ? ' (deleted)' : ''}`);
    expect(await list('committed')).toEqual(['src/New.cs', 'src/Old.cs (deleted)']);
    expect(await list('staged')).toEqual(['docs/notes.md', 'src/New.cs', 'src/Old.cs (deleted)']);
    expect(await list('all')).toEqual(['docs/notes.md', 'src/A.cs', 'src/New.cs', 'src/Old.cs (deleted)', 'src/Untracked.cs']);
    expect((await changedFiles(dir, base, 'committed'))[0].path).toBe(p('src', 'New.cs'));
  });
});
