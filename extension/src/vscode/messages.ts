import * as vscode from 'vscode';
import type { ForeshockError } from '../core/errors';
import type { StepId } from '../core/analysis';

export type ActionId = 'connect' | 'installScanner' | 'scannerPathSetting' | 'restore' | 'fetchBase' | 'selectProject' | 'showOutput' | 'copyLog' | 'tokenTransportSetting';

export interface ErrorPresentation {
  message: string;
  actions: ActionId[];
}

/** The localized, actionable message for a failure (DESIGN.md "Errors"). */
export function presentError(error: ForeshockError): ErrorPresentation {
  const a = error.args;
  switch (error.code) {
    case 'notConnected':
      return { message: vscode.l10n.t('Foreshock is not connected to a SonarQube server yet.'), actions: ['connect'] };
    case 'invalidUrl':
      return { message: vscode.l10n.t('"{0}" is not a valid server URL. Use the address you open SonarQube with, for example https://sonar.example.com.', a[0] ?? ''), actions: ['connect'] };
    case 'serverUnreachable':
      return { message: vscode.l10n.t('Cannot reach the SonarQube server {0} ({1}). Check the URL, VPN and proxy settings (http.proxy).', a[0] ?? '', a[1] ?? ''), actions: ['connect', 'showOutput'] };
    case 'certificate':
      return {
        message: vscode.l10n.t(
          'The TLS certificate of {0} is not trusted ({1}). For VS Code, keep http.systemCertificates on and install the company CA in the system store; for the scanner, add the CA to a Java trust store (sonar.scanner.truststorePath).',
          a[0] ?? '',
          a[1] ?? '',
        ),
        actions: ['showOutput', 'copyLog'],
      };
    case 'badToken':
      return { message: vscode.l10n.t('The server rejected the token (401). It may be expired or revoked: create a new user token in SonarQube (My Account > Security) and connect again.'), actions: ['connect', 'tokenTransportSetting', 'showOutput'] };
    case 'forbidden':
      return { message: vscode.l10n.t('The token has no permission for {0} (403). It needs "Browse" on the project.', a[0] ?? ''), actions: ['showOutput', 'copyLog'] };
    case 'noExecuteAnalysis':
      return {
        message: vscode.l10n.t('The server refused the analysis upload (step {0}): the token needs the "Execute Analysis" permission on the project, or the project key is wrong (the token may not create projects). Check foreshock.projectKey, or ask a SonarQube administrator.', a[0] ?? ''),
        actions: ['showOutput', 'tokenTransportSetting', 'copyLog'],
      };
    case 'communityEdition':
      return { message: vscode.l10n.t('The server does not offer pull request analysis (Community edition/build). Foreshock needs SonarQube Developer Edition or higher.'), actions: ['showOutput'] };
    case 'serverTooOld':
      return { message: vscode.l10n.t('SonarQube {0} is too old: Foreshock needs 9.9 LTA or newer.', a[0] ?? ''), actions: ['showOutput'] };
    case 'serverNotUp':
      return { message: vscode.l10n.t('The SonarQube server is not ready (status {0}). Try again later.', a[0] ?? ''), actions: ['showOutput'] };
    case 'noSolution':
      return { message: vscode.l10n.t('No .sln or .slnx file was found in the workspace. Open the folder of your solution or set foreshock.solution.'), actions: [] };
    case 'notGitRepository':
      return { message: vscode.l10n.t('{0} is not inside a git repository. Pull request analysis compares your branch with the base branch in git.', a[0] ?? ''), actions: [] };
    case 'detachedHead':
      return { message: vscode.l10n.t('HEAD is detached. Check out your branch (git switch <branch>) and run again.'), actions: [] };
    case 'baseBranchMissing':
      return { message: vscode.l10n.t('The base branch "{0}" is not available locally. Fetch it (git fetch origin {0}) or change foreshock.baseBranch.', a[0] ?? ''), actions: ['fetchBase'] };
    case 'noProjectKey':
      return { message: vscode.l10n.t('No SonarQube project key is set for this solution.'), actions: ['selectProject'] };
    case 'projectNotFound':
      return { message: vscode.l10n.t('The project "{0}" was not found on the server.', a[0] ?? ''), actions: ['selectProject'] };
    case 'dotnetMissing':
      return { message: vscode.l10n.t('"{0}" was not found. Install the .NET SDK or set foreshock.dotnetPath.', a[0] ?? ''), actions: [] };
    case 'scannerMissing':
      return {
        message: a[0]
          ? vscode.l10n.t('foreshock.scannerPath ({0}) does not point to SonarScanner.MSBuild.dll/.exe or a folder containing it.', a[0])
          : vscode.l10n.t('SonarScanner for .NET is not installed. Install it as a .NET global tool, or download the zip and set foreshock.scannerPath if NuGet is blocked.'),
        actions: ['installScanner', 'scannerPathSetting'],
      };
    case 'scannerFailed':
      return { message: vscode.l10n.t('The scanner step "{0}" failed ({1}). See the output for details.', a[0] ?? '', a[1] ?? ''), actions: ['showOutput', 'copyLog'] };
    case 'javaMissing':
      return {
        message: vscode.l10n.t('The scanner needs Java and none was found. Servers 10.6+ provide one automatically with SonarScanner for .NET 7+ unless an administrator turned that off; otherwise install Java 17+ and set JAVA_HOME, or add sonar.scanner.javaExePath to foreshock.scannerProperties.'),
        actions: ['showOutput'],
      };
    case 'restoreNeeded':
      return { message: vscode.l10n.t('Packages are not restored. Foreshock builds with --no-restore: run "dotnet restore" once, then try again.'), actions: ['restore'] };
    case 'buildFailed':
      return { message: vscode.l10n.t('The build failed ({0} error lines in the output).', a[0] ?? '0'), actions: ['showOutput'] };
    case 'testsFailedToRun':
      return { message: vscode.l10n.t('dotnet test failed before running tests (exit code {0}).', a[0] ?? ''), actions: ['showOutput'] };
    case 'noProjectsAnalyzed':
      return { message: vscode.l10n.t('The scanner found no analyzed projects in the build. See the output.'), actions: ['showOutput', 'copyLog'] };
    case 'reportTaskMissing':
      return { message: vscode.l10n.t('The scanner finished without a report-task.txt, so the result cannot be followed. See the output.'), actions: ['showOutput', 'copyLog'] };
    case 'analysisFailed':
      return { message: vscode.l10n.t('The server could not process the analysis ({0}): {1}', a[0] ?? '', a[1] ?? ''), actions: ['showOutput', 'copyLog'] };
    case 'analysisTimeout':
      return { message: vscode.l10n.t('The server did not finish the analysis in {0} s (status {1}). Raise foreshock.analysisTimeoutSeconds or try again.', a[0] ?? '', a[1] ?? ''), actions: ['showOutput'] };
    case 'apiError':
      return { message: vscode.l10n.t('SonarQube API {0} returned HTTP {1}. {2}', a[0] ?? '', a[1] ?? '', a[2] ?? ''), actions: ['showOutput', 'copyLog'] };
    case 'cancelled':
      return { message: vscode.l10n.t('Cancelled.'), actions: [] };
    case 'busy':
      return { message: vscode.l10n.t('A Foreshock run is already in progress.'), actions: [] };
    case 'gitMissing':
      return { message: vscode.l10n.t('git was not found. Install git and make sure it is on PATH, then restart VS Code.'), actions: ['showOutput'] };
    case 'localCoverageUnavailable':
      return {
        message: vscode.l10n.t('The local coverage check needs coverlet.collector in your test projects (the default in dotnet test templates). Add the package, or use Full Analysis, which also works with dotnet-coverage.'),
        actions: ['showOutput'],
      };
    default:
      return { message: error.message, actions: ['showOutput'] };
  }
}

