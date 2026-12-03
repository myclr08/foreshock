/**
 * The coverage cache: one `state.json` (replaced atomically), content-addressed test-file
 * snapshots, and per-run results folders.
 *
 * ```
 * <cacheDir>/
 *   state.json                         last committed CacheState
 *   snapshots/<sha256>.cs              test file contents, by hash
 *   runs/<runId>/<projectKey>/         dotnet test --results-directory for one project in one run
 *     coverage.opencover.xml           the report (renamed/merged by finalizeRunReports)
 * ```
 */
import { createHash, randomBytes } from 'crypto';
import { promises as fsp } from 'fs';
import * as path from 'path';
import type { CoverageFormat } from './opencover';

export const CACHE_VERSION = 1;
export const STATE_FILE = 'state.json';
export const SNAPSHOT_FOLDER = 'snapshots';
export const RUNS_FOLDER = 'runs';

export interface CachedReport {
  /** Absolute path of the report file. */
  path: string;
  /** SHA-256 of the report file when it was committed. */
  sha256: string;
  /** Run that produced it. */
  runId: string;
  /** Every source file the report lists (absolute, as written in the report) → SHA-256, or null when it did not exist. */
  sources: Record<string, string | null>;
}

export interface CachedProject {
  key: string;
  /** Absolute project file path. */
  project: string;
  /** Every input of the project's reference closure: path relative to the solution folder (posix) → SHA-256. */
  inputs: Record<string, string>;
  /** The test project's own C# files (subset of `inputs`): relative path → SHA-256; content in `snapshots/<sha256>.cs`. */
  testFiles: Record<string, string>;
  /** Reports that together hold this project's complete coverage. */
  reports: CachedReport[];
}

export interface CacheState {
  version: number;
  /** Absolute path of the cache folder this state lives in. */
  cacheDir: string;
  /** Absolute solution path. */
  solution: string;
  coverageFormat: CoverageFormat;
  /** Stable JSON of the build/test/coverage settings. */
  settingsKey: string;
  /** Implicit global inputs (Directory.Build.props, global.json, ...): relative path → SHA-256. */
  globalInputs: Record<string, string>;
  /** The solution file's text (to detect changes other than added or removed projects). */
  solutionText: string;
  runId: string;
  committedAt: string;
  projects: Record<string, CachedProject>;
  /** Projects dropped at the last commit, with the reason (shown when they run again). */
  dropped: Record<string, string>;
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function hashFile(file: string): Promise<string | undefined> {
  try {
    return sha256(await fsp.readFile(file));
  } catch {
    return undefined;
  }
}

/** Hashes files once per instance (one plan or one commit). */
export class FileHasher {
  private readonly cache = new Map<string, Promise<string | undefined>>();

