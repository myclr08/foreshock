/**
 * Just enough MSBuild to know which projects own a changed file and in which order changed
 * projects must build (DESIGN.md "Build scope"). Static reading of the solution, the project files,
 * the `Directory.Build.props/targets` files above them and their explicit imports: properties first
 * (simple definitions only, like MSBuild's property pass), then items (`ProjectReference`,
 * `Compile Include/Remove`, other file items) with the final property values.
 *
 * Everything errs towards *more*: a project owning a file it does not compile only costs an extra
 * analyzed project; anything that cannot be read is reported, and the caller falls back to the full
 * build. Ported (lean) from Foreshock 0.2's `incremental/msbuild.ts`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isTestProject } from './coverage';
import { isInside, pathKey } from './paths';
import { parseSolutionText, xmlAttribute } from './solution';

export const PROJECT_EXTENSIONS = ['.csproj', '.vbproj', '.fsproj'];

/** Files MSBuild, the SDK or NuGet read implicitly for every project below them: a change rebuilds everything. */
export const GLOBAL_INPUT_NAMES = [
  'directory.build.props',
  'directory.build.targets',
  'directory.build.rsp',
  'directory.packages.props',
  'directory.solution.props',
  'directory.solution.targets',
  'global.json',
  'nuget.config',
  '.editorconfig',
  '.globalconfig',
];
const GLOBAL_INPUT_EXTENSIONS = ['.sln', '.slnx', '.slnf', '.globalconfig'];

/** Names of the implicitly imported files that are searched upwards (props before the project, targets after it). */
const IMPLICIT_PROPS = ['directory.build.props'];
const IMPLICIT_TARGETS = ['directory.build.targets'];

