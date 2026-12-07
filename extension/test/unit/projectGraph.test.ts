import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandProperties, foreignProject, globToRegExp, isGlobalInput, loadProjectGraph, owns, readProject } from '../../src/core/projectGraph';
import { pathKey } from '../../src/core/paths';
import { tempDir, writeFile } from './helpers';

const SDK = (body: string): string => `<Project Sdk="Microsoft.NET.Sdk">\n${body}\n</Project>\n`;

describe('MSBuild helpers', () => {
  it('expands known properties case-insensitively and refuses unknown ones, items and property functions', () => {
    const props = new Map<string, string | null>([['msbuildprojectdirectory', '/p'], ['unknowable', null]]);
    expect(expandProperties('$(MSBuildProjectDirectory)/x', props)).toBe('/p/x');
    expect(expandProperties('$(msbuildprojectdirectory)/x', props)).toBe('/p/x');
    expect(expandProperties('$(Other)/x', props)).toBeUndefined();
    expect(expandProperties('$(Unknowable)/x', props)).toBeUndefined();
    expect(expandProperties('@(Items)', props)).toBeUndefined();
    expect(expandProperties("$([MSBuild]::NormalizeDirectory('a'))", props)).toBeUndefined();
  });

  it('converts MSBuild globs (Windows paths too, case per platform)', () => {
    const re = globToRegExp('/w/a/**/*.cs', 'linux');
    expect(re.test('/w/a/x.cs')).toBe(true);
    expect(re.test('/w/a/b/c/x.cs')).toBe(true);
    expect(re.test('/w/a/x.csx')).toBe(false);
    expect(re.test('/w/A/x.cs')).toBe(false);
    const win = globToRegExp('C:\\w\\a\\**\\*.cs', 'win32');
    expect(win.test('c:/W/a/sub/X.CS')).toBe(true);
    expect(globToRegExp('/w/?.cs', 'linux').test('/w/a.cs')).toBe(true);
  });

  it('knows the global inputs', () => {
    for (const file of ['Directory.Build.props', 'src/Directory.Build.targets', 'Directory.Packages.props', 'global.json', 'NuGet.Config', '.editorconfig', 'src/.editorconfig', 'App.sln', 'App.slnx', 'x.globalconfig', 'Directory.Build.rsp']) {
      expect(isGlobalInput(file), file).toBe(true);
    }
    for (const file of ['src/A/A.csproj', 'src/A/Program.cs', 'README.md', 'build.props']) {
      expect(isGlobalInput(file), file).toBe(false);
    }
  });
});

