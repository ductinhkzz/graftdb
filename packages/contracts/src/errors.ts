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

export type GraftError =
  | ConfigValidationError
  | CycleUnbreakableError
  | DatabaseConnectionError
  | IntrospectionError
  | MissingPrimaryKeyError
  | CancelledError;
