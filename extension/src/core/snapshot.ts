/**
 * Temporary snapshot commits (DESIGN.md "Staged changes"): for a pull request analysis the scanner
 * takes the changed *files* from the commits between the merge base and HEAD, then the changed
 * *lines* inside them from the working tree (sonar-flow.md 11). A file changed only in the index or
 * the working tree therefore does not count. Right before `end`, Foreshock writes the index (or
 * everything) as a commit object on top of HEAD and points HEAD at it, detached, without touching the
 * index, the working tree or any branch; afterwards it restores HEAD exactly.
 *
 * A marker in the git directory records the original HEAD while the snapshot is checked out, so a
 * crash in between can be repaired on the next start.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gitText, gitVersion, runGit, type GitOptions, type GitRunner } from './git';
import type { Logger } from './logger';

/** `foreshock.includeChanges`: what a scanner run counts as the pull request besides the branch commits. */
export type IncludeChanges = 'staged' | 'committed' | 'all';

export const MARKER_FILE = 'foreshock-snapshot.json';
export const SNAPSHOT_MESSAGE = 'Foreshock temporary snapshot (not a real commit)';
const DETACH_REFLOG = 'foreshock: temporary snapshot for the analysis';
const RESTORE_REFLOG = 'foreshock: restore HEAD after the analysis';
/** `rev-parse --absolute-git-dir` (2.13) and `status --porcelain=v2` (2.11). */
export const MIN_GIT_VERSION: [number, number] = [2, 13];
/** A marker of a live process is in use, unless it is older than this (the pid may have been reused). */
const MARKER_MAX_AGE_MS = 60 * 60 * 1000;

export interface SnapshotMarker {
  version: 1;
  repository: string;
  /** `refs/heads/<branch>` when HEAD was on a branch; absent for a detached HEAD. */
  originalRef?: string;
  originalSha: string;
  snapshotSha: string;
  pid: number;
  host: string;
  createdAt: string;
}

/** Logs every git command (and its result) of the snapshot. */
function logged(run: GitRunner, logger: Logger): GitRunner {
  return async (args, cwd, options) => {
    const env = options?.env ? Object.entries(options.env).map(([k, v]) => `${k}=${v} `).join('') : '';
    const result = await run(args, cwd, options);
    const error = result.code === 0 ? '' : `: ${result.stderr.trim().split(/\r?\n/).slice(-2).join(' ')}`;
    logger.info(`  git> ${env}git ${args.join(' ')} -> ${result.code === null ? 'not started' : `exit ${result.code}`}${error}`);
    return result;
  };
}

/** The (per-worktree) git directory, absolute. */
export async function gitDirectory(repo: string, run: GitRunner = runGit): Promise<string | undefined> {
  const dir = await gitText(run, ['rev-parse', '--absolute-git-dir'], repo);
  return dir ? path.resolve(dir) : undefined;
}

export function markerPath(gitDir: string): string {
  return path.join(gitDir, MARKER_FILE);
}

export function readMarker(file: string): SnapshotMarker | 'unreadable' | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable';
  }
  try {
    const marker = JSON.parse(text) as Partial<SnapshotMarker>;
    const sha = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v);
    if (marker.version === 1 && sha(marker.originalSha) && sha(marker.snapshotSha) && (marker.originalRef === undefined || /^refs\/heads\/./.test(marker.originalRef))) {
      return marker as SnapshotMarker;
    }
  } catch {
    // fall through
  }
  return 'unreadable';
}

/** Removes the marker file (after a restore, or when the user confirms a leftover one). */
export function discardMarker(file: string): void {
  fs.rmSync(file, { force: true });
}

