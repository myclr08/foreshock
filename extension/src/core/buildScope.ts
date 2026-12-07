/**
 * Build scope of the scanner runs (DESIGN.md "Build scope"): in a pull request analysis the server
 * only reports issues on changed code, so only the projects that own changed files need the Sonar
 * analyzers. The plan says which projects (in which order), or why the whole solution is built.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ChangedFile } from './newCode';
import { pathKey } from './paths';
import { foreignProject, isGlobalInput, owns, type ProjectGraph, type ProjectNode } from './projectGraph';

/** `foreshock.build.scope`. */
export type BuildScopeSetting = 'changed' | 'full';
/** `foreshock.analyzeTestProjects`. */
export type TestProjectSetting = 'changed' | 'never';

/** Why the whole solution is built with the analyzers. */
export type FullBuildReason =
  | { code: 'setting' }
  | { code: 'globalInput'; file: string }
  | { code: 'unmappedFile'; file: string }
  | { code: 'unresolved'; project: string; value: string }
  | { code: 'noMergeBase' }
  | { code: 'noProjects' }
  | { code: 'graph'; message: string }
  | { code: 'prebuildFailed'; exitCode: number | null }
  | { code: 'changedBuildFailed'; exitCode: number | null }
  | { code: 'notAnalyzed'; projects: string[] };

export interface PlannedProject {
  file: string;
  name: string;
  test: boolean;
  /** Repository-relative paths of the changed files it owns (the reason it is analyzed). */
  changedFiles: string[];
  /** 0 = builds first; projects of one layer do not depend on each other. */
  layer: number;
}

export interface BuildPlan {
  scope: 'changed' | 'full';
  reason?: FullBuildReason;
  /** Projects a full build analyzes (the solution's projects and what they reference). */
  totalProjects: number;
  /** Changed scope: the projects built with the analyzers. */
  projects: PlannedProject[];
  /** Changed scope: project files per layer, built one layer after the other. */
  layers: string[][];
  /** Changed test projects left out (`foreshock.analyzeTestProjects: never`). */
  skippedTests: PlannedProject[];
  /** Changed files that no project compiles and that cannot change the analysis, with the reason. */
  ignoredFiles: { file: string; reason: string }[];
  changedFileCount: number;
}

/** English description of a full-build reason (log; the view localizes the code). */
export function describeReason(reason: FullBuildReason): string {
  switch (reason.code) {
    case 'setting':
      return 'foreshock.build.scope is "full"';
    case 'globalInput':
      return `${reason.file} changed (it applies to every project)`;
    case 'unmappedFile':
      return `${reason.file} changed and belongs to no project of the solution`;
    case 'unresolved':
      return `${path.basename(reason.project)} has a path that cannot be resolved without MSBuild: ${reason.value}`;
    case 'noMergeBase':
      return 'there is no merge base with the base branch';
    case 'noProjects':
      return 'no project of the solution owns a changed file';
    case 'graph':
      return `the project files could not be read (${reason.message})`;
    case 'prebuildFailed':
      return `the normal build failed (exit code ${reason.exitCode ?? '?'})`;
    case 'changedBuildFailed':
      return `the build of the changed projects failed (exit code ${reason.exitCode ?? '?'})`;
    case 'notAnalyzed':
      return `the analyzers did not run for ${reason.projects.join(', ')}`;
  }
}

/** Files outside any project that cannot affect compilation or analysis of a project. */
const IGNORABLE_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.rst', '.adoc', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.bmp', '.webp', '.pdf', '.drawio',
  '.yml', '.yaml', '.ps1', '.psm1', '.psd1', '.sh', '.bash', '.cmd', '.bat', '.http', '.gitignore', '.gitattributes', '.gitmodules',
  '.dockerignore', '.mailmap', '.csv', '.docx', '.xlsx', '.pptx',
]);
const IGNORABLE_NAMES = new Set(['license', 'licence', 'notice', 'dockerfile', 'codeowners', 'authors', 'changelog', 'readme']);
/** Folders whose files never take part in a build (CI, editors, build output, the scanner's folder). */
const IGNORABLE_FOLDERS = new Set(['.github', '.azuredevops', '.gitlab', '.vscode', '.idea', '.vs', '.devcontainer', '.sonarqube', 'bin', 'obj', 'testresults', 'node_modules']);

