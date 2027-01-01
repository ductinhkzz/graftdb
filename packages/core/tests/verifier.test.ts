import { describe, expect, it } from 'vitest';
import { ok } from '@ghost-alpha/graftdb-contracts';
import { verifyArtifact, type ArtifactVerifierPort } from '../src/index.js';

function makeFakeVerifier(overrides: Partial<ArtifactVerifierPort> = {}): ArtifactVerifierPort {
  return {
    async checkReferentialIntegrity() {
      return ok({ kind: 'referential-integrity', passed: true, details: '0 violations' });
    },
    async checkUniqueConstraints() {
      return ok({ kind: 'unique-constraints', passed: true, details: '0 duplicates' });
    },
    async scanForCanaries() {
      return ok({ kind: 'pii-canary', passed: true, details: '0 leaks' });
    },
    async computeArtifactDigest() {
      return ok('abcdef1234');
    },
    async close() {},
    ...overrides,
  };
}

describe('verifyArtifact', () => {
  it('passes when RI, unique, canary, and determinism checks all succeed', async () => {
    let closed = false;
    const result = await verifyArtifact(
      {
        verifier: makeFakeVerifier({
          async close() {
            closed = true;
          },
        }),
      },
      {
        targetKind: 'jsonl',
        canaries: ['alice.canary@example.test'],
        expectedDigest: 'ABCDEF1234',
      },
      new AbortController().signal,
    );

    expect(closed).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.passed).toBe(true);
      expect(result.value.checks).toHaveLength(4);
      expect(result.value.digest).toBe('abcdef1234');
    }
  });

  it('fails cleanly on canary leak or digest mismatch', async () => {
    const result = await verifyArtifact(
      {
        verifier: makeFakeVerifier({
          async scanForCanaries() {
            return ok({
              kind: 'pii-canary',
              passed: false,
              details: '1 leak found',
              violations: ['dump.sql:4'],
            });
          },
        }),
      },
      {
        targetKind: 'sql',
        canaries: ['secret@example.test'],
        expectedDigest: 'deadbeef',
      },
      new AbortController().signal,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.passed).toBe(false);
      expect(result.value.checks.filter((c) => !c.passed).map((c) => c.kind)).toEqual([
        'pii-canary',
        'determinism',
      ]);
    }
  });

  it('returns CANCELLED when AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await verifyArtifact(
      { verifier: makeFakeVerifier() },
      { targetKind: 'sqlite' },
      controller.signal,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CANCELLED');
  });
});
