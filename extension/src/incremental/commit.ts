/**
 * Records a finished run in the cache. Only projects whose run produced a report, and whose inputs
 * did not change while the tests ran, are cached; everything else is dropped and runs next time.
 */
import { promises as fsp } from 'fs';
import * as path from 'path';
import {
  CACHE_VERSION,
  collectGarbage,
  FileHasher,
  sha256,
  writeCacheState,
  writeSnapshot,
  type CachedProject,
  type CachedReport,
  type CacheState,
} from './cache';
import { reportSourceFiles } from './opencover';
import type { Plan, ProjectPlan } from './planner';

export interface ProjectRunResult {
  /** Project key from the plan. */
  key: string;
  /**
   * The test run completed and its coverage is complete: the process exited normally (failed
   * tests are fine: coverage is still collected) and the report exists. False for a crash,
   * cancellation, timeout or build error.
   */
  completed: boolean;
}

export interface CommitOutcome {
  state: CacheState;
  /** Projects not cached this time, with the reason (they run again next time). */
  dropped: { key: string; reason: string }[];
}

async function describeReport(file: string, runId: string, format: Plan['coverageFormat'], hasher: FileHasher): Promise<CachedReport | undefined> {
  let data: Buffer;
  try {
    data = await fsp.readFile(file);
  } catch {
    return undefined;
  }
  const sources: Record<string, string | null> = {};
  for (const source of reportSourceFiles(data.toString('utf8'), format)) {
    sources[source] = (await hasher.hash(source)) ?? null;
  }
  return { path: path.resolve(file), sha256: sha256(data), runId, sources };
}

/** Re-hashes the project's inputs; returns the first file that differs from the plan. */
async function changedSincePlan(project: ProjectPlan, solutionDir: string, hasher: FileHasher): Promise<string | undefined> {
  for (const [relative, hash] of Object.entries(project.pending.inputs)) {
    const current = await hasher.hash(path.resolve(solutionDir, relative));
    if (current !== hash) {
      return relative;
    }
  }
  return undefined;
}

/**
 * Commits the run: updates hashes, snapshots and report lists for every project of the plan and
 * replaces `state.json` atomically, then removes unreferenced results folders and snapshots.
 * `results` must hold an entry for every project the plan ran (action other than `reuse`).
 */
export async function commitRun(plan: Plan, results: readonly ProjectRunResult[]): Promise<CommitOutcome> {
  const hasher = new FileHasher();
  const projects: Record<string, CachedProject> = {};
  const dropped: { key: string; reason: string }[] = [];
  const drop = (key: string, reason: string): void => {
    dropped.push({ key, reason });
  };

  let globalChange: string | undefined;
  for (const [relative, hash] of Object.entries(plan.globalInputs)) {
    if ((await hasher.hash(path.resolve(plan.solutionDir, relative))) !== hash) {
      globalChange = relative;
      break;
    }
  }

  for (const project of plan.projects) {
    if (globalChange) {
      drop(project.key, `${globalChange} changed while the tests were running.`);
      continue;
    }
    const result = results.find((r) => r.key === project.key);
    let reports: CachedReport[] = [];
    if (project.action === 'reuse' || project.action === 'runNewTests') {
      reports = [...project.keptReports];
    }
    if (project.action !== 'reuse') {
      if (!result || !result.completed) {
        drop(project.key, result ? 'its last test run did not complete.' : 'its last test run was not recorded.');
        continue;
      }
      const report = project.runReport ? await describeReport(project.runReport, plan.runId, plan.coverageFormat, hasher) : undefined;
      if (!report) {
        drop(project.key, `its last run produced no coverage report at ${project.runReport ?? '(none)'}.`);
        continue;
      }
      reports.push(report);
    }
    const changed = await changedSincePlan(project, plan.solutionDir, hasher);
    if (changed) {
      drop(project.key, `${changed} changed while the tests were running.`);
      continue;
    }
    // Reports this run produced must reflect the sources as planned: re-check the files they list.
    let stale: string | undefined;
    for (const report of reports) {
      for (const [source, expected] of Object.entries(report.sources)) {
        if (((await hasher.hash(source)) ?? null) !== expected) {
          stale = source;
          break;
        }
      }
      if (stale) break;
    }
    if (stale) {
      drop(project.key, `${stale} changed while the tests were running.`);
      continue;
    }
    let snapshotFailed: string | undefined;
    for (const [relative, hash] of Object.entries(project.pending.testFiles)) {
      try {
        const data = await fsp.readFile(path.resolve(plan.solutionDir, relative));
        if (sha256(data) !== hash) {
          snapshotFailed = `${relative} changed while the tests were running.`;
          break;
        }
        await writeSnapshot(plan.cacheDir, hash, data);
      } catch {
        snapshotFailed = `the snapshot of ${relative} could not be saved.`;
        break;
      }
    }
    if (snapshotFailed) {
      drop(project.key, snapshotFailed);
      continue;
    }
    projects[project.key] = {
      key: project.key,
      project: project.project,
      inputs: project.pending.inputs,
      testFiles: project.pending.testFiles,
      reports,
    };
  }

  const state: CacheState = {
    version: CACHE_VERSION,
    cacheDir: plan.cacheDir,
    solution: plan.solution,
    coverageFormat: plan.coverageFormat,
    settingsKey: plan.settingsKey,
    globalInputs: plan.globalInputs,
    solutionText: plan.solutionText,
    runId: plan.runId,
    committedAt: new Date().toISOString(),
    projects,
    dropped: Object.fromEntries(dropped.map((d) => [d.key, d.reason])),
  };
  await writeCacheState(plan.cacheDir, state);
  await collectGarbage(state);
  return { state, dropped };
}
