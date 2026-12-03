import { spawn } from 'child_process';
import * as path from 'path';

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: readonly string[], cwd: string) => Promise<GitResult>;

/**
 * Runs git without a shell. stdin is always redirected: git started without a stdin handle can hang
 * on Windows (credential helpers, pagers).
 */
export const runGit: GitRunner = (args, cwd) =>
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
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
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

async function text(run: GitRunner, args: readonly string[], cwd: string): Promise<string | undefined> {
  const result = await run(args, cwd);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** The repository root (`--show-cdup` keeps the path the folder was opened with; no symlink resolution). */
export async function repositoryRoot(directory: string, run: GitRunner = runGit): Promise<string | undefined> {
  const cdup = await text(run, ['rev-parse', '--show-cdup'], directory);
  return cdup === undefined ? undefined : path.resolve(directory, cdup || '.');
}

/** The checked-out branch name, or undefined on a detached HEAD. */
export async function currentBranch(repo: string, run: GitRunner = runGit): Promise<string | undefined> {
  const name = await text(run, ['symbolic-ref', '--quiet', '--short', 'HEAD'], repo);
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
  /** Uncommitted or untracked files that no branch commit touches: the scanner does not count them as pull request changes. */
  outsideBranch: string[];
  /** The local base branch is this many commits behind `origin/<base>` (the scanner still uses the local one). */
  localBaseBehind?: number;
  /** A shallow clone: the scanner skips blame information. */
  shallow: boolean;
}

/** Paths of `git status --porcelain` (renames: the new path), relative to the repository root. */
export function parseStatusPaths(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .filter((line) => line.length > 3)
    .map((line) => {
      const pathPart = line.slice(3);
      const renamed = pathPart.split(' -> ');
      return renamed[renamed.length - 1].replace(/^"(.*)"$/, '$1');
    });
}

/**
 * What the scanner will treat as the pull request (sonar-flow.md 11): changed files are those that
 * differ between the merge base and HEAD (commits only); uncommitted edits count only inside those.
 */
export async function pullRequestScope(repo: string, base: string, baseRef: string, run: GitRunner = runGit): Promise<PullRequestScope> {
  const mergeBase = await text(run, ['merge-base', 'HEAD', baseRef], repo);
  const committed = mergeBase !== undefined ? await text(run, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', `${mergeBase}`, 'HEAD'], repo) : undefined;
  const changed = new Set((committed ?? '').split(/\r?\n/).filter((l) => l.trim()));
  // Not trimmed: the first column of the first line can be a space.
  const statusResult = await run(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], repo);
  const status = statusResult.code === 0 ? statusResult.stdout : '';
  const outsideBranch = parseStatusPaths(status).filter((file) => !changed.has(file));
  let localBaseBehind: number | undefined;
  if (baseRef === `refs/heads/${base}`) {
    const behind = await text(run, ['rev-list', '--count', `refs/heads/${base}..refs/remotes/origin/${base}`], repo);
    if (behind !== undefined && /^\d+$/.test(behind) && Number(behind) > 0) {
      localBaseBehind = Number(behind);
    }
  }
  const shallow = (await text(run, ['rev-parse', '--is-shallow-repository'], repo)) === 'true';
  return { mergeBase, outsideBranch, localBaseBehind, shallow };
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
  const head = await text(run, ['rev-parse', '--short', 'HEAD'], repo);
  const ahead = baseRef ? await text(run, ['rev-list', '--count', `${baseRef}..HEAD`], repo) : undefined;
  const status = await text(run, ['status', '--porcelain'], repo);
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