describe('project graph and ownership', () => {
  let dir: string;
  let cleanup: () => void;
  const p = (...parts: string[]) => path.join(dir, ...parts);

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    writeFile(p('App.sln'), `Project("{X}") = "Lib", "src\\Lib\\Lib.csproj", "{A}"\nEndProject\nProject("{X}") = "Core", "src/Core/Core.csproj", "{B}"\nEndProject\nProject("{X}") = "T1", "tests\\T1\\T1.csproj", "{C}"\nEndProject\n`);
    writeFile(p('Directory.Build.props'), '<Project><PropertyGroup><RepoRoot Condition="\'$(RepoRoot)\' == \'\'">$(MSBuildThisFileDirectory)</RepoRoot><Odd Condition="\'$(Configuration)\' == \'Release\'">x</Odd></PropertyGroup></Project>');
    writeFile(p('src/Lib/Lib.csproj'), SDK('<ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /><Compile Remove="Legacy/**" /><Compile Include="$(RepoRoot)shared/Linked.cs" Link="Linked.cs" /><None Include="$(RepoRoot)config/lib.json" /></ItemGroup>'));
    writeFile(p('src/Lib/Calc.cs'), 'class Calc {}');
    writeFile(p('src/Lib/Legacy/Old.cs'), 'class Old {}');
    writeFile(p('src/Core/Core.csproj'), SDK('<ItemGroup><ProjectReference Include="../Outside/Outside.csproj" /></ItemGroup>'));
    writeFile(p('src/Core/Core.cs'), 'class Core {}');
    writeFile(p('src/Outside/Outside.csproj'), SDK(''));
    writeFile(p('tests/T1/T1.csproj'), SDK('<ItemGroup><PackageReference Include="xunit" Version="2" /><ProjectReference Include="$(SolutionDir)src/Lib/Lib.csproj" /></ItemGroup>'));
    writeFile(p('tests/T1/Tests.cs'), 'class Tests {}');
    writeFile(p('shared/Linked.cs'), 'class Linked {}');
    writeFile(p('tools/Tool/Tool.csproj'), SDK(''));
  });

  afterEach(() => cleanup());

  it('loads the solution and what it references, with properties from Directory.Build.props', () => {
    const graph = loadProjectGraph(p('App.sln'));
    const names = [...graph.nodes.values()].map((n) => `${n.name}${n.inSolution ? '' : ' (referenced)'}${n.isTest ? ' (test)' : ''}`);
    expect(names.sort()).toEqual(['Core', 'Lib', 'Outside (referenced)', 'T1 (test)']);
    const lib = graph.nodes.get(pathKey(p('src/Lib/Lib.csproj')))!;
    expect(lib.references).toEqual([p('src/Core/Core.csproj')]);
    expect(lib.unresolved).toEqual([]);
    const t1 = graph.nodes.get(pathKey(p('tests/T1/T1.csproj')))!;
    expect(t1.references).toEqual([p('src/Lib/Lib.csproj')]);
  });

  it('maps files to projects: default globs, Compile Remove, linked files, other items, the project file, bin/obj', () => {
    const graph = loadProjectGraph(p('App.sln'));
    const owners = (file: string) => [...graph.nodes.values()].filter((n) => owns(n, p(file))).map((n) => n.name);
    expect(owners('src/Lib/Calc.cs')).toEqual(['Lib']);
    expect(owners('src/Lib/Deleted.cs')).toEqual(['Lib']); // a deleted file: by path only
    expect(owners('src/Lib/Legacy/Old.cs')).toEqual([]);
    expect(owners('shared/Linked.cs')).toEqual(['Lib']);
    expect(owners('config/lib.json')).toEqual(['Lib']);
    expect(owners('src/Lib/Lib.csproj')).toEqual(['Lib']);
    expect(owners('src/Lib/appsettings.json')).toEqual(['Lib']);
    expect(owners('src/Lib/obj/Debug/x.cs')).toEqual([]);
    expect(owners('tests/T1/Tests.cs')).toEqual(['T1']);
    expect(owners('README.md')).toEqual([]);
    expect(foreignProject(graph, p('tools/Tool/Program.cs'), dir)).toBe(p('tools/Tool/Tool.csproj'));
    expect(foreignProject(graph, p('src/Lib/Calc.cs'), dir)).toBeUndefined();
  });

  it('reports what it cannot resolve; follows the Directory.Build chain and explicit imports', () => {
    writeFile(p('eng/common.props'), '<Project><PropertyGroup><SharedDir>$(MSBuildThisFileDirectory)../shared/</SharedDir></PropertyGroup></Project>');
    writeFile(
      p('src/Core/Core.csproj'),
      SDK(`<Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" />
  <Import Project="$(RepoRoot)eng/common.props" />
  <Import Project="$(MSBuildToolsPath)/Microsoft.CSharp.targets" />
  <Import Project="$(NotDefined)x.props" />
  <ItemGroup><Compile Include="$(SharedDir)*.cs" /><ProjectReference Include="$(Odd)/y.csproj" /></ItemGroup>`),
    );
    const core = readProject(p('src/Core/Core.csproj'), p('App.sln'), true)!;
    expect(core.imports).toEqual([p('eng/common.props')]);
    expect(core.unresolved.map((u) => `${u.kind} ${u.value}`)).toEqual(['import $(NotDefined)x.props', 'reference $(Odd)/y.csproj']);
    expect(owns(core, p('shared/Linked.cs'))).toBe(true);
    expect(owns(core, p('eng/common.props'))).toBe(true);
  });

  it('treats test framework packages from a Directory.Build.props without condition as test projects', () => {
    writeFile(p('tests/Directory.Build.props'), '<Project><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17" /></ItemGroup></Project>');
    writeFile(p('tests/T2/T2.csproj'), SDK(''));
    writeFile(p('src/Directory.Build.props'), '<Project><ItemGroup Condition="$(MSBuildProjectName.EndsWith(\'Tests\'))"><PackageReference Include="xunit" Version="2" /></ItemGroup></Project>');
    expect(readProject(p('tests/T2/T2.csproj'), p('App.sln'), true)?.isTest).toBe(true);
    expect(readProject(p('src/Lib/Lib.csproj'), p('App.sln'), true)?.isTest).toBe(false);
  });

  it('legacy (non-SDK) projects own only their explicit compile items among C# files', () => {
    writeFile(p('legacy/Old.csproj'), '<Project ToolsVersion="15.0"><ItemGroup><Compile Include="A.cs" /></ItemGroup></Project>');
    const legacy = readProject(p('legacy/Old.csproj'), p('App.sln'), false)!;
    expect(owns(legacy, p('legacy/A.cs'))).toBe(true);
    expect(owns(legacy, p('legacy/B.cs'))).toBe(false);
    expect(owns(legacy, p('legacy/Settings.settings'))).toBe(true);
  });
});
