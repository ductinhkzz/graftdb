import type { ColumnName, DomainKey, EdgeId, TableId } from './brand.js';
import type { DialectKind, ForeignKeyEdge } from './schema.js';

export type PiiCategory =
  | 'email'
  | 'phone'
  | 'full_name'
  | 'first_name'
  | 'last_name'
  | 'street_address'
  | 'city'
  | 'postal_code'
  | 'ip_address'
  | 'credit_card'
  | 'ssn_tax_id'
  | 'date_of_birth'
  | 'secret_token';

export type PiiConfidence = 'high' | 'medium' | 'low';

export interface PiiFinding {
  readonly table: TableId;
  readonly column: ColumnName;
  readonly category: PiiCategory;
  readonly confidence: PiiConfidence;
  readonly reason: string;
  readonly source: 'heuristic' | 'sample';
}

export interface SccGroup {
  readonly id: TableId;
  readonly tables: readonly TableId[];
  readonly isCyclic: boolean;
  readonly hasSelfLoop: boolean;
  readonly internalEdges: readonly ForeignKeyEdge[];
}

export type CycleResolutionStrategy =
  | 'acyclic'
  | 'two-phase-null-update'
  | 'defer-constraints'
  | 'disable-fk-checks';

export interface DeferredEdgePlan {
  readonly edgeId: EdgeId;
  readonly fromTable: TableId;
  readonly toTable: TableId;
  readonly nullableColumnsToDefer: readonly ColumnName[];
}

export interface ResolvedSccPlan {
  readonly sccId: TableId;
  readonly strategy: CycleResolutionStrategy;
  readonly insertionOrder: readonly TableId[];
  readonly deferredEdges: readonly DeferredEdgePlan[];
}

export interface FkEquivalenceClass {
  readonly canonicalDomainKey: DomainKey;
  readonly rootTable: TableId;
  readonly rootColumn: ColumnName;
  readonly members: readonly DomainKey[];
}

export interface SchemaPlan {
  readonly dialect: DialectKind;
  readonly edgeCount: number;
  readonly sccs: readonly SccGroup[];
  readonly resolvedSccs: readonly ResolvedSccPlan[];
  readonly insertionOrder: readonly TableId[];
  readonly deferredEdges: readonly DeferredEdgePlan[];
  readonly equivalenceClasses: readonly FkEquivalenceClass[];
  readonly warnings: readonly string[];
}

export interface InspectSummary {
  readonly dialect: DialectKind;
  readonly tableCount: number;
  readonly columnCount: number;
  readonly foreignKeyCount: number;
  readonly cyclicSccCount: number;
  readonly deferredEdgeCount: number;
  readonly equivalenceClassCount: number;
  readonly piiFindingCount: number;
}

export interface InspectReport {
  readonly summary: InspectSummary;
  readonly plan: SchemaPlan;
  readonly piiFindings: readonly PiiFinding[];
}