/** Why a changed file outside every project can be left out, or undefined when it might matter. */
export function ignorableReason(relativePath: string): string | undefined {
  const parts = relativePath.split('/');
  const folder = parts.slice(0, -1).find((p) => IGNORABLE_FOLDERS.has(p.toLowerCase()));
  if (folder) {
    return `in ${folder}/`;
  }
  const name = parts[parts.length - 1].toLowerCase();
  const extension = path.extname(name);
  if (IGNORABLE_EXTENSIONS.has(extension) || IGNORABLE_EXTENSIONS.has(name) || IGNORABLE_NAMES.has(extension ? name.slice(0, -extension.length) : name)) {
    return 'not a build input';
  }
  return undefined;
}

/**
 * Topological layers of the changed projects: a project comes after every changed project it
 * reaches through references (directly or through unchanged projects), so with
 * `BuildProjectReferences=false` it compiles against outputs that are not being rewritten.
 */
export function layerProjects(graph: ProjectGraph, changed: readonly ProjectNode[], platform: NodeJS.Platform = process.platform): Map<string, number> {
  const changedKeys = new Set(changed.map((n) => pathKey(n.file, platform)));
  const reachable = new Map<string, Set<string>>();
  for (const node of changed) {
    const found = new Set<string>();
    const seen = new Set<string>([pathKey(node.file, platform)]);
    const stack = [...node.references];
    while (stack.length > 0) {
      const key = pathKey(stack.pop() as string, platform);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (changedKeys.has(key)) {
        found.add(key);
      }
      const next = graph.nodes.get(key);
      if (next) {
        stack.push(...next.references);
      }
    }
    reachable.set(pathKey(node.file, platform), found);
  }
  const layers = new Map<string, number>();
  const visiting = new Set<string>();
  const layerOf = (key: string): number => {
    const known = layers.get(key);
    if (known !== undefined) {
      return known;
    }
    if (visiting.has(key)) {
      return 0; // A reference cycle (MSBuild would refuse it): break it here.
    }
    visiting.add(key);
    let layer = 0;
    for (const dependency of reachable.get(key) ?? []) {
      layer = Math.max(layer, layerOf(dependency) + 1);
    }
    visiting.delete(key);
    layers.set(key, layer);
    return layer;
  };
  for (const key of changedKeys) {
    layerOf(key);
  }
  return layers;
}

export interface PlanInput {
  graph: ProjectGraph;
  files: readonly ChangedFile[];
  repository: string;
  testProjects: TestProjectSetting;
  platform?: NodeJS.Platform;
}

const full = (graph: ProjectGraph | undefined, reason: FullBuildReason, files: readonly ChangedFile[] = [], ignoredFiles: BuildPlan['ignoredFiles'] = []): BuildPlan => ({
  scope: 'full',
  reason,
  totalProjects: graph?.nodes.size ?? 0,
  projects: [],
  layers: [],
  skippedTests: [],
  ignoredFiles,
  changedFileCount: files.length,
});

export function fullPlan(reason: FullBuildReason, graph?: ProjectGraph, files: readonly ChangedFile[] = []): BuildPlan {
  return full(graph, reason, files);
}