export function actionTitle(action: ActionId): string {
  switch (action) {
    case 'connect':
      return vscode.l10n.t('Connect');
    case 'installScanner':
      return vscode.l10n.t('Install Scanner');
    case 'scannerPathSetting':
      return vscode.l10n.t('Set Scanner Path');
    case 'restore':
      return vscode.l10n.t('Run dotnet restore');
    case 'fetchBase':
      return vscode.l10n.t('Fetch Base Branch');
    case 'selectProject':
      return vscode.l10n.t('Select Project');
    case 'showOutput':
      return vscode.l10n.t('Show Output');
    case 'copyLog':
      return vscode.l10n.t('Copy Diagnostic Log');
    case 'tokenTransportSetting':
      return vscode.l10n.t('Token Settings');
  }
}

export function stepLabel(step: StepId): string {
  switch (step) {
    case 'server':
      return vscode.l10n.t('Checking the server…');
    case 'git':
      return vscode.l10n.t('Reading git…');
    case 'tools':
      return vscode.l10n.t('Finding the scanner…');
    case 'prebuild':
      return vscode.l10n.t('Building (no analyzers)…');
    case 'begin':
      return vscode.l10n.t('Preparing the analysis…');
    case 'build':
      return vscode.l10n.t('Building…');
    case 'test':
      return vscode.l10n.t('Running tests…');
    case 'end':
      return vscode.l10n.t('Uploading the analysis…');
    case 'wait':
      return vscode.l10n.t('Waiting for the server…');
    case 'results':
      return vscode.l10n.t('Reading the results…');
  }
}
