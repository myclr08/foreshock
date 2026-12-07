import * as vscode from 'vscode';
import type { RunResultSummary } from '../core/analysis';
import { severityOf } from '../core/presentation';

/**
 * Problems panel entries (source "Foreshock") for the code smells of the last run, and optionally
 * (foreshock.coverage.showUncoveredLines) for the uncovered new lines of a local coverage run.
 */
export class SmellDiagnostics implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('foreshock');

  update(result: RunResultSummary, issueUrl: (issueKey: string) => string, showUncoveredLines = false): void {
    this.collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    const add = (file: string, diagnostic: vscode.Diagnostic) => {
      diagnostic.source = 'Foreshock';
      const list = byFile.get(file) ?? [];
      list.push(diagnostic);
      byFile.set(file, list);
    };
    if (showUncoveredLines) {
      for (const file of result.local?.files ?? []) {
        for (const line of file.metrics.uncoveredLines) {
          add(file.path, new vscode.Diagnostic(new vscode.Range(line - 1, 0, line - 1, Number.MAX_SAFE_INTEGER), vscode.l10n.t('New line not covered by tests'), vscode.DiagnosticSeverity.Information));
        }
        for (const partial of file.metrics.partialLines) {
          add(
            file.path,
            new vscode.Diagnostic(new vscode.Range(partial.line - 1, 0, partial.line - 1, Number.MAX_SAFE_INTEGER), vscode.l10n.t('New line partly covered: {0} of {1} conditions', partial.covered, partial.total), vscode.DiagnosticSeverity.Information),
          );
        }
      }
    }
    for (const issue of result.issues) {
      if (!issue.localPath) {
        continue;
      }
      const range = issue.textRange
        ? new vscode.Range(Math.max(0, issue.textRange.startLine - 1), issue.textRange.startOffset, Math.max(0, issue.textRange.endLine - 1), issue.textRange.endOffset)
        : new vscode.Range(Math.max(0, (issue.line ?? 1) - 1), 0, Math.max(0, (issue.line ?? 1) - 1), Number.MAX_SAFE_INTEGER);
      const severity = severityOf(issue, result.server.mode);
      const diagnostic = new vscode.Diagnostic(
        range,
        `${issue.message} [${severity.label}]`,
        severity.rank >= 3 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information,
      );
      diagnostic.code = { value: issue.rule, target: vscode.Uri.parse(issueUrl(issue.key)) };
      add(issue.localPath, diagnostic);
    }
    for (const [file, diagnostics] of byFile) {
      this.collection.set(vscode.Uri.file(file), diagnostics);
    }
  }

  /** Every diagnostic (integration tests). */
  all(): [vscode.Uri, readonly vscode.Diagnostic[]][] {
    const entries: [vscode.Uri, readonly vscode.Diagnostic[]][] = [];
    this.collection.forEach((uri, diagnostics) => entries.push([uri, diagnostics]));
    return entries;
  }

  clear(): void {
    this.collection.clear();
  }

  dispose(): void {
    this.collection.dispose();
  }
}
