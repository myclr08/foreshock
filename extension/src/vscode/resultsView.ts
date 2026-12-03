import * as path from 'path';
import * as vscode from 'vscode';
import type { ResolvedIssue, RunKind, RunResultSummary, StepId } from '../core/analysis';
import type { IncrementalProjectSummary } from '../core/incrementalCoverage';
import { formatDuration } from '../core/logger';
import { describeCondition, formatMeasure, severityOf } from '../core/presentation';
import { stepLabel } from './messages';

export interface ViewState {
  /** The last completed run of either kind. */
  last?: RunResultSummary;
  /** The last completed "Run Tests & Check Quality Gate" run. */
  lastGate?: RunResultSummary;
  /** A later "Analyze Changes" replaced that pull request analysis (and its coverage) on the server. */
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
}

export function kindLabel(kind: RunKind): string {
  return kind === 'gate' ? vscode.l10n.t('Run Tests & Check Quality Gate') : vscode.l10n.t('Analyze Changes');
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

function projectActionLabel(project: IncrementalProjectSummary): string {
  switch (project.action) {
    case 'reuse':
      return vscode.l10n.t('reused cached coverage');
    case 'runNewTests':
      return vscode.l10n.t('ran new tests only');
    case 'rerunProject':
      return project.escalated ? vscode.l10n.t('ran all tests (the filtered run was not enough)') : vscode.l10n.t('ran all tests');
    case 'runNewProject':
      return vscode.l10n.t('ran all tests (not cached)');
  }
}

/** "incremental — 1 project ran (3 new tests), 1 reused" for a gate run; undefined for other runs. */
export function testRunDescription(result: RunResultSummary): string | undefined {
  const summary = result.incremental;
  if (!summary) {
    return result.incrementalUnavailable ? vscode.l10n.t('full run of the solution') : undefined;
  }
  const ran = summary.projects.filter((p) => p.action !== 'reuse');
  const reused = summary.projects.length - ran.length;
  const newTests = ran.filter((p) => p.action === 'runNewTests').reduce((n, p) => n + (p.newTests?.length ?? 0), 0);
  let text = ran.length === 0 ? vscode.l10n.t('no project ran') : ran.length === 1 ? vscode.l10n.t('1 project ran') : vscode.l10n.t('{0} projects ran', ran.length);
  if (newTests > 0) {
    text += ` (${newTests === 1 ? vscode.l10n.t('1 new test') : vscode.l10n.t('{0} new tests', newTests)})`;
  }
  if (summary.mode === 'full') {
    return `${vscode.l10n.t('full')} — ${text}`;
  }
  return `${vscode.l10n.t('incremental')} — ${text}, ${vscode.l10n.t('{0} reused', reused)}`;
}

function testRunNode(result: RunResultSummary): Node | undefined {
  const description = testRunDescription(result);
  if (!description) {
    return undefined;
  }
  const summary = result.incremental;
  if (!summary) {
    return { label: vscode.l10n.t('Test run'), description, tooltip: vscode.l10n.t('Incremental coverage was not used: {0}.', result.incrementalUnavailable ?? ''), icon: icon('run-all') };
  }
  const children: Node[] = summary.projects.map((project) => {
    const lines = [project.reason, ...(project.newTests ?? []).map((t) => `+ ${t}`)];
    if (project.tests) {
      lines.push(vscode.l10n.t('{0} passed, {1} failed, {2} skipped', project.tests.passed, project.tests.failed, project.tests.skipped));
    }
    if (project.problem) {
      lines.push(project.problem);
    }
    return {
      label: project.name,
      description: project.action === 'runNewTests' && project.newTests ? `${projectActionLabel(project)} (${project.newTests.length})` : projectActionLabel(project),
      tooltip: lines.join('\n'),
      icon: project.problem ? icon('warning', 'list.warningForeground') : project.action === 'reuse' ? icon('history') : icon('beaker'),
    };
  });
  for (const removed of summary.removed) {
    children.push({ label: removed, description: vscode.l10n.t('removed from the solution: cached coverage dropped'), icon: icon('trash') });
  }
  if (!summary.committed) {
    children.push({ label: vscode.l10n.t('The coverage cache was not updated: the next run plans from the previous cache.'), icon: icon('info') });
  }
  return {
    label: vscode.l10n.t('Test run'),
    description,
    tooltip: summary.fullReason ?? description,
    icon: icon(summary.mode === 'incremental' ? 'history' : 'run-all'),
    children,
    expanded: false,
  };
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
  const testRun = testRunNode(last);
  if (testRun) {
    children.push(testRun);
  }
  if (last.coverageTool) {
    children.push({ label: vscode.l10n.t('Coverage tool'), description: last.coverageTool, icon: icon('shield') });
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
      description: vscode.l10n.t('not evaluated: run tests to check the gate'),
      tooltip: vscode.l10n.t('Analyze Changes sends no coverage, so the gate is only checked by Run Tests & Check Quality Gate.'),
      icon: icon('circle-outline'),
      command: { command: 'foreshock.runTestsAndCheckGate', title: vscode.l10n.t('Run Tests & Check Quality Gate') },
    };
  }
  const gate = gateRun.gate;
  const stale = state.gateStale === true && last?.kind === 'smells';
  const children: Node[] = [];
  if (stale) {
    children.push({
      label: vscode.l10n.t('Stale: a later Analyze Changes replaced this analysis (and its coverage) on the server.'),
      tooltip: vscode.l10n.t('Run Tests & Check Quality Gate again for a current result.'),
      icon: icon('history', 'list.warningForeground'),
      command: { command: 'foreshock.runTestsAndCheckGate', title: vscode.l10n.t('Run Tests & Check Quality Gate') },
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
  if (state.last) {
    roots.push(gateNode(state));
    if (state.last.kind === 'smells') {
      roots.push({
        id: 'note',
        label: vscode.l10n.t('Analyze Changes sends no coverage: run tests to check the gate.'),
        tooltip: vscode.l10n.t('Both commands analyze the same pull request on the server, so the later run replaces the earlier one.'),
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
