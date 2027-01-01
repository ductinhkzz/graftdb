import type {
  BoundedChildQuery,
  CellValue,
  ColumnName,
  DeferredUpdateRecord,
  DialectCapabilities,
  DomainKey,
  ExportManifest,
  GraftError,
  JsonPathRule,
  RawSchemaMetadata,
  Result,
  RowRecord,
  SeedKeyQuery,
  SinkBeginOptions,
  TableId,
  TupleKeyLookupQuery,
  VerifyCheckResult,
} from '@ghost-alpha/graftdb-contracts';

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

/**
 * Pinned read-only snapshot session shared across Stage 1 (key closure) and Stage 2 (streaming export)
 * so no referenced parent row can disappear between stages.
 */
export interface ReadSnapshotSession {
  readonly capabilities: DialectCapabilities;
  querySeedKeys(
    req: SeedKeyQuery,
    signal: AbortSignalLike,
  ): AsyncIterable<Result<readonly RowRecord[], GraftError>>;
  lookupKeysByTuples(
    req: TupleKeyLookupQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>>;
  fetchBoundedChildren(
    req: BoundedChildQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>>;
  streamRowsByPrimaryKeys(
    table: TableId,
    pkColumns: readonly ColumnName[],
    pkChunks: readonly (readonly (readonly CellValue[])[])[],
    columns: readonly ColumnName[],
    signal: AbortSignalLike,
  ): AsyncIterable<Result<readonly RowRecord[], GraftError>>;
  close(): Promise<void>;
}

/** Source database adapter providing schema introspection and pinned read-only snapshots. */
export interface SourceDialectAdapter {
  readonly introspector: SchemaIntrospector;
  beginReadSnapshot(signal: AbortSignalLike): Promise<Result<ReadSnapshotSession, GraftError>>;
  close(): Promise<void>;
}

/** Bounded store for Phase 2 deferred UPDATE records (spills to disk in adapter layer). */
export interface DeferredUpdateSpillStore {
  readonly count: number;
  append(record: DeferredUpdateRecord): Promise<void>;
  iterate(): AsyncIterable<DeferredUpdateRecord>;
  cleanup(): Promise<void>;
}

export interface TransformContext {
  readonly domainKey: DomainKey;
  readonly table: TableId;
  readonly column: ColumnName;
  readonly maxLength: number | null;
  readonly isUnique?: boolean;
  readonly constantValue?: string;
  readonly jsonPaths?: readonly JsonPathRule[];
  readonly hmacSha256: HmacSha256Fn;
}

/** Strategy contract for deterministic pseudonymization transformers. */
export interface PiiTransformer {
  readonly id: string;
  transform(input: Exclude<CellValue, null>, ctx: TransformContext): CellValue;
}

/** Pull-based streaming sink contract implemented by export adapters. */
export interface ExportSink {
  begin(
    insertionOrder: readonly TableId[],
    signal: AbortSignalLike,
    options?: SinkBeginOptions,
  ): Promise<void>;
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

/** Consumer-owned port for verifying exported artifacts and target databases. */
export interface ArtifactVerifierPort {
  checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>>;
  checkUniqueConstraints?(signal: AbortSignalLike): Promise<Result<VerifyCheckResult, GraftError>>;
  scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>>;
  computeArtifactDigest?(signal: AbortSignalLike): Promise<Result<string, GraftError>>;
  close(): Promise<void>;
}
