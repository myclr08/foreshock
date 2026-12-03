import { describe, expect, it } from 'vitest';
import { buildErrors, classifyScannerOutput, fromApiError, looksLikeMissingRestore, SonarApiError } from '../../src/core/errors';
import { fixture } from './helpers';

const URL = 'https://sonar.example.com';
const code = (step: 'begin' | 'end', output: string) => classifyScannerOutput(step, output, URL)?.code;

describe('error mapping', () => {
  it('maps recorded scanner failures', () => {
    expect(code('end', fixture('scanner-output', 'end-no-execute-analysis.log'))).toBe('noExecuteAnalysis');
    expect(code('end', fixture('scanner-output', 'end-no-build.log'))).toBe('noProjectsAnalyzed');
    expect(looksLikeMissingRestore(fixture('scanner-output', 'build-no-restore.log'))).toBe(true);
    expect(buildErrors(fixture('scanner-output', 'build-no-restore.log'))).toHaveLength(2);
  });

  it('maps known scanner messages', () => {
    expect(code('begin', 'Could not execute because the specified command or file was not found.\n* You misspelled a built-in dotnet command.\n* You intended to execute a .NET program, but dotnet-sonarscanner does not exist.')).toBe('scannerMissing');
    expect(code('end', 'ERROR: To use the property "sonar.pullrequest.key" and analyze pull requests, Developer Edition or above is required.')).toBe('communityEdition');
    expect(code('end', "ERROR: Not authorized. Please check the user token in the property 'sonar.token' or the credentials in the properties 'sonar.login' and 'sonar.password'.")).toBe('badToken');
    expect(code('begin', 'Error: HTTP 401 Unauthorized')).toBe('badToken');
    // sonar-flow.md 6: an invalid token at begin, followed by a misleading sonarcloud.io hint.
    expect(code('begin', '00:01:02.003  WARNING: Authentication with the server has failed.\n00:01:02.004  WARNING: In version 7 of the scanner, the default value for the sonar.host.url changed from "http://localhost:9000" to "https://sonarcloud.io".\nPre-processing failed. Exit code: 1')).toBe('badToken');
    expect(code('end', "ERROR: Not authorized. Analyzing this project requires authentication. Please check the user token in the property '<sensitive data removed>")).toBe('badToken');
    expect(
      code(
        'end',
        'ERROR: Validation of project failed:\n  o To use the property "sonar.pullrequest.key" and analyze pull requests, Developer Edition or above is required. See https://docs.sonarsource.com/sonarqube-community-build/analyzing-source-code/analysis-parameters/#multibranch for more information.\nThe scanner engine did not complete successfully',
      ),
    ).toBe('communityEdition');
    expect(code('begin', 'Response status code does not indicate success: 403 (Forbidden).')).toBe('noExecuteAnalysis');
    expect(code('end', 'javax.net.ssl.SSLHandshakeException: PKIX path building failed: unable to find valid certification path to requested target')).toBe('certificate');
    expect(code('end', "Could not find 'java' executable in JAVA_HOME or PATH.")).toBe('javaMissing');
    expect(code('begin', 'Unable to connect to server. Please check if the server is running and if the address is correct: https://x')).toBe('serverUnreachable');
    expect(code('end', 'Something else entirely, took 401 ms')).toBeUndefined();
  });

  it('maps Web API failures', () => {
    expect(fromApiError(new SonarApiError(401, '/api/x', undefined), URL).code).toBe('badToken');
    expect(fromApiError(new SonarApiError(403, '/api/x', 'Insufficient privileges'), URL)).toMatchObject({ code: 'forbidden', args: ['/api/x'] });
    expect(fromApiError(new SonarApiError(500, '/api/x', 'boom'), URL)).toMatchObject({ code: 'apiError', args: ['/api/x', '500', 'boom'] });
    expect(fromApiError(Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }), URL).code).toBe('certificate');
    expect(fromApiError(Object.assign(new Error('getaddrinfo ENOTFOUND h'), { code: 'ENOTFOUND' }), URL)).toMatchObject({ code: 'serverUnreachable', args: [URL, 'ENOTFOUND'] });
    expect(fromApiError(Object.assign(new Error('x'), { name: 'AbortError' }), URL).code).toBe('cancelled');
  });

  it('extracts compiler errors once', () => {
    const output = ['a.cs(1,2): error CS1002: ; expected [p.csproj]', 'warning CS0168', 'a.cs(1,2): error CS1002: ; expected [p.csproj]', 'Build FAILED.'].join('\n');
    expect(buildErrors(output)).toEqual(['a.cs(1,2): error CS1002: ; expected [p.csproj]']);
  });
});
