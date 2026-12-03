/**
 * Just enough MSBuild understanding to know which files can influence a test project's result:
 * solutions (`.sln`, `.slnx`), project files (`ProjectReference`, `Compile Include/Remove`,
 * `Import`, test-framework detection) and the global inputs MSBuild picks up implicitly
 * (`Directory.Build.props/targets`, `Directory.Packages.props`, `global.json`, `NuGet.config`).
 *
 * Everything errs on the side of *more* files: an unnecessary input only costs a rerun, a missing
 * one could reuse stale coverage.
 */
import { promises as fsp } from 'fs';
import * as path from 'path';

export const PROJECT_EXTENSIONS = ['.csproj', '.fsproj', '.vbproj'];

/** Folders never hashed: build output, VCS/IDE state and tool caches. */
export const DEFAULT_EXCLUDED_FOLDERS = ['bin', 'obj', '.git', '.vs', '.vscode', '.idea', '.foreshock', '.sonarqube', 'testresults', 'node_modules'];

/** Files MSBuild, the SDK resolver or NuGet read implicitly from a project's folder or any folder above it. */
export const GLOBAL_INPUT_NAMES = [
  'directory.build.props',
  'directory.build.targets',
  'directory.build.rsp',
  'directory.packages.props',
  'directory.solution.props',
  'directory.solution.targets',
  'global.json',
  'nuget.config',
];

const isWindows = process.platform === 'win32';

/** Comparison key for a path (case-insensitive on Windows). */
export function pathKey(file: string): string {
  const resolved = path.resolve(file);
  return isWindows ? resolved.toLowerCase() : resolved;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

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

function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return match ? decodeXml(match[2] ?? match[3] ?? '') : undefined;
}

/** Normalizes MSBuild path separators to the platform's. */
function msbuildPath(value: string): string {
  return value.trim().replace(/[\\/]+/g, path.sep);
}

