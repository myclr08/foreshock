import * as fs from 'fs';
import * as path from 'path';

/** Contents of `.sonarqube/out/.sonar/report-task.txt`, written by `dotnet sonarscanner end`. */
export interface ReportTask {
  projectKey?: string;
  serverUrl?: string;
  serverVersion?: string;
  pullRequest?: string;
  dashboardUrl?: string;
  ceTaskId?: string;
  ceTaskUrl?: string;
  /** Every property, unescaped. */
  properties: Record<string, string>;
}

/** Java .properties format: `key=value` or `key: value`, `#`/`!` comments, `\` escapes (`http\://`). */
export function parseProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^\s+/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) {
      continue;
    }
    // Continuation lines end with an odd number of backslashes.
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && i + 1 < lines.length) {
      line = line.slice(0, -1) + lines[++i].replace(/^\s+/, '');
    }
    const match = /^((?:[^=:\s\\]|\\.)+)\s*[=:\s]\s*(.*)$/.exec(line);
    const key = unescape(match ? match[1] : line);
    result[key] = match ? unescape(match[2]) : '';
  }
  return result;
}

function unescape(value: string): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escaped: string) => {
    if (escaped.length === 5 && escaped[0] === 'u') {
      return String.fromCharCode(parseInt(escaped.slice(1), 16));
    }
    return { t: '\t', n: '\n', r: '\r', f: '\f' }[escaped] ?? escaped;
  });
}

export function parseReportTask(text: string): ReportTask {
  const properties = parseProperties(text);
  return {
    projectKey: properties.projectKey,
    serverUrl: properties.serverUrl,
    serverVersion: properties.serverVersion,
    pullRequest: properties.pullRequest,
    dashboardUrl: properties.dashboardUrl,
    ceTaskId: properties.ceTaskId,
    ceTaskUrl: properties.ceTaskUrl,
    properties,
  };
}

/** Where the scanner writes report-task.txt, relative to the folder `begin` ran in. */
export const REPORT_TASK_CANDIDATES = [path.join('.sonarqube', 'out', '.sonar', 'report-task.txt'), path.join('.sonarqube', 'out', 'report-task.txt')];

export function readReportTask(workingDirectory: string): { file?: string; task?: ReportTask } {
  for (const candidate of REPORT_TASK_CANDIDATES) {
    const file = path.join(workingDirectory, candidate);
    try {
      return { file, task: parseReportTask(fs.readFileSync(file, 'utf8')) };
    } catch {
      // Try the next location.
    }
  }
  return {};
}

/** The ceTaskId when the scanner printed it but report-task.txt is missing ("...api/ce/task?id=AY..."). */
export function ceTaskIdFromOutput(output: string): string | undefined {
  const match = /api\/ce\/task\?id=([A-Za-z0-9_-]+)/.exec(output);
  return match?.[1];
}
