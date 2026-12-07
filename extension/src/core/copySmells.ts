/**
 * "Copy Code Smells": the issues as Markdown for an AI assistant (DESIGN.md "Copy code smells"):
 * a header with the branch, grouped by file (repository-relative, `/`), ordered by file and line,
 * each with its line or range, rule key and name, severity, message and the source lines read from
 * the file on disk. The text is English whatever the UI language: it is meant for a model.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import { severityOf } from './presentation';
import type { IssueMode, SonarIssue } from './sonarClient';

/** Content of a file when it was analyzed (to tell whether it changed since). */
export interface SourceStamp {
  sha1: string;
  lines: number;
}

/** Lines of a text: CRLF, CR and LF all end a line; a leading BOM is dropped. */
export function splitLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
}

export function stampOf(text: string): SourceStamp {
  return { sha1: createHash('sha1').update(text, 'utf8').digest('hex'), lines: splitLines(text).length };
}

export interface CopyIssue extends SonarIssue {
  /** Absolute local path, when the file was found. */
  localPath?: string;
}

export interface CopyContext {
  branch: string;
  base: string;
  mode: IssueMode | undefined;
  repository: string;
  /** Total code smells on the server when only some were fetched. */
  total?: number;
  /** Stamps of the files when they were analyzed, by repository-relative path. */
  stamps?: Record<string, SourceStamp>;
  /** Plain-text rule descriptions by rule key (`foreshock.copy.includeRuleDescription`). */
  ruleDescriptions?: ReadonlyMap<string, string>;
  /** Reads a file (undefined when it cannot be read). */
  readFile: (file: string) => string | undefined;
  /** Source lines per issue before the block is cut (default 15). */
  maxLines?: number;
}

const LANGUAGES: Record<string, string> = {
  '.cs': 'csharp',
  '.vb': 'vb',
  '.fs': 'fsharp',
  '.razor': 'razor',
  '.cshtml': 'cshtml',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.xml': 'xml',
  '.csproj': 'xml',
  '.props': 'xml',
  '.targets': 'xml',
  '.config': 'xml',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sql': 'sql',
  '.css': 'css',
  '.html': 'html',
  '.py': 'python',
  '.ps1': 'powershell',
  '.sh': 'bash',
};

/** Repository-relative path with `/` (from the local file when found, else the server's path). */
export function displayPath(issue: CopyIssue, repository: string): string {
  if (issue.localPath) {
    const relative = path.relative(repository, issue.localPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join('/');
    }
  }
  return (issue.path ?? issue.component.replace(/^[^:]*:/, '')).replace(/\\/g, '/');
}

function startLine(issue: SonarIssue): number | undefined {
  return issue.textRange?.startLine ?? issue.line;
}

function endLine(issue: SonarIssue): number | undefined {
  return issue.textRange?.endLine ?? issue.line;
}