/** Replaces the well-known path properties; returns undefined when another property remains. */
export function expandProperties(value: string, properties: Record<string, string>): string | undefined {
  const expanded = value.replace(/\$\(([A-Za-z_][\w.]*)\)/g, (whole, name: string) => {
    const key = Object.keys(properties).find((k) => k.toLowerCase() === name.toLowerCase());
    return key !== undefined ? properties[key] : whole;
  });
  return /\$\(|@\(|%\(/.test(expanded) ? undefined : expanded;
}

// ---------------------------------------------------------------------------------------------
// Solutions

export interface SolutionInfo {
  file: string;
  /** Absolute project paths listed in the solution (any language), in file order. */
  projects: string[];
}

/** Projects of a `.sln` or `.slnx` file. Solution folders and non-project entries are skipped. */
export async function readSolution(solutionFile: string): Promise<SolutionInfo> {
  const text = await readText(solutionFile);
  if (text === undefined) {
    throw new Error(`Cannot read solution ${solutionFile}.`);
  }
  return { file: solutionFile, projects: parseSolutionText(solutionFile, text) };
}

export function parseSolutionText(solutionFile: string, text: string): string[] {
  const dir = path.dirname(path.resolve(solutionFile));
  const found: string[] = [];
  const add = (relative: string): void => {
    const rel = msbuildPath(relative);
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
      const p = attribute(match[1], 'Path');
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

// ---------------------------------------------------------------------------------------------
// Project files

export interface ProjectFileInfo {
  file: string;
  dir: string;
  sdkStyle: boolean;
  isTest: boolean;
  /** Absolute paths of referenced projects (Condition attributes are ignored: all are included). */
  projectReferences: string[];
  /** References that could not be resolved (unknown properties): the closure is incomplete. */
  unresolved: string[];
  /** `<Compile Include>` patterns, absolute. */
  compileIncludes: string[];
  /** `<Compile Remove>` patterns, absolute. */
  compileRemoves: string[];
  /** Other item includes that point at files (None, Content, EmbeddedResource, HintPath, ...), absolute patterns. */
  otherInputs: string[];
  /** Explicitly imported files (`<Import Project>`), absolute. */
  imports: string[];
  enableDefaultCompileItems: boolean;
}

/** Imports rooted in these properties belong to MSBuild, the SDK or Visual Studio, not to the workspace. */
const TOOLCHAIN_PROPERTIES = /^\s*\$\((MSBuildToolsPath|MSBuildBinPath|MSBuildExtensionsPath(32|64)?|MSBuildSDKsPath|VSToolsPath|MSBuildFrameworkToolsPath|NuGetPackageRoot)\)/i;

const TEST_PACKAGES = /^(Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|xunit\.core|xunit\.v3\.core|NUnit|MSTest|MSTest\.TestFramework|TUnit|TUnit\.Core)$/i;
const NON_FILE_ITEMS = new Set([
  'packagereference', 'packageversion', 'projectreference', 'frameworkreference', 'using', 'internalsvisibleto', 'folder',
  'compile', 'globalpackagereference', 'sdk', 'import', 'property', 'propertygroup', 'itemgroup', 'target', 'project',
  'assemblyattribute', 'projectcapability', 'supportedplatform', 'service', 'bootstrapperpackage', 'trimmerrootassembly',
]);

/** Test project detection: test SDK or a test framework package, `MSTest.Sdk`, or `<IsTestProject>true`. */
export function isTestProjectText(text: string): boolean {
  const clean = stripXmlComments(text);
  if (/<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(clean) || /Sdk\s*=\s*"MSTest\.Sdk/i.test(clean)) {
    return true;
  }
  for (const match of clean.matchAll(/<PackageReference\b([^>]*)>/gi)) {
    const include = attribute(match[1], 'Include');
    if (include && TEST_PACKAGES.test(include.trim())) {
      return true;
    }
  }
  return false;
}

function splitItems(value: string): string[] {
  return value
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Parses a project (or props/targets) file. `thisFileDir` is `$(MSBuildThisFileDirectory)`;
 * `projectDir` is `$(MSBuildProjectDirectory)` (they differ for imported files).
 */
export function parseProjectText(file: string, text: string, projectDir = path.dirname(path.resolve(file)), solutionDir?: string): ProjectFileInfo {
  const clean = stripXmlComments(text);
  const thisDir = path.dirname(path.resolve(file));
  const properties: Record<string, string> = {
    MSBuildThisFileDirectory: thisDir + path.sep,
    MSBuildProjectDirectory: projectDir,
    MSBuildProjectName: path.basename(file, path.extname(file)),
    MSBuildThisFileName: path.basename(file, path.extname(file)),
    MSBuildThisFile: path.basename(file),
    MSBuildThisFileFullPath: path.resolve(file),
  };
  if (solutionDir) {
    properties.SolutionDir = solutionDir + path.sep;
  }
  // Relative item paths are relative to the project being built; relative imports to the importing file.
  const resolveFrom = (base: string, value: string): string | undefined => {
    const expanded = expandProperties(value, properties);
    return expanded === undefined ? undefined : path.resolve(base, msbuildPath(expanded));
  };
  const resolve = (value: string): string | undefined => resolveFrom(projectDir, value);
  const info: ProjectFileInfo = {
    file: path.resolve(file),
    dir: projectDir,
    sdkStyle: /<Project\b[^>]*\bSdk\s*=/i.test(clean) || /<Sdk\b[^>]*\bName\s*=/i.test(clean) || /<Import\b[^>]*\bSdk\s*=/i.test(clean),
    isTest: isTestProjectText(clean),
    projectReferences: [],
    unresolved: [],
    compileIncludes: [],
    compileRemoves: [],
    otherInputs: [],
    imports: [],
    enableDefaultCompileItems: !/<EnableDefaultCompileItems>\s*false\s*<\/EnableDefaultCompileItems>/i.test(clean) && !/<EnableDefaultItems>\s*false\s*<\/EnableDefaultItems>/i.test(clean),
  };
  for (const match of clean.matchAll(/<([A-Za-z_][\w.-]*)\b([^>]*?)\/?>/g)) {
    const element = match[1];
    const lower = element.toLowerCase();
    const attrs = match[2];
    if (lower === 'projectreference') {
      for (const item of splitItems(attribute(attrs, 'Include') ?? '')) {
        const resolved = resolve(item);
        if (resolved === undefined) {
          info.unresolved.push(item);
        } else {
          info.projectReferences.push(resolved);
        }
      }
    } else if (lower === 'compile') {
      for (const item of splitItems(attribute(attrs, 'Include') ?? '')) {
        const resolved = resolve(item);
        if (resolved === undefined) {
          info.unresolved.push(item);
        } else {
          info.compileIncludes.push(resolved);
        }
      }
      for (const item of splitItems(attribute(attrs, 'Remove') ?? '')) {
        const resolved = resolve(item);
        if (resolved !== undefined) {
          info.compileRemoves.push(resolved);
        }
      }
    } else if (lower === 'import') {
      const project = attribute(attrs, 'Project');
      if (project && !attribute(attrs, 'Sdk')) {
        const resolved = resolveFrom(thisDir, project);
        if (resolved !== undefined) {
          info.imports.push(resolved);
        } else if (!TOOLCHAIN_PROPERTIES.test(project)) {
          // Imports from the SDK or MSBuild itself are part of the toolchain (covered by the settings); others are workspace files we cannot locate.
          info.unresolved.push(project);
        }
      }
    } else if (!NON_FILE_ITEMS.has(lower)) {
      for (const name of ['Include', 'Update']) {
        for (const item of splitItems(attribute(attrs, name) ?? '')) {
          if (/[\\/.]/.test(item) && !/^[a-z][\w+.-]*:\/\//i.test(item)) {
            const resolved = resolve(item);
            if (resolved !== undefined) {
              info.otherInputs.push(resolved);
            }
          }
        }
      }
    }
  }
  for (const match of clean.matchAll(/<HintPath>([^<]+)<\/HintPath>/gi)) {
    const resolved = resolve(decodeXml(match[1]));
    if (resolved !== undefined) {
      info.otherInputs.push(resolved);
    }
  }
  return info;
}

export async function readProjectFile(file: string, solutionDir?: string): Promise<ProjectFileInfo | undefined> {
  const text = await readText(file);
  return text === undefined ? undefined : parseProjectText(file, text, path.dirname(path.resolve(file)), solutionDir);
}

/** `Directory.Build.props`, `global.json`, ... in `dir` and every folder above it. */
export async function implicitInputsAbove(dir: string): Promise<string[]> {
  const found: string[] = [];
  let current = path.resolve(dir);
  for (;;) {
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(current);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (GLOBAL_INPUT_NAMES.includes(entry.toLowerCase())) {
        found.push(path.join(current, entry));
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return found;
    }
    current = parent;
  }
}

// ---------------------------------------------------------------------------------------------
// Globs and file listing

/** Converts an MSBuild glob (`**`, `*`, `?`) over an absolute path into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosix(path.resolve(pattern));
  let out = '';
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        // `**/` matches zero or more folders.
        const slash = normalized[i + 2] === '/';
        out += slash ? '(?:[^/]*/)*' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, isWindows ? 'i' : '');
}

export function isGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

/** The folder a glob is rooted at (the longest prefix without wildcards). */
function globBase(pattern: string): string {
  const parts = path.resolve(pattern).split(path.sep);
  const index = parts.findIndex((p) => /[*?]/.test(p));
  return index < 0 ? path.resolve(pattern) : parts.slice(0, index).join(path.sep) || path.sep;
}

export interface WalkOptions {
  /** Folder names (case-insensitive) never entered. */
  excludedFolders?: readonly string[];
  /** Absolute folders never entered (e.g. the cache folder). */
  excludedPaths?: readonly string[];
}

/** Every regular file under `dir`, skipping excluded folders and not following symbolic links to folders. */
export async function walkFiles(dir: string, options: WalkOptions = {}): Promise<string[]> {
  const excludedNames = new Set((options.excludedFolders ?? DEFAULT_EXCLUDED_FOLDERS).map((n) => n.toLowerCase()));
  const excludedPaths = new Set((options.excludedPaths ?? []).map(pathKey));
  const files: string[] = [];
  const visit = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!excludedNames.has(entry.name.toLowerCase()) && !excludedPaths.has(pathKey(full))) {
          await visit(full);
        }
      } else if (entry.isFile()) {
        files.push(full);
      } else if (entry.isSymbolicLink()) {
        try {
          const stat = await fsp.stat(full);
          if (stat.isFile()) {
            files.push(full);
          }
        } catch {
          // Dangling link: nothing to hash.
        }
      }
    }
  };
  await visit(path.resolve(dir));
  files.sort();
  return files;
}

/** Files matching an absolute MSBuild glob (or the file itself when it is not a glob and exists). */
export async function expandGlob(pattern: string, options: WalkOptions = {}): Promise<string[]> {
  if (!isGlob(pattern)) {
    return (await exists(pattern)) ? [path.resolve(pattern)] : [];
  }
  const regex = globToRegExp(pattern);
  const candidates = await walkFiles(globBase(pattern), options);
  return candidates.filter((f) => regex.test(toPosix(f)));
}

// ---------------------------------------------------------------------------------------------
// Project graph

export interface ProjectNode {
  info: ProjectFileInfo;
  /** Files implicitly imported from this folder and above (Directory.Build.props, global.json, ...). */
  implicitInputs: string[];
  /** ProjectReferences contributed by implicit imports (Directory.Build.props/targets). */
  implicitReferences: string[];
}

export interface ProjectGraph {
  solution: string;
  solutionDir: string;
  /** Projects listed in the solution. */
  solutionProjects: string[];
  /** Every project reached (solution projects and anything they reference), by {@link pathKey}. */
  nodes: Map<string, ProjectNode>;
  /** Referenced project files that do not exist. */
  missing: string[];
}

export async function loadProjectGraph(solutionFile: string): Promise<ProjectGraph> {
  const solution = await readSolution(solutionFile);
  const solutionDir = path.dirname(path.resolve(solutionFile));
  const nodes = new Map<string, ProjectNode>();
  const missing: string[] = [];
  const queue = [...solution.projects];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const key = pathKey(file);
    if (nodes.has(key) || missing.some((m) => pathKey(m) === key)) {
      continue;
    }
    const info = await readProjectFile(file, solutionDir);
    if (!info) {
      missing.push(file);
      continue;
    }
    const implicitInputs = await implicitInputsAbove(info.dir);
    const implicitReferences: string[] = [];
    for (const input of implicitInputs) {
      if (!/\.(props|targets)$/i.test(input)) {
        continue;
      }
      // Parsed per project: relative items and $(MSBuildProjectDirectory) depend on the project.
      const text = await readText(input);
      if (text !== undefined) {
        const parsed = parseProjectText(input, text, info.dir, solutionDir);
        implicitReferences.push(...parsed.projectReferences.filter((r) => pathKey(r) !== key));
        info.unresolved.push(...parsed.unresolved);
        info.imports.push(...parsed.imports);
        info.otherInputs.push(...parsed.otherInputs);
        info.compileIncludes.push(...parsed.compileIncludes);
      }
    }
    nodes.set(key, { info, implicitInputs, implicitReferences });
    queue.push(...info.projectReferences, ...implicitReferences);
  }
  return { solution: path.resolve(solutionFile), solutionDir, solutionProjects: solution.projects, nodes, missing };
}

/** The project and every project it references, transitively (cycles tolerated). */
export function referenceClosure(graph: ProjectGraph, project: string): { projects: ProjectNode[]; missing: string[] } {
  const seen = new Set<string>();
  const projects: ProjectNode[] = [];
  const missing: string[] = [];
  const stack = [project];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    const key = pathKey(file);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const node = graph.nodes.get(key);
    if (!node) {
      missing.push(file);
      continue;
    }
    projects.push(node);
    stack.push(...node.info.projectReferences, ...node.implicitReferences);
  }
  return { projects, missing };
}

/** Is `file` inside `dir` (or equal to it)? */
export function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface ProjectFiles {
  /** Every file that can influence the project's build output or test behavior. */
  inputs: string[];
  /** C# files compiled into the project from inside its folder (candidates for "test files"). */
  compiledSources: string[];
}

/**
 * Files belonging to a project: everything under its folder (minus excluded folders), plus
 * explicitly included files elsewhere, plus explicit imports. Nested projects' folders are part of
 * the outer folder (the SDK's default globs include them too), which only errs towards more inputs.
 */
export async function projectFiles(node: ProjectNode, options: WalkOptions = {}): Promise<ProjectFiles> {
  const info = node.info;
  const inputs = new Map<string, string>();
  const add = (file: string): void => {
    inputs.set(pathKey(file), path.resolve(file));
  };
  const underDir = await walkFiles(info.dir, options);
  underDir.forEach(add);
  add(info.file);
  const explicitCompile: string[] = [];
  for (const pattern of info.compileIncludes) {
    const files = await expandGlob(pattern, options);
    files.forEach(add);
    explicitCompile.push(...files);
  }
  for (const pattern of info.otherInputs) {
    (await expandGlob(pattern, options)).forEach(add);
  }
  for (const file of info.imports) {
    if (!isGlob(file) && (await exists(file))) {
      add(file);
    } else if (isGlob(file)) {
      (await expandGlob(file, options)).forEach(add);
    }
  }
  const removes = info.compileRemoves.map(globToRegExp);
  const compiled = new Map<string, string>();
  const isRemoved = (file: string): boolean => removes.some((r) => r.test(toPosix(file)));
  if (info.sdkStyle && info.enableDefaultCompileItems) {
    for (const file of underDir) {
      if (file.toLowerCase().endsWith('.cs') && !isRemoved(file)) {
        compiled.set(pathKey(file), file);
      }
    }
  }
  for (const file of explicitCompile) {
    if (file.toLowerCase().endsWith('.cs') && isInside(file, info.dir) && !isRemoved(file)) {
      compiled.set(pathKey(file), file);
    }
  }
  return { inputs: [...inputs.values()].sort(), compiledSources: [...compiled.values()].sort() };
}

/** Test projects of the solution. */
export function testProjects(graph: ProjectGraph): ProjectNode[] {
  return graph.solutionProjects.map((p) => graph.nodes.get(pathKey(p))).filter((n): n is ProjectNode => n !== undefined && n.info.isTest);
}
