/**
 * Line coverage from coverlet's OpenCover reports, read the way SonarQube's C# plugin reads them:
 * a sequence point counts for its start line, a branch point is one condition of its start line.
 * Several reports (one per test project) are merged: a line is covered when any report hits it, and
 * a condition (identified by method, line, IL offset and path) when any report visits it. OpenCover,
 * unlike Cobertura, identifies each branch point, so the merge is exact.
 */
import * as fs from 'fs';
import * as path from 'path';
import { childElements, firstChild, parseXml, textOf, type XmlElement } from './xml';

export interface LineCoverage {
  /** A sequence point starts on this line (a line to cover). */
  coverable: boolean;
  hits: number;
  /** Branch point key -> visited. */
  branches?: Map<string, boolean>;
}

/** Line number -> coverage. */
export type FileCoverage = Map<number, LineCoverage>;

/** Absolute source path (as written in the report) -> coverage. */
export type CoverageByFile = Map<string, FileCoverage>;

function num(element: XmlElement, name: string): number {
  const value = Number(element.attributes.get(name) ?? '');
  return Number.isFinite(value) ? value : 0;
}

function children(element: XmlElement | undefined, container: string, name: string): XmlElement[] {
  const parent = element ? firstChild(element, container) : undefined;
  return parent ? childElements(parent, name) : [];
}

/** Adds one OpenCover report to `into` (union with what is there). */
export function addOpenCoverReport(xml: string, into: CoverageByFile = new Map()): CoverageByFile {
  const root = parseXml(xml.replace(/^\uFEFF/, ''));
  if (root.name !== 'CoverageSession') {
    throw new Error('not an OpenCover report (no <CoverageSession> element)');
  }
  for (const module of children(root, 'Modules', 'Module')) {
    if (module.attributes.get('skippedDueTo')) {
      continue;
    }
    const files = new Map<string, string>();
    for (const file of children(module, 'Files', 'File')) {
      files.set(file.attributes.get('uid') ?? '', file.attributes.get('fullPath') ?? '');
    }
    const fileOf = (point: XmlElement, fallback: string | undefined) => {
      const id = point.attributes.get('fileid');
      return id !== undefined ? (files.get(id) ?? fallback) : fallback;
    };
    for (const cls of children(module, 'Classes', 'Class')) {
      for (const method of children(cls, 'Methods', 'Method')) {
        const methodName = textOf(firstChild(method, 'Name'));
        const ref = firstChild(method, 'FileRef')?.attributes.get('uid');
        const methodFile = ref !== undefined ? files.get(ref) : undefined;
        const lineOf = (file: string, line: number): LineCoverage => {
          let coverage = into.get(file);
          if (!coverage) {
            coverage = new Map();
            into.set(file, coverage);
          }
          let entry = coverage.get(line);
          if (!entry) {
            entry = { coverable: false, hits: 0 };
            coverage.set(line, entry);
          }
          return entry;
        };
        for (const point of children(method, 'SequencePoints', 'SequencePoint')) {
          const file = fileOf(point, methodFile);
          const line = num(point, 'sl');
          if (file && line > 0) {
            const entry = lineOf(file, line);
            entry.coverable = true;
            entry.hits += num(point, 'vc');
          }
        }
        for (const point of children(method, 'BranchPoints', 'BranchPoint')) {
          const file = fileOf(point, methodFile);
          const line = num(point, 'sl');
          if (!file || line <= 0) {
            continue;
          }
          const entry = lineOf(file, line);
          const key = [methodName, point.attributes.get('offset'), point.attributes.get('offsetend'), point.attributes.get('path')].join('|');
          entry.branches ??= new Map();
          entry.branches.set(key, (entry.branches.get(key) ?? false) || num(point, 'vc') > 0);
        }
      }
    }
  }
  return into;
}

/** Conditions of a line: how many there are and how many were visited. */
export function lineConditions(line: LineCoverage): { covered: number; total: number } {
  let covered = 0;
  for (const visited of line.branches?.values() ?? []) {
    if (visited) {
      covered++;
    }
  }
  return { covered, total: line.branches?.size ?? 0 };
}

/** `coverage.opencover.xml` files below a results folder. */
export function findOpenCoverReports(directory: string, maxDepth = 4): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < maxDepth) {
        visit(full, depth + 1);
      } else if (entry.isFile() && /\.opencover\.xml$/i.test(entry.name)) {
        found.push(full);
      }
    }
  };
  visit(directory, 0);
  return found.sort();
}

/**
 * The local path of a report's `fullPath`: as written, or for deterministic builds
 * (`/_/src/...`, `ContinuousIntegrationBuild`) below the first root where the file exists.
 */
export function resolveReportPath(fullPath: string, roots: readonly string[], exists: (file: string) => boolean = fs.existsSync): string {
  const deterministic = /^[/\\]_\d*[/\\]/.exec(fullPath);
  if (!deterministic) {
    return fullPath;
  }
  const relative = fullPath.slice(deterministic[0].length).split(/[/\\]/);
  for (const root of roots) {
    const candidate = path.join(root, ...relative);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return fullPath;
}
