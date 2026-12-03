/** Minimal logging surface of the core; the VS Code layer maps it to a LogOutputChannel. */
export interface Logger {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const nullLogger: Logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Collects log lines in memory (tests). */
export class MemoryLogger implements Logger {
  readonly lines: string[] = [];

  constructor(private readonly echo?: (line: string) => void) {}

  trace(message: string): void {
    this.add('trace', message);
  }

  debug(message: string): void {
    this.add('debug', message);
  }

  info(message: string): void {
    this.add('info', message);
  }

  warn(message: string): void {
    this.add('warn', message);
  }

  error(message: string): void {
    this.add('error', message);
  }

  get text(): string {
    return this.lines.join('\n');
  }

  private add(level: string, message: string): void {
    const line = `[${level}] ${message}`;
    this.lines.push(line);
    this.echo?.(line);
  }
}

export const MASK = '*****';

/**
 * Replaces every occurrence of a secret (and its Basic-auth / URL-encoded forms) with `*****`.
 * Secrets shorter than 4 characters are ignored: masking them would garble ordinary text.
 */
export function maskSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) {
      continue;
    }
    const forms = new Set([secret, encodeURIComponent(secret), Buffer.from(`${secret}:`).toString('base64'), JSON.stringify(secret).slice(1, -1)]);
    for (const form of forms) {
      if (form.length >= 4) {
        result = result.split(form).join(MASK);
      }
    }
  }
  // Belt and braces: a token property on a command line is never shown, whatever its value.
  return result
    .replace(/("(?:\/d:|-D)?sonar\.(?:token|login|password)=)[^"]*"/gi, `$1${MASK}"`)
    .replace(/((?:\/d:|-D)?sonar\.(?:token|login|password)=)(?!\*{5})("[^"]*"|[^\s"]+)/gi, `$1${MASK}`);
}

/** A logger that masks the given secrets in every line before passing it on. */
export function maskingLogger(inner: Logger, secrets: () => readonly (string | undefined)[]): Logger {
  const wrap = (write: (message: string) => void) => (message: string) => write(maskSecrets(message, secrets()));
  return {
    trace: wrap((m) => inner.trace(m)),
    debug: wrap((m) => inner.debug(m)),
    info: wrap((m) => inner.info(m)),
    warn: wrap((m) => inner.warn(m)),
    error: wrap((m) => inner.error(m)),
  };
}

/** "1.23 s" / "450 ms" / "2 min 5 s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes} min ${seconds} s`;
}
