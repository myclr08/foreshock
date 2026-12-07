/**
 * "New code" of a pull request, computed locally the way the scanner does (sonar-flow.md 11): the
 * changed files come from the merge base and the snapshot the scanner would see (HEAD, the index or
 * the working tree, depending on `foreshock.includeChanges`); the changed lines inside them come from
 * the working tree, whitespace ignored. Diff parsing is ported from Aftershock (MIT, same author).
 */
import * as path from 'path';
import { runGit, type GitRunner } from './git';
import { pathKey } from './paths';
import type { IncludeChanges } from './snapshot';

/** The new lines of one file: line numbers (1-based, ascending), or every line (untracked files). */
export type NewLines = number[] | 'all';

/** C-style quoted path of git (`"a\tb\303\244.cs"`) -> the path (octal escapes are UTF-8 bytes). */
export function unquoteGitPath(quoted: string): string {
  if (!quoted.startsWith('"')) {
    return quoted;
  }
  const bytes: number[] = [];
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 1; i < quoted.length; i++) {
    const c = quoted[i];
    if (c === '"') {
      break;
    }
    if (c === '\\') {
      const next = quoted[i + 1];
      if (/[0-7]/.test(next)) {
        bytes.push(parseInt(quoted.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i++;
      continue;
    }
    bytes.push(...Buffer.from(c, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path of a `+++ b/<path>` line (undefined for /dev/null). */
function newPathOf(header: string): string | undefined {
  let value = header.slice(4);
  if (value === '/dev/null') {
    return undefined;
  }
  if (value.startsWith('"')) {
    value = unquoteGitPath(value);
  } else if (value.endsWith('\t')) {
    // git appends a tab when the name contains a space, so that `patch` can tell where it ends.
    value = value.slice(0, -1);
  }
  return value.startsWith('b/') ? value.slice(2) : value;
}

/**
 * Parses `git diff -U0` output into the new line numbers per (repository-relative) path. Hunks are
 * consumed by their line counts, so a content line that looks like a header is never taken for one.
 * Deleted files, pure deletions, binary files, mode changes and pure renames contribute no lines.
 */
export function parseDiffU0(output: string): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const lines = output.split('\n');
  let current: string | undefined;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      current = undefined;
      i++;
      continue;
    }
    if (line.startsWith('+++ ')) {
      current = newPathOf(line);
      i++;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const removed = hunk[1] === undefined ? 1 : Number(hunk[1]);
      const start = Number(hunk[2]);
      const added = hunk[3] === undefined ? 1 : Number(hunk[3]);
      if (current !== undefined && added > 0) {
        const list = result.get(current) ?? [];
        for (let n = 0; n < added; n++) {
          list.push(start + n);
        }
        result.set(current, list);
      }
      // Skip the hunk body: `removed` lines starting with '-', `added` lines with '+', and
      // "\ No newline at end of file" markers.
      i++;
      let minus = removed;
      let plus = added;
      while (i < lines.length && (minus > 0 || plus > 0 || lines[i].startsWith('\\'))) {
        const body = lines[i];
        if (body.startsWith('\\')) {
          i++;
          continue;
        }
        if (body.startsWith('-') && minus > 0) {
          minus--;
        } else if (body.startsWith('+') && plus > 0) {
          plus--;
        } else {
          break;
        }
        i++;
      }
      continue;
    }
    i++;
  }
  for (const [file, list] of result) {
    result.set(file, [...new Set(list)].sort((a, b) => a - b));
  }
  return result;
}

/** Splits NUL-terminated git output (`-z`). */
export function parseNulList(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

/** Is `line` new in this file? */
export function isNewLine(lines: NewLines, line: number): boolean {
  if (lines === 'all') {
    return true;
  }
  let low = 0;
  let high = lines.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid] === line) {
      return true;
    }
    if (lines[mid] < line) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return false;
}

/** Pathspec of the files coverage can apply to. */
const CSHARP_PATHSPEC = ':(icase)*.cs';

export interface NewCodeFile {
  /** Absolute path below the repository root. */
  path: string;
  /** Repository-relative path with forward slashes, as git prints it. */
  relativePath: string;
  lines: NewLines;
}

export interface NewCode {
  mergeBase: string;
  mode: IncludeChanges;
  /** Keyed by pathKey(path). */
  files: Map<string, NewCodeFile>;
}

/**
 * The new lines of the C# files of the pull request:
 * - files: `committed` = merge base vs HEAD; `staged` = merge base vs the index (the snapshot of
 *   the index the scanner run would analyze); `all` = merge base vs the working tree plus untracked,
 *   not ignored files (entirely new);
 * - lines: merge base vs the working tree (what is built and tested), whitespace ignored, renames
 *   followed, like the scanner's git support.
 */
export async function computeNewCode(repo: string, mergeBase: string, mode: IncludeChanges, run: GitRunner = runGit): Promise<NewCode> {
  // Explicit options keep user configuration (external diff tools, textconv, prefixes, quoting,
  // colors) out of the output.
  const fixed = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--ignore-submodules'];
  const diff = await run([...fixed, '-U0', '-w', '--src-prefix=a/', '--dst-prefix=b/', mergeBase, '--', CSHARP_PATHSPEC], repo);
  if (diff.code !== 0) {
    throw new Error(`git diff failed: ${diff.stderr.trim()}`);
  }
  let scope: Set<string> | undefined;
  if (mode !== 'all') {
    const names = await run([...fixed, '--name-only', '-z', ...(mode === 'staged' ? ['--cached', mergeBase] : [mergeBase, 'HEAD']), '--', CSHARP_PATHSPEC], repo);
    if (names.code !== 0) {
      throw new Error(`git diff --name-only failed: ${names.stderr.trim()}`);
    }
    scope = new Set(parseNulList(names.stdout));
  }
  const files = new Map<string, NewCodeFile>();
  const add = (relativePath: string, lines: NewLines) => {
    const absolute = path.join(repo, ...relativePath.split('/'));
    files.set(pathKey(absolute), { path: absolute, relativePath, lines });
  };
  for (const [relativePath, lines] of parseDiffU0(diff.stdout)) {
    if (!scope || scope.has(relativePath)) {
      add(relativePath, lines);
    }
  }
  if (mode === 'all') {
    const untracked = await run(['ls-files', '--others', '--exclude-standard', '-z', '--', CSHARP_PATHSPEC], repo);
    if (untracked.code !== 0) {
      throw new Error(`git ls-files failed: ${untracked.stderr.trim()}`);
    }
    for (const relativePath of parseNulList(untracked.stdout)) {
      add(relativePath, 'all');
    }
  }
  return { mergeBase, mode, files };
}

/** One file of the pull request (any type), for the build scope. */
export interface ChangedFile {
  /** Absolute path below the repository root. */
  path: string;
  /** Repository-relative path with forward slashes, as git prints it. */
  relativePath: string;
  /** Deleted (or the old name of a rename): the path no longer exists. */
  deleted: boolean;
}

/**
 * Every file the pull request changes, of any type, with the same file set the snapshot uses
 * (`committed`: merge base vs HEAD; `staged`: vs the index; `all`: vs the working tree plus untracked,
 * not ignored files). Renames are listed as a deletion of the old path and an addition of the new one.
 */
export async function changedFiles(repo: string, mergeBase: string, mode: IncludeChanges, run: GitRunner = runGit): Promise<ChangedFile[]> {
  const fixed = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '--ignore-submodules', '--name-status', '-z'];
  const range = mode === 'committed' ? [mergeBase, 'HEAD'] : mode === 'staged' ? ['--cached', mergeBase] : [mergeBase];
  const diff = await run([...fixed, ...range, '--'], repo);
  if (diff.code !== 0) {
    throw new Error(`git diff --name-status failed: ${diff.stderr.trim()}`);
  }
  const files = new Map<string, ChangedFile>();
  const add = (relativePath: string, deleted: boolean) => {
    const absolute = path.join(repo, ...relativePath.split('/'));
    files.set(pathKey(absolute), { path: absolute, relativePath, deleted });
  };
  const entries = parseNulList(diff.stdout);
  for (let i = 0; i + 1 < entries.length; i += 2) {
    add(entries[i + 1], entries[i].startsWith('D'));
  }
  if (mode === 'all') {
    const untracked = await run(['ls-files', '--others', '--exclude-standard', '-z'], repo);
    if (untracked.code !== 0) {
      throw new Error(`git ls-files failed: ${untracked.stderr.trim()}`);
    }
    for (const relativePath of parseNulList(untracked.stdout)) {
      add(relativePath, false);
    }
  }
  return [...files.values()].sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}
