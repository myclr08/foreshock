import * as path from 'path';
import * as vscode from 'vscode';
import type { BuildScopeSummary, ResolvedIssue, RunKind, RunResultSummary, StepId } from '../core/analysis';
import type { FullBuildReason } from '../core/buildScope';
import { formatCoverage } from '../core/coverageMetrics';
import { formatDuration } from '../core/logger';
import { describeCondition, describeLocalCondition, formatMeasure, severityOf } from '../core/presentation';
import { stepLabel } from './messages';

export interface ViewState {
  /** The last completed run of any kind. */
  last?: RunResultSummary;
  /** The last completed Full Analysis (the server's quality gate). */
  lastGate?: RunResultSummary;
  /** A later "Analyze Code Smells" replaced that pull request analysis (and its coverage) on the server. */
  gateStale?: boolean;
  lastError?: { kind: RunKind; message: string; at: number };
  running?: { kind: RunKind; step?: StepId; index?: number; count?: number };
}

export interface Node {
  label: string;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  icon?: vscode.ThemeIcon;
  children?: Node[];
  expanded?: boolean;
  command?: vscode.Command;
  resourceUri?: vscode.Uri;
  contextValue?: string;
  id?: string;
  /** Code smell nodes: the issue (Copy). */
  issue?: ResolvedIssue;
  /** File nodes of the code smells: the file's issues (Copy). */
  issues?: ResolvedIssue[];
}

export function kindLabel(kind: RunKind): string {
  switch (kind) {
    case 'coverage':
      return vscode.l10n.t('Run Tests & Check Coverage (local)');
    case 'full':
      return vscode.l10n.t('Full Analysis (Code Smells + Coverage + Quality Gate)');
    default:
      return vscode.l10n.t('Analyze Code Smells');
  }
}

/** Persisted state of 0.2 ("gate" runs were full analyses). */
export function migrateViewState(state: ViewState): ViewState {
  const fix = (result: RunResultSummary | undefined) => {
    if (result && (result.kind as string) === 'gate') {
      result.kind = 'full';
    }
  };
  fix(state.last);
  fix(state.lastGate);
  if (state.lastError && (state.lastError.kind as string) === 'gate') {
    state.lastError.kind = 'full';
  }
  return state;
}

function time(at: number): string {
  return new Date(at).toLocaleString();
}

const icon = (id: string, color?: string) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);

function gateIcon(status: string): vscode.ThemeIcon {
  if (status === 'OK') {
    return icon('pass', 'testing.iconPassed');
  }
  if (status === 'ERROR') {
    return icon('error', 'testing.iconFailed');
  }
  if (status === 'WARN') {
    return icon('warning', 'list.warningForeground');
  }
  return icon('circle-outline');
}

export function gateStatusLabel(status: string): string {
  switch (status) {
    case 'OK':
      return vscode.l10n.t('Passed');
    case 'ERROR':
      return vscode.l10n.t('Failed');
    case 'WARN':
      return vscode.l10n.t('Warning');
    default:
      return vscode.l10n.t('No quality gate');
  }
}

/** "78.3% — required ≥ 85.0% — FAILED (12 more lines to cover)" for a local coverage run. */
export function localCoverageDescription(result: RunResultSummary): string | undefined {
  const local = result.local;
  if (!local) {
    return undefined;
  }
  const primary = local.verdict.conditions.find((c) => c.metric === 'new_coverage') ?? local.verdict.conditions[0];
  const figure = formatCoverage(local.counts);
  switch (local.verdict.status) {
    case 'noRule':
      return `${figure} — ${vscode.l10n.t('no coverage rule in the quality gate')}`;
    case 'noValue':
      return `${figure} — ${vscode.l10n.t('no new lines to cover')}`;
    case 'ignored':
      return `${figure} — ${vscode.l10n.t('required {0}', describeLocalCondition(primary).required)} — ${vscode.l10n.t('ignored: small change')}`;
    case 'passed':
      return `${describeLocalCondition(primary).actual} — ${vscode.l10n.t('required {0}', describeLocalCondition(primary).required)} — ${vscode.l10n.t('PASSED')}`;
    default: {
      const failing = local.verdict.conditions.find((c) => !c.passed) ?? primary;
      const view = describeLocalCondition(failing);
      const more = failing.needed === 1 ? vscode.l10n.t('1 more line to cover') : vscode.l10n.t('{0} more lines to cover', failing.needed);
      return `${view.actual} — ${vscode.l10n.t('required {0}', view.required)} — ${vscode.l10n.t('FAILED')} (${more})`;
    }
  }
}

