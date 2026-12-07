import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { runAnalysis, type ResolvedIssue, type RunKind, type RunResultSummary } from './core/analysis';
import type { CoveragePolicy } from './core/localCoverage';
import { formatSmells, ruleDescriptionText } from './core/copySmells';
import { environmentHeader, LogBuffer, redactLog } from './core/diagnosticLog';
import { ForeshockError, isForeshockError } from './core/errors';
import { repositoryRoot } from './core/git';
import { maskingLogger, type Logger } from './core/logger';
import { describeCondition } from './core/presentation';
import { dotnetEnvironment, runProcess, type ProcessRunner } from './core/processRunner';
import { detectProjectKeys, type DetectedKey } from './core/projectKey';
import { discardMarker, recoverLeftoverSnapshot, type IncludeChanges } from './core/snapshot';
import { chooseSolution, findSolutions } from './core/solution';
import type { SonarClient } from './core/sonarClient';
import { ConnectionStore, type Connection } from './vscode/connection';
import { SmellDiagnostics } from './vscode/diagnostics';
import { actionTitle, presentError, stepLabel, type ActionId } from './vscode/messages';
import { buildTree, kindLabel, localCoverageDescription, migrateViewState, ResultsView, type Node, type ViewState } from './vscode/resultsView';
import { describeSettings, readSettings, type Settings } from './vscode/settings';
import { StatusBar } from './vscode/statusBar';

const STATE_KEY = 'foreshock.viewState';
const SOLUTION_KEY = 'foreshock.solution|';
const PROJECT_KEY = 'foreshock.projectKey|';

/** What the integration tests can see and drive. */
export interface ForeshockApi {
  state(): ViewState;
  tree(): Node[];
  statusText(): string;
  logText(): string;
  diagnostics(): [vscode.Uri, readonly vscode.Diagnostic[]][];
  /** Integration tests: replace the process runner. */
  testHooks: TestHooks;
  /** Integration tests: store a connection without the input boxes. */
  useConnection(serverUrl: string, token: string): Promise<void>;
}

/** Test hooks (integration tests): replace the process runner. */
export interface TestHooks {
  runProcess?: ProcessRunner;
}
const testHooks: TestHooks = {};

