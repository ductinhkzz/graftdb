import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ACTION_YML_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../../action.yml');

describe('reusable GitHub Action manifest (action.yml)', () => {
  const content = readFileSync(ACTION_YML_PATH, 'utf8');

  it('uses composite runner and declares expected inputs and outputs', () => {
    expect(content).toContain("using: 'composite'");
    expect(content).toContain('digest:');
    expect(content).toContain('passed:');
    expect(content).toContain('out-path:');
    expect(content).toContain("default: '0.4.0'");
  });

  it('passes all inputs via env: and never interpolates ${{ inputs.* }} inside run:', () => {
    const runIdx = content.indexOf('run: |');
    expect(runIdx).toBeGreaterThan(-1);
    const runBlock = content.slice(runIdx);
    expect(runBlock).not.toContain('${{ inputs.');
    expect(runBlock).not.toContain('${{');
    expect(content).toContain('INPUT_CANARIES: ${{ inputs.canaries }}');
    expect(content).toContain('node --input-type=module -e');
    expect(content).toContain('new Map([');
    expect(content).toContain('EOF_${randomBytes(16).toString("hex")}');
    expect(content).toContain('execFileSync("npx"');
    expect(content).toContain('::add-mask::');
    expect(content).toContain('--canary-file');
    expect(content).toContain('GITHUB_STEP_SUMMARY');
  });
});
