import * as vscode from 'vscode';
import { fromApiError, isForeshockError } from '../core/errors';
import type { HttpTransport } from '../core/http';
import type { Logger } from '../core/logger';
import { normalizeServerUrl, SonarClient } from '../core/sonarClient';
import { presentError } from './messages';
import { SECTION } from './settings';

/** Where the token is kept: VS Code SecretStorage (the OS keychain), one entry per server URL. */
export function secretKey(serverUrl: string): string {
  return `foreshock.token:${normalizeServerUrl(serverUrl).toLowerCase()}`;
}

export interface Connection {
  serverUrl: string;
  token: string;
}

export class ConnectionStore {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly logger: Logger,
    private readonly transport?: HttpTransport,
  ) {}

  serverUrl(): string {
    return normalizeServerUrl(vscode.workspace.getConfiguration(SECTION).get<string>('serverUrl', ''));
  }

  async get(): Promise<Connection | undefined> {
    const serverUrl = this.serverUrl();
    if (!serverUrl) {
      return undefined;
    }
    const token = await this.secrets.get(secretKey(serverUrl));
    return token ? { serverUrl, token } : undefined;
  }

  async isConnected(): Promise<boolean> {
    return (await this.get()) !== undefined;
  }

  client(connection: Partial<Connection> & { serverUrl: string }): SonarClient {
    return new SonarClient({ serverUrl: connection.serverUrl, token: connection.token, transport: this.transport, logger: this.logger });
  }

  async save(serverUrl: string, token: string): Promise<void> {
    const url = normalizeServerUrl(serverUrl);
    await this.secrets.store(secretKey(url), token);
    const config = vscode.workspace.getConfiguration(SECTION);
    if (normalizeServerUrl(config.inspect<string>('serverUrl')?.globalValue ?? '') !== url) {
      await config.update('serverUrl', url, vscode.ConfigurationTarget.Global);
    }
    this.changed.fire();
  }

  /** Forgets the token of the current server (the URL stays, so reconnecting asks only for a token). */
  async forget(): Promise<void> {
    const url = this.serverUrl();
    if (url) {
      await this.secrets.delete(secretKey(url));
    }
    this.changed.fire();
  }

  /**
   * "Connect to SonarQube": URL (checked without the token first, so a wrong URL is reported as such),
   * then the token (password box), validated with api/authentication/validate. Returns false when the
   * user gave up.
   */
  async connectInteractively(): Promise<boolean> {
    let url = this.serverUrl();
    for (;;) {
      const entered = await vscode.window.showInputBox({
        title: vscode.l10n.t('Connect to SonarQube (1/2): server URL'),
        prompt: vscode.l10n.t('The address you open SonarQube with in the browser.'),
        placeHolder: 'https://sonarqube.example.com',
        value: url,
        ignoreFocusOut: true,
        validateInput: (value) => (/^https?:\/\/[^\s/]+/i.test(value.trim()) ? undefined : vscode.l10n.t('Enter an http:// or https:// URL.')),
      });
      if (entered === undefined) {
        return false;
      }
      url = normalizeServerUrl(entered);
      const probe = this.client({ serverUrl: url });
      try {
        const version = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Contacting {0}…', url) }, () => probe.fetchVersion());
        this.logger.info(`Connect: ${url} answers, SonarQube ${version?.raw ?? 'unknown version'}.`);
        break;
      } catch (error) {
        const failure = fromApiError(error, url);
        if (failure.code === 'badToken') {
          break; // The server wants authentication even for its version: check it with the token.
        }
        const retry = vscode.l10n.t('Change URL');
        const choice = await vscode.window.showErrorMessage(presentError(failure).message, retry);
        if (choice !== retry) {
          return false;
        }
      }
    }

    for (;;) {
      const token = await vscode.window.showInputBox({
        title: vscode.l10n.t('Connect to SonarQube (2/2): token'),
        prompt: vscode.l10n.t('A user token (My Account > Security > Generate Tokens). It is kept in the operating system keychain, never in settings.'),
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim().length >= 8 ? undefined : vscode.l10n.t('Paste the whole token.')),
      });
      if (token === undefined) {
        return false;
      }
      const client = this.client({ serverUrl: url, token: token.trim() });
      try {
        const info = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Checking the token…') }, async () => {
          const server = await client.serverInfo();
          const valid = await client.validateToken();
          return { server, valid };
        });
        if (!info.valid) {
          const again = vscode.l10n.t('Enter Again');
          const choice = await vscode.window.showErrorMessage(vscode.l10n.t('The server says this token is not valid. It may be expired, revoked or mistyped.'), again);
          if (choice === again) {
            continue;
          }
          return false;
        }
        await this.save(url, token.trim());
        const version = info.server.version?.raw ?? '?';
        this.logger.info(`Connect: token valid; SonarQube ${version}, edition ${info.server.edition ?? 'unknown'}, mode ${info.server.mode ?? 'n/a'}.`);
        if (info.server.edition === 'community') {
          void vscode.window.showWarningMessage(
            vscode.l10n.t('Connected, but {0} is a Community edition/build: it has no pull request analysis, which Foreshock needs (Developer Edition or higher).', url),
          );
        } else {
          void vscode.window.showInformationMessage(vscode.l10n.t('Connected to SonarQube {0} ({1}).', version, info.server.edition ?? vscode.l10n.t('edition unknown')));
        }
        return true;
      } catch (error) {
        const failure = isForeshockError(error) ? error : fromApiError(error, url);
        const again = vscode.l10n.t('Enter Again');
        const choice = await vscode.window.showErrorMessage(presentError(failure).message, again);
        if (choice !== again) {
          return false;
        }
      }
    }
  }

  dispose(): void {
    this.changed.dispose();
  }
}
