import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { decideCoverage, isTestProject, parseTestSummary, referencesCoverlet } from '../../src/core/coverage';
import { tempDir, writeFile } from './helpers';

const csproj = (packages: string[], extra = '') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${packages.map((p) => `    <PackageReference Include="${p}" Version="1.0.0" />`).join('\n')}\n  </ItemGroup>${extra}\n</Project>\n`;

function solution(dir: string, projects: Record<string, string>): string {
  const lines = Object.keys(projects).map((p, i) => `Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "P${i}", "${p.replace(/\//g, '\\')}", "{0000000${i}-0000-0000-0000-000000000000}"\nEndProject`);
  for (const [p, content] of Object.entries(projects)) {
    writeFile(path.join(dir, p), content);
  }
  writeFile(path.join(dir, 'S.sln'), lines.join('\n'));
  return path.join(dir, 'S.sln');
}

describe('coverage tool', () => {
  it('recognizes test projects', () => {
    expect(isTestProject('x', csproj(['Microsoft.NET.Test.Sdk', 'xunit']))).toBe(true);
    expect(isTestProject('x', '<Project Sdk="MSTest.Sdk/3.6.0"></Project>')).toBe(true);
    expect(isTestProject('x', csproj([], '<PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup>'))).toBe(true);
    expect(isTestProject('x', csproj(['Newtonsoft.Json']))).toBe(false);
    expect(isTestProject('x', csproj(['xunit.v3']))).toBe(true);
    expect(isTestProject('x', csproj(['TUnit']))).toBe(true);
    expect(isTestProject('x', csproj(['xunit.assert']))).toBe(false);
    expect(isTestProject('x', '<Project Sdk="Microsoft.NET.Sdk"><!-- <PackageReference Include="xunit" /> --></Project>')).toBe(false);
    expect(isTestProject('x', "<Project><ItemGroup><PackageReference Version='3.0' Include='MSTest.TestFramework' /></ItemGroup></Project>")).toBe(true);
  });

  it('auto: coverlet when referenced (also through Directory.Build.props), else dotnet-coverage, else none', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const sln = solution(dir, {
        'src/App/App.csproj': csproj(['Newtonsoft.Json']),
        'tests/A.Tests/A.Tests.csproj': csproj(['Microsoft.NET.Test.Sdk', 'xunit', 'coverlet.collector']),
        'tests/B.Tests/B.Tests.csproj': csproj(['Microsoft.NET.Test.Sdk', 'NUnit']),
      });
      const decision = await decideCoverage('auto', sln, async () => true, dir);
      expect(decision.tool).toBe('coverlet');
      expect(decision.testProjects.map((p) => path.basename(p))).toEqual(['A.Tests.csproj', 'B.Tests.csproj']);
      expect(decision.withoutCoverlet.map((p) => path.basename(p))).toEqual(['B.Tests.csproj']);

      writeFile(path.join(dir, 'tests', 'Directory.Build.props'), '<Project><ItemGroup><PackageReference Include="coverlet.collector" Version="6.0.4" /></ItemGroup></Project>');
      expect(referencesCoverlet(path.join(dir, 'tests', 'B.Tests', 'B.Tests.csproj'), dir)).toBe(true);
      expect((await decideCoverage('auto', sln, async () => false, dir)).withoutCoverlet).toEqual([]);
    } finally {
      cleanup();
    }
    const other = tempDir();
    try {
      const sln = solution(other.dir, { 't/T.csproj': csproj(['Microsoft.NET.Test.Sdk', 'MSTest']) });
      expect((await decideCoverage('auto', sln, async () => true)).tool).toBe('dotnet-coverage');
      const none = await decideCoverage('auto', sln, async () => false);
      expect(none.tool).toBe('none');
      expect(none.reason).toMatch(/without coverage/);
      expect((await decideCoverage('coverlet', sln, async () => true)).tool).toBe('coverlet');
      expect((await decideCoverage('none', sln, async () => true)).tool).toBe('none');
      expect((await decideCoverage('dotnet-coverage', sln, async () => false)).tool).toBe('dotnet-coverage');
    } finally {
      other.cleanup();
    }
  });

  it('sums dotnet test summaries (VSTest and Microsoft.Testing.Platform)', () => {
    const vstest = 'Failed!  - Failed:     1, Passed:     4, Skipped:     0, Total:     5, Duration: 1 s - A.Tests.dll (net8.0)\nPassed!  - Failed:     0, Passed:    10, Skipped:     2, Total:    12, Duration: 2 s - B.Tests.dll (net8.0)';
    expect(parseTestSummary(vstest)).toEqual({ total: 17, passed: 14, failed: 1, skipped: 2 });
    const mtp = 'Test run summary: Failed! - bin/Debug/net9.0/C.Tests.dll (net9.0|x64)\n  total: 3\n  failed: 1\n  succeeded: 2\n  skipped: 0\n  duration: 1s';
    expect(parseTestSummary(mtp)).toEqual({ total: 3, passed: 2, failed: 1, skipped: 0 });
    expect(parseTestSummary('Build succeeded.')).toBeUndefined();
  });
});