function lineNode(file: string, line: number, label: string, warning: boolean): Node {
  const position = new vscode.Range(line - 1, 0, line - 1, 0);
  return {
    label,
    icon: warning ? icon('warning', 'list.warningForeground') : icon('circle-slash', 'testing.iconFailed'),
    command: { command: 'vscode.open', title: vscode.l10n.t('Open'), arguments: [vscode.Uri.file(file), { selection: position, preview: true }] },
  };
}

function localCoverageNode(result: RunResultSummary): Node | undefined {
  const local = result.local;
  if (!local) {
    return undefined;
  }
  const c = local.counts;
  const children: Node[] = [];
  for (const condition of local.verdict.conditions) {
    const view = describeLocalCondition(condition);
    children.push({
      label: view.name,
      description: vscode.l10n.t('{0} (required {1})', view.actual, view.required) + (condition.needed > 0 ? ` · ${condition.needed === 1 ? vscode.l10n.t('1 more line to cover') : vscode.l10n.t('{0} more lines to cover', condition.needed)}` : ''),
      icon: condition.actualTenths === undefined ? icon('circle-slash', 'list.warningForeground') : condition.passed ? icon('pass', 'testing.iconPassed') : icon('error', 'testing.iconFailed'),
    });
  }
  if (local.verdict.status === 'noRule') {
    children.push({
      label: vscode.l10n.t('The quality gate has no condition on new-code coverage: no coverage rule applies.'),
      tooltip: local.policy.otherCoverageConditions.length > 0 ? vscode.l10n.t('Not evaluated for pull requests: {0}', local.policy.otherCoverageConditions.join(', ')) : undefined,
      icon: icon('info'),
    });
  }
  if (local.verdict.status === 'ignored') {
    children.push({
      label: vscode.l10n.t('The server ignores coverage conditions for changes with fewer than 20 new lines of code (about {0} here).', local.newLinesOfCode),
      tooltip: 'sonar.qualitygate.ignoreSmallChanges',
      icon: icon('info'),
    });
  }
  children.push(
    {
      label: vscode.l10n.t('New lines to cover'),
      description: vscode.l10n.t('{0}, uncovered {1}', c.coverableLines, c.coverableLines - c.coveredLines),
      icon: icon('symbol-ruler'),
    },
    {
      label: vscode.l10n.t('New conditions to cover'),
      description: vscode.l10n.t('{0}, uncovered {1}', c.conditions, c.conditions - c.coveredConditions),
      icon: icon('git-compare'),
    },
  );
  const files: Node[] = local.files.map((file) => ({
    label: path.basename(file.path),
    description: `${path.posix.dirname(file.relativePath) === '.' ? '' : `${path.posix.dirname(file.relativePath)} · `}${formatCoverage(file.metrics.counts)} · ${vscode.l10n.t('{0} uncovered', file.metrics.uncoveredLines.length)}`,
    tooltip: file.relativePath,
    resourceUri: vscode.Uri.file(file.path),
    children: [
      ...file.metrics.uncoveredLines.map((line) => lineNode(file.path, line, vscode.l10n.t('Line {0}: not covered', line), false)),
      ...file.metrics.partialLines.map((p) => lineNode(file.path, p.line, vscode.l10n.t('Line {0}: {1} of {2} conditions covered', p.line, p.covered, p.total), true)),
    ].sort((a, b) => Number(/\d+/.exec(a.label)?.[0]) - Number(/\d+/.exec(b.label)?.[0])),
    expanded: false,
  }));
  if (files.length > 0) {
    children.push({ label: vscode.l10n.t('Files with new code'), description: String(files.length), icon: icon('files'), children: files, expanded: true });
  }
  const gate = local.policy.gateName ? vscode.l10n.t('quality gate "{0}" on the server', local.policy.gateName) : vscode.l10n.t('the quality gate could not be read');
  children.push({ label: vscode.l10n.t('Threshold from'), description: gate, tooltip: local.policy.problem, icon: icon('server') });
  const patterns = [
    ...local.policy.exclusions.map((p) => `sonar.exclusions ${p}`),
    ...local.policy.coverageExclusions.map((p) => `sonar.coverage.exclusions ${p}`),
  ];
  children.push({
    label: vscode.l10n.t('Exclusions'),
    description: patterns.length === 0 ? vscode.l10n.t('none') : vscode.l10n.t('{0} patterns, {1} new files excluded', patterns.length, local.excluded.length),
    tooltip: [...patterns, ...local.excluded.map((e) => `${e.relativePath} (${e.pattern})`)].join('\n') || undefined,
    icon: icon('filter'),
  });
  const mode = local.includeChanges === 'committed' ? vscode.l10n.t('committed changes') : local.includeChanges === 'staged' ? vscode.l10n.t('committed and staged changes') : vscode.l10n.t('all changes, untracked files included');
  children.push({ label: vscode.l10n.t('New code'), description: mode, tooltip: `merge-base ${local.mergeBase}`, icon: icon('git-commit') });
  children.push({
    label: vscode.l10n.t('Computed locally with Sonar\'s formula; run Full Analysis for the server\'s own result.'),
    icon: icon('info'),
    command: { command: 'foreshock.fullAnalysis', title: vscode.l10n.t('Full Analysis (Code Smells + Coverage + Quality Gate)') },
  });
  const status = local.verdict.status;
  return {
    id: 'coverage',
    label: vscode.l10n.t('New-code coverage'),
    description: localCoverageDescription(result),
    icon: status === 'failed' ? icon('error', 'testing.iconFailed') : status === 'passed' || status === 'ignored' ? icon('pass', 'testing.iconPassed') : icon('info'),
    children,
    expanded: true,
  };
}

