/**
 * SonarQube's file patterns (`sonar.exclusions`, `sonar.coverage.exclusions`, ...), as its
 * `WildcardPattern` reads them: matched against a relative path with `/` separators, case-sensitive;
 * `*` and `?` stay inside one folder, `**` crosses folders, `** /` (without the space) is zero or
 * more folders; leading and trailing slashes are ignored. A pattern starting with `file:` is
 * matched against the absolute path. Patterns are comma-separated in settings.
 */

const SPECIAL = '()[]^$.{}+|';

export function sonarPatternToRegExp(pattern: string): RegExp {
  let glob = pattern.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  while (glob.includes('**/**')) {
    glob = glob.replace('**/**', '**');
  }
  let source = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (SPECIAL.includes(c)) {
      source += `\\${c}`;
    } else if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          source += '(?:.*/|)';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*?';
      }
    } else if (c === '?') {
      source += '[^/]';
    } else {
      source += c;
    }
  }
  return new RegExp(`${source}$`);
}

/** Splits a comma-separated pattern setting. */
export function splitPatterns(value: string | readonly string[] | undefined): string[] {
  const values = typeof value === 'string' ? [value] : (value ?? []);
  return values.flatMap((v) => v.split(',')).map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * The first pattern that matches the file: relative patterns against each relative path given (the
 * scanner's project base folder, and the module, that is the MSBuild project folder), `file:`
 * patterns against the absolute path.
 */
export function matchingPattern(patterns: readonly string[], relativePaths: readonly string[], absolutePath: string): string | undefined {
  const candidates = relativePaths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''));
  const absolute = absolutePath.replace(/\\/g, '/');
  for (const pattern of patterns) {
    if (pattern.startsWith('file:')) {
      if (sonarPatternToRegExp(pattern.slice(5)).test(absolute.replace(/^\/+/, ''))) {
        return pattern;
      }
    } else if (candidates.some((candidate) => sonarPatternToRegExp(pattern).test(candidate))) {
      return pattern;
    }
  }
  return undefined;
}