  hash(file: string): Promise<string | undefined> {
    const key = path.resolve(file);
    let pending = this.cache.get(key);
    if (!pending) {
      pending = hashFile(key);
      this.cache.set(key, pending);
    }
    return pending;
  }
}

/** JSON with sorted object keys, so equal settings always give the same string. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface LoadedState {
  state?: CacheState;
  /** Why there is no usable state (no cache yet, unreadable, other version). */
  problem?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validState(value: unknown): value is CacheState {
  if (!isRecord(value) || value.version !== CACHE_VERSION) return false;
  if (typeof value.solution !== 'string' || typeof value.settingsKey !== 'string' || typeof value.solutionText !== 'string') return false;
  if (value.coverageFormat !== 'opencover' && value.coverageFormat !== 'vscoveragexml') return false;
  if (!isRecord(value.globalInputs) || !isRecord(value.projects) || !isRecord(value.dropped)) return false;
  for (const project of Object.values(value.projects)) {
    if (!isRecord(project) || typeof project.project !== 'string' || !isRecord(project.inputs) || !isRecord(project.testFiles) || !Array.isArray(project.reports)) return false;
    for (const report of project.reports) {
      if (!isRecord(report) || typeof report.path !== 'string' || typeof report.sha256 !== 'string' || !isRecord(report.sources)) return false;
    }
  }
  return true;
}

export async function loadCacheState(cacheDir: string): Promise<LoadedState> {
  let text: string;
  try {
    text = await fsp.readFile(path.join(cacheDir, STATE_FILE), 'utf8');
  } catch {
    return { problem: 'there is no coverage cache yet' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: 'the coverage cache file is unreadable' };
  }
  if (isRecord(parsed) && parsed.version !== CACHE_VERSION) {
    return { problem: `the coverage cache was written by another version (${String(parsed.version)})` };
  }
  if (!validState(parsed)) {
    return { problem: 'the coverage cache file is incomplete or damaged' };
  }
  return { state: parsed };
}

/**
 * Writes the state atomically: a temporary file in the same folder, flushed to disk, then renamed
 * over `state.json`. A crash at any point leaves either the old or the new state, never a mix.
 */
export async function writeCacheState(cacheDir: string, state: CacheState): Promise<void> {
  await fsp.mkdir(cacheDir, { recursive: true });
  const target = path.join(cacheDir, STATE_FILE);
  const temp = path.join(cacheDir, `${STATE_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const handle = await fsp.open(temp, 'w');
  try {
    await handle.writeFile(JSON.stringify(state, null, 1), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(temp, target);
      return;
    } catch (error) {
      // Windows: the target can be briefly locked (indexer, antivirus).
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        await fsp.rm(temp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

export function snapshotPath(cacheDir: string, hash: string): string {
  return path.join(cacheDir, SNAPSHOT_FOLDER, `${hash}.cs`);
}

/** Reads a snapshot and checks it still has the hash it is filed under. */
export async function readSnapshot(cacheDir: string, hash: string): Promise<string | undefined> {
  try {
    const data = await fsp.readFile(snapshotPath(cacheDir, hash));
    return sha256(data) === hash ? data.toString('utf8') : undefined;
  } catch {
    return undefined;
  }
}

export async function writeSnapshot(cacheDir: string, hash: string, data: Buffer): Promise<void> {
  const file = snapshotPath(cacheDir, hash);
  if ((await hashFile(file)) === hash) {
    return;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await fsp.writeFile(temp, data);
  await fsp.rename(temp, file);
}

/** Folder for one project's results in one run. */
export function resultsDirectory(cacheDir: string, runId: string, projectKey: string): string {
  return path.join(cacheDir, RUNS_FOLDER, runId, projectKey);
}

/**
 * Removes what the committed state no longer references: results folders, snapshots and stray
 * temporary files. Runs only after the new state is in place, so a crash here loses nothing.
 */
export async function collectGarbage(state: CacheState, keepRunIds: readonly string[] = []): Promise<void> {
  const cacheDir = state.cacheDir;
  const referencedDirs = new Set<string>();
  const referencedSnapshots = new Set<string>();
  for (const project of Object.values(state.projects)) {
    for (const report of project.reports) {
      // runs/<runId>/<projectKey>/...
      const rel = path.relative(path.join(cacheDir, RUNS_FOLDER), report.path).split(path.sep);
      if (rel.length >= 2 && rel[0] !== '..') referencedDirs.add(`${rel[0]}/${rel[1]}`);
    }
    for (const hash of Object.values(project.testFiles)) referencedSnapshots.add(hash);
  }
  const runsDir = path.join(cacheDir, RUNS_FOLDER);
  for (const runId of await safeReaddir(runsDir)) {
    if (keepRunIds.includes(runId)) continue;
    const runDir = path.join(runsDir, runId);
    let remaining = 0;
    for (const key of await safeReaddir(runDir)) {
      if (referencedDirs.has(`${runId}/${key}`)) {
        remaining++;
      } else {
        await fsp.rm(path.join(runDir, key), { recursive: true, force: true });
      }
    }
    if (remaining === 0) await fsp.rm(runDir, { recursive: true, force: true });
  }
  const snapshotsDir = path.join(cacheDir, SNAPSHOT_FOLDER);
  for (const name of await safeReaddir(snapshotsDir)) {
    const hash = name.replace(/\.cs$/, '');
    if (!referencedSnapshots.has(hash) || name.includes('.tmp-')) {
      await fsp.rm(path.join(snapshotsDir, name), { force: true });
    }
  }
  for (const name of await safeReaddir(cacheDir)) {
    if (name.startsWith(`${STATE_FILE}.tmp-`)) await fsp.rm(path.join(cacheDir, name), { force: true });
  }
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

/** Short, file-system-safe, deterministic key for a project (name + hash of its solution-relative path). */
export function projectKey(solutionDir: string, projectFile: string): string {
  const rel = path.relative(solutionDir, projectFile).split(path.sep).join('/');
  const relKey = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const name = path.basename(projectFile, path.extname(projectFile)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60);
  return `${name}-${sha256(relKey).slice(0, 8)}`;
}

/** A new run id: sortable timestamp plus randomness. */
export function newRunId(now = new Date()): string {
  return `${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
}