/** Why the whole solution was built with the analyzers. */
export function fullBuildReasonLabel(reason: FullBuildReason | undefined): string {
  switch (reason?.code) {
    case 'globalInput':
      return vscode.l10n.t('{0} changed (it applies to every project)', reason.file);
    case 'unmappedFile':
      return vscode.l10n.t('{0} belongs to no project of the solution', reason.file);
    case 'unresolved':
      return vscode.l10n.t('{0} uses a path Foreshock cannot resolve ({1})', path.basename(reason.project), reason.value);
    case 'noMergeBase':
      return vscode.l10n.t('no merge base with the base branch');
    case 'noProjects':
      return vscode.l10n.t('no project of the solution owns a changed file');
    case 'graph':
      return vscode.l10n.t('the project files could not be read');
    case 'prebuildFailed':
      return vscode.l10n.t('the normal build failed');
    case 'changedBuildFailed':
      return vscode.l10n.t('the build of the changed projects failed');
    case 'notAnalyzed':
      return vscode.l10n.t('the analyzers did not run for {0}', reason.projects.join(', '));
    default:
      return vscode.l10n.t('foreshock.build.scope is "full"');
  }
}

function buildScopeNode(scope: BuildScopeSummary): Node {
  if (scope.scope === 'full') {
    const label = fullBuildReasonLabel(scope.reason);
    return { label: vscode.l10n.t('Full build: {0}', label), tooltip: label, icon: icon('symbol-namespace') };
  }
  const children: Node[] = [
    ...scope.projects.map((p) => ({
      label: p.name,
      description: p.test ? vscode.l10n.t('test project') : undefined,
      tooltip: p.changedFiles.join('\n'),
      icon: icon(p.test ? 'beaker' : 'project'),
    })),
    ...scope.skippedTests.map((p) => ({
      label: p.name,
      description: vscode.l10n.t('not analyzed (foreshock.analyzeTestProjects is "never")'),
      tooltip: p.changedFiles.join('\n'),
      icon: icon('circle-slash'),
    })),
  ];
  return {
    label: vscode.l10n.t('Analyzed {0} of {1} projects (changed)', scope.projects.length, scope.totalProjects),
    tooltip: vscode.l10n.t('Only projects with changed files were built with the Sonar analyzers; the others were built normally.'),
    icon: icon('symbol-namespace'),
    children,
    expanded: false,
  };
}