function title(text: string): string {
  return text
    .toLowerCase()
    .split(/[_\s]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** "High, Maintainability" (MQR) or "Critical, Code Smell" (Standard Experience). */
export function severityText(issue: SonarIssue, mode: IssueMode | undefined): string {
  const severity = severityOf(issue, mode);
  return [title(severity.label), severity.quality].filter(Boolean).join(', ');
}

/** A fence longer than any backtick run in the code. */
function fence(lines: readonly string[]): string {
  const longest = Math.max(2, ...lines.map((l) => Math.max(0, ...(l.match(/`+/g) ?? []).map((m) => m.length))));
  return '`'.repeat(longest + 1);
}

/** Groups issues by file (sorted by path), and each file's issues by line. */
export function groupByFile(issues: readonly CopyIssue[], repository: string): { file: string; issues: CopyIssue[] }[] {
  const groups = new Map<string, CopyIssue[]>();
  for (const issue of issues) {
    const file = displayPath(issue, repository);
    const list = groups.get(file) ?? [];
    list.push(issue);
    groups.set(file, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, list]) => ({
      file,
      issues: [...list].sort((a, b) => (startLine(a) ?? 0) - (startLine(b) ?? 0) || (a.textRange?.startOffset ?? 0) - (b.textRange?.startOffset ?? 0) || a.rule.localeCompare(b.rule)),
    }));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The Markdown text for an AI assistant. */
export function formatSmells(issues: readonly CopyIssue[], context: CopyContext): string {
  const groups = groupByFile(issues, context.repository);
  const maxLines = context.maxLines ?? 15;
  const out: string[] = [];
  const count = `${plural(issues.length, 'issue', 'issues')} in ${plural(groups.length, 'file', 'files')}`;
  out.push(`Fix these SonarQube code smells (branch ${context.branch} vs ${context.base}, ${count}):`);
  if (context.total !== undefined && context.total > issues.length) {
    out.push('', `(${context.total} code smells in total on the server; ${issues.length} are listed here.)`);
  }
  let number = 0;
  for (const group of groups) {
    out.push('', `## ${group.file}`);
    const local = group.issues[0].localPath;
    const text = local ? context.readFile(local) : undefined;
    const lines = text === undefined ? undefined : splitLines(text);
    if (text === undefined) {
      out.push('', '(The file was not found locally; no source lines.)');
    } else {
      const stamp = context.stamps?.[group.file];
      const now = stampOf(text);
      if (stamp && (stamp.sha1 !== now.sha1 || stamp.lines !== now.lines)) {
        out.push('', '(file changed since the analysis; lines may have moved)');
      }
    }
    out.push('');
    for (const issue of group.issues) {
      number++;
      const start = startLine(issue);
      const end = endLine(issue) ?? start;
      const where = start === undefined ? 'File level' : end !== undefined && end > start ? `Lines ${start}-${end}` : `Line ${start}`;
      out.push(`${number}. ${where} — ${issue.rule} (${severityText(issue, context.mode)})`);
      out.push(`   ${issue.message}`);
      if (issue.ruleName) {
        out.push(`   Rule: ${issue.ruleName}`);
      }
      if (lines && start !== undefined) {
        const last = Math.min(end ?? start, lines.length);
        if (start > lines.length) {
          out.push(`   (line ${start} is past the end of the file, which has ${lines.length} lines now)`);
        } else {
          const shownEnd = Math.min(last, start + maxLines - 1);
          const width = String(shownEnd).length;
          const code: string[] = [];
          for (let n = start; n <= shownEnd; n++) {
            code.push(`${String(n).padStart(width)} | ${lines[n - 1]}`.trimEnd());
          }
          const marker = fence(code);
          const language = LANGUAGES[path.extname(group.file).toLowerCase()] ?? '';
          out.push(`   ${marker}${language}`, ...code.map((l) => `   ${l}`), `   ${marker}`);
          if (last > shownEnd) {
            out.push(`   (${last - shownEnd} more lines of this range not shown)`);
          }
        }
      }
      out.push('');
    }
    out.pop();
  }
  const descriptions = context.ruleDescriptions;
  if (descriptions && descriptions.size > 0) {
    const rules = [...new Map(issues.map((i) => [i.rule, i.ruleName])).entries()].filter(([rule]) => descriptions.get(rule));
    if (rules.length > 0) {
      out.push('', '## Rule descriptions');
      for (const [rule, name] of rules.sort(([a], [b]) => a.localeCompare(b))) {
        out.push('', `### ${rule}${name ? ` — ${name}` : ''}`, '', descriptions.get(rule) as string);
      }
    }
  }
  return out.join('\n') + '\n';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

/** Rule description HTML -> plain text: paragraphs and list items on their own lines, code kept, tags dropped. */
export function htmlToText(html: string): string {
  let text = html
    .replace(/\r\n?/g, '\n')
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, code: string) => `\n\n${code.replace(/<[^>]+>/g, '').replace(/\n+$/, '')}\n\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n\n')
    .replace(/<\/(p|div|ul|ol|h[1-6]|table|tr|blockquote)>/gi, '\n\n')
    .replace(/<(p|div|ul|ol|table|tr|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  text = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(Number(entity.slice(1)));
    }
    return ENTITIES[entity.toLowerCase()] ?? whole;
  });
  return text
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface RuleDescriptionSection {
  key: string;
  content: string;
  context?: { key?: string; displayName?: string };
}

const SECTION_TITLES: Record<string, string> = { introduction: '', root_cause: 'Why is this an issue?', how_to_fix: 'How to fix it' };

/** The description of a rule (`api/rules/show`): introduction, why, how to fix (resources left out), as plain text. */
export function ruleDescriptionText(sections: readonly RuleDescriptionSection[] | undefined, htmlDesc?: string): string | undefined {
  const parts: string[] = [];
  for (const key of Object.keys(SECTION_TITLES)) {
    for (const section of (sections ?? []).filter((s) => s.key === key)) {
      const body = htmlToText(section.content);
      if (!body) {
        continue;
      }
      const heading = [SECTION_TITLES[key], section.context?.displayName ? `(${section.context.displayName})` : ''].filter(Boolean).join(' ');
      parts.push(heading ? `${heading}\n${body}` : body);
    }
  }
  if (parts.length === 0 && htmlDesc) {
    const body = htmlToText(htmlDesc);
    if (body) {
      parts.push(body);
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
