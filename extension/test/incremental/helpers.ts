import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const fixturesDir = path.join(__dirname, 'fixtures');

export function fixture(...parts: string[]): string {
  return fs.readFileSync(path.join(fixturesDir, ...parts), 'utf8');
}

/** A fresh temporary folder, removed by the returned cleanup function. */
export function tempDir(prefix = 'foreshock-incr-'): { dir: string; cleanup: () => void } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Wraps class members in a file-scoped namespace and a test class. */
export function testClass(members: string, header = 'public class CalcTests', ns = 'Sample.Tests'): string {
  return `using Xunit;\n\nnamespace ${ns};\n\n${header}\n{\n${members}\n}\n`;
}

/** A minimal OpenCover report: one module, one file, sequence points as [line, visits]. */
export function openCoverReport(moduleName: string, file: string, points: [number, number][], branches: [number, number, number, number][] = []): string {
  const sps = points.map(([line, vc], i) => `<SequencePoint vc="${vc}" uspid="${i}" ordinal="${i}" sl="${line}" sc="9" el="${line}" ec="20" bec="0" bev="0" fileid="1" />`).join('');
  const bps = branches.map(([line, offset, p, vc], i) => `<BranchPoint vc="${vc}" uspid="${100 + i}" ordinal="${i}" path="${p}" offset="${offset}" offsetend="${offset + 5}" sl="${line}" fileid="1" />`).join('');
  return `<?xml version="1.0" encoding="utf-8"?>
<CoverageSession>
  <Summary numSequencePoints="0" visitedSequencePoints="0" numBranchPoints="0" visitedBranchPoints="0" sequenceCoverage="0" branchCoverage="0" maxCyclomaticComplexity="1" minCyclomaticComplexity="1" visitedClasses="0" numClasses="1" visitedMethods="0" numMethods="1" />
  <Modules>
    <Module hash="ABC">
      <ModulePath>/out/${moduleName}.dll</ModulePath>
      <ModuleTime>2026-01-01T00:00:00</ModuleTime>
      <ModuleName>${moduleName}</ModuleName>
      <Files><File uid="1" fullPath="${file}" /></Files>
      <Classes>
        <Class>
          <Summary numSequencePoints="0" visitedSequencePoints="0" numBranchPoints="0" visitedBranchPoints="0" sequenceCoverage="0" branchCoverage="0" maxCyclomaticComplexity="1" minCyclomaticComplexity="1" visitedClasses="0" numClasses="1" visitedMethods="0" numMethods="1" />
          <FullName>Lib.Calc</FullName>
          <Methods>
            <Method cyclomaticComplexity="2" nPathComplexity="0" sequenceCoverage="0" branchCoverage="0" isConstructor="false" isGetter="false" isSetter="false" isStatic="false" visited="false">
              <Summary numSequencePoints="0" visitedSequencePoints="0" numBranchPoints="0" visitedBranchPoints="0" sequenceCoverage="0" branchCoverage="0" maxCyclomaticComplexity="2" minCyclomaticComplexity="2" visitedClasses="0" numClasses="0" visitedMethods="0" numMethods="1" />
              <MetadataToken>100663297</MetadataToken>
              <Name>System.Int32 Lib.Calc::Add(System.Int32,System.Int32)</Name>
              <FileRef uid="1" />
              <SequencePoints>${sps}</SequencePoints>
              <BranchPoints>${bps}</BranchPoints>
              <MethodPoint xsi:type="SequencePoint" vc="0" uspid="0" ordinal="0" offset="0" sl="${points[0]?.[0] ?? 1}" sc="9" el="${points[0]?.[0] ?? 1}" ec="20" bec="0" bev="0" fileid="1" />
            </Method>
          </Methods>
        </Class>
      </Classes>
    </Module>
  </Modules>
</CoverageSession>
`;
}
