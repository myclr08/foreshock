import * as vscode from 'vscode';
import type { RunResultSummary } from '../core/analysis';
import { severityOf } from '../core/presentation';

/** Problems panel entries (source "Foreshock") for the code smells of the last run. */
export class SmellDiagnostics implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('foreshock');

  update(result: RunResultSummary, issueUrl: (issueKey: string) => string): void {
    this.collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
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
      diagnostic.source = 'Foreshock';
      diagnostic.code = { value: issue.rule, target: vscode.Uri.parse(issueUrl(issue.key)) };
      const list = byFile.get(issue.localPath) ?? [];
      list.push(diagnostic);
      byFile.set(issue.localPath, list);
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