function cacheNode(last: RunResultSummary): Node | undefined {
  const cache = last.pullRequestCache;
  if (!cache) {
    return undefined;
  }
  const label =
    cache.status === 'used'
      ? vscode.l10n.t('Incremental PR analysis: {0} of {1} files unchanged', cache.unchanged ?? 0, cache.total ?? 0)
      : cache.status === 'empty'
        ? vscode.l10n.t('Incremental PR analysis: the base branch has no cache on the server')
        : vscode.l10n.t('Incremental PR analysis: not used');
  return { label, tooltip: cache.lines.join('\n') || undefined, icon: icon('database') };
}

function summaryNode(state: ViewState): Node | undefined {
  const last = state.last;
  if (!last) {
    return undefined;
  }
  const children: Node[] = [
    { label: vscode.l10n.t('Branch'), description: last.pullRequest.branch, icon: icon('git-branch') },
    { label: vscode.l10n.t('Base'), description: last.pullRequest.base, icon: icon('git-merge') },
    { label: vscode.l10n.t('Pull request key'), description: last.pullRequest.key, icon: icon('git-pull-request') },
    { label: vscode.l10n.t('Project'), description: last.projectKey, icon: icon('project') },
    { label: vscode.l10n.t('Solution'), description: path.basename(last.solution), tooltip: last.solution, icon: icon('file-code') },
    { label: vscode.l10n.t('Server'), description: `${last.server.version?.raw ?? '?'} ${last.server.edition ?? ''}`.trim(), icon: icon('server') },
    { label: vscode.l10n.t('Finished'), description: `${time(last.startedAt + last.durationMs)} (${formatDuration(last.durationMs)})`, icon: icon('clock') },
  ];
  if (last.tests) {
    const t = last.tests;
    children.push({
      label: vscode.l10n.t('Tests'),
      description: vscode.l10n.t('{0} passed, {1} failed, {2} skipped', t.passed, t.failed, t.skipped),
      icon: t.failed > 0 ? icon('error', 'testing.iconFailed') : icon('beaker'),
    });
  }
  if (last.coverageTool) {
    children.push({ label: vscode.l10n.t('Coverage tool'), description: last.coverageTool, icon: icon('shield') });
  }
  if (last.buildScope) {
    children.push(buildScopeNode(last.buildScope));
  }
  const cache = cacheNode(last);
  if (cache) {
    children.push(cache);
  }
  for (const warning of last.warnings) {
    children.push({ label: warning, tooltip: warning, icon: icon('warning', 'list.warningForeground') });
  }
  return {
    id: 'summary',
    label: kindLabel(last.kind),
    description: `${last.pullRequest.branch} → ${last.pullRequest.base} · ${new Date(last.startedAt).toLocaleTimeString()}`,
    icon: icon('history'),
    children,
    expanded: false,
  };
}

