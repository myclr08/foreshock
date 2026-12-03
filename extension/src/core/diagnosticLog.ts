import * as os from 'os';
import { maskSecrets } from './logger';

/** The last lines of the output channel, kept in memory for "Copy Diagnostic Log". */
export class LogBuffer {
  private readonly lines: string[] = [];

  constructor(private readonly max = 5000) {}

  add(level: string, message: string, now = new Date()): void {
    const time = now.toISOString().slice(11, 23);
    for (const line of message.split(/\r?\n/)) {
      this.lines.push(`${time} [${level}] ${line}`);
    }
    if (this.lines.length > this.max) {
      this.lines.splice(0, this.lines.length - this.max);
    }
  }

  clear(): void {
    this.lines.length = 0;
  }

  get text(): string {
    return this.lines.join('\n');
  }

  get size(): number {
    return this.lines.length;
  }
}

export interface RedactionOptions {
  /** Always removed (the token). */
  secrets: readonly (string | undefined)[];
  /** Optionally removed: server URL and host, project key, pull request key, branch names, local paths, user name. */
  identifying?: {
    serverUrl?: string;
    projectKey?: string;
    pullRequestKey?: string;
    branches?: readonly string[];
    paths?: readonly string[];
    userName?: string;
    /** Project names, test namespaces, classes and methods (`<name-1>`, ...); dots count as word boundaries. */
    names?: readonly string[];
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceAll(text: string, value: string | undefined, replacement: string, wholeWord = false): string {
  if (!value || value.length < 3) {
    return text;
  }
  const pattern = wholeWord ? new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(value)}(?![A-Za-z0-9_-])`, 'g') : new RegExp(escapeRegExp(value), 'gi');
  return text.replace(pattern, replacement);
}

/**
 * The log with the token always masked and, when asked, everything that identifies the company or the
 * machine replaced by placeholders (`<server>`, `<project>`, `<pr>`, `<branch-1>`, `<path-1>`,
 * `<name-1>`, `<user>`).
 */
export function redactLog(text: string, options: RedactionOptions): string {
  let result = maskSecrets(text, options.secrets);
  const id = options.identifying;
  if (!id) {
    return result;
  }
  if (id.serverUrl) {
    result = replaceAll(result, id.serverUrl.replace(/\/+$/, ''), '<server>');
    try {
      const host = new URL(id.serverUrl).host;
      result = replaceAll(result, host, '<server-host>');
      const hostname = new URL(id.serverUrl).hostname;
      result = replaceAll(result, hostname, '<server-host>');
    } catch {
      // Not a URL: only the literal text is replaced.
    }
  }
  // Longer paths first, so a repository path is replaced before the home folder it is in.
  const paths = [...(id.paths ?? [])].filter((p) => p && p.length > 3).sort((a, b) => b.length - a.length);
  paths.forEach((p, i) => {
    for (const form of new Set([p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\')])) {
      result = replaceAll(result, form, `<path-${i + 1}>`);
    }
  });
  result = replaceAll(result, id.pullRequestKey, '<pr>', true);
  result = replaceAll(result, id.projectKey, '<project>', true);
  [...(id.branches ?? [])]
    .filter((b) => !['master', 'main', 'develop'].includes(b))
    .sort((a, b) => b.length - a.length)
    .forEach((branch, i) => {
      result = replaceAll(result, branch, `<branch-${i + 1}>`, true);
    });
  // Longer names first, so "Acme.Billing.Tests" is replaced before "Acme".
  [...new Set(id.names ?? [])]
    .filter((n) => n.length >= 3 && !/^(server|server-host|project|pr|branch|path|name|user)$/i.test(n))
    .sort((a, b) => b.length - a.length)
    .forEach((name, i) => {
      result = result.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'g'), `<name-${i + 1}>`);
    });
  result = replaceAll(result, id.userName, '<user>', true);
  return result;
}

/** Header of a copied log: versions and platform (no settings values that could identify anything). */
export function environmentHeader(extensionVersion: string, vscodeVersion: string, extra: Record<string, string> = {}): string {
  const lines = [
    `Foreshock ${extensionVersion}, VS Code ${vscodeVersion}, ${os.platform()} ${os.release()} (${os.arch()}), Node ${process.versions.node}`,
    ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`),
  ];
  return lines.join('\n');
}
