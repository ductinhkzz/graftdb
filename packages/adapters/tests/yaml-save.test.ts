import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GraftConfig } from '@ghost-alpha/graftdb-contracts';
import { loadGraftConfigFile, saveGraftConfigFile } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'graftdb-yaml-save-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('saveGraftConfigFile', () => {
  it('writes a valid config and round-trips through loadGraftConfigFile', async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'graftdb.yaml');
    const config: GraftConfig = {
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      onUnbreakableCycle: 'error',
      caps: {
        maxRowsPerTable: 5_000,
        maxTotalRows: 25_000,
        maxDepth: 4,
        defaultChildLimit: 10,
      },
      targets: [{ mode: 'sample', table: 'main.users', limit: 50 }],
      pii: [{ table: 'main.users', column: 'email', transformer: 'email' }],
    };

    const saveRes = await saveGraftConfigFile(configPath, config);
    expect(saveRes.ok).toBe(true);

    const loadRes = await loadGraftConfigFile(configPath);
    expect(loadRes.ok).toBe(true);
    if (loadRes.ok) {
      expect(loadRes.value).toEqual(config);
    }
  });

  it('preserves YAML comments when updating an existing config file', async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'graftdb.yaml');
    const initialYaml = [
      '# Team subsetting configuration',
      'version: 1',
      '# Source database dialect',
      'dialect: sqlite',
      'sourceEnv: GRAFTDB_SOURCE_URL',
      'secretEnv: GRAFTDB_SECRET',
      'onUnbreakableCycle: error',
      '# Seed root tables',
      'targets:',
      '  - mode: sample',
      '    table: main.users',
      '    limit: 25',
      '',
    ].join('\n');
    await writeFile(configPath, initialYaml, 'utf8');

    const updated: GraftConfig = {
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      onUnbreakableCycle: 'defer-constraints',
      targets: [{ mode: 'sample', table: 'main.users', limit: 100 }],
      pii: [{ table: 'main.users', column: 'email', transformer: 'email' }],
    };

    const saveRes = await saveGraftConfigFile(configPath, updated);
    expect(saveRes.ok).toBe(true);

    const written = await readFile(configPath, 'utf8');
    expect(written).toContain('# Team subsetting configuration');
    expect(written).toContain('# Source database dialect');
    expect(written).toContain('# Seed root tables');

    const reloaded = await loadGraftConfigFile(configPath);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(reloaded.value.onUnbreakableCycle).toBe('defer-constraints');
      expect(reloaded.value.targets[0]).toEqual({
        mode: 'sample',
        table: 'main.users',
        limit: 100,
      });
      expect(reloaded.value.pii).toEqual([
        { table: 'main.users', column: 'email', transformer: 'email' },
      ]);
    }
  });

  it('rejects inline database URIs without modifying an existing file', async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'graftdb.yaml');
    const sentinel = '# original file\nversion: 1\n';
    await writeFile(configPath, sentinel, 'utf8');

    const invalidConfig: GraftConfig = {
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'postgres://user:pass@localhost:5432/app',
      secretEnv: 'GRAFTDB_SECRET',
      onUnbreakableCycle: 'error',
      targets: [{ mode: 'full', table: 'public.users' }],
    };

    const saveRes = await saveGraftConfigFile(configPath, invalidConfig);
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) {
      expect(saveRes.error.code).toBe('CONFIG_VALIDATION');
    }

    const after = await readFile(configPath, 'utf8');
    expect(after).toBe(sentinel);
  });
});