/** Which projects own the changed files, in which order they build, or why everything is built. */
export function planBuild(input: PlanInput): BuildPlan {
  const { graph, files, repository } = input;
  const platform = input.platform ?? process.platform;
  const nodes = [...graph.nodes.values()];
  const owned = new Map<string, { node: ProjectNode; files: string[] }>();
  const ignoredFiles: BuildPlan['ignoredFiles'] = [];
  for (const file of files) {
    if (isGlobalInput(file.relativePath)) {
      return full(graph, { code: 'globalInput', file: file.relativePath }, files);
    }
    const owners = nodes.filter((n) => owns(n, file.path, platform));
    if (owners.length === 0) {
      const ignorable = ignorableReason(file.relativePath);
      if (ignorable) {
        ignoredFiles.push({ file: file.relativePath, reason: ignorable });
        continue;
      }
      const foreign = foreignProject(graph, file.path, repository, platform);
      if (foreign) {
        ignoredFiles.push({ file: file.relativePath, reason: `belongs to ${path.basename(foreign)}, which is not part of the solution` });
        continue;
      }
      return full(graph, { code: 'unmappedFile', file: file.relativePath }, files);
    }
    for (const node of owners) {
      const key = pathKey(node.file, platform);
      const entry = owned.get(key) ?? { node, files: [] };
      entry.files.push(file.relativePath);
      owned.set(key, entry);
    }
  }
  // Paths MSBuild would compute but this reader cannot: a changed file may belong to a project unseen,
  // or a reference (build order) may be missing.
  const upstream = new Set<string>();
  const stack = [...owned.values()].map((o) => o.node.file);
  while (stack.length > 0) {
    const key = pathKey(stack.pop() as string, platform);
    if (!upstream.has(key)) {
      upstream.add(key);
      stack.push(...(graph.nodes.get(key)?.references ?? []));
    }
  }
  for (const node of nodes) {
    const blocking = node.unresolved.find((u) => u.kind !== 'reference' || upstream.has(pathKey(node.file, platform)));
    if (blocking) {
      return full(graph, { code: 'unresolved', project: node.file, value: blocking.value }, files, ignoredFiles);
    }
  }
  const all = [...owned.values()].map(({ node, files: changed }) => ({ node, changed }));
  const kept = all.filter((p) => !(p.node.isTest && input.testProjects === 'never'));
  const layers = layerProjects(graph, kept.map((p) => p.node), platform);
  const toPlanned = (p: { node: ProjectNode; changed: string[] }): PlannedProject => ({
    file: p.node.file,
    name: p.node.name,
    test: p.node.isTest,
    changedFiles: p.changed,
    layer: layers.get(pathKey(p.node.file, platform)) ?? 0,
  });
  const projects = kept.map(toPlanned).sort((a, b) => a.layer - b.layer || a.name.localeCompare(b.name));
  if (projects.length === 0) {
    return full(graph, { code: 'noProjects' }, files, ignoredFiles);
  }
  const layerCount = Math.max(...projects.map((p) => p.layer)) + 1;
  const grouped: string[][] = Array.from({ length: layerCount }, () => []);
  for (const project of projects) {
    grouped[project.layer].push(project.file);
  }
  return {
    scope: 'changed',
    totalProjects: graph.nodes.size,
    projects,
    layers: grouped.filter((l) => l.length > 0),
    skippedTests: all.filter((p) => !kept.includes(p)).map(toPlanned),
    ignoredFiles,
    changedFileCount: files.length,
  };
}