/** Why no snapshot can be taken in this repository right now (undefined: it can). */
export async function snapshotBlocker(repo: string, run: GitRunner = runGit): Promise<string | undefined> {
  const version = await gitVersion(run, repo);
  if (!version) {
    return 'git could not be started';
  }
  if (version[0] < MIN_GIT_VERSION[0] || (version[0] === MIN_GIT_VERSION[0] && version[1] < MIN_GIT_VERSION[1])) {
    return `git ${version.join('.')} is older than ${MIN_GIT_VERSION.join('.')}`;
  }
  const gitDir = await gitDirectory(repo, run);
  if (!gitDir) {
    return 'the git directory could not be found';
  }
  for (const [file, what] of [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase or git am'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
  ]) {
    if (fs.existsSync(path.join(gitDir, file))) {
      return `${what} is in progress`;
    }
  }
  if (fs.existsSync(markerPath(gitDir))) {
    return `a snapshot marker from an earlier run is still there (${markerPath(gitDir)})`;
  }
  if (!(await gitText(run, ['rev-parse', '--verify', '--quiet', 'HEAD'], repo))) {
    return 'the branch has no commit yet';
  }
  return undefined;
}

export interface SnapshotOptions {
  repository: string;
  mode: Exclude<IncludeChanges, 'committed'>;
  /** Repository-relative folders `all` never adds (the scanner's `.sonarqube`). */
  exclude?: string[];
  run?: GitRunner;
  logger: Logger;
  host?: string;
}

export type SnapshotOutcome = { snapshot: ActiveSnapshot; skipped?: undefined } | { snapshot?: undefined; skipped: string };

export interface ActiveSnapshot {
  marker: SnapshotMarker;
  markerFile: string;
  /** Files of the snapshot that differ from HEAD (for the log). */
  files: string[];
}

interface Gitlink {
  mode: string;
  sha: string;
}

async function gitlinks(repo: string, run: GitRunner, options?: GitOptions): Promise<Map<string, Gitlink> | undefined> {
  const result = await run(['ls-files', '--stage', '-z'], repo, options);
  if (result.code !== 0) {
    return undefined;
  }
  const links = new Map<string, Gitlink>();
  for (const record of result.stdout.split('\0')) {
    const match = /^(\d+) ([0-9a-f]+) \d+\t(.*)$/s.exec(record);
    if (match && match[1] === '160000') {
      links.set(match[3], { mode: match[1], sha: match[2] });
    }
  }
  return links;
}

/** Commit identity for `commit-tree`: the user's, else a neutral fallback (no config is written). */
async function identityEnv(repo: string, run: GitRunner): Promise<Record<string, string>> {
  const author = await run(['var', 'GIT_AUTHOR_IDENT'], repo);
  const committer = await run(['var', 'GIT_COMMITTER_IDENT'], repo);
  if (author.code === 0 && committer.code === 0) {
    return {};
  }
  return { GIT_AUTHOR_NAME: 'Foreshock', GIT_AUTHOR_EMAIL: 'foreshock@localhost', GIT_COMMITTER_NAME: 'Foreshock', GIT_COMMITTER_EMAIL: 'foreshock@localhost' };
}

/** Hooks never run for the snapshot's ref updates (a `reference-transaction` hook, for example). */
function noHooks(tempDir: string): string[] {
  return ['-c', `core.hooksPath=${path.join(tempDir, 'no-hooks')}`];
}

/**
 * Writes the index (`staged`) or every change including untracked, not ignored files (`all`) as a
 * commit on top of HEAD and checks it out detached (HEAD only: index, working tree and branches stay
 * as they are). Works on a copy of the index, so the user's index is never rewritten or locked.
 * Returns why it was skipped when there is nothing to include or it cannot be done safely.
 */