function gateNode(state: ViewState): Node {
  const last = state.last;
  const gateRun = state.lastGate;
  if (!gateRun?.gate) {
    return {
      id: 'gate',
      label: vscode.l10n.t('Quality Gate'),
      description: vscode.l10n.t('not evaluated: run Full Analysis to check the gate'),
      tooltip: vscode.l10n.t('Analyze Code Smells sends no coverage, so only Full Analysis checks the quality gate.'),
      icon: icon('circle-outline'),
      command: { command: 'foreshock.fullAnalysis', title: vscode.l10n.t('Full Analysis (Code Smells + Coverage + Quality Gate)') },
    };
  }
  const gate = gateRun.gate;
  const stale = state.gateStale === true && last?.kind === 'smells';
  const children: Node[] = [];
  if (stale) {
    children.push({
      label: vscode.l10n.t('Stale: a later Analyze Code Smells replaced this analysis (and its coverage) on the server.'),
      tooltip: vscode.l10n.t('Run Full Analysis again for a current result.'),
      icon: icon('history', 'list.warningForeground'),
      command: { command: 'foreshock.fullAnalysis', title: vscode.l10n.t('Full Analysis (Code Smells + Coverage + Quality Gate)') },
    });
  }
  for (const condition of gate.conditions) {
    const view = describeCondition(condition);
    children.push({
      label: view.name,
      description: vscode.l10n.t('{0} (required {1})', view.actual, view.required),
      tooltip: `${condition.metricKey}: ${condition.actualValue ?? '—'} ${condition.comparator} ${condition.errorThreshold ?? ''} → ${condition.status}`,
      icon: view.passed ? icon('pass', 'testing.iconPassed') : view.noValue ? icon('circle-slash', 'list.warningForeground') : icon('error', 'testing.iconFailed'),
    });
  }
  if (gate.ignoredConditions) {
    children.push({
      label: vscode.l10n.t('Some conditions were ignored: the change has fewer than 20 new lines.'),
      icon: icon('info'),
    });
  }
  const measures = gateRun.measures ?? {};
  if (measures.new_lines_to_cover !== undefined) {
    children.push({
      label: vscode.l10n.t('New lines to cover'),
      description: vscode.l10n.t('{0}, uncovered {1}, coverage {2}', measures.new_lines_to_cover, measures.new_uncovered_lines ?? '—', formatMeasure('new_coverage', measures.new_coverage)),
      icon: icon('symbol-ruler'),
    });
  }
  if (measures.new_conditions_to_cover !== undefined) {
    children.push({
      label: vscode.l10n.t('New conditions to cover'),
      description: vscode.l10n.t('{0}, uncovered {1}', measures.new_conditions_to_cover, measures.new_uncovered_conditions ?? '—'),
      icon: icon('git-compare'),
    });
  }
  if (gate.conditions.length === 0) {
    children.push({ label: vscode.l10n.t('The quality gate has no conditions that apply to pull requests.'), icon: icon('info') });
  }
  return {
    id: 'gate',
    label: vscode.l10n.t('Quality Gate'),
    description: stale ? vscode.l10n.t('{0} (stale, {1})', gateStatusLabel(gate.status), new Date(gateRun.startedAt).toLocaleTimeString()) : gateStatusLabel(gate.status),
    icon: stale ? icon('history') : gateIcon(gate.status),
    children,
    expanded: true,
  };
}

function issueNode(issue: ResolvedIssue, last: RunResultSummary): Node {
  const severity = severityOf(issue, last.server.mode);
  const line = issue.line ?? issue.textRange?.startLine;
  const tooltip = new vscode.MarkdownString();
  tooltip.appendText(issue.message);
  tooltip.appendMarkdown('\n\n');
  if (issue.ruleName) {
    tooltip.appendText(issue.ruleName);
    tooltip.appendMarkdown('\n\n');
  }
  tooltip.appendText(`${issue.rule} · ${severity.label}${severity.quality ? ` · ${severity.quality}` : ''}${issue.cleanCodeAttribute ? ` · ${issue.cleanCodeAttribute}` : ''}${issue.effort ? ` · ${issue.effort}` : ''}`);
  const command: vscode.Command = { command: 'foreshock.openIssue', title: vscode.l10n.t('Open'), arguments: [issue] };
  return {
    label: line ? `${line}: ${issue.message}` : issue.message,
    description: `${issue.rule} · ${severity.label}`,
    tooltip,
    icon: severity.rank >= 4 ? icon('warning', 'list.errorForeground') : severity.rank >= 3 ? icon('warning', 'list.warningForeground') : icon('info'),
    command,
    contextValue: 'issue',
    issue,
  };
}

