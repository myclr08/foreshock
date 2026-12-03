import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { detectProjectKeys, keysFromAzurePipelines, keysFromScannerCommands } from '../../src/core/projectKey';
import { tempDir, writeFile } from './helpers';

const azure = `
trigger: [master]
steps:
  - task: NuGetAuthenticate@1
  - task: SonarQubePrepare@7
    displayName: Prepare analysis
    inputs:
      SonarQube: 'sonar-connection'
      scannerMode: 'dotnet'
      projectKey: 'billing-api'   # the key
      projectName: Billing API
  - task: SonarQubePrepare@7
    inputs:
      projectKey: $(SonarProjectKey)
  - task: DotNetCoreCLI@2
    inputs:
      projectKey: not-a-sonar-input
`;

describe('project key detection', () => {
  it('reads SonarQubePrepare projectKey inputs, skipping pipeline variables and other tasks', () => {
    expect(keysFromAzurePipelines(azure)).toEqual(['billing-api']);
  });

  it('reads /k: and sonar.projectKey from scanner command lines', () => {
    const workflow = `
      - run: dotnet sonarscanner begin /k:"orders-service" /d:sonar.host.url="\${{ secrets.SONAR_HOST_URL }}"
      - run: dotnet-sonarscanner begin /k:\${{ vars.KEY }}
      - run: sonar-scanner -Dsonar.projectKey=web-frontend`;
    expect(keysFromScannerCommands(workflow)).toEqual(['orders-service', 'web-frontend']);
  });

  it('collects keys from sonar-project.properties, Azure Pipelines and GitHub workflows, each once', () => {
    const { dir, cleanup } = tempDir();
    try {
      const solutionDir = path.join(dir, 'src');
      writeFile(path.join(solutionDir, 'sonar-project.properties'), 'sonar.projectKey=from-properties\n');
      writeFile(path.join(dir, 'azure-pipelines.yml'), azure);
      writeFile(path.join(dir, 'pipelines', 'templates', 'sonar.yaml'), azure.replace('billing-api', 'from-template'));
      writeFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'jobs:\n  a:\n    steps:\n      - run: dotnet sonarscanner begin /k:from-github\n      - run: dotnet sonarscanner begin /k:from-properties\n');
      writeFile(path.join(dir, 'unrelated.yml'), 'name: nothing here');
      const found = detectProjectKeys(solutionDir, dir);
      expect(found.map((f) => [f.key, f.kind])).toEqual([
        ['from-properties', 'sonar-project.properties'],
        ['billing-api', 'azure-pipelines'],
        ['from-github', 'github-workflow'],
        ['from-template', 'azure-pipelines'],
      ]);
      expect(detectProjectKeys(path.join(dir, 'nothing'), undefined)).toEqual([]);
    } finally {
      cleanup();
    }
  });
});
