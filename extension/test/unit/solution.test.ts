import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { chooseSolution, findSolutions, solutionProjects } from '../../src/core/solution';
import { tempDir, writeFile } from './helpers';

describe('solutions', () => {
  it('uses the only solution, asks for several, honours the setting and a remembered choice', () => {
    const { dir, cleanup } = tempDir();
    try {
      expect(chooseSolution(dir, '')).toEqual({ candidates: [] });
      writeFile(path.join(dir, 'src', 'App.sln'), '');
      expect(chooseSolution(dir, '').solution).toBe(path.join(dir, 'src', 'App.sln'));
      writeFile(path.join(dir, 'Big.slnx'), '');
      writeFile(path.join(dir, 'bin', 'Ignored.sln'), '');
      const choice = chooseSolution(dir, '');
      expect(choice.solution).toBeUndefined();
      expect(choice.candidates).toEqual([path.join(dir, 'Big.slnx'), path.join(dir, 'src', 'App.sln')]);
      expect(chooseSolution(dir, '', path.join(dir, 'src', 'App.sln')).solution).toBe(path.join(dir, 'src', 'App.sln'));
      expect(chooseSolution(dir, '', path.join(dir, 'gone.sln')).solution).toBeUndefined();
      expect(chooseSolution(dir, 'Big.slnx').solution).toBe(path.join(dir, 'Big.slnx'));
      expect(chooseSolution(dir, 'missing.sln').missingSetting).toBe(path.join(dir, 'missing.sln'));
      expect(findSolutions(dir, 0)).toEqual([path.join(dir, 'Big.slnx')]);
    } finally {
      cleanup();
    }
  });

  it('lists the projects of .sln and .slnx files', () => {
    const { dir, cleanup } = tempDir();
    try {
      writeFile(
        path.join(dir, 'A.sln'),
        [
          'Microsoft Visual Studio Solution File, Format Version 12.00',
          'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"',
          'EndProject',
          'Project("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "tests", "tests", "{22222222-2222-2222-2222-222222222222}"',
          'EndProject',
          'Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "App.Tests", "tests\\App.Tests\\App.Tests.csproj", "{33333333-3333-3333-3333-333333333333}"',
          'EndProject',
        ].join('\r\n'),
      );
      expect(solutionProjects(path.join(dir, 'A.sln'))).toEqual([path.join(dir, 'src', 'App', 'App.csproj'), path.join(dir, 'tests', 'App.Tests', 'App.Tests.csproj')]);
      writeFile(path.join(dir, 'B.slnx'), '<Solution>\n  <Folder Name="/src/">\n    <Project Path="src/App/App.csproj" />\n  </Folder>\n  <Project Path="tests/App.Tests/App.Tests.csproj" Type="Classic C#" />\n</Solution>\n');
      expect(solutionProjects(path.join(dir, 'B.slnx'))).toEqual([path.join(dir, 'src', 'App', 'App.csproj'), path.join(dir, 'tests', 'App.Tests', 'App.Tests.csproj')]);
      expect(solutionProjects(path.join(dir, 'none.sln'))).toEqual([]);
    } finally {
      cleanup();
    }
  });
});