function smellsNode(state: ViewState): Node | undefined {
  const last = state.last;
  if (!last) {
    return undefined;
  }
  const byFile = new Map<string, ResolvedIssue[]>();
  for (const issue of last.issues) {
    const key = issue.path ?? issue.component;
    const list = byFile.get(key) ?? [];
    list.push(issue);
    byFile.set(key, list);
  }
  const files: Node[] = [...byFile.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, issues]) => ({
      label: path.posix.basename(file),
      description: `${path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file)} · ${issues.length}`,
      tooltip: file,
      resourceUri: issues[0].localPath ? vscode.Uri.file(issues[0].localPath) : undefined,
      icon: issues[0].localPath ? undefined : icon('file'),
      children: issues.map((issue) => issueNode(issue, last)),
      expanded: true,
      contextValue: 'smellFile',
      issues,
    }));
  const description = last.issuesTruncated ? vscode.l10n.t('{0} (showing {1})', last.issueTotal, last.issues.length) : String(last.issueTotal);
  return {
    id: 'smells',
    label: vscode.l10n.t('Code Smells'),
    description,
    icon: last.issueTotal > 0 ? icon('warning', 'list.warningForeground') : icon('pass', 'testing.iconPassed'),
    children: files.length > 0 ? files : [{ label: vscode.l10n.t('No code smells on the changed code.'), icon: icon('check') }],
    expanded: true,
  };
}

/** Root nodes of the Foreshock view. */
export function buildTree(state: ViewState): Node[] {
  const roots: Node[] = [];
  if (state.running) {
    const r = state.running;
    roots.push({
      id: 'running',
      label: r.step ? stepLabel(r.step) : vscode.l10n.t('Starting…'),
      description: r.index !== undefined && r.count ? `${kindLabel(r.kind)} · ${r.index + 1}/${r.count}` : kindLabel(r.kind),
      icon: icon('loading~spin'),
      command: { command: 'foreshock.cancel', title: vscode.l10n.t('Cancel') },
    });
  }
  if (state.lastError && (!state.last || state.lastError.at > state.last.startedAt)) {
    roots.push({
      id: 'error',
      label: vscode.l10n.t('Last run failed'),
      description: state.lastError.message,
      tooltip: state.lastError.message,
      icon: icon('error', 'testing.iconFailed'),
      command: { command: 'foreshock.showOutput', title: vscode.l10n.t('Show Output') },
    });
  }
  const summary = summaryNode(state);
  if (summary) {
    roots.push(summary);
  }
  if (state.last?.kind === 'coverage') {
    const coverage = localCoverageNode(state.last);
    if (coverage) {
      roots.push(coverage);
    }
    roots.push({
      id: 'note',
      label: vscode.l10n.t('Code smells are checked on the server: Analyze Code Smells or Full Analysis lists them.'),
      icon: icon('info'),
      command: { command: 'foreshock.analyzeChanges', title: vscode.l10n.t('Analyze Code Smells') },
    });
  } else if (state.last) {
    roots.push(gateNode(state));
    if (state.last.kind === 'smells') {
      roots.push({
        id: 'note',
        label: vscode.l10n.t('Analyze Code Smells sends no coverage: run Full Analysis to check the gate.'),
        tooltip: vscode.l10n.t('Both scanner commands analyze the same pull request on the server, so the later run replaces the earlier one.'),
        icon: icon('info'),
      });
    }
    const smells = smellsNode(state);
    if (smells) {
      roots.push(smells);
    }
    roots.push({
      id: 'open',
      label: vscode.l10n.t('Open in SonarQube'),
      icon: icon('link-external'),
      command: { command: 'foreshock.openInSonarQube', title: vscode.l10n.t('Open in SonarQube') },
    });
  }
  return roots;
}

export class ResultsView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: Node[] = [];

  update(state: ViewState): void {
    this.roots = buildTree(state);
    this.emitter.fire(undefined);
  }

  /** The current root nodes (integration tests). */
  get current(): readonly Node[] {
    return this.roots;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const collapsible = node.children && node.children.length > 0 ? (node.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(node.label, collapsible);
    item.description = node.description;
    item.tooltip = node.tooltip;
    item.iconPath = node.icon;
    item.command = node.command;
    item.contextValue = node.contextValue;
    if (node.resourceUri) {
      item.resourceUri = node.resourceUri;
    }
    return item;
  }

  getChildren(node?: Node): Node[] {
    return node ? (node.children ?? []) : this.roots;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
