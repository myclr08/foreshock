import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  expandGlob,
  expandProperties,
  globToRegExp,
  isTestProjectText,
  loadProjectGraph,
  parseProjectText,
  parseSolutionText,
  pathKey,
  projectFiles,
  referenceClosure,
  testProjects,
  toPosix,
  walkFiles,
} from '../../src/incremental/msbuild';
import { tempDir, writeFile } from './helpers';

const SDK = (body: string): string => `<Project Sdk="Microsoft.NET.Sdk">\n${body}\n</Project>\n`;

describe('solution parsing', () => {
  it('reads .sln project entries and skips solution folders', () => {
    const text = `
Microsoft Visual Studio Solution File, Format Version 12.00
Project("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "tests", "tests", "{11111111-1111-1111-1111-111111111111}"
EndProject
Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Lib", "src\\Lib\\Lib.csproj", "{22222222-2222-2222-2222-222222222222}"
EndProject
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "Lib.Tests", "tests\\Lib.Tests\\Lib.Tests.csproj", "{33333333-3333-3333-3333-333333333333}"
EndProject`;
    expect(parseSolutionText('/w/App.sln', text)).toEqual([path.resolve('/w/src/Lib/Lib.csproj'), path.resolve('/w/tests/Lib.Tests/Lib.Tests.csproj')]);
  });

  it('reads .slnx project elements, including nested in folders and with children', () => {
    const text = `<Solution>
  <!-- <Project Path="old/Old.csproj" /> -->
  <Folder Name="/src/">
    <Project Path="src/Lib/Lib.csproj" />
  </Folder>
  <Project Path="tests\\Lib.Tests\\Lib.Tests.csproj">
    <BuildType Project="Release" />
  </Project>
  <File Path="README.md" />
</Solution>`;
    expect(parseSolutionText('/w/App.slnx', text)).toEqual([path.resolve('/w/src/Lib/Lib.csproj'), path.resolve('/w/tests/Lib.Tests/Lib.Tests.csproj')]);
  });
});

