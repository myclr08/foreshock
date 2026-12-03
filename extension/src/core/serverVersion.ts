/**
 * SonarQube server versions and what Foreshock does differently on them (DESIGN.md 5).
 *
 * Version numbers: 9.9 (LTS), 10.0 ... 10.8, then calendar versions for the commercial editions
 * (2025.1, 2025.2, ...) and the Community Build (24.12, 25.1, ...). Every major above 10 is newer
 * than 10.8.
 */
export interface Version {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export function parseVersion(text: string | undefined): Version | undefined {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec((text ?? '').trim());
  if (!match) {
    return undefined;
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0), raw: text!.trim() };
}

/** a >= major.minor */
export function atLeast(version: Version | undefined, major: number, minor = 0): boolean {
  if (!version) {
    return false;
  }
  return version.major > major || (version.major === major && version.minor >= minor);
}

export interface ServerCapabilities {
  /** Scanner property that carries the token: `sonar.token` from 10.0, `sonar.login` before. */
  tokenProperty: 'sonar.token' | 'sonar.login';
  /** HTTP authentication: Bearer from 10.0, Basic (`token:`) before. */
  auth: 'bearer' | 'basic';
  /** Clean Code impacts (10.2+): filter issues by `impactSoftwareQualities=MAINTAINABILITY`. */
  impacts: boolean;
  /** Parameter of api/issues/search that names the project: `components` from 10.2, `componentKeys` before. */
  issueComponentParam: 'components' | 'componentKeys';
  /** Open issues by `issueStatuses=OPEN,CONFIRMED` (10.4+) instead of `resolved=false`. */
  issueStatuses: boolean;
  /** The scanner downloads a JRE from the server (10.6+ with SonarScanner for .NET 7+). */
  jreProvisioning: boolean;
  /** The server can run in MQR mode or Standard Experience mode (2025.1+, Community Build 25.1+). */
  modes: boolean;
}

/** Older than this is not supported (the scanner and the API differ too much). */
export const MINIMUM_SERVER: Readonly<Pick<Version, 'major' | 'minor'>> = { major: 9, minor: 9 };

export function capabilitiesOf(version: Version | undefined): ServerCapabilities {
  // Unknown version: assume a current server (the primary target is 2026.1).
  const v = version ?? { major: 2026, minor: 1, patch: 0, raw: '?' };
  const modern = atLeast(v, 10, 0);
  return {
    tokenProperty: modern ? 'sonar.token' : 'sonar.login',
    auth: modern ? 'bearer' : 'basic',
    impacts: atLeast(v, 10, 2),
    issueComponentParam: atLeast(v, 10, 2) ? 'components' : 'componentKeys',
    issueStatuses: atLeast(v, 10, 4),
    jreProvisioning: atLeast(v, 10, 6),
    // 10.8 is the last 10.x; 2025.1 (commercial) and 25.1 (Community Build) introduced the two modes.
    modes: atLeast(v, 11, 0),
  };
}

export function isSupported(version: Version | undefined): boolean {
  return !version || atLeast(version, MINIMUM_SERVER.major, MINIMUM_SERVER.minor);
}

/** The scanner version from `dotnet tool list` ("10.1.2") or the scanner banner. */
export function scannerSupportsTokenProperty(scanner: Version | undefined): boolean {
  // sonar.token arrived in SonarScanner for .NET 5.13; unknown means a current scanner.
  return !scanner || atLeast(scanner, 5, 13);
}

export function scannerProvisionsJre(scanner: Version | undefined): boolean {
  // JRE auto-provisioning arrived in SonarScanner for .NET 7.0.
  return !scanner || atLeast(scanner, 7, 0);
}
