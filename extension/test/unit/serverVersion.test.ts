import { describe, expect, it } from 'vitest';
import { atLeast, capabilitiesOf, isSupported, parseVersion, scannerProvisionsJre, scannerSupportsTokenProperty } from '../../src/core/serverVersion';

describe('server versions', () => {
  it('parses versions of every numbering scheme', () => {
    expect(parseVersion('9.9.4.87374')).toMatchObject({ major: 9, minor: 9, patch: 4 });
    expect(parseVersion('2026.1.3.12345')).toMatchObject({ major: 2026, minor: 1, patch: 3 });
    expect(parseVersion('26.2.0.119303')).toMatchObject({ major: 26, minor: 2 });
    expect(parseVersion('garbage')).toBeUndefined();
  });

  it('compares', () => {
    expect(atLeast(parseVersion('10.6.0'), 10, 6)).toBe(true);
    expect(atLeast(parseVersion('10.5.1'), 10, 6)).toBe(false);
    expect(atLeast(parseVersion('2025.1'), 10, 6)).toBe(true);
    expect(atLeast(undefined, 1)).toBe(false);
  });

  it('adapts to 9.9: sonar.login, Basic auth, types/severities, componentKeys, resolved=false, needs Java', () => {
    expect(capabilitiesOf(parseVersion('9.9.4'))).toEqual({
      tokenProperty: 'sonar.login',
      auth: 'basic',
      impacts: false,
      issueComponentParam: 'componentKeys',
      issueStatuses: false,
      jreProvisioning: false,
      modes: false,
    });
  });

  it('adapts to 10.4: token, Bearer, impacts, components, issueStatuses; Java still needed', () => {
    expect(capabilitiesOf(parseVersion('10.4.1'))).toMatchObject({ tokenProperty: 'sonar.token', auth: 'bearer', impacts: true, issueComponentParam: 'components', issueStatuses: true, jreProvisioning: false, modes: false });
  });

  it('adapts to 2026.1 (the primary target) and treats an unknown version the same way', () => {
    const expected = { tokenProperty: 'sonar.token', auth: 'bearer', impacts: true, issueComponentParam: 'components', issueStatuses: true, jreProvisioning: true, modes: true };
    expect(capabilitiesOf(parseVersion('2026.1.3'))).toEqual(expected);
    expect(capabilitiesOf(undefined)).toEqual(expected);
  });

  it('supports 9.9 and newer', () => {
    expect(isSupported(parseVersion('9.8.0'))).toBe(false);
    expect(isSupported(parseVersion('9.9.0'))).toBe(true);
    expect(isSupported(undefined)).toBe(true);
  });

  it('knows which scanner versions support sonar.token and provision a JRE', () => {
    expect(scannerSupportsTokenProperty(parseVersion('5.12.0'))).toBe(false);
    expect(scannerSupportsTokenProperty(parseVersion('5.13.0'))).toBe(true);
    expect(scannerProvisionsJre(parseVersion('6.2.0'))).toBe(false);
    expect(scannerProvisionsJre(parseVersion('12.1.0'))).toBe(true);
    expect(scannerProvisionsJre(undefined)).toBe(true);
  });
});