describe('project file parsing', () => {
  it('detects test projects', () => {
    expect(isTestProjectText(SDK('<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0" /></ItemGroup>'))).toBe(true);
    expect(isTestProjectText(SDK('<ItemGroup><PackageReference Include="xunit.v3" Version="1.0" /></ItemGroup>'))).toBe(true);
    expect(isTestProjectText(SDK('<ItemGroup><PackageReference Include="NUnit" Version="4.0" /></ItemGroup>'))).toBe(true);
    expect(isTestProjectText(SDK('<ItemGroup><PackageReference Include="MSTest.TestFramework" Version="3.0" /></ItemGroup>'))).toBe(true);
    expect(isTestProjectText(SDK('<PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup>'))).toBe(true);
    expect(isTestProjectText('<Project Sdk="MSTest.Sdk/3.6.0"></Project>')).toBe(true);
    expect(isTestProjectText(SDK('<ItemGroup><PackageReference Include="xunit.assert" Version="2.0" /></ItemGroup>'))).toBe(false);
    expect(isTestProjectText(SDK('<!-- <PackageReference Include="xunit" /> -->'))).toBe(false);
  });

  it('reads project references, compile items, imports and hint paths', () => {
    const info = parseProjectText(
      '/w/tests/T/T.csproj',
      SDK(`
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj;../../src/Other/Other.csproj" Condition="'$(X)' == ''" />
    <ProjectReference Include="$(MSBuildThisFileDirectory)../../src/Third/Third.csproj" />
    <ProjectReference Include="$(UnknownRoot)/x.csproj" />
    <Compile Include="**/*.cs" />
    <Compile Include="..\\Shared\\Linked.cs" Link="Linked.cs" />
    <Compile Remove="Generated/**" />
    <None Include="data/*.json" CopyToOutputDirectory="Always" />
    <Reference Include="Legacy"><HintPath>..\\libs\\Legacy.dll</HintPath></Reference>
  </ItemGroup>
  <Import Project="..\\common.props" />
  <Import Project="$(MSBuildToolsPath)\\Microsoft.CSharp.targets" />
  <Import Project="$(RepoRoot)build.props" />
  <Import Project="Sdk.targets" Sdk="Microsoft.NET.Sdk" />`),
    );
    expect(info.projectReferences).toEqual([path.resolve('/w/src/Lib/Lib.csproj'), path.resolve('/w/src/Other/Other.csproj'), path.resolve('/w/src/Third/Third.csproj')]);
    expect(info.unresolved).toEqual(['$(UnknownRoot)/x.csproj', '$(RepoRoot)build.props']);
    expect(info.enableDefaultCompileItems).toBe(false);
    expect(info.compileIncludes).toEqual([path.resolve('/w/tests/T/**/*.cs'), path.resolve('/w/tests/Shared/Linked.cs')]);
    expect(info.compileRemoves).toEqual([path.resolve('/w/tests/T/Generated/**')]);
    expect(info.otherInputs).toEqual([path.resolve('/w/tests/T/data/*.json'), path.resolve('/w/tests/libs/Legacy.dll')]);
    expect(info.imports).toEqual([path.resolve('/w/tests/common.props')]);
    expect(info.sdkStyle).toBe(true);
  });

  it('resolves items of an imported props file against the project folder', () => {
    const info = parseProjectText('/w/Directory.Build.props', '<Project><ItemGroup><ProjectReference Include="$(MSBuildThisFileDirectory)src/Common/Common.csproj" /><None Include="local.json" /></ItemGroup></Project>', '/w/tests/T');
    expect(info.projectReferences).toEqual([path.resolve('/w/src/Common/Common.csproj')]);
    expect(info.otherInputs).toEqual([path.resolve('/w/tests/T/local.json')]);
  });

  it('expands known properties and refuses unknown ones', () => {
    expect(expandProperties('$(MSBuildProjectDirectory)/x', { MSBuildProjectDirectory: '/p' })).toBe('/p/x');
    expect(expandProperties('$(msbuildprojectdirectory)/x', { MSBuildProjectDirectory: '/p' })).toBe('/p/x');
    expect(expandProperties('$(Other)/x', {})).toBeUndefined();
    expect(expandProperties('@(Items)', {})).toBeUndefined();
  });

  it('converts MSBuild globs', () => {
    // Patterns and files are absolute paths of this platform (drive letters and `\` on Windows).
    const abs = (p: string): string => toPosix(path.resolve(p));
    const re = globToRegExp(path.resolve('/w/a/**/*.cs'));
    expect(re.test(abs('/w/a/x.cs'))).toBe(true);
    expect(re.test(abs('/w/a/b/c/x.cs'))).toBe(true);
    expect(re.test(abs('/w/a/x.csx'))).toBe(false);
    expect(re.test(abs('/w/b/x.cs'))).toBe(false);
    expect(globToRegExp(path.resolve('/w/?.cs')).test(abs('/w/a.cs'))).toBe(true);
  });
});