export async function createSnapshot(options: SnapshotOptions): Promise<SnapshotOutcome> {
  const repo = options.repository;
  const run = logged(options.run ?? runGit, options.logger);
  const blocker = await snapshotBlocker(repo, run);
  if (blocker) {
    return { skipped: blocker };
  }
  const gitDir = (await gitDirectory(repo, run)) as string;
  const originalRef = await gitText(run, ['symbolic-ref', '--quiet', 'HEAD'], repo);
  const originalSha = await gitText(run, ['rev-parse', '--verify', 'HEAD'], repo);
  if (!originalSha) {
    return { skipped: 'HEAD could not be read' };
  }
  const indexPath = await gitText(run, ['rev-parse', '--git-path', 'index'], repo);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'foreshock-snapshot-'));
  try {
    const tempIndex = path.join(temp, 'index');
    const realIndex = indexPath ? path.resolve(repo, indexPath) : path.join(gitDir, 'index');
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tempIndex);
    }
    const env = { GIT_INDEX_FILE: tempIndex };
    if (options.mode === 'all') {
      const before = await gitlinks(repo, run, { env });
      const pathspec = ['.', ...(options.exclude ?? []).map((p) => `:(exclude,literal)${p.split(path.sep).join('/')}`)];
      const added = await run(['add', '--all', '--', ...pathspec], repo, { env });
      if (added.code !== 0) {
        return { skipped: `git add failed: ${added.stderr.trim()}` };
      }
      // Submodules (and nested repositories) are left as they were in the index.
      const after = await gitlinks(repo, run, { env });
      for (const [file, link] of after ?? []) {
        const original = before?.get(file);
        if (!original) {
          await run(['update-index', '--force-remove', '--', file], repo, { env });
        } else if (original.sha !== link.sha) {
          await run(['update-index', '--cacheinfo', `${original.mode},${original.sha},${file}`], repo, { env });
        }
      }
    }
    const tree = await gitText(run, ['write-tree'], repo, { env });
    if (!tree) {
      return { skipped: 'git write-tree failed (unmerged entries in the index?)' };
    }
    const headTree = await gitText(run, ['rev-parse', '--verify', 'HEAD^{tree}'], repo);
    if (tree === headTree) {
      return { skipped: options.mode === 'staged' ? 'nothing is staged' : 'there are no uncommitted changes' };
    }
    const changed = await gitText(run, ['-c', 'core.quotePath=false', 'diff-tree', '-r', '--name-only', '--no-renames', headTree ?? originalSha, tree], repo);
    const commitEnv = await identityEnv(repo, run);
    const snapshotSha = await gitText(run, ['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', originalSha, '-m', SNAPSHOT_MESSAGE, '--no-gpg-sign'], repo, { env: commitEnv });
    if (!snapshotSha) {
      return { skipped: 'git commit-tree failed' };
    }
    const marker: SnapshotMarker = {
      version: 1,
      repository: repo,
      originalRef: originalRef || undefined,
      originalSha,
      snapshotSha,
      pid: process.pid,
      host: options.host ?? os.hostname(),
      createdAt: new Date().toISOString(),
    };
    const markerFile = markerPath(gitDir);
    try {
      fs.writeFileSync(markerFile, JSON.stringify(marker, null, 2), { flag: 'wx' });
    } catch (error) {
      return { skipped: `the snapshot marker could not be written (${(error as Error).message})` };
    }
    // Compare-and-swap: HEAD must still be the original commit.
    const detached = await run([...noHooks(temp), 'update-ref', '--no-deref', '-m', DETACH_REFLOG, 'HEAD', snapshotSha, originalSha], repo);
    if (detached.code !== 0) {
      discardMarker(markerFile);
      return { skipped: `HEAD could not be moved to the snapshot (${detached.stderr.trim()})` };
    }
    options.logger.info(`Snapshot ${snapshotSha} (${options.mode}) checked out detached; HEAD was ${marker.originalRef ?? 'detached'} at ${originalSha}. Files beyond HEAD: ${changed ? changed.split(/\r?\n/).length : 0}.`);
    return { snapshot: { marker, markerFile, files: changed ? changed.split(/\r?\n/) : [] } };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export type RestoreResult = { restored: true; head: string } | { restored: false; reason: string; head?: string };

/**
 * Points HEAD back where the marker says it was: the branch (symbolic) or the original commit
 * (detached). Touches nothing when HEAD is no longer the detached snapshot (the user or another tool
 * moved it meanwhile). The marker is removed only after a successful restore.
 */
