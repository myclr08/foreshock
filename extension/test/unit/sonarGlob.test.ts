import { describe, expect, it } from 'vitest';
import { matchingPattern, sonarPatternToRegExp, splitPatterns } from '../../src/core/sonarGlob';

const matches = (pattern: string, file: string) => sonarPatternToRegExp(pattern).test(file);

describe('SonarQube file patterns', () => {
  it('** crosses folders, * and ? stay in one, case-sensitive', () => {
    expect(matches('**/Migrations/**', 'src/Data/Migrations/2024_Init.cs')).toBe(true);
    expect(matches('**/Migrations/**', 'Migrations/Init.cs')).toBe(true);
    expect(matches('**/*.Designer.cs', 'Forms/Main.Designer.cs')).toBe(true);
    expect(matches('**/*.Designer.cs', 'Main.Designer.cs')).toBe(true);
    expect(matches('src/*.cs', 'src/A.cs')).toBe(true);
    expect(matches('src/*.cs', 'src/sub/A.cs')).toBe(false);
    expect(matches('src/**', 'src/sub/A.cs')).toBe(true);
    expect(matches('src/?.cs', 'src/A.cs')).toBe(true);
    expect(matches('src/?.cs', 'src/AB.cs')).toBe(false);
    // No implicit "**/": a bare name matches at the base folder only.
    expect(matches('Program.cs', 'Program.cs')).toBe(true);
    expect(matches('Program.cs', 'src/Program.cs')).toBe(false);
    expect(matches('**/program.cs', 'src/Program.cs')).toBe(false);
    // Leading and trailing slashes, backslashes, regex characters.
    expect(matches('/src/A.cs/', 'src/A.cs')).toBe(true);
    expect(matches('src\\Gen\\**', 'src/Gen/x.g.cs')).toBe(true);
    expect(matches('**/a+b(1).cs', 'x/a+b(1).cs')).toBe(true);
    expect(matches('**/**/*.cs', 'A.cs')).toBe(true);
  });

  it('matches relative paths of the project base and the module, and file: patterns against the absolute path', () => {
    expect(matchingPattern(['**/Generated/**', 'Startup.cs'], ['src/Web/Startup.cs', 'Startup.cs'], '/w/src/Web/Startup.cs')).toBe('Startup.cs');
    expect(matchingPattern(['file:/w/src/**/Legacy*.cs'], ['src/Old/Legacy1.cs'], '/w/src/Old/Legacy1.cs')).toBe('file:/w/src/**/Legacy*.cs');
    expect(matchingPattern(['**/Tests/**'], ['src\\A.cs'], 'C:\\w\\src\\A.cs')).toBeUndefined();
    expect(splitPatterns(' **/Migrations/**, ,src/Gen/** ')).toEqual(['**/Migrations/**', 'src/Gen/**']);
    expect(splitPatterns(['a,b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(splitPatterns(undefined)).toEqual([]);
  });
});
