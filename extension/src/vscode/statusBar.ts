import * as vscode from 'vscode';
import { stepLabel } from './messages';
import { testRunDescription, type ViewState } from './resultsView';

/** Status bar item: running step (click cancels), or the last result (click opens the view). */
export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  /** The text last shown (integration tests). */
  text = '';

  constructor() {
    this.item = vscode.window.createStatusBarItem('foreshock.status', vscode.StatusBarAlignment.Left, 49);
    this.item.name = 'Foreshock';
    this.update({});
    this.item.show();
  }

  update(state: ViewState): void {
    let text: string;
    let background: string | undefined;
    let command: string;
    let tooltip: string;
    if (state.running) {
      const r = state.running;
      const progress = r.index !== undefined && r.count ? ` (${r.index + 1}/${r.count})` : '';
      text = `$(loading~spin) ${r.step ? stepLabel(r.step) : vscode.l10n.t('Starting…')}${progress}`;
      command = 'foreshock.cancel';
      tooltip = vscode.l10n.t('Foreshock is running. Click to cancel.');
    } else if (state.lastError && (!state.last || state.lastError.at > state.last.startedAt)) {
      text = `$(error) ${vscode.l10n.t('Foreshock failed')}`;
      background = 'statusBarItem.errorBackground';
      command = 'foreshock.showOutput';
      tooltip = state.lastError.message;
    } else if (state.last) {
      const smells = state.last.issueTotal;
      const smellText = smells === 0 ? vscode.l10n.t('no code smells') : vscode.l10n.t('{0} code smells', smells);
      const gate = state.last.kind === 'gate' ? state.last.gate : undefined;
      const testRun = state.last.kind === 'gate' ? testRunDescription(state.last) : undefined;
      if (gate) {
        const passed = gate.status === 'OK';
        const incremental = state.last.incremental?.mode === 'incremental' ? ` · ${vscode.l10n.t('incremental')}` : '';
        text = `${passed ? '$(pass)' : '$(error)'} ${passed ? vscode.l10n.t('Gate passed') : vscode.l10n.t('Gate failed')} · ${smellText}${incremental}`;
        background = passed ? undefined : 'statusBarItem.errorBackground';
      } else {
        text = `${smells === 0 ? '$(check)' : '$(warning)'} ${smellText}`;
        background = smells > 0 ? 'statusBarItem.warningBackground' : undefined;
      }
      command = 'workbench.view.extension.foreshock';
      tooltip = vscode.l10n.t('Foreshock: last result. Click to open the view.') + (testRun ? `\n${vscode.l10n.t('Tests: {0}.', testRun)}` : '');
    } else {
      text = '$(shield) Foreshock';
      command = 'workbench.view.extension.foreshock';
      tooltip = vscode.l10n.t('Foreshock: analyze your changes with SonarQube before the pull request.');
    }
    this.text = text;
    this.item.text = text;
    this.item.command = command;
    this.item.tooltip = tooltip;
    this.item.backgroundColor = background ? new vscode.ThemeColor(background) : undefined;
  }

  dispose(): void {
    this.item.dispose();
  }
}
