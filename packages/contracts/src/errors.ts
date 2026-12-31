import type { EdgeId, TableId } from './brand.js';

interface ConfigIssue {
  readonly path: string;
  readonly message: string;
}

export interface ConfigValidationError {
  readonly code: 'CONFIG_VALIDATION';
  readonly message: string;
  readonly issues: readonly ConfigIssue[];
}

export interface CycleUnbreakableError {
  readonly code: 'CYCLE_UNBREAKABLE';
  readonly message: string;
  readonly cycleTables: readonly TableId[];
  readonly blockingEdges: readonly EdgeId[];
}

interface DatabaseConnectionError {
  readonly code: 'DB_CONNECTION';
  readonly message: string;
}

interface IntrospectionError {
  readonly code: 'INTROSPECTION';
  readonly message: string;
}

interface MissingPrimaryKeyError {
  readonly code: 'MISSING_PRIMARY_KEY';
  readonly message: string;
  readonly table: TableId;
}

interface CancelledError {
  readonly code: 'CANCELLED';
  readonly message: string;
}

interface RowCapExceededError {
  readonly code: 'ROW_CAP_EXCEEDED';
  readonly message: string;
  readonly table: TableId;
  readonly limit: number;
  readonly discovered: number;
}

interface ConfigIoError {
  readonly code: 'CONFIG_IO';
  readonly message: string;
}

interface ExportError {
  readonly code: 'EXPORT_ERROR';
  readonly message: string;
}

interface TargetUnsafeError {
  readonly code: 'TARGET_UNSAFE';
  readonly message: string;
}

interface FilterInvalidError {
  readonly code: 'FILTER_INVALID';
  readonly message: string;
  readonly table: TableId;
  readonly column: string;
}

interface ReferentialIntegrityError {
  readonly code: 'REFERENTIAL_INTEGRITY';
  readonly message: string;
}

export type GraftError =
  | ConfigValidationError
  | CycleUnbreakableError
  | DatabaseConnectionError
  | IntrospectionError
  | MissingPrimaryKeyError
  | CancelledError
  | RowCapExceededError
  | ConfigIoError
  | ExportError
  | TargetUnsafeError
  | FilterInvalidError
  | ReferentialIntegrityError;