describe('project graph and files', () => {
  let dir: string;
  let cleanup: () => void;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    writeFile(path.join(dir, 'App.sln'), `Project("{X}") = "Lib", "src\\Lib\\Lib.csproj", "{A}"\nEndProject\nProject("{X}") = "T1", "tests\\T1\\T1.csproj", "{B}"\nEndProject\nProject("{X}") = "T2", "tests\\T2\\T2.csproj", "{C}"\nEndProject\n`);
    writeFile(path.join(dir, 'Directory.Build.props'), '<Project></Project>');
    writeFile(path.join(dir, 'src/Lib/Lib.csproj'), SDK('<ItemGroup><ProjectReference Include="../Core/Core.csproj" /></ItemGroup>'));
    writeFile(path.join(dir, 'src/Lib/Calc.cs'), 'class Calc {}');
    writeFile(path.join(dir, 'src/Lib/bin/Debug/Lib.dll'), 'binary');
    writeFile(path.join(dir, 'src/Lib/obj/x.cs'), 'generated');
    writeFile(path.join(dir, 'src/Core/Core.csproj'), SDK('<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>'));
    writeFile(path.join(dir, 'src/Core/Core.cs'), 'class Core {}');
    writeFile(path.join(dir, 'tests/T1/T1.csproj'), SDK('<ItemGroup><PackageReference Include="xunit" Version="2" /><ProjectReference Include="../../src/Lib/Lib.csproj" /><Compile Remove="Excluded.cs" /><Compile Include="../Shared/Shared.cs" /></ItemGroup>'));
    writeFile(path.join(dir, 'tests/T1/Tests.cs'), 'class Tests {}');
    writeFile(path.join(dir, 'tests/T1/Excluded.cs'), 'class Excluded {}');
    writeFile(path.join(dir, 'tests/T1/data/case.json'), '{}');
    writeFile(path.join(dir, 'tests/T1/TestResults/old/coverage.opencover.xml'), '<CoverageSession/>');
    writeFile(path.join(dir, 'tests/Shared/Shared.cs'), 'class Shared {}');
    writeFile(path.join(dir, 'tests/T2/T2.csproj'), SDK('<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17" /></ItemGroup>'));
    writeFile(path.join(dir, 'tests/T2/Other.cs'), 'class Other {}');
  });

  afterEach(() => cleanup());

  it('loads the graph, follows references outside the solution and tolerates cycles', async () => {
    const graph = await loadProjectGraph(path.join(dir, 'App.sln'));
    expect(testProjects(graph).map((n) => path.basename(n.info.file))).toEqual(['T1.csproj', 'T2.csproj']);
    const closure = referenceClosure(graph, path.join(dir, 'tests/T1/T1.csproj'));
    expect(closure.projects.map((n) => path.basename(n.info.file)).sort()).toEqual(['Core.csproj', 'Lib.csproj', 'T1.csproj']);
    expect(closure.missing).toEqual([]);
    const lib = graph.nodes.get(pathKey(path.join(dir, 'src/Lib/Lib.csproj')));
    expect(lib?.implicitInputs).toContain(path.join(dir, 'Directory.Build.props'));
  });

  it('lists inputs (minus bin/obj/TestResults) and compiled sources (minus Compile Remove)', async () => {
    const graph = await loadProjectGraph(path.join(dir, 'App.sln'));
    const t1 = graph.nodes.get(pathKey(path.join(dir, 'tests/T1/T1.csproj')));
    const files = await projectFiles(t1!);
    const rel = (f: string): string => path.relative(dir, f).split(path.sep).join('/');
    expect(files.inputs.map(rel)).toEqual(['tests/Shared/Shared.cs', 'tests/T1/Excluded.cs', 'tests/T1/T1.csproj', 'tests/T1/Tests.cs', 'tests/T1/data/case.json']);
    expect(files.compiledSources.map(rel)).toEqual(['tests/T1/Tests.cs']);
    const lib = await projectFiles(graph.nodes.get(pathKey(path.join(dir, 'src/Lib/Lib.csproj')))!);
    expect(lib.inputs.map(rel)).toEqual(['src/Lib/Calc.cs', 'src/Lib/Lib.csproj']);
  });

  it('reports missing referenced projects', async () => {
    writeFile(path.join(dir, 'tests/T2/T2.csproj'), SDK('<ItemGroup><PackageReference Include="xunit" Version="2" /><ProjectReference Include="../../src/Gone/Gone.csproj" /></ItemGroup>'));
    const graph = await loadProjectGraph(path.join(dir, 'App.sln'));
    expect(referenceClosure(graph, path.join(dir, 'tests/T2/T2.csproj')).missing).toEqual([path.join(dir, 'src/Gone/Gone.csproj')]);
  });

  it('picks up ProjectReferences from Directory.Build.props', async () => {
    writeFile(path.join(dir, 'tests/Directory.Build.props'), '<Project><ItemGroup><ProjectReference Include="$(MSBuildThisFileDirectory)../src/Core/Core.csproj" /></ItemGroup></Project>');
    const graph = await loadProjectGraph(path.join(dir, 'App.sln'));
    const closure = referenceClosure(graph, path.join(dir, 'tests/T2/T2.csproj'));
    expect(closure.projects.map((n) => path.basename(n.info.file)).sort()).toEqual(['Core.csproj', 'Lib.csproj', 'T2.csproj']);
  });

  it('walks and globs with exclusions', async () => {
    expect((await walkFiles(dir, { excludedPaths: [path.join(dir, 'tests')] })).map((f) => path.relative(dir, f)).sort()).toEqual(
      ['App.sln', 'Directory.Build.props', 'src/Core/Core.cs', 'src/Core/Core.csproj', 'src/Lib/Calc.cs', 'src/Lib/Lib.csproj'].map((p) => p.split('/').join(path.sep)),
    );
    expect((await expandGlob(path.join(dir, 'src/**/*.cs'))).map((f) => path.basename(f))).toEqual(['Core.cs', 'Calc.cs']);
  });
});