/** MSBuild escaping of a property value or item spec (`%`, `;`, `$`, `@`, `'`, `*`, `?`). */
export function msbuildEscape(value: string): string {
  return value.replace(/[%;$@'*?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A traversal project that builds the changed projects layer by layer, the projects of one layer in
 * parallel (`BuildInParallel`, the mechanism the solution build uses), each with
 * `BuildProjectReferences=false` (references were built by the normal build before) and the
 * solution properties a solution build would set (projects may use `$(SolutionDir)`).
 */
export function traversalProject(layers: readonly (readonly string[])[], solution: string): string {
  const solutionDir = path.dirname(path.resolve(solution)) + path.sep;
  const properties = [
    'BuildProjectReferences=false',
    `SolutionDir=${msbuildEscape(solutionDir)}`,
    `SolutionPath=${msbuildEscape(path.resolve(solution))}`,
    `SolutionName=${msbuildEscape(path.basename(solution, path.extname(solution)))}`,
    `SolutionFileName=${msbuildEscape(path.basename(solution))}`,
    `SolutionExt=${msbuildEscape(path.extname(solution))}`,
  ].join(';');
  const lines = [
    '<Project DefaultTargets="Build">',
    '  <!-- Generated by Foreshock: builds the changed projects with the Sonar analyzers, dependencies first. -->',
  ];
  layers.forEach((layer, index) => {
    lines.push(`  <ItemGroup>`);
    for (const project of layer) {
      lines.push(`    <ForeshockLayer${index} Include="${xmlEscape(msbuildEscape(path.resolve(project)))}" />`);
    }
    lines.push(`  </ItemGroup>`);
  });
  lines.push('  <Target Name="Build">');
  layers.forEach((_layer, index) => {
    lines.push(`    <MSBuild Projects="@(ForeshockLayer${index})" Targets="Build" BuildInParallel="true" Properties="${xmlEscape(properties)}" />`);
  });
  lines.push('  </Target>', '</Project>', '');
  return lines.join('\n');
}

/**
 * Projects the scanner's targets saw during the build: `.sonarqube/out/<n>/ProjectInfo.xml`, with
 * whether the analyzers wrote their report (`sonar.cs.roslyn.reportFilePaths` /
 * `sonar.vbnet.roslyn.reportFilePaths` exists).
 */
export function analyzedProjects(scannerFolder: string): { project: string; analyzed: boolean }[] {
  const out = path.join(scannerFolder, 'out');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(out, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { project: string; analyzed: boolean }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(path.join(out, entry.name, 'ProjectInfo.xml'), 'utf8');
    } catch {
      continue;
    }
    const project = /<FullPath>([^<]+)<\/FullPath>/.exec(text)?.[1]?.trim();
    if (!project) {
      continue;
    }
    const reports = [...text.matchAll(/Name="sonar\.(?:cs|vbnet)\.roslyn\.reportFilePaths">([^<]*)</g)].flatMap((m) => m[1].split(/[|,]/)).map((s) => s.trim()).filter(Boolean);
    found.push({ project, analyzed: reports.some((r) => fs.existsSync(r)) });
  }
  return found;
}

/** Changed projects without an analyzer report after the build (they were not compiled with the analyzers). */
export function missingAnalyses(plan: BuildPlan, scannerFolder: string, platform: NodeJS.Platform = process.platform): string[] {
  const analyzed = new Set(analyzedProjects(scannerFolder).filter((p) => p.analyzed).map((p) => pathKey(p.project, platform)));
  return plan.projects.filter((p) => !analyzed.has(pathKey(p.file, platform))).map((p) => p.name);
}

/** What the scanner said about the incremental pull request analysis cache (begin output). */
export interface PullRequestCache {
  status: 'used' | 'empty' | 'disabled' | 'error' | 'unknown';
  unchanged?: number;
  total?: number;
  basePath?: string;
  /** The scanner's own line(s), for the log. */
  lines: string[];
}

/** Parses the scanner's `begin` output (messages of SonarScanner for .NET 5.12+, checked on 12.1). */
export function parsePullRequestCache(output: string): PullRequestCache {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/, '').trim())
    .filter((l) => /incremental pr|cache data is empty|downloading cache|using cache base path|cannot determine project base path/i.test(l));
  const result: PullRequestCache = { status: 'unknown', lines };
  const basePath = lines.map((l) => /Using cache base path:\s*(.+)$/i.exec(l)?.[1]).find(Boolean);
  if (basePath) {
    result.basePath = basePath.trim();
  }
  const stats = lines.map((l) => /Incremental PR analysis:\s*(\d+)\s+files out of\s+(\d+)\s+are unchanged/i.exec(l)).find(Boolean);
  if (stats) {
    return { ...result, status: 'used', unchanged: Number(stats[1]), total: Number(stats[2]) };
  }
  if (lines.some((l) => /cache data is empty/i.test(l))) {
    return { ...result, status: 'empty' };
  }
  if (lines.some((l) => /error occurred while retrieving the cache/i.test(l))) {
    return { ...result, status: 'error' };
  }
  if (lines.some((l) => /incremental pr analysis is disabled|was not provided|was not successfully retrieved/i.test(l))) {
    return { ...result, status: 'disabled' };
  }
  return result;
}
