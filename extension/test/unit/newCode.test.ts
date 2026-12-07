// Diff parsing tests ported from Aftershock (MIT, same author); the new-code modes are Foreshock's.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeNewCode, isNewLine, parseDiffU0, parseNulList, unquoteGitPath } from '../../src/core/newCode';
import { pathKey } from '../../src/core/paths';
import { tempDir } from './helpers';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

function git(repo: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout;
}

/** A repository with one commit on main; core.autocrlf is off so line endings stay as written. */
function repository(files: Record<string, string | Buffer>): string {
  const { dir, cleanup } = tempDir('foreshock-git-');
  cleanups.push(cleanup);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.quotePath', 'true');
  for (const [name, content] of Object.entries(files)) {
    write(dir, name, content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

function write(repo: string, name: string, content: string | Buffer): void {
  const file = path.join(repo, ...name.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const lines = (count: number, prefix = 'line') => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
const text = (rows: string[], eol = '\n') => rows.join(eol) + eol;

/** `git diff -U0` with computeNewCode's options (without the pathspec and -w, to see every case). */
function diffOf(repo: string, base = 'HEAD'): string {
  return git(repo, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', base);
}

describe('git diff -U0 parsing (real git output)', () => {
  it('added and changed lines; pure deletions add nothing', () => {
    const repo = repository({ 'A.cs': text(lines(10)), 'B.cs': text(lines(10)) });
    const a = lines(10);
    a.splice(2, 1, 'changed 3'); // line 3 changed
    a.splice(5, 0, 'new 6a', 'new 6b'); // two lines inserted after line 5 -> new lines 6, 7
    write(repo, 'A.cs', text(a));
    const b = lines(10);
    b.splice(3, 2); // lines 4 and 5 deleted
    write(repo, 'B.cs', text(b));
    const output = diffOf(repo);
    expect(output).toContain('@@ -4,2 +3,0 @@');
    const parsed = parseDiffU0(output);
    expect(parsed.get('A.cs')).toEqual([3, 6, 7]);
    expect(parsed.has('B.cs')).toBe(false);
  });

  it('CRLF files: line numbers are the same as with LF', () => {
    const repo = repository({ 'Crlf.cs': text(lines(6), '\r\n') });
    const rows = lines(6);
    rows[4] = 'changed 5';
    rows.push('new 7');
    write(repo, 'Crlf.cs', text(rows, '\r\n'));
    const output = diffOf(repo);
    expect(output).toContain('\r\n');
    expect(parseDiffU0(output).get('Crlf.cs')).toEqual([5, 7]);
  });

  it('renames (staged) report only the changed lines under the new name; a pure rename reports nothing', () => {
    const repo = repository({ 'src/Old.cs': text(lines(30)), 'src/Same.cs': text(lines(30, 'same')) });
    git(repo, 'mv', 'src/Old.cs', 'src/New.cs');
    git(repo, 'mv', 'src/Same.cs', 'src/Moved.cs');
    const rows = lines(30);
    rows[9] = 'changed 10';
    write(repo, 'src/New.cs', text(rows));
    const output = diffOf(repo);
    expect(output).toContain('rename from src/Old.cs');
    expect(output).toContain('rename to src/Moved.cs');
    const parsed = parseDiffU0(output);
    expect(parsed.get('src/New.cs')).toEqual([10]);
    expect(parsed.has('src/Moved.cs')).toBe(false);
    expect(parsed.has('src/Old.cs')).toBe(false);
  });

  it('deleted files, binary files and mode changes add nothing', () => {
    const repo = repository({ 'Gone.cs': text(lines(3)), 'Data.cs': Buffer.from([0, 1, 2, 3, 0]), 'Mode.cs': text(lines(2)) });
    fs.rmSync(path.join(repo, 'Gone.cs'));
    write(repo, 'Data.cs', Buffer.from([0, 9, 9, 9, 0, 1]));
    git(repo, 'update-index', '--chmod=+x', 'Mode.cs');
    const output = diffOf(repo);
    expect(output).toContain('Binary files');
    expect(output).toContain('deleted file mode');
    expect(parseDiffU0(output).size).toBe(0);
  });

  it('paths with spaces and non-ASCII characters', () => {
    const repo = repository({ 'src/My Folder/Ödeme Servisi.cs': text(lines(3)), 'src/x y.cs': text(lines(3)) });
    write(repo, 'src/My Folder/Ödeme Servisi.cs', text([...lines(3), 'new 4']));
    write(repo, 'src/x y.cs', text(['changed 1', 'line 2', 'line 3']));
    const parsed = parseDiffU0(diffOf(repo));
    expect(parsed.get('src/My Folder/Ödeme Servisi.cs')).toEqual([4]);
    expect(parsed.get('src/x y.cs')).toEqual([1]);
  });

  it('a content line that looks like a file header is not taken for one', () => {
    const repo = repository({ 'A.cs': text(lines(3)), 'B.cs': text(lines(3)) });
    write(repo, 'A.cs', text(['line 1', '++ b/B.cs', 'line 2', 'line 3']));
    write(repo, 'B.cs', text(['line 1', 'line 2', '-- a/A.cs', 'line 3']));
    const parsed = parseDiffU0(diffOf(repo));
    expect(parsed.get('A.cs')).toEqual([2]);
    expect(parsed.get('B.cs')).toEqual([3]);
  });

  it('quoted paths (core.quotePath on) are unquoted, octal escapes as UTF-8', () => {
    const output = ['diff --git "a/src/\\303\\226deme.cs" "b/src/\\303\\226deme.cs"', '--- "a/src/\\303\\226deme.cs"', '+++ "b/src/\\303\\226deme.cs"', '@@ -2 +2,2 @@', '-x', '+y', '+z', ''].join('\n');
    expect(parseDiffU0(output).get('src/Ödeme.cs')).toEqual([2, 3]);
    expect(unquoteGitPath('"a\\tb\\"c\\\\d"')).toBe('a\tb"c\\d');
    expect(unquoteGitPath('plain.cs')).toBe('plain.cs');
  });

  it('hunk headers without counts mean one line; "\\ No newline" markers are skipped', () => {
    const output = ['diff --git a/A.cs b/A.cs', '--- a/A.cs', '+++ b/A.cs', '@@ -5 +5 @@', '-old', '\\ No newline at end of file', '+new', '\\ No newline at end of file', '@@ -9,0 +10,2 @@', '+a', '+b', ''].join('\n');
    expect(parseDiffU0(output).get('A.cs')).toEqual([5, 10, 11]);
  });

  it('NUL-separated lists and isNewLine', () => {
    expect(parseNulList('a.cs\0b c.cs\0')).toEqual(['a.cs', 'b c.cs']);
    expect(isNewLine([3, 6, 7, 20], 7)).toBe(true);
    expect(isNewLine([3, 6, 7, 20], 8)).toBe(false);
    expect(isNewLine('all', 12345)).toBe(true);
  });
});

describe('new code of the pull request, per foreshock.includeChanges', () => {
  /** main with A.cs, B.cs, C.cs (10 lines each); the branch commits a line to A.cs. */
  function branch(): { repo: string; mergeBase: string } {
    const repo = repository({ 'src/A.cs': text(lines(10)), 'src/B.cs': text(lines(10)), 'src/C.cs': text(lines(10)), '.gitignore': 'bin/\n' });
    const mergeBase = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', '-q', '-b', 'feature');
    write(repo, 'src/A.cs', text([...lines(10), 'committed 11']));
    git(repo, 'commit', '-q', '-am', 'feature work');
    // Staged change to B.cs, then an unstaged edit on top of it.
    write(repo, 'src/B.cs', text(['staged 1', ...lines(10).slice(1)]));
    git(repo, 'add', 'src/B.cs');
    write(repo, 'src/B.cs', text(['staged 1', ...lines(10).slice(1, 9), 'unstaged 10']));
    // Unstaged only: C.cs. Untracked: New.cs. Ignored: bin/Gen.cs. Not C#: notes.txt.
    write(repo, 'src/C.cs', text([...lines(9), 'unstaged 10']));
    write(repo, 'src/New Folder/Brand New.cs', text(lines(4)));
    write(repo, 'src/bin/Gen.cs', text(lines(2)));
    write(repo, 'notes.txt', 'x\n');
    return { repo, mergeBase };
  }
  const byName = (files: Map<string, { relativePath: string; lines: number[] | 'all' }>) => Object.fromEntries([...files.values()].map((f) => [f.relativePath, f.lines]));

  it('committed: only files changed by branch commits; their lines from the working tree', async () => {
    const { repo, mergeBase } = branch();
    const newCode = await computeNewCode(repo, mergeBase, 'committed');
    expect(byName(newCode.files)).toEqual({ 'src/A.cs': [11] });
  });

  it('staged: plus files whose index differs from the merge base; the unstaged lines inside them count (the scanner diffs the working tree)', async () => {
    const { repo, mergeBase } = branch();
    const newCode = await computeNewCode(repo, mergeBase, 'staged');
    expect(byName(newCode.files)).toEqual({ 'src/A.cs': [11], 'src/B.cs': [1, 10] });
  });

  it('all: every changed file and every untracked, not ignored C# file (all of its lines)', async () => {
    const { repo, mergeBase } = branch();
    const newCode = await computeNewCode(repo, mergeBase, 'all');
    expect(byName(newCode.files)).toEqual({ 'src/A.cs': [11], 'src/B.cs': [1, 10], 'src/C.cs': [10], 'src/New Folder/Brand New.cs': 'all' });
    // Keys are path keys of absolute paths below the repository root.
    expect(newCode.files.has(pathKey(path.join(repo, 'src', 'A.cs')))).toBe(true);
  });

  it('ignores whitespace-only changes, like the scanner', async () => {
    const repo = repository({ 'A.cs': text(['class A', '{', '    int x;', '}']) });
    const mergeBase = git(repo, 'rev-parse', 'HEAD').trim();
    write(repo, 'A.cs', text(['class A', '{', '\tint  x;', '    int y;', '}'], '\r\n'));
    expect(byName((await computeNewCode(repo, mergeBase, 'all')).files)).toEqual({ 'A.cs': [4] });
  });

  it('upper-case .CS files count too; a failing git is an error', async () => {
    const repo = repository({ 'README.md': 'x\n' });
    const mergeBase = git(repo, 'rev-parse', 'HEAD').trim();
    write(repo, 'src/Legacy.CS', text(lines(2)));
    expect(Object.keys(byName((await computeNewCode(repo, mergeBase, 'all')).files))).toEqual(['src/Legacy.CS']);
    await expect(computeNewCode(repo, 'f'.repeat(40), 'staged')).rejects.toThrow(/git diff failed/);
  });
});
