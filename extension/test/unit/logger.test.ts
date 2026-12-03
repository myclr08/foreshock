import { describe, expect, it } from 'vitest';
import { formatDuration, maskingLogger, maskSecrets, MemoryLogger } from '../../src/core/logger';

describe('maskSecrets', () => {
  const token = 'squ_0123456789abcdef0123456789abcdef01234567';

  it('removes the token, its Basic-auth form and its URL-encoded form', () => {
    const basic = Buffer.from(`${token}:`).toString('base64');
    const text = `token ${token} header Basic ${basic} url ?t=${encodeURIComponent(token)}`;
    const masked = maskSecrets(text, [token]);
    expect(masked).not.toContain(token);
    expect(masked).not.toContain(basic);
    expect(masked.match(/\*\*\*\*\*/g)).toHaveLength(3);
  });

  it('masks token properties on a command line whatever their value', () => {
    expect(maskSecrets('dotnet sonarscanner end /d:sonar.token=abc', [])).toBe('dotnet sonarscanner end /d:sonar.token=*****');
    expect(maskSecrets('x "/d:sonar.login=a b" -Dsonar.password=p', [])).toBe('x "/d:sonar.login=*****" -Dsonar.password=*****');
  });

  it('masks the token inside SONARQUBE_SCANNER_PARAMS JSON', () => {
    const masked = maskSecrets(JSON.stringify({ 'sonar.token': token }), [token]);
    expect(masked).toBe('{"sonar.token":"*****"}');
  });

  it('ignores empty and very short secrets', () => {
    expect(maskSecrets('a b c', ['', undefined, 'b'])).toBe('a b c');
  });

  it('wraps a logger', () => {
    const memory = new MemoryLogger();
    const logger = maskingLogger(memory, () => [token]);
    logger.info(`using ${token}`);
    logger.error(`failed ${token}`);
    expect(memory.text).toBe('[info] using *****\n[error] failed *****');
  });
});

describe('formatDuration', () => {
  it('formats milliseconds, seconds and minutes', () => {
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(1234)).toBe('1.23 s');
    expect(formatDuration(12345)).toBe('12.3 s');
    expect(formatDuration(125000)).toBe('2 min 5 s');
  });
});
