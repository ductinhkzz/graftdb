import type { ColumnName, EdgeId, TableId } from './brand.js';

export type DialectKind = 'sqlite' | 'postgres' | 'mysql';

export type NormalizedColumnType =
  | 'integer'
  | 'float'
  | 'boolean'
  | 'string'
  | 'uuid'
  | 'date'
  | 'datetime'
  | 'json'
  | 'binary'
  | 'unknown';

export type MatchType = 'SIMPLE' | 'FULL';

export type CellValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | { readonly json: unknown }
  | { readonly pgArray: readonly unknown[] };

export type RowRecord = Readonly<Record<string, CellValue>>;

export interface DialectCapabilities {
  readonly kind: DialectKind;
  readonly supportsDeferrableConstraints: boolean;
  readonly supportsWindowFunctions: boolean;
  readonly supportsSerialSequences: boolean;
  readonly maxBindParameters: number;
}

export interface ColumnMeta {
  readonly name: ColumnName;
  readonly rawType: string;
  readonly normalizedType: NormalizedColumnType;
  readonly nullable: boolean;
  readonly isPrimaryKey: boolean;
  readonly primaryKeyOrdinal: number;
  readonly isUnique: boolean;
  readonly isGenerated: boolean;
  readonly isGeneratedAlwaysIdentity?: boolean;
  readonly maxLength: number | null;
  readonly defaultExpr: string | null;
}

export interface UniqueConstraintMeta {
  readonly name: string;
  readonly columns: readonly ColumnName[];
}

export interface ForeignKeyEdge {
  readonly id: EdgeId;
  readonly fromTable: TableId;
  readonly toTable: TableId;
  readonly fromColumns: readonly ColumnName[];
  readonly toColumns: readonly ColumnName[];
  readonly anyColumnNullable: boolean;
  readonly allColumnsNullable: boolean;
  readonly matchType: MatchType;
  readonly deferrable: boolean;
  readonly isVirtual: boolean;
}

export interface TableMeta {
  readonly id: TableId;
  readonly schema: string;
  readonly name: string;
  readonly columns: readonly ColumnMeta[];
  readonly primaryKey: readonly ColumnName[];
  readonly uniqueConstraints: readonly UniqueConstraintMeta[];
  readonly foreignKeys: readonly ForeignKeyEdge[];
}

export interface RawSchemaMetadata {
  readonly dialect: DialectKind;
  readonly capabilities: DialectCapabilities;
  readonly tables: readonly TableMeta[];
}
