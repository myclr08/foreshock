import { spawn } from 'child_process';
import * as path from 'path';

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Extra environment variables (for example GIT_INDEX_FILE for a temporary index). */
  env?: Record<string, string>;
}

export type GitRunner = (args: readonly string[], cwd: string, options?: GitOptions) => Promise<GitResult>;

/**
 * Runs git without a shell. stdin is always redirected: git started without a stdin handle can hang
 * on Windows (credential helpers, pagers). Optional locks are off, so read-only commands never
 * rewrite the user's index.
 */
export const runGit: GitRunner = (args, cwd, options) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: GitResult) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    try {
      const child = spawn('git', [...args], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...options?.env },
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (data: string) => (stdout += data));
      child.stderr.on('data', (data: string) => (stderr += data));
      child.once('error', (error) => finish({ code: null, stdout: '', stderr: error.message }));
      child.once('close', (code) => finish({ code, stdout, stderr }));
    } catch (error) {
      finish({ code: null, stdout: '', stderr: (error as Error).message });
    }
  });

export async function gitText(run: GitRunner, args: readonly string[], cwd: string, options?: GitOptions): Promise<string | undefined> {
  const result = await run(args, cwd, options);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** `git --version` as [major, minor], or undefined when git cannot be started (not installed, not on PATH). */
export async function gitVersion(run: GitRunner = runGit, cwd = process.cwd()): Promise<[number, number] | undefined> {
  const output = await gitText(run, ['--version'], cwd);
  const match = output ? /(\d+)\.(\d+)/.exec(output) : null;
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/** The repository root (`--show-cdup` keeps the path the folder was opened with; no symlink resolution). */
export async function repositoryRoot(directory: string, run: GitRunner = runGit): Promise<string | undefined> {
  const cdup = await gitText(run, ['rev-parse', '--show-cdup'], directory);
  return cdup === undefined ? undefined : path.resolve(directory, cdup || '.');
}

/** The checked-out branch name, or undefined on a detached HEAD. */
export async function currentBranch(repo: string, run: GitRunner = runGit): Promise<string | undefined> {
  const name = await gitText(run, ['symbolic-ref', '--quiet', '--short', 'HEAD'], repo);
  return name || undefined;
}

/**
 * Where the scanner's git support looks for the base branch of a pull request (scanner engine,
 * GitScmProvider): `refs/heads/<base>`, `refs/remotes/origin/<base>`, `refs/remotes/upstream/<base>`,
 * `refs/remotes/<base>`. Returns the first that exists, or undefined (the scanner then cannot
 * compute the changed lines). A local branch wins even when it is behind its remote.
 */
export async function resolveBaseRef(repo: string, base: string, run: GitRunner = runGit): Promise<string | undefined> {
  if (!base || base.startsWith('-')) {
    return undefined;
  }
  for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`, `refs/remotes/upstream/${base}`, `refs/remotes/${base}`]) {
    const result = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], repo);
    if (result.code === 0) {
      return ref;
    }
  }
  return undefined;
}

export interface PullRequestScope {
  /** Commit where the branch left the base (undefined: no common history). */
  mergeBase?: string;
  /** Uncommitted or untracked files that no branch commit touches: without a snapshot the scanner does not count them as pull request changes. */
  outsideBranch: string[];
  /** Of those, the files that are not staged either (unstaged edits, untracked files): a snapshot of the index does not include them. */
  notStaged: string[];
  /** The local base branch is this many commits behind `origin/<base>` (the scanner still uses the local one). */
  localBaseBehind?: number;
  /** A shallow clone: the scanner skips blame information. */
  shallow: boolean;
}

/** One entry of `git status --porcelain=v2 -z` (paths relative to the repository root, forward slashes). */
export interface StatusEntry {
  path: string;
  /** The index differs from HEAD (X is not `.`). */
  staged: boolean;
  /** The working tree differs from the index (Y is not `.`). */
  unstaged: boolean;
  untracked: boolean;
  ignored: boolean;
  /** An unmerged path (a merge in progress). */
  unmerged: boolean;
  submodule: boolean;
}

/** Parses `git status --porcelain=v2 -z` (renames: the new path; the original path is skipped). */
export function parseStatusV2(output: string): StatusEntry[] {
  const records = output.split('\0');
  const entries: StatusEntry[] = [];
  const fields = (record: string, count: number) => {
    const parts: string[] = [];
    let rest = record;
    for (let i = 0; i < count; i++) {
      const space = rest.indexOf(' ');
      parts.push(rest.slice(0, space));
      rest = rest.slice(space + 1);
    }
    return { parts, path: rest };
  };
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) {
      continue;
    }
    const type = record[0];
    if (type === '?' || type === '!') {
      entries.push({ path: record.slice(2), staged: false, unstaged: false, untracked: type === '?', ignored: type === '!', unmerged: false, submodule: false });
      continue;
    }
    const count = type === '1' ? 8 : type === '2' ? 9 : type === 'u' ? 10 : -1;
    if (count < 0) {
      continue;
    }
    const { parts, path: file } = fields(record, count);
    const [x, y] = [parts[1][0], parts[1][1]];
    entries.push({ path: file, staged: x !== '.', unstaged: y !== '.', untracked: false, ignored: false, unmerged: type === 'u', submodule: parts[2]?.startsWith('S') ?? false });
    if (type === '2') {
      i++; // the original path of a rename or copy
    }
  }
  return entries;
}

/** `git status` entries of the working tree (untracked files listed one by one). */
export async function statusEntries(repo: string, run: GitRunner = runGit): Promise<StatusEntry[] | undefined> {
  const result = await run(['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '-z', '--untracked-files=all'], repo);
  return result.code === 0 ? parseStatusV2(result.stdout) : undefined;
}

/**
 * What the scanner will treat as the pull request (sonar-flow.md 11): changed files are those that
 * differ between the merge base and HEAD (commits only); uncommitted edits count only inside those.
 */
export async function pullRequestScope(repo: string, base: string, baseRef: string, run: GitRunner = runGit): Promise<PullRequestScope> {
  const mergeBase = await gitText(run, ['merge-base', 'HEAD', baseRef], repo);
  const committed = mergeBase !== undefined ? await gitText(run, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', `${mergeBase}`, 'HEAD'], repo) : undefined;
  const changed = new Set((committed ?? '').split(/\r?\n/).filter((l) => l.trim()));
  const dirty = ((await statusEntries(repo, run)) ?? []).filter((e) => !e.ignored && !e.submodule && !changed.has(e.path));
  let localBaseBehind: number | undefined;
  if (baseRef === `refs/heads/${base}`) {
    const behind = await gitText(run, ['rev-list', '--count', `refs/heads/${base}..refs/remotes/origin/${base}`], repo);
    if (behind !== undefined && /^\d+$/.test(behind) && Number(behind) > 0) {
      localBaseBehind = Number(behind);
    }
  }
  const shallow = (await gitText(run, ['rev-parse', '--is-shallow-repository'], repo)) === 'true';
  return { mergeBase, outsideBranch: dirty.map((e) => e.path), notStaged: dirty.filter((e) => !e.staged).map((e) => e.path), localBaseBehind, shallow };
}

export interface GitSnapshot {
  head?: string;
  /** Commits on HEAD that are not on the base ref. */
  ahead?: number;
  /** Files with uncommitted changes (tracked and untracked). */
  changedFiles?: number;
}

/** Facts for the output channel (helps reading a log of a run on another machine). */
export async function gitSnapshot(repo: string, baseRef: string | undefined, run: GitRunner = runGit): Promise<GitSnapshot> {
  const head = await gitText(run, ['rev-parse', '--short', 'HEAD'], repo);
  const ahead = baseRef ? await gitText(run, ['rev-list', '--count', `${baseRef}..HEAD`], repo) : undefined;
  const status = await gitText(run, ['status', '--porcelain'], repo);
  return {
    head,
    ahead: ahead !== undefined && /^\d+$/.test(ahead) ? Number(ahead) : undefined,
    changedFiles: status === undefined ? undefined : status.split(/\r?\n/).filter((l) => l.trim()).length,
  };
}

/** Default pull request key: `foreshock-<branch>` with everything but letters, digits, `.`, `_`, `-` replaced. */
export function defaultPullRequestKey(branch: string): string {
  const sanitized = branch
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return `foreshock-${sanitized || 'branch'}`.slice(0, 200);
}
