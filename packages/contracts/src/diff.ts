import type { DialectKind } from './schema.js';
import type { PiiCategory, PiiConfidence } from './inspect.js';
import type { PiiTransformerId } from './pull.js';
import type { ColumnName, TableId } from './brand.js';

export interface PiiDriftFinding {
  readonly table: TableId;
  readonly column: ColumnName;
  readonly category: PiiCategory;
  readonly confidence: PiiConfidence;
  readonly suggestedTransformer: PiiTransformerId;
  readonly reason: string;
}

export interface StalePiiRuleFinding {
  readonly table: string;
  readonly column: string;
  readonly transformer: PiiTransformerId;
  readonly reason: 'missing-table' | 'missing-column';
}

export interface StaleTargetFinding {
  readonly table: string;
  readonly reason: 'missing-table';
}

export interface SchemaDiffReport {
  readonly dialect: DialectKind;
  readonly tableCount: number;
  readonly minConfidence: PiiConfidence;
  readonly uncoveredPii: readonly PiiDriftFinding[];
  readonly stalePiiRules: readonly StalePiiRuleFinding[];
  readonly staleTargets: readonly StaleTargetFinding[];
  readonly passed: boolean;
}
