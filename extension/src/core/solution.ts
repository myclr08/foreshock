import * as fs from 'fs';
import * as path from 'path';
import { pathKey } from './paths';

const SOLUTION_EXTENSIONS = ['.sln', '.slnx'];
const SKIPPED_FOLDERS = new Set(['bin', 'obj', 'node_modules', '.git', '.vs', '.vscode', '.idea', 'testresults', 'artifacts', '.sonarqube']);

function isSolution(name: string): boolean {
  return SOLUTION_EXTENSIONS.includes(path.extname(name).toLowerCase());
}

/** Ordinal, case-insensitive name order; `.sln` before `.slnx` for the same base name. */
export function compareSolutionNames(a: string, b: string): number {
  const baseA = path.basename(a, path.extname(a)).toLowerCase();
  const baseB = path.basename(b, path.extname(b)).toLowerCase();
  if (baseA !== baseB) {
    return baseA < baseB ? -1 : 1;
  }
  const extA = path.extname(a).toLowerCase();
  const extB = path.extname(b).toLowerCase();
  return extA === extB ? 0 : extA === '.sln' ? -1 : 1;
}

/** Every `.sln`/`.slnx` in the folder and below (up to `maxDepth`), shallowest first, then by name. */
export function findSolutions(root: string, maxDepth = 3): string[] {
  const found: string[] = [];
  let level = [root];
  for (let depth = 0; depth <= maxDepth && level.length > 0; depth++) {
    const next: string[] = [];
    const here: string[] = [];
    for (const directory of level) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isFile() && isSolution(entry.name)) {
          here.push(path.join(directory, entry.name));
        } else if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name.toLowerCase()) && !entry.name.startsWith('.')) {
          next.push(path.join(directory, entry.name));
        }
      }
    }
    here.sort((a, b) => {
      const byDir = path.dirname(a).toLowerCase().localeCompare(path.dirname(b).toLowerCase());
      return byDir !== 0 ? byDir : compareSolutionNames(a, b);
    });
    found.push(...here);
    level = next;
  }
  return found;
}

export interface SolutionChoice {
  /** The solution to use, when it is unambiguous. */
  solution?: string;
  /** All candidates (several: the user picks one). */
  candidates: string[];
  /** The setting points to a missing file. */
  missingSetting?: string;
}

/**
 * `foreshock.solution` if set (absolute, or relative to the workspace folder); else the only
 * solution found; several -> the caller asks (and remembers the answer).
 */
export function chooseSolution(workspaceRoot: string, setting: string | undefined, remembered?: string): SolutionChoice {
  const configured = (setting ?? '').trim();
  if (configured) {
    const resolved = path.resolve(workspaceRoot, configured);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return { solution: resolved, candidates: [resolved] };
    }
    return { candidates: [], missingSetting: resolved };
  }
  const candidates = findSolutions(workspaceRoot);
  if (candidates.length === 1) {
    return { solution: candidates[0], candidates };
  }
  if (remembered && candidates.some((c) => path.resolve(c) === path.resolve(remembered))) {
    return { solution: remembered, candidates };
  }
  return { candidates };
}

const PROJECT_EXTENSIONS = ['.csproj', '.fsproj', '.vbproj'];

function stripXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** The value of an XML attribute in the text of a start tag. */
export function xmlAttribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return match ? decodeXml(match[2] ?? match[3] ?? '') : undefined;
}

/**
 * Project files of a `.sln` (`Project(...) = "Name", "path", ...`) or `.slnx` (`<Project Path="..."/>`,
 * also inside folders), absolute, in file order, without duplicates. Solution folders and other
 * entries are skipped; backslashes and slashes both work on every platform.
 */
export function parseSolutionText(solutionFile: string, text: string): string[] {
  const dir = path.dirname(path.resolve(solutionFile));
  const found: string[] = [];
  const add = (relative: string): void => {
    const rel = relative.trim().replace(/[\\/]+/g, path.sep);
    if (!PROJECT_EXTENSIONS.includes(path.extname(rel).toLowerCase())) {
      return;
    }
    const absolute = path.resolve(dir, rel);
    if (!found.some((f) => pathKey(f) === pathKey(absolute))) {
      found.push(absolute);
    }
  };
  if (path.extname(solutionFile).toLowerCase() === '.slnx') {
    for (const match of stripXmlComments(text).matchAll(/<Project\b([^>]*)>/gi)) {
      const p = xmlAttribute(match[1], 'Path');
      if (p) {
        add(p);
      }
    }
  } else {
    for (const match of text.matchAll(/^\s*Project\("\{[^}]*\}"\)\s*=\s*"[^"]*"\s*,\s*"([^"]*)"/gim)) {
      add(match[1]);
    }
  }
  return found;
}

/** Project files listed in a solution (see parseSolutionText); none when it cannot be read. */
export function solutionProjects(solutionFile: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(solutionFile, 'utf8');
  } catch {
    return [];
  }
  return parseSolutionText(solutionFile, text);
}

const GENERIC_NAMES = new Set(['system', 'microsoft', 'tests', 'test', 'unittests', 'unit', 'integration', 'src', 'app', 'core', 'common', 'shared']);

/**
 * Names that identify the code (project names and their dot-separated parts), for "Copy for
 * sharing outside the company". Generic words and names shorter than 3 characters are left out.
 */
export function projectNames(projectFiles: readonly string[]): string[] {
  const names = new Set<string>();
  const add = (name: string) => {
    if (name.length >= 3 && !GENERIC_NAMES.has(name.toLowerCase())) {
      names.add(name);
    }
  };
  for (const file of projectFiles) {
    const name = path.basename(file, path.extname(file));
    add(name);
    name.split('.').forEach(add);
  }
  return [...names];
}