/** Imports rooted in these properties belong to MSBuild, the SDK or Visual Studio, not to the workspace. */
const TOOLCHAIN_PROPERTIES = /^\s*\$\((MSBuildToolsPath|MSBuildBinPath|MSBuildExtensionsPath(32|64)?|MSBuildSDKsPath|VSToolsPath|MSBuildFrameworkToolsPath|NuGetPackageRoot|MSBuildUserExtensionsPath|MSBuildProgramFiles32)\)/i;
/** `$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', ...))`: the chain of implicit files, already followed. */
const FILE_ABOVE = /\$\(\[MSBuild\]::Get(?:PathOf|DirectoryNameOf)FileAbove\(\s*['"]?([^'",)]+)/i;

const TEST_PACKAGES = /^(Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|xunit\.core|xunit\.v3\.core|NUnit|MSTest|MSTest\.TestFramework|TUnit|TUnit\.Core)$/i;

/** Item types that are not files (or are handled separately). */
const NON_FILE_ITEMS = new Set([
  'packagereference', 'packageversion', 'projectreference', 'frameworkreference', 'using', 'internalsvisibleto', 'folder', 'compile',
  'globalpackagereference', 'sdk', 'import', 'importgroup', 'property', 'propertygroup', 'itemgroup', 'target', 'project', 'assemblyattribute',
  'projectcapability', 'supportedplatform', 'service', 'bootstrapperpackage', 'trimmerrootassembly', 'choose', 'when', 'otherwise', 'itemdefinitiongroup',
  'projectextensions', 'usingtask', 'output', 'reference',
]);

export interface Unresolved {
  kind: 'reference' | 'compile' | 'import';
  value: string;
  /** The file it was found in. */
  file: string;
}

export interface ProjectNode {
  file: string;
  dir: string;
  name: string;
  sdkStyle: boolean;
  isTest: boolean;
  inSolution: boolean;
  /** Referenced project files (absolute), Conditions ignored. */
  references: string[];
  compileIncludes: RegExp[];
  compileRemoves: RegExp[];
  otherInputs: RegExp[];
  /** Imported workspace files (explicit imports, absolute; implicit Directory.Build files are global inputs). */
  imports: string[];
  enableDefaultCompileItems: boolean;
  unresolved: Unresolved[];
}

export interface ProjectGraph {
  solution: string;
  solutionDir: string;
  /** Every project reached (solution projects and what they reference), keyed by pathKey. */
  nodes: Map<string, ProjectNode>;
  /** Referenced project files that do not exist. */
  missing: string[];
}

function read(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

/** Removes `<Target>` bodies: their property groups and items run at build time, not at evaluation. */
function stripTargets(text: string): string {
  return text.replace(/<Target\b[\s\S]*?<\/Target>/gi, '');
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

function splitItems(value: string): string[] {
  return value
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** An MSBuild path (either separator works in project files on every platform), absolute. */
function resolvePath(base: string, value: string): string {
  return path.resolve(base, value.trim().replace(/[\\/]+/g, path.sep));
}

type Properties = Map<string, string | null>;

/**
 * Replaces `$(Name)` with known values (case-insensitive, like MSBuild). Undefined when a property
 * function, an item or metadata reference, or an unknown property remains.
 */
export function expandProperties(value: string, properties: ReadonlyMap<string, string | null>): string | undefined {
  if (/\$\(\[|@\(|%\(/.test(value)) {
    return undefined;
  }
  let unknown = false;
  const expanded = value.replace(/\$\(([A-Za-z_][\w.-]*)\)/g, (_whole, name: string) => {
    const known = properties.get(name.toLowerCase());
    if (known === undefined || known === null) {
      unknown = true;
      return '';
    }
    return known;
  });
  return unknown ? undefined : expanded;
}

/** Converts an absolute MSBuild glob (`**`, `*`, `?`) into a RegExp over forward-slash paths. */
export function globToRegExp(pattern: string, platform: NodeJS.Platform = process.platform): RegExp {
  const normalized = pattern.replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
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
  return new RegExp(`^${out}$`, platform === 'win32' || platform === 'darwin' ? 'i' : '');
}

function slashes(file: string): string {
  return file.replace(/\\/g, '/');
}

/** `Directory.Build.props` (or targets) in `dir` and every folder above it, outermost first. */
function implicitFilesAbove(dir: string, names: readonly string[]): string[] {
  const p = path;
  const found: string[] = [];
  let current = p.resolve(dir);
  for (;;) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(current);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (names.includes(entry.toLowerCase())) {
        found.push(p.join(current, entry));
      }
    }
    const parent = p.dirname(current);
    if (parent === current) {
      return found.reverse();
    }
    current = parent;
  }
}

interface EvalContext {
  projectFile: string;
  projectDir: string;
  solutionDir: string;
  solutionFile: string;
  platform: NodeJS.Platform;
  properties: Properties;
  unresolved: Unresolved[];
  imports: string[];
  /** Files in evaluation order (for the item pass). */
  files: { file: string; text: string }[];
  visited: Set<string>;
}

function fileProperties(file: string): [string, string][] {
  const p = path;
  return [
    ['msbuildthisfiledirectory', p.dirname(p.resolve(file)) + p.sep],
    ['msbuildthisfile', p.basename(file)],
    ['msbuildthisfilename', p.basename(file, p.extname(file))],
    ['msbuildthisfileextension', p.extname(file)],
    ['msbuildthisfilefullpath', p.resolve(file)],
  ];
}

/** Properties visible while evaluating `file` (the per-file MSBuildThisFile* values on top of the global ones). */
function scoped(properties: Properties, file: string): Properties {
  const copy = new Map(properties);
  for (const [k, v] of fileProperties(file)) {
    copy.set(k, v);
  }
  return copy;
}

/** A condition that only fills an empty property (`'$(X)' == ''`), the usual default pattern. */
function isEmptyDefault(condition: string, name: string): boolean {
  const m = /^\s*['"]\s*\$\(([\w.-]+)\)\s*['"]\s*==\s*['"]\s*['"]\s*$/.exec(condition);
  return !!m && m[1].toLowerCase() === name.toLowerCase();
}

/** The property pass over one file (in document order with its imports), recursing into resolvable imports. */
function evaluateProperties(context: EvalContext, file: string, depth = 0): void {
  const key = pathKey(file, context.platform);
  if (context.visited.has(key) || depth > 8) {
    return;
  }
  context.visited.add(key);
  const raw = read(file);
  if (raw === undefined) {
    return;
  }
  const text = stripTargets(stripComments(raw));
  context.files.push({ file, text });
  const fileDir = path.dirname(path.resolve(file));
  for (const match of text.matchAll(/<PropertyGroup\b([^>]*)>([\s\S]*?)<\/PropertyGroup>|<Import\b([^>]*?)\/?>/gi)) {
    if (match[2] !== undefined) {
      const groupCondition = xmlAttribute(match[1], 'Condition');
      for (const element of match[2].matchAll(/<([A-Za-z_][\w.-]*)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/g)) {
        const name = element[1];
        const lower = name.toLowerCase();
        const condition = xmlAttribute(element[2], 'Condition') ?? groupCondition;
        const value = expandProperties(decodeXml((element[3] ?? '').trim()), scoped(context.properties, file));
        const current = context.properties.get(lower);
        if (condition === undefined) {
          context.properties.set(lower, value ?? null);
        } else if (isEmptyDefault(condition, name)) {
          if (current === undefined || current === '') {
            context.properties.set(lower, value ?? null);
          }
        } else if (current === undefined || current !== value) {
          // Another condition: the value depends on what MSBuild would evaluate; unknown.
          context.properties.set(lower, null);
        }
      }
      continue;
    }
    const attrs = match[3] ?? '';
    const project = xmlAttribute(attrs, 'Project');
    if (!project || xmlAttribute(attrs, 'Sdk')) {
      continue;
    }
    const aboveName = FILE_ABOVE.exec(project)?.[1]?.trim().toLowerCase();
    if (aboveName && GLOBAL_INPUT_NAMES.includes(aboveName)) {
      // The chain of Directory.Build files: every one above the project is read already.
      continue;
    }
    const expanded = expandProperties(project, scoped(context.properties, file));
    if (expanded === undefined) {
      if (!TOOLCHAIN_PROPERTIES.test(project)) {
        context.unresolved.push({ kind: 'import', value: project, file });
      }
      continue;
    }
    const resolved = resolvePath(fileDir, expanded);
    if (/[*?]/.test(resolved)) {
      context.unresolved.push({ kind: 'import', value: project, file });
      continue;
    }
    if (GLOBAL_INPUT_NAMES.includes(path.basename(resolved).toLowerCase())) {
      continue;
    }
    if (fs.existsSync(resolved)) {
      context.imports.push(resolved);
      evaluateProperties(context, resolved, depth + 1);
    }
  }
}

/** Does an imported file add a test framework package without any condition (every project below it is a test project)? */
function addsTestFramework(text: string): boolean {
  for (const group of text.matchAll(/<ItemGroup\b([^>]*)>([\s\S]*?)<\/ItemGroup>/gi)) {
    if (xmlAttribute(group[1], 'Condition') !== undefined) {
      continue;
    }
    for (const item of group[2].matchAll(/<PackageReference\b([^>]*)>/gi)) {
      const include = xmlAttribute(item[1], 'Include');
      if (include && TEST_PACKAGES.test(include.trim()) && xmlAttribute(item[1], 'Condition') === undefined) {
        return true;
      }
    }
  }
  return false;
}

/** The item pass: references, compile items and other file items of every evaluated file, relative to the project folder. */
function collectItems(context: EvalContext, node: ProjectNode): void {
  for (const { file, text } of context.files) {
    const properties = scoped(context.properties, file);
    const expand = (value: string, kind: Unresolved['kind'] | undefined): string | undefined => {
      const expanded = expandProperties(value, properties);
      if (expanded === undefined) {
        if (kind) {
          context.unresolved.push({ kind, value, file });
        }
        return undefined;
      }
      return resolvePath(node.dir, expanded);
    };
    for (const match of text.matchAll(/<([A-Za-z_][\w.-]*)\b([^>]*?)\/?>/g)) {
      const lower = match[1].toLowerCase();
      const attrs = match[2];
      if (lower === 'projectreference') {
        for (const item of splitItems(xmlAttribute(attrs, 'Include') ?? '')) {
          const resolved = expand(item, 'reference');
          if (resolved) {
            node.references.push(resolved);
          }
        }
      } else if (lower === 'compile') {
        for (const item of splitItems(xmlAttribute(attrs, 'Include') ?? '')) {
          const resolved = expand(item, 'compile');
          if (resolved) {
            node.compileIncludes.push(globToRegExp(resolved, context.platform));
          }
        }
        for (const item of splitItems(xmlAttribute(attrs, 'Remove') ?? '')) {
          // An unknown Remove pattern only makes the project own more files.
          const resolved = expand(item, undefined);
          if (resolved) {
            node.compileRemoves.push(globToRegExp(resolved, context.platform));
          }
        }
      } else if (!NON_FILE_ITEMS.has(lower)) {
        for (const name of ['Include', 'Update']) {
          for (const item of splitItems(xmlAttribute(attrs, name) ?? '')) {
            if (/[\\/.]/.test(item) && !/^[a-z][\w+.-]*:\/\//i.test(item)) {
              const resolved = expand(item, undefined);
              if (resolved) {
                node.otherInputs.push(globToRegExp(resolved, context.platform));
              }
            }
          }
        }
      }
    }
    if (file !== node.file && addsTestFramework(text)) {
      node.isTest = true;
    }
    for (const match of text.matchAll(/<HintPath>([^<]+)<\/HintPath>/gi)) {
      const resolved = expand(decodeXml(match[1]), undefined);
      if (resolved) {
        node.otherInputs.push(globToRegExp(resolved, context.platform));
      }
    }
  }
}

/** Reads one project: its implicit Directory.Build files, explicit imports, properties and items. */
export function readProject(projectFile: string, solutionFile: string, inSolution: boolean, platform: NodeJS.Platform = process.platform): ProjectNode | undefined {
  const text = read(projectFile);
  if (text === undefined) {
    return undefined;
  }
  const file = path.resolve(projectFile);
  const dir = path.dirname(file);
  const solutionDir = path.dirname(path.resolve(solutionFile));
  const clean = stripComments(text);
  const properties: Properties = new Map<string, string | null>([
    ['msbuildprojectdirectory', dir],
    ['msbuildprojectname', path.basename(file, path.extname(file))],
    ['msbuildprojectfile', path.basename(file)],
    ['msbuildprojectfullpath', file],
    ['msbuildprojectextension', path.extname(file)],
    ['solutiondir', solutionDir + path.sep],
    ['solutionpath', path.resolve(solutionFile)],
    ['solutionname', path.basename(solutionFile, path.extname(solutionFile))],
    ['solutionfilename', path.basename(solutionFile)],
    ['solutionext', path.extname(solutionFile)],
  ]);
  const context: EvalContext = { projectFile: file, projectDir: dir, solutionDir, solutionFile, platform, properties, unresolved: [], imports: [], files: [], visited: new Set() };
  const sdkStyle = /<Project\b[^>]*\bSdk\s*=/i.test(clean) || /<Sdk\b[^>]*\bName\s*=/i.test(clean) || /<Import\b[^>]*\bSdk\s*=/i.test(clean);
  if (sdkStyle) {
    for (const props of implicitFilesAbove(dir, IMPLICIT_PROPS)) {
      evaluateProperties(context, props);
    }
  }
  evaluateProperties(context, file);
  if (sdkStyle) {
    for (const targets of implicitFilesAbove(dir, IMPLICIT_TARGETS)) {
      evaluateProperties(context, targets);
    }
  }
  const flag = (name: string) => context.properties.get(name);
  const node: ProjectNode = {
    file,
    dir,
    name: path.basename(file, path.extname(file)),
    sdkStyle,
    isTest: isTestProject(file, text),
    inSolution,
    references: [],
    compileIncludes: [],
    compileRemoves: [],
    otherInputs: [],
    imports: context.imports,
    enableDefaultCompileItems: flag('enabledefaultcompileitems')?.toLowerCase() !== 'false' && flag('enabledefaultitems')?.toLowerCase() !== 'false',
    unresolved: context.unresolved,
  };
  collectItems(context, node);
  return node;
}

/** The solution's projects and everything they reference (transitively). */
export function loadProjectGraph(solutionFile: string, platform: NodeJS.Platform = process.platform): ProjectGraph {
  const text = read(solutionFile);
  if (text === undefined) {
    throw new Error(`Cannot read the solution ${solutionFile}.`);
  }
  const solutionProjectFiles = parseSolutionText(solutionFile, text);
  const nodes = new Map<string, ProjectNode>();
  const missing: string[] = [];
  const missingKeys = new Set<string>();
  const solutionKeys = new Set(solutionProjectFiles.map((f) => pathKey(f, platform)));
  const queue = [...solutionProjectFiles];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const key = pathKey(file, platform);
    if (nodes.has(key) || missingKeys.has(key)) {
      continue;
    }
    const node = readProject(file, solutionFile, solutionKeys.has(key), platform);
    if (!node) {
      missing.push(file);
      missingKeys.add(key);
      continue;
    }
    nodes.set(key, node);
    queue.push(...node.references);
  }
  return { solution: path.resolve(solutionFile), solutionDir: path.dirname(path.resolve(solutionFile)), nodes, missing };
}

const SOURCE_EXTENSIONS = ['.cs', '.vb', '.fs'];

/**
 * Does the project own `file` (compile it, or read it as an input)? Files below its folder (minus
 * bin/obj; C# files minus `Compile Remove`, or only explicit ones without default items), its
 * project file and explicit imports, and files matching its explicit items (linked files).
 */
export function owns(node: ProjectNode, file: string, platform: NodeJS.Platform = process.platform): boolean {
  const key = pathKey(file, platform);
  if (key === pathKey(node.file, platform) || node.imports.some((i) => pathKey(i, platform) === key)) {
    return true;
  }
  const forward = slashes(file);
  const included = node.compileIncludes.some((r) => r.test(forward));
  if (included) {
    return true;
  }
  if (isInside(file, node.dir, platform)) {
    const relative = slashes(path.relative(node.dir, file)).toLowerCase();
    if (/^(bin|obj)\//.test(relative)) {
      return false;
    }
    if (SOURCE_EXTENSIONS.includes(path.extname(file).toLowerCase())) {
      return node.sdkStyle && node.enableDefaultCompileItems && !node.compileRemoves.some((r) => r.test(forward));
    }
    return true;
  }
  return node.otherInputs.some((r) => r.test(forward));
}

/** Is a changed file one that every project depends on (Directory.Build.props, global.json, the solution, ...)? */
export function isGlobalInput(file: string): boolean {
  const name = path.basename(file).toLowerCase();
  return GLOBAL_INPUT_NAMES.includes(name) || GLOBAL_INPUT_EXTENSIONS.includes(path.extname(name));
}

/** The project file of the innermost folder above `file` (up to `stop`) that has one, when it is not in the graph. */
export function foreignProject(graph: ProjectGraph, file: string, stop: string, platform: NodeJS.Platform = process.platform): string | undefined {
  let current = path.dirname(path.resolve(file));
  const stopKey = pathKey(path.resolve(stop), platform);
  for (;;) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(current);
    } catch {
      entries = [];
    }
    const project = entries.find((e) => PROJECT_EXTENSIONS.includes(path.extname(e).toLowerCase()));
    if (project) {
      const full = path.join(current, project);
      return graph.nodes.has(pathKey(full, platform)) ? undefined : full;
    }
    const parent = path.dirname(current);
    if (parent === current || pathKey(current, platform) === stopKey) {
      return undefined;
    }
    current = parent;
  }
}
