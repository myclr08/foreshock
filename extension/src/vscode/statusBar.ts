import * as vscode from 'vscode';
import { stepLabel } from './messages';
import { formatCoverage } from '../core/coverageMetrics';
import { localCoverageDescription, type ViewState } from './resultsView';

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
    } else if (state.last?.kind === 'coverage' && state.last.local) {
      const local = state.last.local;
      const status = local.verdict.status;
      const figure = formatCoverage(local.counts);
      const label =
        status === 'failed'
          ? vscode.l10n.t('Coverage failed')
          : status === 'passed'
            ? vscode.l10n.t('Coverage passed')
            : status === 'ignored'
              ? vscode.l10n.t('Coverage ignored (small change)')
              : vscode.l10n.t('Coverage');
      text = `${status === 'failed' ? '$(error)' : status === 'passed' || status === 'ignored' ? '$(pass)' : '$(info)'} ${label} · ${figure}`;
      background = status === 'failed' ? 'statusBarItem.errorBackground' : undefined;
      command = 'workbench.view.extension.foreshock';
      tooltip = `${vscode.l10n.t('Foreshock: last result. Click to open the view.')}\n${vscode.l10n.t('New-code coverage (local): {0}', localCoverageDescription(state.last) ?? figure)}`;
    } else if (state.last) {
      const smells = state.last.issueTotal;
      const smellText = smells === 0 ? vscode.l10n.t('no code smells') : vscode.l10n.t('{0} code smells', smells);
      const gate = state.last.kind === 'full' ? state.last.gate : undefined;
      if (gate) {
        const passed = gate.status === 'OK';
        text = `${passed ? '$(pass)' : '$(error)'} ${passed ? vscode.l10n.t('Gate passed') : vscode.l10n.t('Gate failed')} · ${smellText}`;
        background = passed ? undefined : 'statusBarItem.errorBackground';
      } else {
        text = `${smells === 0 ? '$(check)' : '$(warning)'} ${smellText}`;
        background = smells > 0 ? 'statusBarItem.warningBackground' : undefined;
      }
      command = 'workbench.view.extension.foreshock';
      tooltip = vscode.l10n.t('Foreshock: last result. Click to open the view.');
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
