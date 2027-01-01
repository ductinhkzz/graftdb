export type VerifyTargetKind = 'sqlite' | 'postgres' | 'mysql' | 'jsonl' | 'sql';

type VerifyCheckKind =
  | 'referential-integrity'
  | 'unique-constraints'
  | 'pii-canary'
  | 'determinism';

export interface VerifyCheckResult {
  readonly kind: VerifyCheckKind;
  readonly passed: boolean;
  readonly skipped?: boolean;
  readonly details: string;
  readonly violations?: readonly string[];
}

export interface VerifyReport {
  readonly passed: boolean;
  readonly targetKind: VerifyTargetKind;
  readonly checks: readonly VerifyCheckResult[];
  readonly digest?: string;
  readonly durationMs: number;
}
