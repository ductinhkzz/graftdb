import type { EdgeId, TableId } from './brand.js';

export interface ConfigIssue {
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

export interface DatabaseConnectionError {
  readonly code: 'DB_CONNECTION';
  readonly message: string;
}

export interface IntrospectionError {
  readonly code: 'INTROSPECTION';
  readonly message: string;
}

export interface MissingPrimaryKeyError {
  readonly code: 'MISSING_PRIMARY_KEY';
  readonly message: string;
  readonly table: TableId;
}

export interface CancelledError {
  readonly code: 'CANCELLED';
  readonly message: string;
}

export interface RowCapExceededError {
  readonly code: 'ROW_CAP_EXCEEDED';
  readonly message: string;
  readonly table: TableId;
  readonly limit: number;
  readonly discovered: number;
}

export interface ConfigIoError {
  readonly code: 'CONFIG_IO';
  readonly message: string;
}

export interface ExportError {
  readonly code: 'EXPORT_ERROR';
  readonly message: string;
}

export interface TargetUnsafeError {
  readonly code: 'TARGET_UNSAFE';
  readonly message: string;
}

export interface FilterInvalidError {
  readonly code: 'FILTER_INVALID';
  readonly message: string;
  readonly table: TableId;
  readonly column: string;
}

export interface ReferentialIntegrityError {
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
