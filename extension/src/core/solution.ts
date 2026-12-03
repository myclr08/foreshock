import * as fs from 'fs';
import * as path from 'path';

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

/** Project files listed in a `.sln` (`Project(...) = "Name", "path", ...`) or `.slnx` (`<Project Path="..."/>`). */
export function solutionProjects(solutionFile: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(solutionFile, 'utf8');
  } catch {
    return [];
  }
  const directory = path.dirname(solutionFile);
  const projects: string[] = [];
  const pattern = solutionFile.toLowerCase().endsWith('.slnx')
    ? /<Project\b[^>]*\bPath\s*=\s*"([^"]+\.(?:cs|vb|fs)proj)"/gi
    : /^Project\("\{[^}]+\}"\)\s*=\s*"[^"]*"\s*,\s*"([^"]+\.(?:cs|vb|fs)proj)"/gim;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    projects.push(path.resolve(directory, match[1].replace(/\\/g, path.sep).replace(/\//g, path.sep)));
  }
  return projects;
}
