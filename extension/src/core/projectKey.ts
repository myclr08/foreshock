import * as fs from 'fs';
import * as path from 'path';
import { parseProperties } from './reportTask';

export interface DetectedKey {
  key: string;
  /** The file it came from (absolute). */
  file: string;
  kind: 'sonar-project.properties' | 'azure-pipelines' | 'github-workflow' | 'pipeline';
}

/** Folders that usually hold CI definitions (searched up to 3 levels deep). */
const CI_FOLDERS = ['.github/workflows', '.azure-pipelines', '.azuredevops', '.pipelines', 'pipelines', 'azure-pipelines', 'build', 'ci', 'eng', '.ci', 'deploy'];
const MAX_FILE_BYTES = 1_000_000;

function readSmall(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return undefined;
    }
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function yamlFiles(directory: string, depth: number, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      out.push(full);
    } else if (entry.isDirectory() && depth > 0 && !['node_modules', 'bin', 'obj', '.git'].includes(entry.name)) {
      yamlFiles(full, depth - 1, out);
    }
  }
}

/** A usable key: no pipeline variables (`$(x)`, `${{ x }}`, `${x}`), no spaces. */
function usable(value: string | undefined): string | undefined {
  const key = (value ?? '').trim().replace(/^['"]|['"]$/g, '');
  if (!key || /\$\(|\$\{|\s/.test(key)) {
    return undefined;
  }
  return key;
}

/** `projectKey:` inputs of SonarQubePrepare / SonarCloudPrepare tasks in an Azure Pipelines file. */
export function keysFromAzurePipelines(text: string): string[] {
  const keys: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/\b(SonarQubePrepare|SonarCloudPrepare)@\d+/.test(lines[i])) {
      continue;
    }
    const indent = lines[i].search(/\S/);
    for (let j = i + 1; j < lines.length && j < i + 60; j++) {
      const line = lines[j];
      if (line.trim() && line.search(/\S/) <= indent && /^\s*-\s/.test(line)) {
        break; // the next step
      }
      const match = /^\s*projectKey\s*:\s*(.+?)\s*(#.*)?$/.exec(line);
      if (match) {
        const key = usable(match[1]);
        if (key) {
          keys.push(key);
        }
        break;
      }
      // Inline MSBuild/dotnet scanner arguments: extraProperties / cliProjectKey.
      const cli = /^\s*cliProjectKey\s*:\s*(.+?)\s*(#.*)?$/.exec(line);
      if (cli) {
        const key = usable(cli[1]);
        if (key) {
          keys.push(key);
        }
        break;
      }
    }
  }
  return keys;
}

/** `/k:<key>` of `sonarscanner begin` and `-Dsonar.projectKey=<key>` / `sonar.projectKey=<key>` in a script. */
export function keysFromScannerCommands(text: string): string[] {
  const keys: string[] = [];
  for (const match of text.matchAll(/sonarscanner(?:\.exe)?\s+begin\b[^\n]*?\s\/k(?:ey)?:\s*("[^"]+"|'[^']+'|[^\s"']+)/gi)) {
    const key = usable(match[1]);
    if (key) {
      keys.push(key);
    }
  }
  for (const match of text.matchAll(/(?:-D|\/d:)sonar\.projectKey=("[^"]+"|'[^']+'|[^\s"']+)/gi)) {
    const key = usable(match[1]);
    if (key) {
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Project keys found near the solution: `sonar-project.properties` (solution folder, then the
 * repository root), Azure Pipelines (SonarQubePrepare `projectKey`) and GitHub workflows (`/k:`).
 * Each distinct key once, in that order.
 */
export function detectProjectKeys(solutionDirectory: string, repositoryRoot: string | undefined): DetectedKey[] {
  const found: DetectedKey[] = [];
  const add = (key: string, file: string, kind: DetectedKey['kind']) => {
    if (!found.some((f) => f.key === key)) {
      found.push({ key, file, kind });
    }
  };
  const roots = [...new Set([solutionDirectory, repositoryRoot].filter((r): r is string => !!r).map((r) => path.resolve(r)))];

  for (const root of roots) {
    const file = path.join(root, 'sonar-project.properties');
    const text = readSmall(file);
    const key = text ? usable(parseProperties(text)['sonar.projectKey']) : undefined;
    if (key) {
      add(key, file, 'sonar-project.properties');
    }
  }

  const files: string[] = [];
  for (const root of roots) {
    yamlFiles(root, 0, files);
    for (const folder of CI_FOLDERS) {
      yamlFiles(path.join(root, ...folder.split('/')), 3, files);
    }
  }
  for (const file of [...new Set(files)].slice(0, 300)) {
    const text = readSmall(file);
    if (!text || !/sonar/i.test(text)) {
      continue;
    }
    const isGitHub = file.split(path.sep).join('/').includes('.github/workflows/');
    for (const key of keysFromAzurePipelines(text)) {
      add(key, file, 'azure-pipelines');
    }
    for (const key of keysFromScannerCommands(text)) {
      add(key, file, isGitHub ? 'github-workflow' : 'pipeline');
    }
  }
  return found;
}
