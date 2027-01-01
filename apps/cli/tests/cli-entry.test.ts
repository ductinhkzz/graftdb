import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('graftdb CLI symlink entrypoint', () => {
  it('runs normally when invoked through a bin symlink (npx / global install)', () => {
    const distCliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');
    const dir = mkdtempSync(join(tmpdir(), 'graftdb-bin-link-'));
    tempDirs.push(dir);
    const symlinkPath = join(dir, 'graftdb');
    symlinkSync(distCliPath, symlinkPath);

    const output = execFileSync(process.execPath, [symlinkPath, '--version'], {
      encoding: 'utf8',
    });

    expect(output).toBe('0.1.2\n');
  });
});
