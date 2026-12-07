import * as vscode from 'vscode';
import type { RunSettings } from '../core/analysis';
import type { CoverageSetting } from '../core/coverage';

export const SECTION = 'foreshock';

export interface Settings extends RunSettings {
  serverUrl: string;
  projectKey: string;
  solution: string;
  /** foreshock.coverage.showUncoveredLines: info entries in the Problems panel for uncovered new lines (local coverage). */
  showUncoveredLines: boolean;
  /** foreshock.copy.includeRuleDescription: Copy Code Smells appends each rule's description. */
  copyRuleDescriptions: boolean;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
}

export function readSettings(scope?: vscode.Uri): Settings {
  const config = vscode.workspace.getConfiguration(SECTION, scope);
  const coverage = config.get<string>('coverageTool', 'auto');
  const properties = config.get<Record<string, unknown>>('scannerProperties', {}) ?? {};
  const timeout = Number(config.get<number>('analysisTimeoutSeconds', 600));
  return {
    serverUrl: config.get<string>('serverUrl', '').trim(),
    projectKey: config.get<string>('projectKey', '').trim(),
    solution: config.get<string>('solution', '').trim(),
    baseBranch: config.get<string>('baseBranch', 'master').trim() || 'master',
    pullRequestKey: config.get<string>('pullRequestKey', '').trim(),
    dotnetPath: config.get<string>('dotnetPath', 'dotnet').trim() || 'dotnet',
    scannerPath: config.get<string>('scannerPath', '').trim(),
    coverageTool: (['auto', 'coverlet', 'dotnet-coverage', 'none'].includes(coverage) ? coverage : 'auto') as CoverageSetting,
    buildArguments: strings(config.get('buildArguments', [])),
    testArguments: strings(config.get('testArguments', [])),
    scannerProperties: Object.fromEntries(Object.entries(properties).filter(([k, v]) => k.trim() && typeof v === 'string').map(([k, v]) => [k.trim(), v as string])),
    tokenTransport: config.get<string>('tokenTransport', 'environment') === 'argument' ? 'argument' : 'environment',
    analysisTimeoutSeconds: Number.isFinite(timeout) && timeout >= 10 ? timeout : 600,
    keepScannerFiles: config.get<boolean>('keepScannerFiles', false),
    includeChanges: (['staged', 'committed', 'all'] as const).find((v) => v === config.get<string>('includeChanges', 'staged')) ?? 'staged',
    showUncoveredLines: config.get<boolean>('coverage.showUncoveredLines', false) === true,
    buildScope: config.get<string>('build.scope', 'changed') === 'full' ? 'full' : 'changed',
    analyzeTestProjects: config.get<string>('analyzeTestProjects', 'changed') === 'never' ? 'never' : 'changed',
    copyRuleDescriptions: config.get<boolean>('copy.includeRuleDescription', false) === true,
  };
}

/** Non-secret settings for the diagnostic log (values that may identify the company are left out). */
export function describeSettings(settings: Settings): Record<string, string> {
  return {
    baseBranch: settings.baseBranch,
    pullRequestKey: settings.pullRequestKey ? '(set)' : '(default)',
    dotnetPath: settings.dotnetPath === 'dotnet' ? 'dotnet' : '(custom)',
    scannerPath: settings.scannerPath ? '(set)' : '(none)',
    coverageTool: settings.coverageTool,
    buildArguments: settings.buildArguments.join(' ') || '(none)',
    testArguments: settings.testArguments.join(' ') || '(none)',
    scannerProperties: Object.keys(settings.scannerProperties).join(', ') || '(none)',
    tokenTransport: settings.tokenTransport,
    analysisTimeoutSeconds: String(settings.analysisTimeoutSeconds),
    keepScannerFiles: String(settings.keepScannerFiles),
    includeChanges: settings.includeChanges,
    showUncoveredLines: String(settings.showUncoveredLines),
    buildScope: settings.buildScope,
    analyzeTestProjects: settings.analyzeTestProjects,
    copyRuleDescriptions: String(settings.copyRuleDescriptions),
  };
}
