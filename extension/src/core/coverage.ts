import * as fs from 'fs';
import * as path from 'path';
import { solutionProjects, xmlAttribute } from './solution';

export type CoverageSetting = 'auto' | 'coverlet' | 'dotnet-coverage' | 'none';
export type CoverageTool = 'coverlet' | 'dotnet-coverage' | 'none';

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

const TEST_PACKAGES = /^(Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|xunit\.core|xunit\.v3\.core|NUnit|MSTest|MSTest\.TestFramework|TUnit|TUnit\.Core)$/i;

/**
 * A test project: references the test SDK or a test framework, uses MSTest.Sdk, or sets
 * IsTestProject (commented-out XML does not count).
 */
export function isTestProject(projectFile: string, text = read(projectFile)): boolean {
  const clean = text.replace(/<!--[\s\S]*?-->/g, '');
  if (/<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(clean) || /Sdk\s*=\s*"MSTest\.Sdk/i.test(clean)) {
    return true;
  }
  for (const match of clean.matchAll(/<PackageReference\b([^>]*)>/gi)) {
    const include = xmlAttribute(match[1], 'Include');
    if (include && TEST_PACKAGES.test(include.trim())) {
      return true;
    }
  }
  return false;
}

/** `Directory.Build.props`/`.targets` files that apply to a project (its folder and every folder above). */
function directoryBuildFiles(projectFile: string, stopAt?: string): string[] {
  const files: string[] = [];
  let current = path.dirname(path.resolve(projectFile));
  const stop = stopAt ? path.resolve(stopAt) : undefined;
  for (;;) {
    for (const name of ['Directory.Build.props', 'Directory.Build.targets']) {
      const file = path.join(current, name);
      if (fs.existsSync(file)) {
        files.push(file);
      }
    }
    const parent = path.dirname(current);
    if (parent === current || (stop && current === stop)) {
      return files;
    }
    current = parent;
  }
}

const COVERLET = /<PackageReference\b[^>]*\b(Include|Update)\s*=\s*"coverlet\.collector"/i;

/** Does the project (or a Directory.Build file above it) reference coverlet.collector? */
export function referencesCoverlet(projectFile: string, stopAt?: string): boolean {
  if (COVERLET.test(read(projectFile))) {
    return true;
  }
  return directoryBuildFiles(projectFile, stopAt).some((file) => /<PackageReference\b[^>]*\bInclude\s*=\s*"coverlet\.collector"/i.test(read(file)));
}

export interface CoverageDecision {
  tool: CoverageTool;
  /** Why (for the output channel). */
  reason: string;
  testProjects: string[];
  /** Test projects without coverlet.collector when coverlet was chosen (their code is not measured). */
  withoutCoverlet: string[];
}

/**
 * `auto`: coverlet when a test project references coverlet.collector, else dotnet-coverage when it is
 * installed, else none. A forced tool is used as is.
 */
export async function decideCoverage(setting: CoverageSetting, solutionFile: string, dotnetCoverageAvailable: () => Promise<boolean>, stopAt?: string): Promise<CoverageDecision> {
  const testProjects = solutionProjects(solutionFile).filter((p) => isTestProject(p));
  const withCoverlet = testProjects.filter((p) => referencesCoverlet(p, stopAt));
  const withoutCoverlet = testProjects.filter((p) => !withCoverlet.includes(p));
  const names = (list: string[]) => list.map((p) => path.basename(p)).join(', ');

  if (setting === 'none') {
    return { tool: 'none', reason: 'foreshock.coverageTool is "none".', testProjects, withoutCoverlet: [] };
  }
  if (setting === 'coverlet') {
    return { tool: 'coverlet', reason: 'foreshock.coverageTool is "coverlet".', testProjects, withoutCoverlet };
  }
  if (setting === 'dotnet-coverage') {
    return { tool: 'dotnet-coverage', reason: 'foreshock.coverageTool is "dotnet-coverage".', testProjects, withoutCoverlet: [] };
  }
  if (withCoverlet.length > 0) {
    return { tool: 'coverlet', reason: `coverlet.collector is referenced by ${names(withCoverlet)}.`, testProjects, withoutCoverlet };
  }
  if (await dotnetCoverageAvailable()) {
    return { tool: 'dotnet-coverage', reason: 'No test project references coverlet.collector; dotnet-coverage is installed.', testProjects, withoutCoverlet: [] };
  }
  return {
    tool: 'none',
    reason:
      testProjects.length === 0
        ? 'The solution has no test projects.'
        : 'No test project references coverlet.collector and dotnet-coverage is not installed: tests run without coverage.',
    testProjects,
    withoutCoverlet: [],
  };
}

export interface TestSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

/**
 * Sums the per-project summaries `dotnet test` prints:
 * "Passed!  - Failed: 0, Passed: 5, Skipped: 0, Total: 5, Duration: ..." (VSTest) and
 * "Test run summary: ... total: 5, failed: 0, succeeded: 5, skipped: 0" (Microsoft.Testing.Platform).
 */
export function parseTestSummary(output: string): TestSummary | undefined {
  let found = false;
  const sum: TestSummary = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const match of output.matchAll(/(?:Passed|Failed)!\s*-\s*Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/g)) {
    found = true;
    sum.failed += Number(match[1]);
    sum.passed += Number(match[2]);
    sum.skipped += Number(match[3]);
    sum.total += Number(match[4]);
  }
  if (!found) {
    const lines = output.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!/Test run summary:/i.test(lines[i])) {
        continue;
      }
      const block = lines.slice(i, i + 8).join('\n');
      const value = (name: string) => Number(new RegExp(`\\b${name}:\\s*(\\d+)`, 'i').exec(block)?.[1] ?? 0);
      found = true;
      sum.total += value('total');
      sum.failed += value('failed');
      sum.passed += value('succeeded');
      sum.skipped += value('skipped');
    }
  }
  return found ? sum : undefined;
}
