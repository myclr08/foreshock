/**
 * OpenCover report utilities: the list of source files a report covers, a line-level view for
 * comparisons, and a merge (union) of several reports.
 *
 * Sonar merges several reports itself (a line hit in any report counts as covered), so the merge
 * is not needed for analysis; it exists for local reporting and as a fallback. For Visual Studio
 * coverage XML (`dotnet-coverage`), use `dotnet-coverage merge -f xml -o out.xml a.xml b.xml`.
 */
import { childElements, element, firstChild, parseXml, serializeXml, textOf, type XmlElement } from './xml';

export type CoverageFormat = 'opencover' | 'vscoveragexml';

/**
 * Absolute source paths a report lists. Every coverlet report lists every source file of each
 * instrumented assembly (with zero hits where nothing ran), so a cached report is only valid
 * while all of these files are unchanged.
 */
export function reportSourceFiles(xml: string, format: CoverageFormat): string[] {
  const files = new Set<string>();
  const re = format === 'opencover' ? /<File\b[^>]*\bfullPath\s*=\s*"([^"]*)"/g : /<source_file\b[^>]*\bpath\s*=\s*"([^"]*)"/g;
  for (const match of xml.matchAll(re)) {
    files.add(decode(match[1]));
  }
  return [...files].sort();
}

function decode(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Does the text look like an OpenCover report (`<CoverageSession>`)? */
export function looksLikeOpenCover(head: string): boolean {
  return /<CoverageSession\b/.test(head);
}

/** Does the text look like a Visual Studio coverage XML report (`<results>` / `<CoverageDSPriv>`)? */
export function looksLikeVsCoverageXml(head: string): boolean {
  return /<(results|CoverageDSPriv)\b/.test(head) && !/<CoverageSession\b/.test(head);
}

export interface LineCoverage {
  hits: number;
  branches: number;
  coveredBranches: number;
}

/** file path → line → coverage, the way a consumer that reads sequence and branch points sees it. */
export type CoverageByLine = Map<string, Map<number, LineCoverage>>;

interface FileTable {
  byUid: Map<string, string>;
}

function fileTable(module: XmlElement): FileTable {
  const byUid = new Map<string, string>();
  for (const file of childElements(firstChild(module, 'Files') ?? element('Files'), 'File')) {
    byUid.set(file.attributes.get('uid') ?? '', file.attributes.get('fullPath') ?? '');
  }
  return { byUid };
}

function* methodsOf(module: XmlElement): Generator<{ cls: XmlElement; method: XmlElement }> {
  for (const cls of childElements(firstChild(module, 'Classes') ?? element('Classes'), 'Class')) {
    for (const method of childElements(firstChild(cls, 'Methods') ?? element('Methods'), 'Method')) {
      yield { cls, method };
    }
  }
}

function methodFile(method: XmlElement, files: FileTable): string | undefined {
  const ref = firstChild(method, 'FileRef')?.attributes.get('uid');
  return ref !== undefined ? files.byUid.get(ref) : undefined;
}

function pointFile(point: XmlElement, files: FileTable, fallback: string | undefined): string | undefined {
  const id = point.attributes.get('fileid');
  return id !== undefined ? (files.byUid.get(id) ?? fallback) : fallback;
}

function num(el: XmlElement, name: string): number {
  const value = Number(el.attributes.get(name) ?? '0');
  return Number.isFinite(value) ? value : 0;
}

/** Line-level coverage of one or more OpenCover reports (union across reports). */
export function openCoverLines(xmlTexts: readonly string[]): CoverageByLine {
  const result: CoverageByLine = new Map();
  const merged = mergeOpenCover(xmlTexts);
  const root = parseXml(merged);
  for (const module of childElements(firstChild(root, 'Modules') ?? element('Modules'), 'Module')) {
    const files = fileTable(module);
    for (const { method } of methodsOf(module)) {
      const fallback = methodFile(method, files);
      for (const sp of childElements(firstChild(method, 'SequencePoints') ?? element('SequencePoints'), 'SequencePoint')) {
        const file = pointFile(sp, files, fallback);
        if (!file) continue;
        const lines = result.get(file) ?? new Map<number, LineCoverage>();
        result.set(file, lines);
        const line = num(sp, 'sl');
        const entry = lines.get(line) ?? { hits: 0, branches: 0, coveredBranches: 0 };
        entry.hits = Math.max(entry.hits, num(sp, 'vc'));
        lines.set(line, entry);
      }
      for (const bp of childElements(firstChild(method, 'BranchPoints') ?? element('BranchPoints'), 'BranchPoint')) {
        const file = pointFile(bp, files, fallback);
        if (!file) continue;
        const lines = result.get(file) ?? new Map<number, LineCoverage>();
        result.set(file, lines);
        const line = num(bp, 'sl');
        const entry = lines.get(line) ?? { hits: 0, branches: 0, coveredBranches: 0 };
        entry.branches++;
        if (num(bp, 'vc') > 0) entry.coveredBranches++;
        lines.set(line, entry);
      }
    }
  }
  return result;
}

/** A compact, comparable form: `file:line hits>0 covered/total` per line, sorted. */
export function describeCoverage(coverage: CoverageByLine): string[] {
  const rows: string[] = [];
  for (const [file, lines] of coverage) {
    for (const [line, c] of lines) {
      rows.push(`${file}:${line} ${c.hits > 0 ? 'covered' : 'uncovered'} ${c.coveredBranches}/${c.branches}`);
    }
  }
  return rows.sort();
}

// ---------------------------------------------------------------------------------------------
// Merge

interface PointModel {
  attributes: Map<string, string>;
  file: string | undefined;
  vc: number;
}

interface MethodModel {
  element: XmlElement;
  file: string | undefined;
  sequencePoints: Map<string, PointModel>;
  branchPoints: Map<string, PointModel>;
  methodPoint?: PointModel;
}

interface ClassModel {
  fullName: string;
  methods: Map<string, MethodModel>;
}

interface ModuleModel {
  element: XmlElement;
  files: Set<string>;
  classes: Map<string, ClassModel>;
}

function spKey(file: string | undefined, sp: XmlElement): string {
  return [file ?? '', sp.attributes.get('sl'), sp.attributes.get('sc'), sp.attributes.get('el'), sp.attributes.get('ec')].join('|');
}

function bpKey(file: string | undefined, bp: XmlElement): string {
  return [file ?? '', bp.attributes.get('sl'), bp.attributes.get('offset'), bp.attributes.get('offsetend'), bp.attributes.get('path')].join('|');
}

function upsertPoint(map: Map<string, PointModel>, key: string, point: XmlElement, file: string | undefined): void {
  const existing = map.get(key);
  const vc = num(point, 'vc');
  if (existing) {
    existing.vc = Math.max(existing.vc, vc);
  } else {
    map.set(key, { attributes: new Map(point.attributes), file, vc });
  }
}

function pct(visited: number, total: number): string {
  return total === 0 ? '0' : (Math.round((visited / total) * 10000) / 100).toString();
}

function summary(seq: number, seqVisited: number, br: number, brVisited: number, extra: Record<string, number> = {}): XmlElement {
  return element('Summary', {
    numSequencePoints: seq,
    visitedSequencePoints: seqVisited,
    numBranchPoints: br,
    visitedBranchPoints: brVisited,
    sequenceCoverage: pct(seqVisited, seq),
    branchCoverage: pct(brVisited, br),
    maxCyclomaticComplexity: extra.maxCyclomaticComplexity ?? 0,
    minCyclomaticComplexity: extra.minCyclomaticComplexity ?? 0,
    visitedClasses: extra.visitedClasses ?? 0,
    numClasses: extra.numClasses ?? 0,
    visitedMethods: extra.visitedMethods ?? 0,
    numMethods: extra.numMethods ?? 0,
  });
}

/**
 * Merges OpenCover reports: union of modules (by name), files (by full path), classes, methods,
 * sequence points (by file + start/end position) and branch points (by file + line + IL offsets +
 * path), keeping the highest visit count of each point. Summaries are recomputed.
 */
export function mergeOpenCover(xmlTexts: readonly string[]): string {
  const modules = new Map<string, ModuleModel>();
  let rootAttributes = new Map<string, string>();
  for (const text of xmlTexts) {
    const root = parseXml(text);
    if (root.name !== 'CoverageSession') {
      throw new Error('Not an OpenCover report (root element is not CoverageSession).');
    }
    if (rootAttributes.size === 0) {
      rootAttributes = new Map(root.attributes);
    }
    for (const module of childElements(firstChild(root, 'Modules') ?? element('Modules'), 'Module')) {
      const name = textOf(firstChild(module, 'ModuleName')).trim() || textOf(firstChild(module, 'ModulePath')).trim();
      const key = name.toLowerCase();
      const model = modules.get(key) ?? { element: module, files: new Set<string>(), classes: new Map<string, ClassModel>() };
      modules.set(key, model);
      const files = fileTable(module);
      for (const file of files.byUid.values()) {
        model.files.add(file);
      }
      for (const { cls, method } of methodsOf(module)) {
        const fullName = textOf(firstChild(cls, 'FullName'));
        const clsModel = model.classes.get(fullName) ?? { fullName, methods: new Map<string, MethodModel>() };
        model.classes.set(fullName, clsModel);
        const methodName = textOf(firstChild(method, 'Name'));
        const file = methodFile(method, files);
        const methodModel: MethodModel = clsModel.methods.get(methodName) ?? { element: method, file, sequencePoints: new Map(), branchPoints: new Map() };
        clsModel.methods.set(methodName, methodModel);
        for (const sp of childElements(firstChild(method, 'SequencePoints') ?? element('SequencePoints'), 'SequencePoint')) {
          const spFile = pointFile(sp, files, file);
          upsertPoint(methodModel.sequencePoints, spKey(spFile, sp), sp, spFile);
        }
        for (const bp of childElements(firstChild(method, 'BranchPoints') ?? element('BranchPoints'), 'BranchPoint')) {
          const bpFile = pointFile(bp, files, file);
          upsertPoint(methodModel.branchPoints, bpKey(bpFile, bp), bp, bpFile);
        }
        const mp = firstChild(method, 'MethodPoint');
        if (mp) {
          const vc = num(mp, 'vc');
          if (methodModel.methodPoint) {
            methodModel.methodPoint.vc = Math.max(methodModel.methodPoint.vc, vc);
          } else {
            methodModel.methodPoint = { attributes: new Map(mp.attributes), file: pointFile(mp, files, file), vc };
          }
        }
      }
    }
  }
  return serializeXml(buildSession(rootAttributes, modules));
}

function buildSession(rootAttributes: Map<string, string>, modules: Map<string, ModuleModel>): XmlElement {
  const uids = new Map<string, number>();
  const uidOf = (file: string | undefined): string | undefined => {
    if (file === undefined) return undefined;
    let uid = uids.get(file);
    if (uid === undefined) {
      uid = uids.size + 1;
      uids.set(file, uid);
    }
    return String(uid);
  };
  const totals = { seq: 0, seqV: 0, br: 0, brV: 0, classes: 0, classesV: 0, methods: 0, methodsV: 0, maxCc: 0, minCc: Number.MAX_SAFE_INTEGER };
  const moduleElements: XmlElement[] = [];
  for (const model of modules.values()) {
    const m = { seq: 0, seqV: 0, br: 0, brV: 0, classes: 0, classesV: 0, methods: 0, methodsV: 0, maxCc: 0, minCc: Number.MAX_SAFE_INTEGER };
    const fileElements = [...model.files].sort().map((f) => element('File', { uid: uidOf(f) as string, fullPath: f }));
    const classElements: XmlElement[] = [];
    for (const cls of model.classes.values()) {
      const c = { seq: 0, seqV: 0, br: 0, brV: 0, methods: 0, methodsV: 0, maxCc: 0, minCc: Number.MAX_SAFE_INTEGER };
      const methodElements: XmlElement[] = [];
      for (const method of cls.methods.values()) {
        const points = [...method.sequencePoints.values()];
        const branches = [...method.branchPoints.values()];
        const seqV = points.filter((p) => p.vc > 0).length;
        const brV = branches.filter((p) => p.vc > 0).length;
        const cc = num(method.element, 'cyclomaticComplexity');
        const visited = seqV > 0 || (method.methodPoint?.vc ?? 0) > 0;
        c.seq += points.length;
        c.seqV += seqV;
        c.br += branches.length;
        c.brV += brV;
        c.methods++;
        if (visited) c.methodsV++;
        c.maxCc = Math.max(c.maxCc, cc);
        c.minCc = Math.min(c.minCc, cc);
        const attrs = new Map(method.element.attributes);
        attrs.set('visited', visited ? 'true' : 'false');
        attrs.set('sequenceCoverage', pct(seqV, points.length));
        attrs.set('branchCoverage', pct(brV, branches.length));
        const pointElement = (name: string, p: PointModel, extra?: Record<string, string>): XmlElement => {
          const a = new Map(p.attributes);
          a.set('vc', String(p.vc));
          const uid = uidOf(p.file);
          if (uid !== undefined && a.has('fileid')) a.set('fileid', uid);
          if (extra) for (const [k, v] of Object.entries(extra)) a.set(k, v);
          return { name, attributes: a, children: [] };
        };
        const spElements = points.map((p) => {
          if (!p.attributes.has('bec')) return pointElement('SequencePoint', p);
          const line = p.attributes.get('sl');
          const bev = branches.filter((b) => b.attributes.get('sl') === line && b.file === p.file && b.vc > 0).length;
          return pointElement('SequencePoint', p, { bev: String(Math.min(bev, Number(p.attributes.get('bec') ?? bev))) });
        });
        const children: XmlElement[] = [
          summary(points.length, seqV, branches.length, brV, { maxCyclomaticComplexity: cc, minCyclomaticComplexity: cc, visitedClasses: 0, numClasses: 0, visitedMethods: visited ? 1 : 0, numMethods: 1 }),
        ];
        for (const child of childElements(method.element)) {
          if (['MetadataToken', 'Name'].includes(child.name)) children.push(child);
        }
        if (method.file !== undefined) children.push(element('FileRef', { uid: uidOf(method.file) as string }));
        children.push(element('SequencePoints', {}, spElements));
        children.push(element('BranchPoints', {}, branches.map((b) => pointElement('BranchPoint', b))));
        if (method.methodPoint) children.push(pointElement('MethodPoint', method.methodPoint));
        methodElements.push({ name: 'Method', attributes: attrs, children });
      }
      const clsVisited = c.methodsV > 0;
      m.seq += c.seq;
      m.seqV += c.seqV;
      m.br += c.br;
      m.brV += c.brV;
      m.methods += c.methods;
      m.methodsV += c.methodsV;
      m.classes++;
      if (clsVisited) m.classesV++;
      m.maxCc = Math.max(m.maxCc, c.maxCc);
      m.minCc = Math.min(m.minCc, c.minCc);
      classElements.push(
        element('Class', {}, [
          summary(c.seq, c.seqV, c.br, c.brV, {
            maxCyclomaticComplexity: c.maxCc,
            minCyclomaticComplexity: c.minCc === Number.MAX_SAFE_INTEGER ? 0 : c.minCc,
            visitedClasses: clsVisited ? 1 : 0,
            numClasses: 1,
            visitedMethods: c.methodsV,
            numMethods: c.methods,
          }),
          element('FullName', {}, [cls.fullName]),
          element('Methods', {}, methodElements),
        ]),
      );
    }
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
      if (key === 'maxCc') totals.maxCc = Math.max(totals.maxCc, m.maxCc);
      else if (key === 'minCc') totals.minCc = Math.min(totals.minCc, m.minCc);
      else totals[key] += m[key];
    }
    const moduleChildren: XmlElement[] = [
      summary(m.seq, m.seqV, m.br, m.brV, {
        maxCyclomaticComplexity: m.maxCc,
        minCyclomaticComplexity: m.minCc === Number.MAX_SAFE_INTEGER ? 0 : m.minCc,
        visitedClasses: m.classesV,
        numClasses: m.classes,
        visitedMethods: m.methodsV,
        numMethods: m.methods,
      }),
    ];
    for (const child of childElements(model.element)) {
      if (['ModulePath', 'ModuleTime', 'ModuleName'].includes(child.name)) moduleChildren.push(child);
    }
    moduleChildren.push(element('Files', {}, fileElements));
    moduleChildren.push(element('Classes', {}, classElements));
    moduleElements.push({ name: 'Module', attributes: new Map(model.element.attributes), children: moduleChildren });
  }
  const session: XmlElement = { name: 'CoverageSession', attributes: rootAttributes, children: [] };
  if (!rootAttributes.has('xmlns:xsi')) {
    rootAttributes.set('xmlns:xsi', 'http://www.w3.org/2001/XMLSchema-instance');
  }
  session.children.push(
    summary(totals.seq, totals.seqV, totals.br, totals.brV, {
      maxCyclomaticComplexity: totals.maxCc,
      minCyclomaticComplexity: totals.minCc === Number.MAX_SAFE_INTEGER ? 0 : totals.minCc,
      visitedClasses: totals.classesV,
      numClasses: totals.classes,
      visitedMethods: totals.methodsV,
      numMethods: totals.methods,
    }),
    element('Modules', {}, moduleElements),
  );
  return session;
}