class Controller implements vscode.Disposable {
  private viewState: ViewState;
  private abort: AbortController | undefined;
  private knownToken: string | undefined;
  /** Project names seen in this session's runs (redacted by "Copy for sharing outside the company"). */
  private readonly identifiers = new Set<string>();
  /** Coverage threshold and exclusions per server and project, read once per session. */
  private readonly policies = new Map<string, CoveragePolicy>();
  /** Plain-text rule descriptions per server and rule, read once per session (null: none or unreadable). */
  private readonly ruleDescriptions = new Map<string, string | null>();
  readonly logger: Logger;
  readonly connection: ConnectionStore;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly channel: vscode.LogOutputChannel,
    readonly buffer: LogBuffer,
    private readonly view: ResultsView,
    readonly diagnostics: SmellDiagnostics,
    readonly statusBar: StatusBar,
  ) {
    const raw: Logger = {
      trace: (m) => channel.trace(m),
      debug: (m) => channel.debug(m),
      info: (m) => {
        channel.info(m);
        buffer.add('info', m);
      },
      warn: (m) => {
        channel.warn(m);
        buffer.add('warn', m);
      },
      error: (m) => {
        channel.error(m);
        buffer.add('error', m);
      },
    };
    this.logger = maskingLogger(raw, () => [this.knownToken]);
    this.connection = new ConnectionStore(context.secrets, this.logger);
    this.viewState = migrateViewState(context.workspaceState.get<ViewState>(STATE_KEY) ?? {});
    delete this.viewState.running;
    this.disposables.push(
      this.connection,
      this.connection.onDidChange(() => void this.refreshConnectionContext()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('foreshock.serverUrl')) {
          void this.refreshConnectionContext();
        }
      }),
    );
    void this.refreshConnectionContext();
    this.render();
  }

  get state(): ViewState {
    return this.viewState;
  }

  private render(): void {
    this.view.update(this.viewState);
    this.statusBar.update(this.viewState);
    void vscode.commands.executeCommand('setContext', 'foreshock.running', !!this.viewState.running);
    void vscode.commands.executeCommand('setContext', 'foreshock.hasResult', !!this.viewState.last);
    void vscode.commands.executeCommand('setContext', 'foreshock.hasSmells', (this.viewState.last?.issues.length ?? 0) > 0);
  }

  private persist(): void {
    const { last, lastGate, gateStale, lastError } = this.viewState;
    void this.context.workspaceState.update(STATE_KEY, { last, lastGate, gateStale, lastError });
  }

  private async refreshConnectionContext(): Promise<void> {
    const connection = await this.connection.get();
    this.knownToken = connection?.token ?? this.knownToken;
    await vscode.commands.executeCommand('setContext', 'foreshock.connected', !!connection);
  }

  /** The connection, asking for it when missing. */
  private async ensureConnection(): Promise<Connection | undefined> {
    let connection = await this.connection.get();
    if (!connection) {
      const connect = vscode.l10n.t('Connect');
      const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Connect Foreshock to your SonarQube server first (URL and a personal token, once).'), connect);
      if (choice !== connect || !(await this.connection.connectInteractively())) {
        return undefined;
      }
      connection = await this.connection.get();
    }
    this.knownToken = connection?.token;
    return connection;
  }

  private workspaceFolder(): vscode.WorkspaceFolder | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const active = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
    if (fromEditor) {
      return fromEditor;
    }
    return folders.find((f) => findSolutions(f.uri.fsPath).length > 0) ?? folders[0];
  }

  async resolveSolution(folder: vscode.WorkspaceFolder, settings: Settings, forcePick = false): Promise<string | undefined> {
    const remembered = this.context.workspaceState.get<string>(SOLUTION_KEY + folder.uri.fsPath);
    const choice = chooseSolution(folder.uri.fsPath, settings.solution, forcePick ? undefined : remembered);
    if (choice.missingSetting) {
      void vscode.window.showErrorMessage(vscode.l10n.t('foreshock.solution points to {0}, which does not exist.', choice.missingSetting));
      return undefined;
    }
    if (choice.solution && !forcePick) {
      return choice.solution;
    }
    if (choice.candidates.length === 0) {
      this.showError(new ForeshockError('noSolution', 'No solution found.'));
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      choice.candidates.map((c) => ({ label: path.basename(c), description: path.relative(folder.uri.fsPath, path.dirname(c)) || '.', solution: c })),
      { title: vscode.l10n.t('Select the solution to analyze'), ignoreFocusOut: true },
    );
    if (picked) {
      await this.context.workspaceState.update(SOLUTION_KEY + folder.uri.fsPath, picked.solution);
    }
    return picked?.solution;
  }

  async resolveProjectKey(solution: string, settings: Settings, client: SonarClient | undefined, forcePick = false): Promise<string | undefined> {
    if (settings.projectKey && !forcePick) {
      this.logger.info(`Project key ${settings.projectKey} (from foreshock.projectKey).`);
      return settings.projectKey;
    }
    const remembered = this.context.workspaceState.get<string>(PROJECT_KEY + solution);
    if (remembered && !forcePick) {
      this.logger.info(`Project key ${remembered} (chosen earlier for this solution; "Foreshock: Select SonarQube Project" changes it).`);
      return remembered;
    }
    const directory = path.dirname(solution);
    const detected = detectProjectKeys(directory, await repositoryRoot(directory));
    for (const d of detected) {
      this.logger.info(`Project key candidate ${d.key} from ${d.file} (${d.kind}).`);
    }
    if (detected.length === 1 && !forcePick) {
      return detected[0].key;
    }
    const key = await this.pickProject(detected, client);
    if (key) {
      await this.context.workspaceState.update(PROJECT_KEY + solution, key);
      this.logger.info(`Project key ${key} chosen for ${solution}.`);
    }
    return key;
  }

  private async pickProject(detected: DetectedKey[], client: SonarClient | undefined): Promise<string | undefined> {
    type Item = vscode.QuickPickItem & { key?: string };
    const quickPick = vscode.window.createQuickPick<Item>();
    quickPick.title = vscode.l10n.t('SonarQube project of this solution');
    quickPick.placeholder = client ? vscode.l10n.t('Type to search the server, or type the project key') : vscode.l10n.t('Type the project key');
    quickPick.ignoreFocusOut = true;
    const base: Item[] = detected.map((d) => ({ label: d.key, description: vscode.l10n.t('found in {0}', path.basename(d.file)), key: d.key }));
    quickPick.items = base;
    let timer: NodeJS.Timeout | undefined;
    let searchId = 0;
    quickPick.onDidChangeValue((value) => {
      if (timer) {
        clearTimeout(timer);
      }
      const typed: Item[] = value.trim() ? [{ label: value.trim(), description: vscode.l10n.t('use this key'), key: value.trim(), alwaysShow: true }] : [];
      quickPick.items = [...typed, ...base];
      if (!client || value.trim().length < 2) {
        return;
      }
      timer = setTimeout(async () => {
        const id = ++searchId;
        quickPick.busy = true;
        try {
          const hits = await client.searchProjects(value);
          if (id === searchId) {
            quickPick.items = [...typed, ...base, ...hits.filter((h) => !base.some((b) => b.key === h.key)).map((h) => ({ label: h.key, description: h.name, key: h.key, alwaysShow: true }))];
          }
        } catch (error) {
          this.logger.warn(`Project search failed: ${(error as Error).message}`);
        } finally {
          if (id === searchId) {
            quickPick.busy = false;
          }
        }
      }, 300);
    });
    const key = await new Promise<string | undefined>((resolve) => {
      quickPick.onDidAccept(() => {
        const selected = quickPick.selectedItems[0]?.key ?? (quickPick.value.trim() || undefined);
        resolve(selected);
        quickPick.hide();
      });
      quickPick.onDidHide(() => resolve(undefined));
      quickPick.show();
    });
    quickPick.dispose();
    return key;
  }

  /**
   * Repairs HEAD after an analysis that was interrupted while it pointed at a temporary snapshot
   * (VS Code closed during `end`). Asks before deleting a marker whose HEAD has moved since.
   */
  async recoverSnapshots(directories: readonly string[]): Promise<void> {
    const repositories = new Set<string>();
    for (const directory of directories) {
      const repo = await repositoryRoot(directory).catch(() => undefined);
      if (repo) {
        repositories.add(repo);
      }
    }
    for (const repo of repositories) {
      const state = await recoverLeftoverSnapshot(repo, this.logger).catch((error: Error) => {
        this.logger.warn(`Snapshot check of ${repo} failed: ${error.message}`);
        return undefined;
      });
      if (!state || state.state === 'none' || state.state === 'inUse') {
        continue;
      }
      if (state.state === 'restored') {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('An earlier Foreshock analysis was interrupted while HEAD pointed at a temporary snapshot. HEAD is back on {0} ({1}).', (state.marker.originalRef ?? state.marker.originalSha).replace(/^refs\/heads\//, ''), state.marker.originalSha.slice(0, 10)),
        );
        continue;
      }
      const remove = vscode.l10n.t('Delete Marker');
      const output = actionTitle('showOutput');
      const message =
        state.state === 'unreadable'
          ? vscode.l10n.t('Foreshock found a snapshot marker it cannot read: {0}. Check that HEAD is where you expect it, then delete the marker.', state.markerFile)
          : vscode.l10n.t(
              'An earlier Foreshock analysis was interrupted while HEAD pointed at a temporary snapshot ({0}), and HEAD has moved since (now {1}), so Foreshock changed nothing. Your branch was {2} at {3}. Check your repository, then delete the marker {4}.',
              state.marker.snapshotSha.slice(0, 10),
              state.head?.slice(0, 10) ?? '?',
              (state.marker.originalRef ?? vscode.l10n.t('a detached HEAD')).replace(/^refs\/heads\//, ''),
              state.marker.originalSha.slice(0, 10),
              state.markerFile,
            );
      const choice = await vscode.window.showWarningMessage(message, remove, output);
      if (choice === remove) {
        discardMarker(state.markerFile);
        this.logger.info(`Snapshot marker ${state.markerFile} deleted by the user.`);
      } else if (choice === output) {
        this.channel.show(true);
      }
    }
  }

  async run(kind: RunKind): Promise<RunResultSummary | undefined> {
    if (this.viewState.running) {
      void vscode.window.showInformationMessage(presentError(new ForeshockError('busy', 'busy')).message);
      return undefined;
    }
    const folder = this.workspaceFolder();
    if (!folder) {
      this.showError(new ForeshockError('noSolution', 'No workspace folder.'));
      return undefined;
    }
    const connection = await this.ensureConnection();
    if (!connection) {
      return undefined;
    }
    const settings = readSettings(folder.uri);
    const solution = await this.resolveSolution(folder, settings);
    if (!solution) {
      return undefined;
    }
    const client = this.connection.client(connection);
    const projectKey = await this.resolveProjectKey(solution, settings, client);
    if (!projectKey) {
      this.showError(new ForeshockError('noProjectKey', 'No project key.'));
      return undefined;
    }
    const policyKey = `${connection.serverUrl}|${projectKey}|${JSON.stringify(settings.scannerProperties)}`;
    await vscode.workspace.saveAll(false);
    await this.recoverSnapshots([path.dirname(solution)]);

    const abort = new AbortController();
    this.abort = abort;
    this.viewState.running = { kind };
    this.diagnostics.clear();
    this.render();

    const extensionVersion = String(this.context.extension.packageJSON.version ?? '?');
    this.logger.info('');
    this.logger.info(`═══ ${kindLabel(kind)} (${kind}) started ${new Date().toISOString()}`);
    this.logger.info(environmentHeader(extensionVersion, vscode.version));
    this.logger.info(`Settings: ${Object.entries(describeSettings(settings)).map(([k, v]) => `${k}=${v}`).join('; ')}`);
    this.logger.info(`Solution: ${solution}`);

    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Foreshock: ${kindLabel(kind)}`, cancellable: true },
        async (progress, token) => {
          token.onCancellationRequested(() => abort.abort());
          let done = 0;
          return runAnalysis(
            { kind, solution, projectKey, token: connection.token, settings, policy: this.policies.get(policyKey) },
            {
              client,
              runProcess: testHooks.runProcess ?? runProcess,
              logger: this.logger,
              onStep: (step, index, count) => {
                const increment = ((index - done) / count) * 100;
                done = index;
                progress.report({ message: `${index + 1}/${count} ${stepLabel(step)}`, increment });
                this.viewState.running = { kind, step, index, count };
                this.render();
              },
              onOutput: (line) => this.logger.info(`  │ ${line}`),
              onIdentifiers: (names) => names.forEach((n) => this.identifiers.add(n)),
              confirmOutsideFiles: async (files, mode: IncludeChanges) => {
                const proceed = vscode.l10n.t('Continue Anyway');
                const shown = files.slice(0, 10).join('\n') + (files.length > 10 ? '\n…' : '');
                const message =
                  mode === 'staged'
                    ? vscode.l10n.t('{0} changed files are neither staged nor in a commit of this branch, so they do not count as pull request changes. Stage them (git add) to include them, or set foreshock.includeChanges to "all".', files.length)
                    : vscode.l10n.t('{0} changed files are not in any commit of this branch. With foreshock.includeChanges set to "committed", only committed changes count as the pull request: commit them first (no push needed) to include them.', files.length);
                const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: shown }, proceed);
                return choice === proceed;
              },
            },
            abort.signal,
          );
        },
      );
      if (result.local) {
        this.policies.set(policyKey, result.local.policy);
      }
      this.accept(result, settings.showUncoveredLines);
      void this.announce(result);
      return result;
    } catch (error) {
      const failure = isForeshockError(error) ? error : new ForeshockError('scannerFailed', (error as Error).message, ['?', (error as Error).message]);
      if (!isForeshockError(error)) {
        this.logger.error(`Unexpected: ${(error as Error).stack ?? String(error)}`);
      }
      if (failure.code !== 'cancelled') {
        this.viewState.lastError = { kind, message: presentError(failure).message, at: Date.now() };
        this.persist();
      } else {
        this.logger.info('Run cancelled.');
      }
      this.showError(failure, { solution, baseBranch: settings.baseBranch });
      return undefined;
    } finally {
      this.abort = undefined;
      delete this.viewState.running;
      this.render();
      // A HEAD that could not be restored (it moved during the analysis) is reported now.
      await this.recoverSnapshots([path.dirname(solution)]);
    }
  }

  /**
   * New result: the gate of a Full Analysis stays visible, marked stale once Analyze Code Smells
   * replaces that analysis on the server. A local coverage run changes nothing on the server.
   */
  accept(result: RunResultSummary, showUncoveredLines = false): void {
    const sameAnalysis = (other: RunResultSummary | undefined) => !!other && other.projectKey === result.projectKey && other.pullRequest.key === result.pullRequest.key && other.serverUrl === result.serverUrl;
    if (result.kind === 'full') {
      this.viewState.lastGate = result;
      this.viewState.gateStale = false;
    } else if (result.kind === 'smells') {
      if (sameAnalysis(this.viewState.lastGate)) {
        this.viewState.gateStale = true;
      } else {
        delete this.viewState.lastGate;
        delete this.viewState.gateStale;
      }
    }
    this.viewState.last = result;
    delete this.viewState.lastError;
    this.persist();
    this.diagnostics.update(result, (key) => `${result.serverUrl}/project/issues?id=${encodeURIComponent(result.projectKey)}&pullRequest=${encodeURIComponent(result.pullRequest.key)}&open=${encodeURIComponent(key)}`, showUncoveredLines);
    this.render();
  }

  private async announce(result: RunResultSummary): Promise<void> {
    const open = vscode.l10n.t('Open in SonarQube');
    const show = vscode.l10n.t('Show Results');
    const smells = result.issueTotal === 0 ? vscode.l10n.t('no code smells on your changes') : vscode.l10n.t('{0} code smells on your changes', result.issueTotal);
    const tests = result.tests ? ` ${vscode.l10n.t('Tests: {0} passed, {1} failed, {2} skipped.', result.tests.passed, result.tests.failed, result.tests.skipped)}` : '';
    let choice: string | undefined;
    if (result.kind === 'coverage' && result.local) {
      const text = `${vscode.l10n.t('New-code coverage (local): {0}', localCoverageDescription(result) ?? '')}.${tests}`;
      choice = result.local.verdict.status === 'failed' ? await vscode.window.showWarningMessage(text, show) : await vscode.window.showInformationMessage(text, show);
    } else if (result.kind === 'full' && result.gate) {
      const failed = result.gate.conditions.filter((c) => c.status === 'ERROR').map((c) => {
        const view = describeCondition(c);
        return `${view.name} ${view.actual} (${view.required})`;
      });
      if (result.gate.status === 'ERROR') {
        choice = await vscode.window.showWarningMessage(vscode.l10n.t('Quality gate failed: {0}. {1}.', failed.join(', '), smells) + tests, show, open);
      } else {
        choice = await vscode.window.showInformationMessage(vscode.l10n.t('Quality gate passed; {0}.', smells) + tests, show, open);
      }
    } else {
      choice = await vscode.window.showInformationMessage(`${smells.charAt(0).toUpperCase()}${smells.slice(1)}.`, show, open);
    }
    if (choice === open) {
      await this.openInSonarQube();
    } else if (choice === show) {
      await vscode.commands.executeCommand('workbench.view.extension.foreshock');
    }
  }

  showError(error: ForeshockError, context: { solution?: string; baseBranch?: string } = {}): void {
    const presentation = presentError(error);
    if (error.code === 'cancelled') {
      void vscode.window.showInformationMessage(presentation.message);
      return;
    }
    const actions = presentation.actions.includes('showOutput') ? presentation.actions : [...presentation.actions, 'showOutput' as ActionId];
    void vscode.window.showErrorMessage(`Foreshock: ${presentation.message}`, ...actions.map(actionTitle)).then((choice) => {
      const action = actions.find((a) => actionTitle(a) === choice);
      if (action) {
        void this.perform(action, context);
      }
    });
  }

  private async perform(action: ActionId, context: { solution?: string; baseBranch?: string }): Promise<void> {
    switch (action) {
      case 'connect':
        await vscode.commands.executeCommand('foreshock.connect');
        return;
      case 'installScanner':
        await this.installScanner();
        return;
      case 'scannerPathSetting':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'foreshock.scannerPath');
        return;
      case 'tokenTransportSetting':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'foreshock.tokenTransport');
        return;
      case 'selectProject':
        await vscode.commands.executeCommand('foreshock.selectProject');
        return;
      case 'showOutput':
        this.channel.show(true);
        return;
      case 'copyLog':
        await this.copyDiagnosticLog();
        return;
      case 'restore':
        if (context.solution) {
          const terminal = vscode.window.createTerminal({ name: 'Foreshock: restore', cwd: path.dirname(context.solution) });
          terminal.show();
          terminal.sendText(`${readSettings().dotnetPath === 'dotnet' ? 'dotnet' : `"${readSettings().dotnetPath}"`} restore "${context.solution}"`);
        }
        return;
      case 'fetchBase':
        if (context.solution && context.baseBranch) {
          const terminal = vscode.window.createTerminal({ name: 'Foreshock: git fetch', cwd: path.dirname(context.solution) });
          terminal.show();
          terminal.sendText(`git fetch origin ${context.baseBranch}`);
        }
        return;
    }
  }

  cancel(): void {
    if (this.abort) {
      this.logger.info('Cancelling: killing the running process tree.');
      this.abort.abort();
    }
  }

  async openInSonarQube(): Promise<void> {
    const url = this.viewState.last?.pullRequestUrl;
    if (url) {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }
  }

  async openIssue(issue: ResolvedIssue | undefined): Promise<void> {
    if (!issue) {
      return;
    }
    if (issue.localPath) {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(issue.localPath));
      const range = issue.textRange
        ? new vscode.Range(Math.max(0, issue.textRange.startLine - 1), issue.textRange.startOffset, Math.max(0, issue.textRange.endLine - 1), issue.textRange.endOffset)
        : new vscode.Range(Math.max(0, (issue.line ?? 1) - 1), 0, Math.max(0, (issue.line ?? 1) - 1), 0);
      await vscode.window.showTextDocument(document, { selection: range, preview: true });
      return;
    }
    const last = this.viewState.last;
    if (last) {
      await vscode.env.openExternal(vscode.Uri.parse(`${last.serverUrl}/project/issues?id=${encodeURIComponent(last.projectKey)}&pullRequest=${encodeURIComponent(last.pullRequest.key)}&open=${encodeURIComponent(issue.key)}`));
    }
  }

  /**
   * Copies code smells as Markdown for an AI assistant: all of the last run, one file's (file node)
   * or one (issue node).
   */
  async copySmells(target?: Node): Promise<void> {
    const last = this.viewState.last;
    const issues = target?.issue ? [target.issue] : (target?.issues ?? last?.issues ?? []);
    if (!last || issues.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('There are no code smells to copy. Run Analyze Code Smells first.'));
      return;
    }
    const settings = readSettings(this.workspaceFolder()?.uri);
    let descriptions: Map<string, string> | undefined;
    if (settings.copyRuleDescriptions) {
      descriptions = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Reading the rule descriptions…') }, () =>
        this.readRuleDescriptions(last.serverUrl, [...new Set(issues.map((i) => i.rule))]),
      );
    }
    const text = formatSmells(issues, {
      branch: last.pullRequest.branch,
      base: last.pullRequest.base,
      mode: last.server.mode,
      repository: last.repository,
      total: target ? undefined : last.issueTotal,
      stamps: last.sourceStamps,
      ruleDescriptions: descriptions,
      readFile: (file) => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return undefined;
        }
      },
    });
    await vscode.env.clipboard.writeText(text);
    this.logger.info(`Copied ${issues.length} code smell(s) (${text.length} characters${descriptions ? `, ${descriptions.size} rule description(s)` : ''}).`);
    void vscode.window.showInformationMessage(issues.length === 1 ? vscode.l10n.t('Copied 1 code smell.') : vscode.l10n.t('Copied {0} code smells.', issues.length));
  }

  /** `api/rules/show` per rule, cached for the session; failures are logged and leave the rule out. */
  private async readRuleDescriptions(serverUrl: string, rules: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const connection = await this.connection.get();
    const client = connection && connection.serverUrl === serverUrl ? this.connection.client(connection) : undefined;
    for (const rule of rules) {
      const key = `${serverUrl}|${rule}`;
      if (!this.ruleDescriptions.has(key) && client) {
        try {
          const details = await client.ruleDetails(rule);
          this.ruleDescriptions.set(key, ruleDescriptionText(details.sections, details.htmlDesc) ?? null);
        } catch (error) {
          this.logger.warn(`Rule description of ${rule} could not be read: ${(error as Error).message}`);
        }
      }
      const text = this.ruleDescriptions.get(key);
      if (text) {
        result.set(rule, text);
      }
    }
    return result;
  }

  async installScanner(): Promise<void> {
    const settings = readSettings();
    const args = ['tool', 'install', '--global', 'dotnet-sonarscanner'];
    this.logger.info(`> ${settings.dotnetPath} ${args.join(' ')}`);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Installing SonarScanner for .NET…') }, () =>
      (testHooks.runProcess ?? runProcess)({ command: settings.dotnetPath, args, cwd: os.homedir(), env: dotnetEnvironment(), onLine: (line) => this.logger.info(`  │ ${line}`), timeoutMs: 300000 }),
    );
    if (result.exitCode === 0 || /already installed/i.test(result.output)) {
      void vscode.window.showInformationMessage(vscode.l10n.t('SonarScanner for .NET is installed. If a new terminal cannot find it, restart VS Code (the tools folder joins PATH on the next start).'));
      return;
    }
    const setPath = actionTitle('scannerPathSetting');
    const output = actionTitle('showOutput');
    const choice = await vscode.window.showErrorMessage(
      vscode.l10n.t('Installing the scanner failed (NuGet may be blocked). Download the SonarScanner for .NET zip (.NET version), unzip it and set foreshock.scannerPath to the folder.'),
      setPath,
      output,
    );
    if (choice === setPath) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'foreshock.scannerPath');
    } else if (choice === output) {
      this.channel.show(true);
    }
  }

  async copyDiagnosticLog(): Promise<void> {
    const tokenOnly = { label: vscode.l10n.t('Copy (token removed)'), detail: vscode.l10n.t('For yourself or your team: the server URL, project key, branches and paths stay.') };
    const redacted = {
      label: vscode.l10n.t('Copy for sharing outside the company'),
      detail: vscode.l10n.t('Also replaces the server URL, project and pull request keys, branch names, local paths and user name with placeholders.'),
    };
    const choice = await vscode.window.showQuickPick([tokenOnly, redacted], { title: vscode.l10n.t('Copy Diagnostic Log'), ignoreFocusOut: true });
    if (!choice) {
      return;
    }
    const connection = await this.connection.get();
    const settings = readSettings(this.workspaceFolder()?.uri);
    const last = this.viewState.last ?? this.viewState.lastGate;
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const identifying =
      choice === redacted
        ? {
            serverUrl: connection?.serverUrl ?? settings.serverUrl,
            projectKey: last?.projectKey ?? settings.projectKey,
            pullRequestKey: last?.pullRequest.key,
            branches: last ? [last.pullRequest.branch] : [],
            paths: [...folders, ...(last ? [path.dirname(last.solution), last.repository] : []), os.homedir(), os.tmpdir()],
            userName: safeUserName(),
            names: [...this.identifiers],
          }
        : undefined;
    const header = environmentHeader(String(this.context.extension.packageJSON.version ?? '?'), vscode.version, {
      server: `${last?.server.version?.raw ?? '?'} ${last?.server.edition ?? ''} ${last?.server.mode ?? ''}`.trim(),
      ...describeSettings(settings),
    });
    const text = redactLog(`${header}\n\n${this.buffer.text}`, { secrets: [connection?.token, this.knownToken], identifying });
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(vscode.l10n.t('Diagnostic log copied ({0} lines).', text.split('\n').length));
  }

  async selectProject(): Promise<void> {
    const folder = this.workspaceFolder();
    if (!folder) {
      return;
    }
    const settings = readSettings(folder.uri);
    const solution = await this.resolveSolution(folder, settings);
    if (!solution) {
      return;
    }
    if (settings.projectKey) {
      void vscode.window.showInformationMessage(vscode.l10n.t('foreshock.projectKey is set to "{0}" in the settings; it takes precedence over a selection.', settings.projectKey));
    }
    const connection = await this.connection.get();
    this.knownToken = connection?.token ?? this.knownToken;
    await this.resolveProjectKey(solution, settings, connection ? this.connection.client(connection) : undefined, true);
  }

  async selectSolution(): Promise<void> {
    const folder = this.workspaceFolder();
    if (folder) {
      await this.resolveSolution(folder, readSettings(folder.uri), true);
    }
  }

  async disconnect(): Promise<void> {
    await this.connection.forget();
    this.logger.info('Disconnected: the token was removed from the keychain.');
    void vscode.window.showInformationMessage(vscode.l10n.t('Foreshock forgot the token. Connect again to analyze.'));
  }

  dispose(): void {
    this.abort?.abort();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

function safeUserName(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

export function activate(context: vscode.ExtensionContext): ForeshockApi {
  const channel = vscode.window.createOutputChannel('Foreshock', { log: true });
  const buffer = new LogBuffer(20000);
  const view = new ResultsView();
  const diagnostics = new SmellDiagnostics();
  const statusBar = new StatusBar();
  const controller = new Controller(context, channel, buffer, view, diagnostics, statusBar);
  const treeView = vscode.window.createTreeView('foreshock.results', { treeDataProvider: view, showCollapseAll: true });

  context.subscriptions.push(
    channel,
    view,
    treeView,
    diagnostics,
    statusBar,
    controller,
    vscode.commands.registerCommand('foreshock.connect', async () => {
      await controller.connection.connectInteractively();
    }),
    vscode.commands.registerCommand('foreshock.disconnect', () => controller.disconnect()),
    vscode.commands.registerCommand('foreshock.analyzeChanges', () => controller.run('smells')),
    vscode.commands.registerCommand('foreshock.runTestsAndCheckGate', () => controller.run('coverage')),
    vscode.commands.registerCommand('foreshock.fullAnalysis', () => controller.run('full')),
    vscode.commands.registerCommand('foreshock.cancel', () => controller.cancel()),
    vscode.commands.registerCommand('foreshock.selectProject', () => controller.selectProject()),
    vscode.commands.registerCommand('foreshock.selectSolution', () => controller.selectSolution()),
    vscode.commands.registerCommand('foreshock.openInSonarQube', () => controller.openInSonarQube()),
    vscode.commands.registerCommand('foreshock.installScanner', () => controller.installScanner()),
    vscode.commands.registerCommand('foreshock.showOutput', () => channel.show(true)),
    vscode.commands.registerCommand('foreshock.copyDiagnosticLog', () => controller.copyDiagnosticLog()),
    vscode.commands.registerCommand('foreshock.openIssue', (issue: ResolvedIssue) => controller.openIssue(issue)),
    vscode.commands.registerCommand('foreshock.copySmells', () => controller.copySmells()),
    vscode.commands.registerCommand('foreshock.copyFileSmells', (node?: Node) => controller.copySmells(node?.issues ? node : undefined)),
    vscode.commands.registerCommand('foreshock.copyIssue', (node?: Node) => controller.copySmells(node?.issue ? node : undefined)),
  );

  void controller.recoverSnapshots((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));

  return {
    state: () => controller.state,
    tree: () => buildTree(controller.state),
    statusText: () => statusBar.text,
    logText: () => buffer.text,
    diagnostics: () => diagnostics.all(),
    testHooks,
    useConnection: (serverUrl, token) => controller.connection.save(serverUrl, token),
  };
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
