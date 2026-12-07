import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit, type GitRunner } from '../../src/core/git';
import { MemoryLogger } from '../../src/core/logger';
import { createSnapshot, MARKER_FILE, readMarker, recoverLeftoverSnapshot, restoreSnapshot, SNAPSHOT_MESSAGE, snapshotBlocker, type ActiveSnapshot } from '../../src/core/snapshot';
import { git, gitRepo, tempDir, writeFile } from './helpers';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const BRANCH = 'feature/staged';

/** Read-only git (no optional locks: `git status` must not refresh the index we compare byte by byte). */
function ro(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** master with A.cs and B.cs; the branch changes A.cs in a commit. */
function repository(): string {
  const { dir, cleanup } = tempDir('foreshock-snapshot-');
  cleanups.push(cleanup);
  gitRepo(dir, 'master', BRANCH);
  writeFile(path.join(dir, 'src', 'A.cs'), 'class A { }\n');
  writeFile(path.join(dir, 'src', 'B.cs'), 'class B { }\n');
  writeFile(path.join(dir, '.gitignore'), 'bin/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'files');
  git(dir, 'branch', '-f', 'master');
  writeFile(path.join(dir, 'src', 'A.cs'), 'class A { int x; }\n');
  git(dir, 'commit', '-q', '-am', 'branch work');
  return dir;
}

/** Everything a snapshot must leave exactly as it was. */
function state(dir: string) {
  const gitDir = path.join(dir, '.git');
  const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : '');
  return {
    index: read(path.join(gitDir, 'index')),
    head: ro(dir, 'rev-parse', 'HEAD'),
    symbolic: spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
    refs: ro(dir, 'for-each-ref', '--format=%(refname) %(objectname)'),
    branchLog: read(path.join(gitDir, 'logs', 'refs', 'heads', ...BRANCH.split('/'))),
    status: ro(dir, 'status', '--porcelain=v2', '--untracked-files=all'),
    cached: ro(dir, 'diff', '--cached'),
    worktree: ro(dir, 'diff'),
    stash: ro(dir, 'stash', 'list'),
  };
}

const logger = () => new MemoryLogger();

async function snapshotOf(dir: string, mode: 'staged' | 'all', run?: GitRunner): Promise<ActiveSnapshot> {
  const outcome = await createSnapshot({ repository: dir, mode, exclude: ['.sonarqube'], logger: logger(), run });
  expect(outcome.skipped).toBeUndefined();
  return outcome.snapshot!;
}

const treeFiles = (dir: string, rev: string) => ro(dir, 'ls-tree', '-r', '--name-only', rev).split('\n').filter(Boolean).sort();

describe('temporary snapshot commits', () => {
  it('staged: the snapshot is exactly the index, on top of HEAD; HEAD detaches without touching anything else; restore puts everything back', async () => {
    const dir = repository();
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    writeFile(path.join(dir, 'src', 'New.cs'), 'class New { }\n'); // untracked before, now staged
    git(dir, 'add', 'src/B.cs', 'src/New.cs');
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; int unstaged; }\n');
    writeFile(path.join(dir, 'Untracked.cs'), 'class U { }\n');
    git(dir, 'stash', 'list');
    const before = state(dir);
    const original = ro(dir, 'rev-parse', 'HEAD');
    const mergeBase = ro(dir, 'merge-base', 'HEAD', 'master');

    const snapshot = await snapshotOf(dir, 'staged');
    // HEAD: the snapshot, detached, parent = the branch HEAD, with a recognizable message.
    expect(ro(dir, 'rev-parse', 'HEAD')).toBe(snapshot.marker.snapshotSha);
    expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: dir }).status).not.toBe(0);
    expect(ro(dir, 'rev-parse', 'HEAD^')).toBe(original);
    expect(ro(dir, 'log', '-1', '--format=%s')).toBe(SNAPSHOT_MESSAGE);
    expect(snapshot.marker).toMatchObject({ originalRef: `refs/heads/${BRANCH}`, originalSha: original, pid: process.pid });
    expect(readMarker(path.join(dir, '.git', MARKER_FILE))).toEqual(snapshot.marker);
    // The snapshot tree is the index: the staged version of B.cs and the new file, not the unstaged edit or the untracked file.
    expect(treeFiles(dir, 'HEAD')).toEqual(['.gitignore', 'README.md', 'src/A.cs', 'src/B.cs', 'src/New.cs']);
    expect(ro(dir, 'show', 'HEAD:src/B.cs')).toBe('class B { int staged; }');
    expect(snapshot.files.sort()).toEqual(['src/B.cs', 'src/New.cs']);
    // What the scanner computes from it: the merge base is the same, the changed files now include the staged ones.
    expect(ro(dir, 'merge-base', 'HEAD', 'master')).toBe(mergeBase);
    expect(ro(dir, 'diff', '--name-only', mergeBase, 'HEAD').split('\n').sort()).toEqual(['src/A.cs', 'src/B.cs', 'src/New.cs']);
    // Index, working tree, branches, tags, stash: untouched while the snapshot is checked out
    // (status and the cached diff compare with HEAD, which is the snapshot now).
    const during = state(dir);
    expect({ ...during, head: before.head, symbolic: before.symbolic, status: before.status, cached: before.cached }).toEqual(before);
    expect(during.cached).toBe('');

    const restored = await restoreSnapshot(dir, snapshot.marker, snapshot.markerFile, logger());
    expect(restored).toEqual({ restored: true, head: original });
    expect(state(dir)).toEqual(before);
    expect(fs.existsSync(snapshot.markerFile)).toBe(false);
    // Only HEAD's reflog mentions the snapshot (no branch, tag or branch reflog entry).
    expect(ro(dir, 'reflog', '-2', '--format=%gs').split('\n')).toEqual(['foreshock: restore HEAD after the analysis', 'foreshock: temporary snapshot for the analysis']);
    expect(ro(dir, 'for-each-ref', '--contains', snapshot.marker.snapshotSha)).toBe('');
    // The index tree equals the snapshot tree (checked last: write-tree may refresh the index).
    expect(ro(dir, 'write-tree')).toBe(ro(dir, 'rev-parse', `${snapshot.marker.snapshotSha}^{tree}`));
  });

  it('all: every change and untracked, not ignored file; the real index stays byte-identical; nested repositories and .sonarqube are left out', async () => {
    const dir = repository();
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int unstaged; }\n');
    writeFile(path.join(dir, 'src', 'Untracked.cs'), 'class U { }\n');
    writeFile(path.join(dir, 'bin', 'Ignored.dll'), 'x');
    writeFile(path.join(dir, '.sonarqube', 'out', 'x.txt'), 'scanner files');
    const nested = path.join(dir, 'nested');
    fs.mkdirSync(nested);
    gitRepo(nested, 'main', 'work');
    const before = state(dir);

    const snapshot = await snapshotOf(dir, 'all');
    expect(treeFiles(dir, 'HEAD')).toEqual(['.gitignore', 'README.md', 'src/A.cs', 'src/B.cs', 'src/Untracked.cs']);
    expect(ro(dir, 'show', 'HEAD:src/B.cs')).toBe('class B { int unstaged; }');
    expect(state(dir).index).toBe(before.index);
    await restoreSnapshot(dir, snapshot.marker, snapshot.markerFile, logger());
    expect(state(dir)).toEqual(before);
  });

  it('skips when there is nothing to include, and refuses during a merge or with a leftover marker', async () => {
    const dir = repository();
    expect(await createSnapshot({ repository: dir, mode: 'staged', logger: logger() })).toEqual({ skipped: 'nothing is staged' });
    expect(await createSnapshot({ repository: dir, mode: 'all', logger: logger() })).toEqual({ skipped: 'there are no uncommitted changes' });
    fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), `${ro(dir, 'rev-parse', 'master')}\n`);
    expect(await snapshotBlocker(dir)).toBe('a merge is in progress');
    fs.rmSync(path.join(dir, '.git', 'MERGE_HEAD'));
    fs.writeFileSync(path.join(dir, '.git', MARKER_FILE), '{}');
    expect(await snapshotBlocker(dir)).toMatch(/snapshot marker from an earlier run/);
    expect(ro(dir, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`);
  });

  it('restores an originally detached HEAD to its commit', async () => {
    const dir = repository();
    git(dir, 'checkout', '-q', '--detach');
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    git(dir, 'add', 'src/B.cs');
    const before = state(dir);
    const snapshot = await snapshotOf(dir, 'staged');
    expect(snapshot.marker.originalRef).toBeUndefined();
    await restoreSnapshot(dir, snapshot.marker, snapshot.markerFile, logger());
    expect(state(dir)).toEqual(before);
  });

  it('recovers after a crash (marker + detached snapshot HEAD), and touches nothing when HEAD moved since', async () => {
    const dir = repository();
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    git(dir, 'add', 'src/B.cs');
    const before = state(dir);
    await snapshotOf(dir, 'staged'); // no restore: VS Code "crashed" during end
    const recovered = await recoverLeftoverSnapshot(dir, logger(), { isAlive: () => false });
    expect(recovered.state).toBe('restored');
    expect(state(dir)).toEqual(before);

    const second = await snapshotOf(dir, 'staged');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'made on the detached snapshot'); // the user moved HEAD meanwhile
    const moved = ro(dir, 'rev-parse', 'HEAD');
    const result = await recoverLeftoverSnapshot(dir, logger(), { isAlive: () => false });
    expect(result).toMatchObject({ state: 'headMoved', head: moved });
    expect(ro(dir, 'rev-parse', 'HEAD')).toBe(moved);
    expect(ro(dir, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(before.head);
    expect(fs.existsSync(second.markerFile)).toBe(true);
  });

  it('leaves the marker of another running process alone', async () => {
    const dir = repository();
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    git(dir, 'add', 'src/B.cs');
    const snapshot = await snapshotOf(dir, 'staged');
    fs.writeFileSync(snapshot.markerFile, JSON.stringify({ ...snapshot.marker, pid: process.pid + 100000 }));
    expect((await recoverLeftoverSnapshot(dir, logger(), { isAlive: () => true })).state).toBe('inUse');
    expect(ro(dir, 'rev-parse', 'HEAD')).toBe(snapshot.marker.snapshotSha);
    // An old marker is stale even when its pid is alive (the pid may have been reused).
    expect((await recoverLeftoverSnapshot(dir, logger(), { isAlive: () => true, now: () => Date.now() + 2 * 3600 * 1000 })).state).toBe('restored');
  });

  it('works in a linked worktree: marker and HEAD of that worktree only', async () => {
    const dir = repository();
    const { dir: parent, cleanup } = tempDir('foreshock-wt-');
    cleanups.push(cleanup);
    const wt = path.join(parent, 'wt');
    git(dir, 'worktree', 'add', '-q', '-b', 'feature/wt', wt);
    writeFile(path.join(wt, 'src', 'B.cs'), 'class B { int wt; }\n');
    git(wt, 'add', 'src/B.cs');
    const main = state(dir);
    const snapshot = await snapshotOf(wt, 'staged');
    expect(path.dirname(snapshot.markerFile)).toBe(path.resolve(ro(wt, 'rev-parse', '--absolute-git-dir')));
    expect(snapshot.markerFile).not.toBe(path.join(dir, '.git', MARKER_FILE));
    expect(state(dir)).toEqual(main);
    await restoreSnapshot(wt, snapshot.marker, snapshot.markerFile, logger());
    expect(ro(wt, 'symbolic-ref', 'HEAD')).toBe('refs/heads/feature/wt');
  });

  it('commits as Foreshock when no git identity is configured, without writing any config', async () => {
    const dir = repository();
    const { dir: home, cleanup } = tempDir('foreshock-home-');
    cleanups.push(cleanup);
    const globalConfig = path.join(home, 'gitconfig');
    fs.writeFileSync(globalConfig, '[user]\n\tuseConfigOnly = true\n');
    const isolated: GitRunner = (args, cwd, options) => runGit(args, cwd, { env: { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', ...options?.env } });
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    git(dir, 'add', 'src/B.cs');
    const config = fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8');
    const snapshot = await snapshotOf(dir, 'staged', isolated);
    expect(ro(dir, 'log', '-1', '--format=%an <%ae>')).toBe('Foreshock <foreshock@localhost>');
    await restoreSnapshot(dir, snapshot.marker, snapshot.markerFile, logger(), isolated);
    expect(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8')).toBe(config);
  });

  it('logs every git command and the restore result', async () => {
    const dir = repository();
    writeFile(path.join(dir, 'src', 'B.cs'), 'class B { int staged; }\n');
    git(dir, 'add', 'src/B.cs');
    const log = new MemoryLogger();
    const outcome = await createSnapshot({ repository: dir, mode: 'staged', logger: log });
    await restoreSnapshot(dir, outcome.snapshot!.marker, outcome.snapshot!.markerFile, log);
    expect(log.text).toMatch(/git> GIT_INDEX_FILE=.* git write-tree -> exit 0/);
    expect(log.text).toMatch(/git> git .*update-ref --no-deref -m foreshock: temporary snapshot for the analysis HEAD/);
    expect(log.text).toMatch(/git> git .*symbolic-ref -m foreshock: restore HEAD after the analysis HEAD refs\/heads\/feature\/staged -> exit 0/);
    expect(log.text).toMatch(/HEAD restored: refs\/heads\/feature\/staged at [0-9a-f]{40}\./);
  });
});
