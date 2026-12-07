import type { RuleDescriptionSection } from './copySmells';
import { SonarApiError } from './errors';
import { nodeTransport, type HttpTransport } from './http';
import { formatDuration, nullLogger, type Logger } from './logger';
import { capabilitiesOf, parseVersion, type ServerCapabilities, type Version } from './serverVersion';

/** Trailing slashes removed; `https://host/sonar/` -> `https://host/sonar`. */
export function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export type Edition = 'community' | 'developer' | 'enterprise' | 'datacenter';
/** MQR: Multi-Quality Rule mode (impacts); STANDARD: Standard Experience (types and severities). */
export type IssueMode = 'MQR' | 'STANDARD';

export interface ServerInfo {
  version?: Version;
  /** From api/navigation/global; undefined when the server does not say. */
  edition?: Edition;
  /** From api/system/status: UP, STARTING, DB_MIGRATION_NEEDED, ... */
  status?: string;
  /** 2025.1+ only: which severity model the server shows. Older servers: STANDARD. */
  mode?: IssueMode;
}

export interface Impact {
  softwareQuality: string;
  severity: string;
}

export interface SonarIssue {
  key: string;
  rule: string;
  /** Rule title (from `additionalFields=rules`). */
  ruleName?: string;
  message: string;
  /** The file's component key (`project:path/to/File.cs`). */
  component: string;
  /** Path relative to the analysis base directory, when the server sent it. */
  path?: string;
  line?: number;
  textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number };
  /** Standard Experience severity: BLOCKER, CRITICAL, MAJOR, MINOR, INFO. */
  severity?: string;
  /** Standard Experience type: CODE_SMELL, BUG, VULNERABILITY. */
  type?: string;
  /** MQR impacts (10.2+). */
  impacts: Impact[];
  cleanCodeAttribute?: string;
  cleanCodeAttributeCategory?: string;
  effort?: string;
  status?: string;
}

export interface IssuePage {
  issues: SonarIssue[];
  total: number;
  /** More issues exist on the server than were fetched. */
  truncated: boolean;
}

export interface GateCondition {
  metricKey: string;
  comparator: string;
  errorThreshold?: string;
  actualValue?: string;
  /** OK, ERROR, WARN or NO_VALUE. */
  status: string;
}

export interface GateStatus {
  /** OK, ERROR, WARN or NONE (no gate). */
  status: string;
  conditions: GateCondition[];
  /** The server ignored coverage/duplication conditions because the change is small (fewer than 20 new lines). */
  ignoredConditions: boolean;
}

/** A condition of a quality gate definition (`api/qualitygates/show`). */
export interface GateDefinitionCondition {
  metric: string;
  /** `LT` (fails below `error`) or `GT` (fails above). */
  op: string;
  error: string;
}

export interface GateDefinition {
  name: string;
  conditions: GateDefinitionCondition[];
}

export interface CeTask {
  id: string;
  /** PENDING, IN_PROGRESS, SUCCESS, FAILED, CANCELED */
  status: string;
  errorMessage?: string;
  analysisId?: string;
  pullRequest?: string;
  warnings: string[];
}

export interface ProjectHit {
  key: string;
  name: string;
}

export interface SonarClientOptions {
  serverUrl: string;
  token?: string;
  transport?: HttpTransport;
  logger?: Logger;
  timeoutMs?: number;
}

type Params = Record<string, string | number | boolean | undefined>;

function query(params: Params): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== '');
  return entries.length === 0 ? '' : `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')}`;
}

function serverMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { errors?: { msg?: string }[]; message?: string };
    const messages = (parsed.errors ?? []).map((e) => e.msg).filter((m): m is string => !!m);
    if (messages.length > 0) {
      return messages.join('; ');
    }
    return parsed.message;
  } catch {
    const text = body.trim();
    return text && text.length < 300 && !text.startsWith('<') ? text : undefined;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function abortError(): Error {
  const error = new Error('Cancelled.');
  error.name = 'AbortError';
  return error;
}

/** The SonarQube Web API calls Foreshock needs, adapted to the server version (DESIGN.md 5). */
export class SonarClient {
  readonly serverUrl: string;
  private readonly token: string | undefined;
  private readonly transport: HttpTransport;
  private readonly logger: Logger;
  private readonly timeoutMs: number;
  private version: Version | undefined;
  capabilities: ServerCapabilities;

  constructor(options: SonarClientOptions) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.token = options.token;
    this.transport = options.transport ?? nodeTransport;
    this.logger = options.logger ?? nullLogger;
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.capabilities = capabilitiesOf(undefined);
  }

  get serverVersion(): Version | undefined {
    return this.version;
  }

  /** Adopts a server version (changes the authentication scheme and the API parameters). */
  useVersion(version: Version | undefined): void {
    this.version = version;
    this.capabilities = capabilitiesOf(version);
  }

  private authorization(): string | undefined {
    if (!this.token) {
      return undefined;
    }
    return this.capabilities.auth === 'bearer' ? `Bearer ${this.token}` : `Basic ${Buffer.from(`${this.token}:`).toString('base64')}`;
  }

  /** One GET; logs method, path, status and duration (never the token). */
  async request(path: string, params: Params = {}, options: { auth?: boolean; signal?: AbortSignal; accept?: string } = {}): Promise<string> {
    const target = `${path}${query(params)}`;
    const headers: Record<string, string> = { Accept: options.accept ?? 'application/json', 'User-Agent': 'Foreshock-VSCode' };
    const authorization = options.auth === false ? undefined : this.authorization();
    if (authorization) {
      headers.Authorization = authorization;
    }
    const started = Date.now();
    let response;
    try {
      response = await this.transport({ method: 'GET', url: `${this.serverUrl}${target}`, headers, timeoutMs: this.timeoutMs, signal: options.signal });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.logger.info(`HTTP GET ${target} -> ${code ?? (error as Error).name}: ${(error as Error).message} (${formatDuration(Date.now() - started)})`);
      throw error;
    }
    this.logger.info(`HTTP GET ${target} -> ${response.status} (${formatDuration(Date.now() - started)})`);
    if (response.status < 200 || response.status >= 300) {
      const message = serverMessage(response.body);
      if (message) {
        this.logger.info(`  server says: ${message}`);
      }
      throw new SonarApiError(response.status, path, message);
    }
    return response.body;
  }

  async getJson<T>(path: string, params: Params = {}, options: { auth?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const body = await this.request(path, params, options);
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new SonarApiError(200, path, `not JSON: ${body.slice(0, 120)}`);
    }
  }

  /**
   * api/server/version (plain text). Tried without authentication first (public on every version);
   * with the token when the server forces authentication. Adopts the version.
   */
  async fetchVersion(signal?: AbortSignal): Promise<Version | undefined> {
    let text: string;
    try {
      text = await this.request('/api/server/version', {}, { auth: false, signal, accept: 'text/plain' });
    } catch (error) {
      if (error instanceof SonarApiError && error.status === 401 && this.token) {
        // Bearer works from 10.0; Basic with the token as login works on every version.
        this.capabilities = { ...this.capabilities, auth: 'basic' };
        text = await this.request('/api/server/version', {}, { signal, accept: 'text/plain' });
      } else {
        throw error;
      }
    }
    const version = parseVersion(text);
    this.useVersion(version);
    return version;
  }

  async systemStatus(signal?: AbortSignal): Promise<{ status?: string; version?: string }> {
    return this.getJson('/api/system/status', {}, { auth: false, signal });
  }

  /** api/authentication/validate: true when the token is valid. */
  async validateToken(signal?: AbortSignal): Promise<boolean> {
    const result = await this.getJson<{ valid?: boolean }>('/api/authentication/validate', {}, { signal });
    return result.valid === true;
  }

  /** Edition from api/navigation/global (undefined when missing or not permitted). */
  async edition(signal?: AbortSignal): Promise<Edition | undefined> {
    try {
      const result = await this.getJson<{ edition?: string }>('/api/navigation/global', {}, { signal });
      const edition = result.edition?.toLowerCase();
      return edition === 'community' || edition === 'developer' || edition === 'enterprise' || edition === 'datacenter' ? edition : undefined;
    } catch (error) {
      if (error instanceof SonarApiError) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * MQR mode or Standard Experience (2025.1+): `api/v2/clean-code-policy/mode`, or the setting
   * `sonar.multi-quality-mode.enabled` when the v2 API is not available. It only decides which
   * classification to show: the issue JSON is the same in both modes.
   */
  async issueMode(signal?: AbortSignal): Promise<IssueMode | undefined> {
    if (!this.capabilities.modes) {
      return this.capabilities.impacts ? undefined : 'STANDARD';
    }
    try {
      const result = await this.getJson<{ mode?: string }>('/api/v2/clean-code-policy/mode', {}, { signal });
      if (result.mode === 'MQR') {
        return 'MQR';
      }
      if (result.mode === 'STANDARD_EXPERIENCE') {
        return 'STANDARD';
      }
    } catch (error) {
      if (!(error instanceof SonarApiError)) {
        throw error;
      }
    }
    try {
      const result = await this.getJson<{ settings?: { key: string; value?: string }[] }>('/api/settings/values', { keys: 'sonar.multi-quality-mode.enabled' }, { signal });
      const value = result.settings?.find((s) => s.key === 'sonar.multi-quality-mode.enabled')?.value;
      // The default of 2025.1+ is MQR mode.
      return value === 'false' ? 'STANDARD' : 'MQR';
    } catch (error) {
      if (error instanceof SonarApiError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Version, status, edition and mode in one go (used by Connect and before every run). */
  async serverInfo(signal?: AbortSignal): Promise<ServerInfo> {
    const version = await this.fetchVersion(signal);
    let status: string | undefined;
    try {
      status = (await this.systemStatus(signal)).status;
    } catch (error) {
      if (!(error instanceof SonarApiError)) {
        throw error;
      }
    }
    const edition = this.token ? await this.edition(signal) : undefined;
    const mode = this.token ? await this.issueMode(signal) : undefined;
    return { version, status, edition, mode };
  }

  /** True when the project exists and the token can browse it. */
  async projectExists(projectKey: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.getJson('/api/components/show', { component: projectKey }, { signal });
      return true;
    } catch (error) {
      if (error instanceof SonarApiError && (error.status === 404 || error.status === 403)) {
        return false;
      }
      throw error;
    }
  }

  /** Projects the token can browse whose name or key contains `text`. */
  async searchProjects(text: string, signal?: AbortSignal): Promise<ProjectHit[]> {
    const term = text.trim().replace(/"/g, '');
    try {
      const result = await this.getJson<{ components?: { key: string; name: string }[] }>(
        '/api/components/search_projects',
        { ps: 50, filter: term.length >= 2 ? `query = "${term}"` : undefined },
        { signal },
      );
      return (result.components ?? []).map((c) => ({ key: c.key, name: c.name }));
    } catch (error) {
      if (!(error instanceof SonarApiError) || error.status === 401) {
        throw error;
      }
      // Fallback for servers where the first one is restricted: needs "Administer" though.
      const result = await this.getJson<{ components?: { key: string; name: string }[] }>('/api/projects/search', { ps: 50, q: term.length >= 2 ? term : undefined }, { signal });
      return (result.components ?? []).map((c) => ({ key: c.key, name: c.name }));
    }
  }

  async ceTask(id: string, signal?: AbortSignal): Promise<CeTask> {
    const result = await this.getJson<{ task: { id: string; status: string; errorMessage?: string; analysisId?: string; pullRequest?: string; warnings?: string[] } }>(
      '/api/ce/task',
      { id, additionalFields: 'warnings' },
      { signal },
    );
    const task = result.task;
    return { id: task.id, status: task.status, errorMessage: task.errorMessage, analysisId: task.analysisId, pullRequest: task.pullRequest, warnings: task.warnings ?? [] };
  }

  /** Polls api/ce/task until the background task finishes. */
  async waitForTask(
    id: string,
    options: { signal?: AbortSignal; timeoutMs: number; pollMs?: number; onStatus?: (status: string) => void },
  ): Promise<CeTask> {
    const end = Date.now() + options.timeoutMs;
    let delay = options.pollMs ?? 1000;
    let last = '';
    for (;;) {
      const task = await this.ceTask(id, options.signal);
      if (task.status !== last) {
        last = task.status;
        options.onStatus?.(task.status);
      }
      if (task.status === 'SUCCESS' || task.status === 'FAILED' || task.status === 'CANCELED') {
        return task;
      }
      if (Date.now() + delay > end) {
        return task;
      }
      await sleep(delay, options.signal);
      delay = Math.min(delay * 1.5, 5000);
    }
  }

  /** Open maintainability issues (code smells) of the pull request, at most `max`. */
  async pullRequestCodeSmells(projectKey: string, pullRequest: string | undefined, options: { max?: number; signal?: AbortSignal } = {}): Promise<IssuePage> {
    const max = options.max ?? 1000;
    const pageSize = Math.min(500, max);
    const caps = this.capabilities;
    const issues: SonarIssue[] = [];
    let total = 0;
    for (let page = 1; ; page++) {
      const params: Params = {
        [caps.issueComponentParam]: projectKey,
        pullRequest,
        ps: pageSize,
        p: page,
        s: 'FILE_LINE',
        additionalFields: 'rules',
      };
      if (caps.impacts) {
        params.impactSoftwareQualities = 'MAINTAINABILITY';
      } else {
        params.types = 'CODE_SMELL';
      }
      if (caps.issueStatuses) {
        params.issueStatuses = 'OPEN,CONFIRMED';
      } else {
        params.resolved = 'false';
      }
      const result = await this.getJson<RawIssueResponse>('/api/issues/search', params, { signal: options.signal });
      total = result.paging?.total ?? result.total ?? 0;
      const paths = new Map<string, string>();
      for (const component of result.components ?? []) {
        if (component.path) {
          paths.set(component.key, component.path);
        }
      }
      const ruleNames = new Map((result.rules ?? []).map((r) => [r.key, r.name]));
      for (const raw of result.issues ?? []) {
        issues.push({ ...toIssue(raw, projectKey, paths), ruleName: ruleNames.get(raw.rule) });
      }
      const fetchedAll = (result.issues ?? []).length < pageSize || issues.length >= total;
      if (fetchedAll || issues.length >= max) {
        break;
      }
    }
    return { issues: issues.slice(0, max), total, truncated: total > Math.min(issues.length, max) };
  }

  /**
   * The quality gate of exactly one analysis (`analysisId` of the background task: no race with
   * other analyses), else of the pull request. Conditions without a value can be missing.
   */
  async pullRequestGate(projectKey: string, pullRequest: string | undefined, signal?: AbortSignal, analysisId?: string): Promise<GateStatus> {
    const result = await this.getJson<{ projectStatus: { status?: string; conditions?: GateCondition[]; ignoredConditions?: boolean } }>(
      '/api/qualitygates/project_status',
      analysisId ? { analysisId } : { projectKey, pullRequest },
      { signal },
    );
    const status = result.projectStatus ?? {};
    return {
      status: status.status ?? 'NONE',
      conditions: (status.conditions ?? []).map((c) => ({
        metricKey: c.metricKey,
        comparator: c.comparator,
        errorThreshold: c.errorThreshold,
        actualValue: c.actualValue,
        status: c.status,
      })),
      ignoredConditions: status.ignoredConditions === true,
    };
  }

  /**
   * The quality gate assigned to the project (`api/qualitygates/get_by_project`, the default gate
   * when none is assigned) and its conditions (`api/qualitygates/show`). Browse on the project.
   */
  async projectGate(projectKey: string, signal?: AbortSignal): Promise<GateDefinition> {
    const assigned = await this.getJson<{ qualityGate?: { name?: string } }>('/api/qualitygates/get_by_project', { project: projectKey }, { signal });
    const name = assigned.qualityGate?.name;
    if (!name) {
      return { name: '', conditions: [] };
    }
    const gate = await this.getJson<{ name?: string; conditions?: { metric?: string; op?: string; error?: string }[] }>('/api/qualitygates/show', { name }, { signal });
    return {
      name: gate.name ?? name,
      conditions: (gate.conditions ?? [])
        .filter((c) => c.metric && c.op && c.error !== undefined)
        .map((c) => ({ metric: c.metric as string, op: c.op as string, error: String(c.error) })),
    };
  }

  /**
   * A rule's description (`api/rules/show`, Browse is enough): the sections of 9.6+ (`descriptionSections`,
   * HTML) or the older `htmlDesc`.
   */
  async ruleDetails(key: string, signal?: AbortSignal): Promise<{ name?: string; sections: RuleDescriptionSection[]; htmlDesc?: string }> {
    const result = await this.getJson<{ rule?: { name?: string; descriptionSections?: RuleDescriptionSection[]; htmlDesc?: string } }>('/api/rules/show', { key }, { signal });
    return { name: result.rule?.name, sections: result.rule?.descriptionSections ?? [], htmlDesc: result.rule?.htmlDesc };
  }

  /** Effective values of settings for a project (`api/settings/values`): multi-value settings as lists. */
  async settingValues(projectKey: string, keys: readonly string[], signal?: AbortSignal): Promise<Map<string, string | string[]>> {
    const result = await this.getJson<{ settings?: { key: string; value?: string; values?: string[] }[] }>('/api/settings/values', { component: projectKey, keys: keys.join(',') }, { signal });
    const values = new Map<string, string | string[]>();
    for (const setting of result.settings ?? []) {
      const value = setting.values ?? setting.value;
      if (value !== undefined) {
        values.set(setting.key, value);
      }
    }
    return values;
  }

  /** Measure values of the pull request (`value`, or `period.value` for new-code metrics on older servers). */
  async pullRequestMeasures(projectKey: string, pullRequest: string | undefined, metricKeys: readonly string[], signal?: AbortSignal): Promise<Map<string, string>> {
    const result = await this.getJson<{ component?: { measures?: RawMeasure[] } }>(
      '/api/measures/component',
      { component: projectKey, pullRequest, metricKeys: metricKeys.join(',') },
      { signal },
    );
    const values = new Map<string, string>();
    for (const measure of result.component?.measures ?? []) {
      const value = measure.value ?? measure.period?.value ?? measure.periods?.[0]?.value;
      if (value !== undefined) {
        values.set(measure.metric, String(value));
      }
    }
    return values;
  }

  /** Page of the pull request on the server. */
  pullRequestUrl(projectKey: string, pullRequest: string | undefined): string {
    return `${this.serverUrl}/dashboard${query({ id: projectKey, pullRequest })}`;
  }

  issuesUrl(projectKey: string, pullRequest: string | undefined): string {
    return `${this.serverUrl}/project/issues${query({ id: projectKey, pullRequest, resolved: 'false' })}`;
  }

  issueUrl(projectKey: string, pullRequest: string | undefined, issueKey: string): string {
    return `${this.serverUrl}/project/issues${query({ id: projectKey, pullRequest, open: issueKey })}`;
  }
}

interface RawMeasure {
  metric: string;
  value?: string;
  period?: { value?: string };
  periods?: { value?: string }[];
}

interface RawIssue {
  key: string;
  rule: string;
  message?: string;
  component: string;
  line?: number;
  textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number };
  severity?: string;
  type?: string;
  impacts?: Impact[];
  cleanCodeAttribute?: string;
  cleanCodeAttributeCategory?: string;
  effort?: string;
  debt?: string;
  status?: string;
  issueStatus?: string;
}

interface RawIssueResponse {
  total?: number;
  paging?: { pageIndex: number; pageSize: number; total: number };
  issues?: RawIssue[];
  components?: { key: string; path?: string; qualifier?: string }[];
  rules?: { key: string; name: string }[];
}

function toIssue(raw: RawIssue, projectKey: string, paths: Map<string, string>): SonarIssue {
  let path = paths.get(raw.component);
  if (!path && raw.component.startsWith(`${projectKey}:`)) {
    path = raw.component.slice(projectKey.length + 1);
  }
  return {
    key: raw.key,
    rule: raw.rule,
    message: raw.message ?? '',
    component: raw.component,
    path,
    line: raw.line ?? raw.textRange?.startLine,
    textRange: raw.textRange,
    severity: raw.severity,
    type: raw.type,
    impacts: raw.impacts ?? [],
    cleanCodeAttribute: raw.cleanCodeAttribute,
    cleanCodeAttributeCategory: raw.cleanCodeAttributeCategory,
    effort: raw.effort ?? raw.debt,
    status: raw.issueStatus ?? raw.status,
  };
}
