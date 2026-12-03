import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.join(__dirname, '..', '..');
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as Record<string, unknown>;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : entry.name.endsWith('.ts') ? [full] : [];
  });
}

interface Manifest {
  activationEvents: string[];
  engines: { vscode: string };
  contributes: {
    configuration: { properties: Record<string, unknown> };
    commands: { command: string; title: string }[];
    menus: Record<string, { command: string }[]>;
    views: Record<string, { id: string }[]>;
    viewsContainers: { activitybar: { id: string; icon: string }[] };
  };
}

describe('localization and manifest', () => {
  it('translates every runtime string (vscode.l10n.t) into Turkish, with the same placeholders', () => {
    const bundle = read('l10n/bundle.l10n.tr.json');
    const keys = new Set<string>();
    for (const file of sourceFiles(path.join(root, 'src'))) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${file} uses l10n.t with a double-quoted or template string`).not.toMatch(/l10n\.t\(\s*["`]/);
      for (const match of text.matchAll(/l10n\.t\(\s*'((?:[^'\\]|\\.)*)'/g)) {
        keys.add(match[1].replace(/\\'/g, "'"));
      }
    }
    expect(keys.size).toBeGreaterThan(100);
    expect([...keys].filter((key) => !(key in bundle))).toEqual([]);
    expect(Object.keys(bundle).filter((key) => !keys.has(key))).toEqual([]);
    for (const key of keys) {
      const placeholders = (s: string) => (s.match(/\{\d+\}/g) ?? []).sort().join();
      expect(placeholders(String(bundle[key])), key).toBe(placeholders(key));
    }
  });

  it('has a Turkish entry for every contribution string, and every %key% is defined', () => {
    const english = read('package.nls.json');
    const turkish = read('package.nls.tr.json');
    expect(Object.keys(turkish).sort()).toEqual(Object.keys(english).sort());
    const manifest = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const used = [...manifest.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]);
    expect(used.filter((key) => !(key in english))).toEqual([]);
    expect(Object.keys(english).filter((key) => !used.includes(key))).toEqual([]);
  });

  it('registers every contributed command and reads every contributed setting', () => {
    const manifest = read('package.json') as unknown as Manifest;
    const extension = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
    const settings = fs.readFileSync(path.join(root, 'src', 'vscode', 'settings.ts'), 'utf8');
    const commands = manifest.contributes.commands.map((c) => c.command);
    expect(commands.sort()).toEqual([...extension.matchAll(/registerCommand\('([^']+)'/g)].map((m) => m[1]).sort());
    for (const menu of Object.values(manifest.contributes.menus).flat()) {
      expect(commands, menu.command).toContain(menu.command);
    }
    for (const key of Object.keys(manifest.contributes.configuration.properties)) {
      expect(settings, key).toContain(`'${key.replace('foreshock.', '')}'`);
    }
    expect(manifest.activationEvents).toEqual(['workspaceContains:**/*.sln', 'workspaceContains:**/*.slnx', 'workspaceContains:**/*.csproj']);
    expect(manifest.engines.vscode).toBe('^1.85.0');
    expect(fs.existsSync(path.join(root, manifest.contributes.viewsContainers.activitybar[0].icon))).toBe(true);
    expect(manifest.contributes.views.foreshock.map((v) => v.id)).toEqual(['foreshock.results']);
  });
});
