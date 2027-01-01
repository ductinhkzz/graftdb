import type { ColumnName, TableId } from './brand.js';
import type { PiiRule } from './config.js';
import type { FilterExpr } from './filter.js';
import type { CellValue } from './schema.js';

export type ExportFormat =
  | 'sql'
  | 'jsonl'
  | 'ts-seed'
  | 'direct-sqlite'
  | 'direct-postgres'
  | 'direct-mysql';

export type SeedFramework = 'prisma' | 'drizzle' | 'generic';

export interface SinkBeginOptions {
  readonly hasDeferrableCycles: boolean;
  readonly disableFkChecks: boolean;
}

export type PiiTransformerId = PiiRule['transformer'];

export interface PullCaps {
  readonly maxRowsPerTable: number;
  readonly maxTotalRows: number;
  readonly maxDepth: number;
  readonly defaultChildLimit: number;
  readonly batchSize: number;
}

interface OrderBySpec {
  readonly column: ColumnName;
  readonly direction: 'asc' | 'desc';
}

export interface SeedKeyQuery {
  readonly table: TableId;
  readonly columns: readonly ColumnName[];
  readonly mode: 'full' | 'sample';
  readonly limit?: number;
  readonly orderBy?: readonly OrderBySpec[];
  readonly where?: FilterExpr;
  readonly batchSize: number;
}

export interface TupleKeyLookupQuery {
  readonly table: TableId;
  readonly matchColumns: readonly ColumnName[];
  readonly selectColumns: readonly ColumnName[];
  readonly tuples: readonly (readonly CellValue[])[];
}

export interface BoundedChildQuery {
  readonly table: TableId;
  readonly fkColumns: readonly ColumnName[];
  readonly selectColumns: readonly ColumnName[];
  readonly orderByColumns: readonly ColumnName[];
  readonly parentTuples: readonly (readonly CellValue[])[];
  readonly childLimit: number;
}

export interface DeferredUpdateRecord {
  readonly table: TableId;
  readonly pkColumns: readonly ColumnName[];
  readonly pkValues: readonly CellValue[];
  readonly fkUpdates: Readonly<Record<string, CellValue>>;
}

export interface ExportManifest {
  readonly totalRows: number;
  readonly tableRowCounts: Readonly<Record<string, number>>;
  readonly deferredUpdateCount: number;
  readonly insertionOrder: readonly TableId[];
}

export type PullProgressEvent =
  | { readonly stage: 'introspect'; readonly tableCount: number }
  | {
      readonly stage: 'plan';
      readonly tableCount: number;
      readonly deferredEdgeCount: number;
      readonly anonymizedColumnCount: number;
    }
  | {
      readonly stage: 'closure';
      readonly table: TableId;
      readonly discoveredKeys: number;
      readonly totalDiscovered: number;
    }
  | {
      readonly stage: 'export';
      readonly table: TableId;
      readonly rowsExported: number;
      readonly tableTotal: number;
    }
  | { readonly stage: 'deferred-updates'; readonly updatesApplied: number }
  | {
      readonly stage: 'complete';
      readonly totalRows: number;
      readonly deferredUpdateCount: number;
      readonly durationMs: number;
    };

export interface PullSummary {
  readonly dialect: 'sqlite' | 'postgres' | 'mysql';
  readonly format: ExportFormat;
  readonly tableCount: number;
  readonly totalRows: number;
  readonly deferredUpdateCount: number;
  readonly anonymizedColumnCount: number;
  readonly durationMs: number;
  readonly tableRowCounts: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
}
