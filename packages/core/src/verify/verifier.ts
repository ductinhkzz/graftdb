import {
  err,
  ok,
  type GraftError,
  type Result,
  type VerifyCheckResult,
  type VerifyReport,
  type VerifyTargetKind,
} from '@ghost-alpha/graftdb-contracts';
import type { AbortSignalLike, ArtifactVerifierPort } from '../ports/index.js';

export interface VerifyArtifactOptions {
  readonly targetKind: VerifyTargetKind;
  readonly canaries?: readonly string[];
  readonly expectedDigest?: string;
  readonly nowMs?: () => number;
}

/**
 * Pure verification orchestrator checking referential integrity, unique constraints,
 * PII canary non-leakage, and optional cross-run SHA-256 determinism.
 */
export async function verifyArtifact(
  deps: { readonly verifier: ArtifactVerifierPort },
  options: VerifyArtifactOptions,
  signal: AbortSignalLike,
): Promise<Result<VerifyReport, GraftError>> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const startedAt = nowMs();

  if (signal.aborted) {
    return err({ code: 'CANCELLED', message: 'Verification cancelled before start' });
  }

  const checks: VerifyCheckResult[] = [];
  let digest: string | undefined;

  try {
    const riResult = await deps.verifier.checkReferentialIntegrity(signal);
    if (!riResult.ok) return err(riResult.error);
    checks.push(riResult.value);

    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Verification cancelled' });
    }

    if (deps.verifier.checkUniqueConstraints !== undefined) {
      const uniqueResult = await deps.verifier.checkUniqueConstraints(signal);
      if (!uniqueResult.ok) return err(uniqueResult.error);
      checks.push(uniqueResult.value);
    }

    const canaries = (options.canaries ?? []).filter((c) => c.length > 0);
    if (canaries.length > 0) {
      if (signal.aborted) {
        return err({ code: 'CANCELLED', message: 'Verification cancelled' });
      }
      const canaryResult = await deps.verifier.scanForCanaries(canaries, signal);
      if (!canaryResult.ok) return err(canaryResult.error);
      checks.push(canaryResult.value);
    }

    if (deps.verifier.computeArtifactDigest !== undefined) {
      if (signal.aborted) {
        return err({ code: 'CANCELLED', message: 'Verification cancelled' });
      }
      const digestResult = await deps.verifier.computeArtifactDigest(signal);
      if (!digestResult.ok) return err(digestResult.error);
      digest = digestResult.value;

      if (options.expectedDigest !== undefined) {
        const expected = options.expectedDigest.trim().toLowerCase();
        const actual = digest.toLowerCase();
        const passed = actual === expected;
        checks.push({
          kind: 'determinism',
          passed,
          details: passed
            ? `Artifact SHA-256 matches expected digest (${actual})`
            : `Artifact SHA-256 mismatch: expected ${expected}, got ${actual}`,
          ...(passed ? {} : { violations: [`expected=${expected}`, `actual=${actual}`] }),
        });
      }
    } else if (options.expectedDigest !== undefined) {
      checks.push({
        kind: 'determinism',
        passed: false,
        details: `Digest verification is not supported for target kind "${options.targetKind}"`,
      });
    }

    return ok({
      passed: checks.every((c) => c.passed),
      targetKind: options.targetKind,
      checks,
      ...(digest !== undefined ? { digest } : {}),
      durationMs: Math.max(0, nowMs() - startedAt),
    });
  } finally {
    await deps.verifier.close();
  }
}
