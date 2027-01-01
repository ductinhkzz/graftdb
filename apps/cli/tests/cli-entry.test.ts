import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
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

function readExpectedCliVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(pkgUrl, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    typeof parsed.version !== 'string' ||
    parsed.version.length === 0
  ) {
    throw new Error(`Invalid or missing version field in ${pkgUrl.href}`);
  }
  return parsed.version;
}

describe('graftdb CLI symlink entrypoint', () => {
  it('runs normally when invoked through a bin symlink (npx / global install)', () => {
    const distCliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');
    const expectedVersion = readExpectedCliVersion();
    const dir = mkdtempSync(join(tmpdir(), 'graftdb-bin-link-'));
    tempDirs.push(dir);
    const symlinkPath = join(dir, 'graftdb');
    symlinkSync(distCliPath, symlinkPath);

    const output = execFileSync(process.execPath, [symlinkPath, '--version'], {
      encoding: 'utf8',
    });

    expect(output).toBe(`${expectedVersion}\n`);
  });
});
