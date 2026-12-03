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
