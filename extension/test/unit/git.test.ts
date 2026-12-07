import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { currentBranch, defaultPullRequestKey, gitSnapshot, gitVersion, parseStatusV2, pullRequestScope, repositoryRoot, resolveBaseRef } from '../../src/core/git';
import { git, gitRepo, tempDir, writeFile } from './helpers';

describe('git', () => {
  it('reads the branch, finds the base branch and the root', async () => {
    const { dir, cleanup } = tempDir();
    try {
      gitRepo(dir, 'master', 'feature/JIRA-12_fix');
      const sub = path.join(dir, 'src');
      writeFile(path.join(sub, 'a.cs'), 'class A {}');
      expect(await repositoryRoot(sub)).toBe(dir);
      expect(await currentBranch(dir)).toBe('feature/JIRA-12_fix');
      expect(await resolveBaseRef(dir, 'master')).toBe('refs/heads/master');
      expect(await resolveBaseRef(dir, 'develop')).toBeUndefined();
      expect(await resolveBaseRef(dir, '--help')).toBeUndefined();
      expect(await gitSnapshot(dir, 'refs/heads/master')).toMatchObject({ ahead: 0, changedFiles: 1 });

      // Only a remote-tracking ref: the scanner also looks in refs/remotes/origin.
      git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
      expect(await resolveBaseRef(dir, 'develop')).toBe('refs/remotes/origin/develop');

      git(dir, 'checkout', '-q', '--detach');
      expect(await currentBranch(dir)).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('resolves the base like the scanner: local branch, then origin, then upstream', async () => {
    const { dir, cleanup } = tempDir();
    try {
      gitRepo(dir, 'main', 'feature/a');
      git(dir, 'update-ref', 'refs/remotes/upstream/release', 'HEAD');
      git(dir, 'update-ref', 'refs/remotes/origin/release', 'HEAD');
      expect(await resolveBaseRef(dir, 'release')).toBe('refs/remotes/origin/release');
      git(dir, 'branch', 'release');
      expect(await resolveBaseRef(dir, 'release')).toBe('refs/heads/release');
    } finally {
      cleanup();
    }
  });

  it('finds uncommitted files outside the branch commits, a stale local base and shallow clones', async () => {
    const { dir, cleanup } = tempDir();
    try {
      gitRepo(dir, 'master', 'feature/b');
      writeFile(path.join(dir, 'Committed.cs'), 'a\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'branch work');
      writeFile(path.join(dir, 'Committed.cs'), 'a\nb\n'); // edit inside a branch file: part of the PR
      writeFile(path.join(dir, 'README.md'), 'changed\n'); // edit outside: not part of the PR
      writeFile(path.join(dir, 'src', 'New File.cs'), 'n\n'); // untracked: not part of the PR
      writeFile(path.join(dir, 'Staged.cs'), 's\n');
      git(dir, 'add', 'Staged.cs'); // staged: part of the PR with includeChanges "staged"
      // origin/master is ahead of the local master.
      git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
      const scope = await pullRequestScope(dir, 'master', 'refs/heads/master');
      expect(scope.mergeBase).toMatch(/^[0-9a-f]{40}$/);
      expect(scope.outsideBranch.sort()).toEqual(['README.md', 'Staged.cs', 'src/New File.cs']);
      expect(scope.notStaged.sort()).toEqual(['README.md', 'src/New File.cs']);
      expect(scope.localBaseBehind).toBe(1);
      expect(scope.shallow).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('parses porcelain v2 status (-z): staged, unstaged, renames, untracked, ignored, submodules, unmerged', () => {
    const output = [
      '1 .M N... 100644 100644 100644 aaa aaa a.cs',
      '1 M. N... 100644 100644 100644 aaa bbb dir/b c.cs',
      '2 R. N... 100644 100644 100644 aaa aaa R100 new name.cs',
      'old name.cs',
      '1 .M S.M. 160000 160000 160000 ccc ccc libs/sub',
      'u UU N... 100644 100644 100644 100644 a b c conflict.cs',
      '? untracked.cs',
      '! bin/x.dll',
      '',
    ].join('\0');
    expect(parseStatusV2(output)).toEqual([
      { path: 'a.cs', staged: false, unstaged: true, untracked: false, ignored: false, unmerged: false, submodule: false },
      { path: 'dir/b c.cs', staged: true, unstaged: false, untracked: false, ignored: false, unmerged: false, submodule: false },
      { path: 'new name.cs', staged: true, unstaged: false, untracked: false, ignored: false, unmerged: false, submodule: false },
      { path: 'libs/sub', staged: false, unstaged: true, untracked: false, ignored: false, unmerged: false, submodule: true },
      { path: 'conflict.cs', staged: true, unstaged: true, untracked: false, ignored: false, unmerged: true, submodule: false },
      { path: 'untracked.cs', staged: false, unstaged: false, untracked: true, ignored: false, unmerged: false, submodule: false },
      { path: 'bin/x.dll', staged: false, unstaged: false, untracked: false, ignored: true, unmerged: false, submodule: false },
    ]);
  });

  it('reads the git version, and none when git cannot start', async () => {
    expect((await gitVersion())?.[0]).toBeGreaterThanOrEqual(2);
    expect(await gitVersion(async () => ({ code: null, stdout: '', stderr: 'spawn git ENOENT' }))).toBeUndefined();
    expect(await gitVersion(async () => ({ code: 0, stdout: 'git version 2.39.5.windows.1\n', stderr: '' }))).toEqual([2, 39]);
  });

  it('is undefined outside a repository', async () => {
    const { dir, cleanup } = tempDir();
    try {
      expect(await repositoryRoot(dir)).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('derives a non-numeric pull request key from the branch', () => {
    expect(defaultPullRequestKey('feature/JIRA-12 fix')).toBe('foreshock-feature-JIRA-12-fix');
    expect(defaultPullRequestKey('123')).toBe('foreshock-123');
    expect(defaultPullRequestKey('ö/ç')).toBe('foreshock-branch');
    expect(defaultPullRequestKey('x'.repeat(300))).toHaveLength(200);
  });
});
