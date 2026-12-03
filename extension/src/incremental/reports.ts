/**
 * Report files: finding what `dotnet test` wrote, giving each run a deterministic report path, and
 * the list of paths to hand to the scanner.
 */
import { promises as fsp } from 'fs';
import * as path from 'path';
import type { CacheState } from './cache';
import { looksLikeOpenCover, looksLikeVsCoverageXml, mergeOpenCover, type CoverageFormat } from './opencover';
import type { Plan, ProjectPlan } from './planner';

/** File name of the single report each run of a project ends up with. */
export function finalReportName(format: CoverageFormat): string {
  return format === 'opencover' ? 'coverage.opencover.xml' : 'coverage.xml';
}

async function readHead(file: string, bytes = 4096): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Coverage reports under a results folder, in any depth (coverlet writes `<guid>/coverage.opencover.xml`;
 * a multi-targeted test project writes one per target framework). Files are recognized by content.
 */
export async function locateReports(resultsDirectory: string, format: CoverageFormat): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
        let head = '';
        try {
          head = await readHead(full);
        } catch {
          continue;
        }
        if (format === 'opencover' ? looksLikeOpenCover(head) : looksLikeVsCoverageXml(head)) {
          found.push(full);
        }
      }
    }
  };
  await visit(resultsDirectory);
  return found.sort();
}

export interface FinalizeOutcome {
  key: string;
  /** The deterministic report path, when it now exists. */
  report?: string;
  problem?: string;
}

/**
 * Gives one run of one project exactly one report at its expected path: a single report found
 * under the results folder is moved there; several OpenCover reports (multi-targeting) are merged.
 */
export async function finalizeProjectReport(projectPlan: ProjectPlan, format: CoverageFormat): Promise<FinalizeOutcome> {
  const key = projectPlan.key;
  const dir = projectPlan.resultsDirectory;
  const target = projectPlan.runReport;
  if (!dir || !target) {
    return { key };
  }
  const found = (await locateReports(dir, format)).filter((f) => path.resolve(f) !== path.resolve(target));
  let targetExists = false;
  try {
    await fsp.access(target);
    targetExists = true;
  } catch {
    targetExists = false;
  }
  if (found.length === 0) {
    return targetExists ? { key, report: target } : { key, problem: `no ${format === 'opencover' ? 'OpenCover' : 'coverage XML'} report was written to ${dir}` };
  }
  if (targetExists) {
    return { key, problem: `more than one coverage report is in ${dir}; cannot tell which belongs to this run` };
  }
  if (found.length === 1) {
    await fsp.rename(found[0], target);
    return { key, report: target };
  }
  if (format !== 'opencover') {
    return { key, problem: `${found.length} coverage XML reports were written to ${dir}; merge them with "dotnet-coverage merge" into ${target}` };
  }
  const texts = await Promise.all(found.map((f) => fsp.readFile(f, 'utf8')));
  const temp = `${target}.tmp`;
  await fsp.writeFile(temp, mergeOpenCover(texts), 'utf8');
  await fsp.rename(temp, target);
  await Promise.all(found.map((f) => fsp.rm(f, { force: true })));
  return { key, report: target };
}

/** {@link finalizeProjectReport} for every project the plan runs. */
export async function finalizeRunReports(plan: Plan): Promise<FinalizeOutcome[]> {
  const outcomes: FinalizeOutcome[] = [];
  for (const project of plan.projects) {
    if (project.action !== 'reuse') {
      outcomes.push(await finalizeProjectReport(project, plan.coverageFormat));
    }
  }
  return outcomes;
}

/**
 * Every report path the analysis needs once the plan has run: cached reports that stay valid plus
 * each run's deterministic report path. Known before the tests run, so it can go into the
 * scanner's `begin` step (`sonar.cs.opencover.reportsPaths` / `sonar.cs.vscoveragexml.reportsPaths`).
 */
export function plannedReportPaths(plan: Plan): string[] {
  const paths: string[] = [];
  for (const project of plan.projects) {
    paths.push(...project.keptReports.map((r) => r.path));
    if (project.runReport) {
      paths.push(project.runReport);
    }
  }
  return paths;
}

/** Every report of a committed cache state (the complete coverage of the solution's test projects). */
export function coverageReportPaths(state: CacheState): string[] {
  return Object.values(state.projects)
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .flatMap((p) => p.reports.map((r) => r.path));
}

/** Scanner property name for a format. */
export function reportsPathsProperty(format: CoverageFormat): string {
  return format === 'opencover' ? 'sonar.cs.opencover.reportsPaths' : 'sonar.cs.vscoveragexml.reportsPaths';
}
