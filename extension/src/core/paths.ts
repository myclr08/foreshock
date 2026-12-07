import * as path from 'path';

/** Display form of a command line (output channel only; processes are spawned without a shell). */
export function formatCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteForDisplay).join(' ');
}

function quoteForDisplay(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/(["\\])/g, '\\$1')}"`;
}

/**
 * Comparison key for an absolute file path: normalized, and case-insensitive on Windows and macOS
 * (their default file systems are case-insensitive).
 */
export function pathKey(file: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? path.win32.normalize(file) : path.posix.normalize(file);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

/** Is `file` the folder `directory` or inside it (by pathKey)? */
export function isInside(file: string, directory: string, platform: NodeJS.Platform = process.platform): boolean {
  const f = pathKey(file, platform);
  const d = pathKey(directory, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  return f === d || f.startsWith(d.endsWith(sep) ? d : d + sep);
}