export async function restoreSnapshot(repo: string, marker: SnapshotMarker, markerFile: string, logger: Logger, run: GitRunner = runGit): Promise<RestoreResult> {
  const git = logged(run, logger);
  const symbolic = await gitText(git, ['symbolic-ref', '--quiet', 'HEAD'], repo);
  const head = await gitText(git, ['rev-parse', '--verify', 'HEAD'], repo);
  if (symbolic || head !== marker.snapshotSha) {
    const where = symbolic ? `${symbolic} at ${head ?? '?'}` : (head ?? 'unknown');
    logger.warn(`HEAD is no longer the snapshot ${marker.snapshotSha} (it is ${where}); nothing was changed.`);
    return { restored: false, reason: `HEAD moved to ${where}`, head };
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'foreshock-restore-'));
  try {
    let result;
    if (marker.originalRef && (await gitText(git, ['rev-parse', '--verify', '--quiet', marker.originalRef], repo))) {
      result = await git([...noHooks(temp), 'symbolic-ref', '-m', RESTORE_REFLOG, 'HEAD', marker.originalRef], repo);
    } else {
      if (marker.originalRef) {
        logger.warn(`${marker.originalRef} no longer exists: HEAD goes back to ${marker.originalSha}, detached.`);
      }
      result = await git([...noHooks(temp), 'update-ref', '--no-deref', '-m', RESTORE_REFLOG, 'HEAD', marker.originalSha, marker.snapshotSha], repo);
    }
    if (result.code !== 0) {
      return { restored: false, reason: result.stderr.trim() || `exit ${result.code}`, head };
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const now = await gitText(git, ['rev-parse', '--verify', 'HEAD'], repo);
  const nowRef = await gitText(git, ['symbolic-ref', '--quiet', 'HEAD'], repo);
  discardMarker(markerFile);
  logger.info(`HEAD restored: ${nowRef ?? 'detached'} at ${now ?? '?'}.`);
  return { restored: true, head: now ?? marker.originalSha };
}

export type LeftoverState =
  | { state: 'none' }
  | { state: 'restored'; marker: SnapshotMarker; markerFile: string }
  | { state: 'headMoved'; marker: SnapshotMarker; markerFile: string; head?: string }
  | { state: 'inUse'; marker: SnapshotMarker; markerFile: string }
  | { state: 'unreadable'; markerFile: string };

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * On activation and before every run: a marker left by a run that did not finish (VS Code closed or
 * crashed during `end`). HEAD still at the snapshot -> restored. HEAD moved -> nothing is touched and
 * the caller asks the user. A marker of another live run (another window) is left alone.
 */
export async function recoverLeftoverSnapshot(
  repo: string,
  logger: Logger,
  options: { run?: GitRunner; isAlive?: (pid: number) => boolean; host?: string; now?: () => number } = {},
): Promise<LeftoverState> {
  const run = options.run ?? runGit;
  const gitDir = await gitDirectory(repo, run);
  if (!gitDir) {
    return { state: 'none' };
  }
  const markerFile = markerPath(gitDir);
  const marker = readMarker(markerFile);
  if (!marker) {
    return { state: 'none' };
  }
  if (marker === 'unreadable') {
    logger.warn(`Unreadable snapshot marker ${markerFile}.`);
    return { state: 'unreadable', markerFile };
  }
  const age = (options.now ?? Date.now)() - Date.parse(marker.createdAt);
  const sameHost = marker.host === (options.host ?? os.hostname());
  if (sameHost && marker.pid !== process.pid && (options.isAlive ?? processAlive)(marker.pid) && age < MARKER_MAX_AGE_MS) {
    logger.info(`Snapshot marker ${markerFile} belongs to the running process ${marker.pid}; left alone.`);
    return { state: 'inUse', marker, markerFile };
  }
  logger.info(`Found a snapshot left by an unfinished run (${markerFile}, created ${marker.createdAt}): restoring HEAD.`);
  const result = await restoreSnapshot(repo, marker, markerFile, logger, run);
  return result.restored ? { state: 'restored', marker, markerFile } : { state: 'headMoved', marker, markerFile, head: result.head };
}
