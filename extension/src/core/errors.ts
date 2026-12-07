/**
 * Every failure Foreshock reports has a code; the VS Code layer turns the code into a localized,
 * actionable message (src/vscode/messages.ts). `args` fill the message's placeholders; `detail` is
 * extra text for the output channel (for example the compiler errors of a failed build).
 */
export type ErrorCode =
  | 'notConnected'
  | 'invalidUrl'
  | 'serverUnreachable'
  | 'certificate'
  | 'badToken'
  | 'forbidden'
  | 'noExecuteAnalysis'
  | 'communityEdition'
  | 'serverTooOld'
  | 'serverNotUp'
  | 'noSolution'
  | 'notGitRepository'
  | 'detachedHead'
  | 'baseBranchMissing'
  | 'noProjectKey'
  | 'projectNotFound'
  | 'dotnetMissing'
  | 'scannerMissing'
  | 'scannerFailed'
  | 'javaMissing'
  | 'restoreNeeded'
  | 'buildFailed'
  | 'testsFailedToRun'
  | 'noProjectsAnalyzed'
  | 'reportTaskMissing'
  | 'analysisFailed'
  | 'analysisTimeout'
  | 'apiError'
  | 'cancelled'
  | 'busy'
  | 'gitMissing'
  | 'localCoverageUnavailable';

export class ForeshockError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly args: readonly string[] = [],
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ForeshockError';
  }
}

export function isForeshockError(error: unknown): error is ForeshockError {
  return error instanceof ForeshockError;
}

/** HTTP error of the SonarQube Web API. */
export class SonarApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly serverMessage: string | undefined,
  ) {
    super(`${path} returned HTTP ${status}${serverMessage ? `: ${serverMessage}` : ''}`);
    this.name = 'SonarApiError';
  }
}

const CERTIFICATE_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_UNTRUSTED',
]);

/** Maps an error of a Web API call to a ForeshockError (401, 403, network, certificates). */
export function fromApiError(error: unknown, serverUrl: string): ForeshockError {
  if (error instanceof ForeshockError) {
    return error;
  }
  if (error instanceof SonarApiError) {
    if (error.status === 401) {
      return new ForeshockError('badToken', `The server rejected the token (HTTP 401 on ${error.path}).`);
    }
    if (error.status === 403) {
      return new ForeshockError('forbidden', `The token has no permission for ${error.path} (HTTP 403)${error.serverMessage ? `: ${error.serverMessage}` : ''}.`, [error.path]);
    }
    return new ForeshockError('apiError', error.message, [error.path, String(error.status), error.serverMessage ?? '']);
  }
  const code = (error as NodeJS.ErrnoException)?.code ?? '';
  const message = (error as Error)?.message ?? String(error);
  if (code === 'ABORT_ERR' || (error as Error)?.name === 'AbortError') {
    return new ForeshockError('cancelled', 'Cancelled.');
  }
  if (CERTIFICATE_CODES.has(code) || /certificate/i.test(message)) {
    return new ForeshockError('certificate', `The server's TLS certificate is not trusted (${code || message}).`, [serverUrl, code || message]);
  }
  if (code === 'ERR_INVALID_URL') {
    return new ForeshockError('invalidUrl', `Not a valid URL: ${serverUrl}`, [serverUrl]);
  }
  return new ForeshockError('serverUnreachable', `Cannot reach ${serverUrl}: ${code ? `${code} ` : ''}${message}`, [serverUrl, code || message]);
}

export function looksLikeMissingRestore(buildOutput: string): boolean {
  return /\bNETSDK1004\b|\bNETSDK1005\b|\bNETSDK1047\b|project\.assets\.json' not found/i.test(buildOutput);
}

/** The compiler/MSBuild error lines of a build log, without duplicates (MSBuild repeats them in the summary). */
export function buildErrors(output: string, max = 15): string[] {
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    if (/:\s+error\s+[A-Z]+\d*\s*:/i.test(line) || /^\s*error\s+[A-Z]+\d+\s*:/i.test(line) || /\bMSB\d{4}\b.*error|error\s+MSB\d{4}/i.test(line)) {
      seen.add(line.trim());
      if (seen.size >= max) {
        break;
      }
    }
  }
  return [...seen];
}

/**
 * Known failures in the output of `dotnet sonarscanner begin/end` (SonarScanner for .NET and the
 * scanner engine it starts). Order matters: the more specific patterns come first.
 */
export function classifyScannerOutput(step: 'begin' | 'end', output: string, serverUrl: string): ForeshockError | undefined {
  const tail = output.length > 200_000 ? output.slice(-200_000) : output;
  const line = (pattern: RegExp) => tail.split(/\r?\n/).find((l) => pattern.test(l))?.trim() ?? '';

  const scannerMissing = /Could not execute because the specified command or file was not found|dotnet-sonarscanner does not exist|No executable found matching command "?dotnet-sonarscanner/i;
  if (scannerMissing.test(tail)) {
    return new ForeshockError('scannerMissing', 'SonarScanner for .NET (dotnet-sonarscanner) is not installed.');
  }
  const community = /Developer Edition or above is required|pull requests? (analysis )?(is|are) not (available|supported)|branch analysis.*(not supported|commercial)/i;
  if (community.test(tail)) {
    return new ForeshockError('communityEdition', `The server does not support pull request analysis: ${line(community)}`, [serverUrl]);
  }
  const noExecute = /not authorized to (analyze|run analysis|create)|not authorized to analyze this project|Insufficient privileges|does not have (the )?(\\?'|")?Execute Analysis|\b403\b[^\r\n]*Forbidden|(HTTP|status( code)?|response( code)?)[:\s]+403\b/i;
  if (noExecute.test(tail)) {
    return new ForeshockError('noExecuteAnalysis', `The token may not run analyses on this project (${step}): ${line(noExecute)}`, [step]);
  }
  const badToken = /Authentication with the server has failed|Not authorized\. (Analyzing this project requires authentication\. )?Please check the (user )?token|\b401\b[^\r\n]*Unauthori[sz]ed|(HTTP|status( code)?|response( code)?)[:\s]+401\b|\bUnauthorized\b|authentication (has )?failed|invalid (user )?token/i;
  if (badToken.test(tail)) {
    return new ForeshockError('badToken', `The server rejected the token in the ${step} step: ${line(badToken)}`);
  }
  const certificate = /PKIX path building failed|unable to find valid certification path|The SSL connection could not be established|remote certificate is invalid|certificate verify failed/i;
  if (certificate.test(tail)) {
    return new ForeshockError('certificate', `The scanner does not trust the server's TLS certificate (${step}): ${line(certificate)}`, [serverUrl, line(certificate)]);
  }
  const java = /could not find 'java'|java executable|JAVA_HOME (is not set|environment variable is not set|.*(invalid|does not (exist|point)))|'java' is not recognized|java: (command )?not found/i;
  if (java.test(tail)) {
    return new ForeshockError('javaMissing', `The scanner needs Java and found none (${step}): ${line(java)}`);
  }
  const unreachable = /Unable to connect to (the )?server|No such host is known|Name or service not known|Connection refused|could not be resolved|actively refused/i;
  if (unreachable.test(tail)) {
    return new ForeshockError('serverUnreachable', `The scanner cannot reach the server (${step}): ${line(unreachable)}`, [serverUrl, line(unreachable)]);
  }
  const noProjects = /unable to collect the required information about your projects|No analysable projects were found/i;
  if (noProjects.test(tail)) {
    return new ForeshockError('noProjectsAnalyzed', `The scanner found no analyzed projects: ${line(noProjects)}`);
  }
  return undefined;
}
