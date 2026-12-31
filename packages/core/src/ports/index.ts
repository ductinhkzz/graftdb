import type {
  CellValue,
  ColumnName,
  DialectCapabilities,
  DomainKey,
  GraftError,
  RawSchemaMetadata,
  Result,
  RowRecord,
  TableId,
} from '@graftdb/contracts';

/** Pure runtime-agnostic cancellation token structurally compatible with AbortSignal. */
export interface AbortSignalLike {
  readonly aborted: boolean;
}

/** Pure cryptographic PRF port injected at the composition root. */
export type HmacSha256Fn = (key: Uint8Array, message: Uint8Array) => Uint8Array;

export interface IntrospectOptions {
  readonly includeSchemas?: readonly string[];
}

/** Narrow consumer-owned port for schema inspection and bounded sampling. */
export interface SchemaIntrospector {
  readonly capabilities: DialectCapabilities;
  introspect(
    options: IntrospectOptions,
    signal: AbortSignalLike,
  ): Promise<Result<RawSchemaMetadata, GraftError>>;
  sampleColumnValues(
    table: TableId,
    columns: readonly ColumnName[],
    limit: number,
    signal: AbortSignalLike,
  ): Promise<Result<ReadonlyMap<ColumnName, readonly CellValue[]>, GraftError>>;
  close(): Promise<void>;
}

export interface TransformContext {
  readonly domainKey: DomainKey;
  readonly table: TableId;
  readonly column: ColumnName;
  readonly maxLength: number | null;
  readonly hmacSha256: HmacSha256Fn;
}

/** Strategy contract for deterministic pseudonymization transformers (Slice 2). */
export interface PiiTransformer {
  readonly id: string;
  transform(input: Exclude<CellValue, null>, ctx: TransformContext): CellValue;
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

/** Pull-based streaming sink contract implemented by export adapters (Slice 2+). */
export interface ExportSink {
  begin(insertionOrder: readonly TableId[], signal: AbortSignalLike): Promise<void>;
  writeTableBatch(
    table: TableId,
    columns: readonly ColumnName[],
    rows: readonly RowRecord[],
    signal: AbortSignalLike,
  ): Promise<void>;
  writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void>;
  finalize(manifest: ExportManifest, signal: AbortSignalLike): Promise<void>;
  abort(reason: unknown): Promise<void>;
}
