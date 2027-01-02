import {
  asColumnName,
  asEdgeId,
  asTableId,
  err,
  ok,
  type CellValue,
  type ColumnName,
  type DeferredEdgePlan,
  type DeferredUpdateRecord,
  type EdgeId,
  type EncodedTupleKey,
  type ExportFormat,
  type ExportManifest,
  type ForeignKeyEdge,
  type GraftConfig,
  type GraftError,
  type PullCaps,
  type PullProgressEvent,
  type PullSummary,
  type Result,
  type RowRecord,
  type SchemaPlan,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from '../graph/compare.js';
import { getBreakableColumns } from '../graph/cycle-breaker.js';
import { planSchema } from '../graph/planner.js';
import { buildSchemaGraph, type SchemaGraph } from '../graph/schema-graph.js';
import { classifySchemaPii } from '../pii/classifier.js';
import { createPseudonymizer, type Pseudonymizer } from '../pii/pseudonymizer.js';
import type {
  AbortSignalLike,
  DeferredUpdateSpillStore,
  ExportSink,
  HmacSha256Fn,
  ReadSnapshotSession,
  SourceDialectAdapter,
} from '../ports/index.js';
import { decodeTupleKey, encodeTupleKey } from './tuple-key.js';

export interface ExecutePullOptions {
  readonly config: GraftConfig;
  readonly format: ExportFormat;
  readonly secretBytes: Uint8Array;
  readonly includeSchemas?: readonly string[];
  readonly batchSize?: number;
  readonly autoAnonymizeDetected?: boolean;
  readonly skipPkless?: boolean;
  readonly nowMs?: () => number;
}

export interface ExecutePullDeps {
  readonly source: SourceDialectAdapter;
  readonly sink: ExportSink;
  readonly hmacSha256: HmacSha256Fn;
  readonly spillStore?: DeferredUpdateSpillStore;
  readonly onProgress?: (event: PullProgressEvent) => void;
}

/** Pure in-memory fallback spill store suitable for unit tests and small pulls. */
class InMemoryDeferredUpdateStore implements DeferredUpdateSpillStore {
  private readonly records: DeferredUpdateRecord[] = [];

  get count(): number {
    return this.records.length;
  }

  async append(record: DeferredUpdateRecord): Promise<void> {
    this.records.push(record);
  }

  async *iterate(): AsyncIterable<DeferredUpdateRecord> {
    for (const record of this.records) {
      yield record;
    }
  }

  async cleanup(): Promise<void> {
    this.records.length = 0;
  }
}

interface PendingDownwardBatch {
  readonly edge: ForeignKeyEdge;
  readonly depth: number;
  readonly parentKeys: Set<EncodedTupleKey>;
}

interface ClosureState {
  readonly graph: SchemaGraph;
  readonly edgesById: ReadonlyMap<EdgeId, ForeignKeyEdge>;
  readonly caps: PullCaps;
  readonly nullifyEdgeIds: ReadonlySet<EdgeId>;
  readonly childLimitByEdgeId: ReadonlyMap<EdgeId, number>;
  readonly selectColsByTable: ReadonlyMap<TableId, readonly ColumnName[]>;
  readonly selectedKeysByTable: Map<TableId, Set<EncodedTupleKey>>;
  readonly seenAltKeysByEdge: Map<EdgeId, Set<EncodedTupleKey>>;
  readonly pendingUpward: Map<EdgeId, Set<EncodedTupleKey>>;
  readonly pendingDownward: Map<string, PendingDownwardBatch>;
  readonly skippedKeylessChildren: Set<TableId>;
  readonly warnings: string[];
  totalSelected: number;
}

function defaultCaps(config: GraftConfig, batchSizeOverride?: number): PullCaps {
  const c = config.caps;
  const rawBatch = batchSizeOverride ?? 500;
  return {
    maxRowsPerTable: c?.maxRowsPerTable ?? 50_000,
    maxTotalRows: c?.maxTotalRows ?? 250_000,
    maxDepth: c?.maxDepth ?? 6,
    defaultChildLimit: c?.defaultChildLimit ?? 25,
    batchSize: Number.isFinite(rawBatch) ? Math.min(Math.max(Math.trunc(rawBatch), 1), 2000) : 500,
  };
}

function resolveTableId(
  rawRef: string,
  tablesById: ReadonlyMap<TableId, TableMeta>,
  defaultSchema: string,
): TableId | undefined {
  const direct = asTableId(rawRef);
  if (tablesById.has(direct)) return direct;
  if (!rawRef.includes('.')) {
    const qualified = asTableId(`${defaultSchema}.${rawRef}`);
    if (tablesById.has(qualified)) return qualified;
  }
  return undefined;
}

function extractTuple(row: RowRecord, columns: readonly ColumnName[]): CellValue[] {
  const out: CellValue[] = [];
  for (const col of columns) {
    out.push(row[col] ?? null);
  }
  return out;
}

function hasNullInTuple(values: readonly CellValue[]): boolean {
  for (const value of values) {
    if (value === null) return true;
  }
  return false;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  const step = Math.max(1, chunkSize);
  for (let i = 0; i < items.length; i += step) {
    chunks.push(items.slice(i, i + step));
  }
  return chunks;
}

function isPkEqual(table: TableMeta, columns: readonly ColumnName[]): boolean {
  if (table.primaryKey.length !== columns.length) return false;
  for (let i = 0; i < columns.length; i++) {
    if (table.primaryKey[i] !== columns[i]) return false;
  }
  return true;
}

/**
 * Selects only the minimal key columns needed during Stage 1 closure:
 * primary key + outgoing FK columns + incoming-referenced parent columns.
 */
function buildSelectColumnsByTable(graph: SchemaGraph): Map<TableId, readonly ColumnName[]> {
  const result = new Map<TableId, readonly ColumnName[]>();
  for (const tableId of graph.tableIds) {
    const table = graph.tablesById.get(tableId);
    if (table === undefined) continue;
    const cols = new Set<ColumnName>(table.primaryKey);
    for (const outEdge of graph.parentsOf.get(tableId) ?? []) {
      for (const col of outEdge.fromColumns) cols.add(col);
    }
    for (const inEdge of graph.childrenOf.get(tableId) ?? []) {
      for (const col of inEdge.toColumns) cols.add(col);
    }
    result.set(tableId, [...cols].toSorted(compareStrings));
  }
  return result;
}

function getOrCreateKeySet(
  map: Map<TableId, Set<EncodedTupleKey>>,
  tableId: TableId,
): Set<EncodedTupleKey> {
  let inner = map.get(tableId);
  if (inner === undefined) {
    inner = new Set();
    map.set(tableId, inner);
  }
  return inner;
}

function enqueueRowNeighbors(
  state: ClosureState,
  tableId: TableId,
  row: RowRecord,
  depth: number,
): void {
  // Mandatory upward closure: follow outgoing FKs (except explicitly nullified edges).
  for (const edge of state.graph.parentsOf.get(tableId) ?? []) {
    if (state.nullifyEdgeIds.has(edge.id)) continue;
    const fkTuple = extractTuple(row, edge.fromColumns);
    if (hasNullInTuple(fkTuple)) continue;

    const encodedFk = encodeTupleKey(fkTuple);
    const parentTable = state.graph.tablesById.get(edge.toTable);
    if (parentTable === undefined) continue;

    if (isPkEqual(parentTable, edge.toColumns)) {
      if (state.selectedKeysByTable.get(edge.toTable)?.has(encodedFk)) continue;
    } else {
      let seen = state.seenAltKeysByEdge.get(edge.id);
      if (seen === undefined) {
        seen = new Set();
        state.seenAltKeysByEdge.set(edge.id, seen);
      }
      if (seen.has(encodedFk)) continue;
      seen.add(encodedFk);
    }

    let edgeQueue = state.pendingUpward.get(edge.id);
    if (edgeQueue === undefined) {
      edgeQueue = new Set();
      state.pendingUpward.set(edge.id, edgeQueue);
    }
    edgeQueue.add(encodedFk);
  }

  // Optional downward expansion: bounded by maxDepth and per-edge/default childLimit.
  if (depth >= state.caps.maxDepth) return;
  for (const childEdge of state.graph.childrenOf.get(tableId) ?? []) {
    if (state.nullifyEdgeIds.has(childEdge.id)) continue;
    if (childEdge.fromTable === childEdge.toTable) continue; // Avoid exploding self-ref trees blindly
    const childMeta = state.graph.tablesById.get(childEdge.fromTable);
    if (childMeta !== undefined && childMeta.primaryKey.length === 0) {
      if (!state.skippedKeylessChildren.has(childEdge.fromTable)) {
        state.skippedKeylessChildren.add(childEdge.fromTable);
        state.warnings.push(
          `Skipped downward expansion into PK-less table "${childEdge.fromTable}".`,
        );
      }
      continue;
    }
    const childLimit = state.childLimitByEdgeId.get(childEdge.id) ?? state.caps.defaultChildLimit;
    if (childLimit <= 0) continue;

    const parentKeyTuple = extractTuple(row, childEdge.toColumns);
    if (hasNullInTuple(parentKeyTuple)) continue;
    const encodedParent = encodeTupleKey(parentKeyTuple);

    const queueKey = `${childEdge.id}::${depth}`;
    let batch = state.pendingDownward.get(queueKey);
    if (batch === undefined) {
      batch = {
        edge: childEdge,
        depth,
        parentKeys: new Set(),
      };
      state.pendingDownward.set(queueKey, batch);
    }
    batch.parentKeys.add(encodedParent);
  }
}

function recordDiscoveredRow(
  state: ClosureState,
  tableId: TableId,
  row: RowRecord,
  depth: number,
  enforceCapHard: boolean,
): Result<boolean, GraftError> {
  const table = state.graph.tablesById.get(tableId);
  if (table === undefined) return ok(false);
  const pkTuple = extractTuple(row, table.primaryKey);
  const pkKey = encodeTupleKey(pkTuple);
  const tableSet = getOrCreateKeySet(state.selectedKeysByTable, tableId);
  if (tableSet.has(pkKey)) return ok(false);

  if (state.totalSelected + 1 > state.caps.maxTotalRows) {
    if (!enforceCapHard) return ok(false);
    return err({
      code: 'ROW_CAP_EXCEEDED',
      message: `Mandatory referential closure exceeded maxTotalRows (${state.caps.maxTotalRows}) while expanding "${tableId}". Raise caps.maxTotalRows or mark optional edges as "nullify".`,
      table: tableId,
      limit: state.caps.maxTotalRows,
      discovered: state.totalSelected + 1,
    });
  }

  if (!enforceCapHard && tableSet.size + 1 > state.caps.maxRowsPerTable) {
    return ok(false);
  }

  tableSet.add(pkKey);
  state.totalSelected += 1;
  enqueueRowNeighbors(state, tableId, row, depth);
  return ok(true);
}

/** Sequential promise chain helper avoiding `await` inside loops while preserving strict ordering. */
function runSequential<T>(
  items: readonly T[],
  fn: (item: T) => Promise<Result<void, GraftError>>,
): Promise<Result<void, GraftError>> {
  let index = 0;
  const step = (): Promise<Result<void, GraftError>> => {
    const item = items[index];
    if (item === undefined) return Promise.resolve(ok(undefined));
    index += 1;
    return fn(item).then((res) => {
      if (!res.ok) return res;
      return step();
    });
  };
  return step();
}

async function consumeSeedStream(
  state: ClosureState,
  tableId: TableId,
  stream: AsyncIterable<Result<readonly RowRecord[], GraftError>>,
  signal: AbortSignalLike,
  onProgress?: (event: PullProgressEvent) => void,
): Promise<Result<void, GraftError>> {
  const iterator = stream[Symbol.asyncIterator]();
  const nextBatch = (): Promise<Result<void, GraftError>> => {
    if (signal.aborted) {
      return Promise.resolve(err({ code: 'CANCELLED', message: 'Subset pull cancelled' }));
    }
    return iterator.next().then((step) => {
      if (step.done) return ok(undefined);
      if (!step.value.ok) return err(step.value.error);
      for (const row of step.value.value) {
        const added = recordDiscoveredRow(state, tableId, row, 0, true);
        if (!added.ok) return err(added.error);
      }
      onProgress?.({
        stage: 'closure',
        table: tableId,
        discoveredKeys: state.selectedKeysByTable.get(tableId)?.size ?? 0,
        totalDiscovered: state.totalSelected,
      });
      return nextBatch();
    });
  };
  return nextBatch();
}

function drainWorklist(
  state: ClosureState,
  session: ReadSnapshotSession,
  signal: AbortSignalLike,
  onProgress?: (event: PullProgressEvent) => void,
): Promise<Result<void, GraftError>> {
  if (signal.aborted) {
    return Promise.resolve(err({ code: 'CANCELLED', message: 'Subset pull cancelled' }));
  }

  // Always drain mandatory upward closures BEFORE downward expansion.
  const nextUpwardEntry = state.pendingUpward.entries().next();
  if (!nextUpwardEntry.done) {
    const [edgeId, keySet] = nextUpwardEntry.value;
    state.pendingUpward.delete(edgeId);
    const edge = state.edgesById.get(edgeId);
    if (edge === undefined || keySet.size === 0) {
      return drainWorklist(state, session, signal, onProgress);
    }

    const parentTable = state.graph.tablesById.get(edge.toTable);
    const selectColumns =
      state.selectColsByTable.get(edge.toTable) ?? parentTable?.primaryKey ?? [];
    const safeBatchSize = Math.max(
      1,
      Math.min(
        state.caps.batchSize,
        Math.floor(session.capabilities.maxBindParameters / Math.max(1, edge.toColumns.length)),
      ),
    );
    const keyChunks = chunkArray([...keySet], safeBatchSize);

    return runSequential(keyChunks, async (keys) => {
      const tuples = keys.map(decodeTupleKey);
      const lookupResult = await session.lookupKeysByTuples(
        {
          table: edge.toTable,
          matchColumns: edge.toColumns,
          selectColumns,
          tuples,
        },
        signal,
      );
      if (!lookupResult.ok) return err(lookupResult.error);

      for (const row of lookupResult.value) {
        // Parent rows pulled by upward closure preserve RI; do not expand downward from them
        // beyond keeping depth at maxDepth unless already seeded directly.
        const added = recordDiscoveredRow(state, edge.toTable, row, state.caps.maxDepth, true);
        if (!added.ok) return err(added.error);
      }
      onProgress?.({
        stage: 'closure',
        table: edge.toTable,
        discoveredKeys: state.selectedKeysByTable.get(edge.toTable)?.size ?? 0,
        totalDiscovered: state.totalSelected,
      });
      return ok(undefined);
    }).then((res) => {
      if (!res.ok) return res;
      return drainWorklist(state, session, signal, onProgress);
    });
  }

  const nextDownwardEntry = state.pendingDownward.entries().next();
  if (!nextDownwardEntry.done) {
    const [queueKey, batch] = nextDownwardEntry.value;
    state.pendingDownward.delete(queueKey);

    const childTable = state.graph.tablesById.get(batch.edge.fromTable);
    if (childTable === undefined || batch.parentKeys.size === 0) {
      return drainWorklist(state, session, signal, onProgress);
    }

    const currentChildCount = state.selectedKeysByTable.get(batch.edge.fromTable)?.size ?? 0;
    if (
      currentChildCount >= state.caps.maxRowsPerTable ||
      state.totalSelected >= state.caps.maxTotalRows
    ) {
      return drainWorklist(state, session, signal, onProgress);
    }

    const childLimit = state.childLimitByEdgeId.get(batch.edge.id) ?? state.caps.defaultChildLimit;
    const selectColumns =
      state.selectColsByTable.get(batch.edge.fromTable) ?? childTable.primaryKey;
    const safeBatchSize = Math.max(
      1,
      Math.min(
        state.caps.batchSize,
        Math.floor(
          session.capabilities.maxBindParameters / Math.max(1, batch.edge.fromColumns.length) - 1,
        ),
      ),
    );
    const parentKeyChunks = chunkArray([...batch.parentKeys], safeBatchSize);

    return runSequential(parentKeyChunks, async (parentKeys) => {
      const parentTuples = parentKeys.map(decodeTupleKey);
      const childResult = await session.fetchBoundedChildren(
        {
          table: batch.edge.fromTable,
          fkColumns: batch.edge.fromColumns,
          selectColumns,
          orderByColumns: childTable.primaryKey,
          parentTuples,
          childLimit,
        },
        signal,
      );
      if (!childResult.ok) return err(childResult.error);

      for (const row of childResult.value) {
        const added = recordDiscoveredRow(state, batch.edge.fromTable, row, batch.depth + 1, false);
        if (!added.ok) return err(added.error);
      }
      onProgress?.({
        stage: 'closure',
        table: batch.edge.fromTable,
        discoveredKeys: state.selectedKeysByTable.get(batch.edge.fromTable)?.size ?? 0,
        totalDiscovered: state.totalSelected,
      });
      return ok(undefined);
    }).then((res) => {
      if (!res.ok) return res;
      return drainWorklist(state, session, signal, onProgress);
    });
  }

  return Promise.resolve(ok(undefined));
}

function buildNullifyColumnsByTable(
  graph: SchemaGraph,
  nullifyEdgeIds: ReadonlySet<EdgeId>,
): Result<Map<TableId, Set<ColumnName>>, GraftError> {
  const result = new Map<TableId, Set<ColumnName>>();
  for (const edge of graph.edges) {
    if (!nullifyEdgeIds.has(edge.id)) continue;
    const breakable = getBreakableColumns(edge, graph.tablesById);
    if (breakable.length === 0) {
      return err({
        code: 'CONFIG_VALIDATION',
        message: `Edge "${edge.id}" cannot be nullified because it has no nullable columns compatible with MATCH ${edge.matchType}.`,
        issues: [{ path: 'edges', message: `Edge "${edge.id}" is non-nullable` }],
      });
    }
    let cols = result.get(edge.fromTable);
    if (cols === undefined) {
      cols = new Set();
      result.set(edge.fromTable, cols);
    }
    for (const col of breakable) {
      cols.add(col);
    }
  }
  return ok(result);
}

function buildDeferredEdgesByTable(plan: SchemaPlan): Map<TableId, readonly DeferredEdgePlan[]> {
  const map = new Map<TableId, DeferredEdgePlan[]>();
  for (const edge of plan.deferredEdges) {
    let list = map.get(edge.fromTable);
    if (list === undefined) {
      list = [];
      map.set(edge.fromTable, list);
    }
    list.push(edge);
  }
  return map;
}

interface ExportTableParams {
  readonly session: ReadSnapshotSession;
  readonly sink: ExportSink;
  readonly spillStore: DeferredUpdateSpillStore;
  readonly pseudonymizer: Pseudonymizer;
  readonly table: TableMeta;
  readonly selectedKeys: ReadonlySet<EncodedTupleKey>;
  readonly nullifyCols: ReadonlySet<ColumnName>;
  readonly deferredEdges: readonly DeferredEdgePlan[];
  readonly batchSize: number;
  readonly signal: AbortSignalLike;
  readonly onProgress?: (event: PullProgressEvent) => void;
}

async function exportSingleTable(params: ExportTableParams): Promise<Result<number, GraftError>> {
  const { table, selectedKeys, session, sink, spillStore, pseudonymizer, signal } = params;
  if (selectedKeys.size === 0) {
    return ok(0);
  }

  // Sort canonical encoded PK keys lexicographically so row order is 100% deterministic.
  // Decode tuples lazily per chunk so peak transient RAM stays bounded by batchSize.
  const sortedKeys = [...selectedKeys].toSorted(compareStrings);

  const exportColumns = table.columns.filter((c) => !c.isGenerated).map((c) => c.name);
  const safeBatchSize = Math.max(
    1,
    Math.min(
      params.batchSize,
      Math.floor(session.capabilities.maxBindParameters / Math.max(1, table.primaryKey.length)),
    ),
  );
  const keyChunks = chunkArray(sortedKeys, safeBatchSize);

  let rowsExported = 0;

  const processBatchStream = async (
    chunkKeys: readonly EncodedTupleKey[],
  ): Promise<Result<void, GraftError>> => {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Export cancelled' });
    }
    const chunkTuples = chunkKeys.map(decodeTupleKey);
    const stream = session.streamRowsByPrimaryKeys(
      table.id,
      table.primaryKey,
      [chunkTuples],
      exportColumns,
      signal,
    );
    const iterator = stream[Symbol.asyncIterator]();

    const processNextBatch = (): Promise<Result<void, GraftError>> => {
      if (signal.aborted) {
        return Promise.resolve(err({ code: 'CANCELLED', message: 'Export cancelled' }));
      }
      return iterator.next().then(async (step) => {
        if (step.done) return ok(undefined);
        if (!step.value.ok) return err(step.value.error);

        const transformedRows: RowRecord[] = [];
        const deferredBatch: DeferredUpdateRecord[] = [];

        for (const rawRow of step.value.value) {
          const working: Record<string, CellValue> = {};
          for (const col of exportColumns) {
            working[col] = params.nullifyCols.has(col) ? null : (rawRow[col] ?? null);
          }

          const anonymized = pseudonymizer.pseudonymizeRow(table.id, working);
          const phase1Row: Record<string, CellValue> = { ...anonymized };

          if (params.deferredEdges.length > 0) {
            const fkUpdates: Record<string, CellValue> = {};
            for (const deferred of params.deferredEdges) {
              for (const col of deferred.nullableColumnsToDefer) {
                const val = phase1Row[col] ?? null;
                if (val !== null) {
                  fkUpdates[col] = val;
                  phase1Row[col] = null;
                }
              }
            }
            if (Object.keys(fkUpdates).length > 0) {
              deferredBatch.push({
                table: table.id,
                pkColumns: table.primaryKey,
                pkValues: table.primaryKey.map((pkCol) => anonymized[pkCol] ?? null),
                fkUpdates,
              });
            }
          }

          transformedRows.push(phase1Row);
        }

        if (deferredBatch.length > 0) {
          const appendRes = await runSequential(deferredBatch, async (rec) => {
            await spillStore.append(rec);
            return ok(undefined);
          });
          if (!appendRes.ok) return err(appendRes.error);
        }

        await sink.writeTableBatch(table.id, exportColumns, transformedRows, signal);
        rowsExported += transformedRows.length;
        params.onProgress?.({
          stage: 'export',
          table: table.id,
          rowsExported,
          tableTotal: selectedKeys.size,
        });

        return processNextBatch();
      });
    };

    return processNextBatch();
  };

  const res = await runSequential(keyChunks, processBatchStream);
  if (!res.ok) return err(res.error);
  return ok(rowsExported);
}

/**
 * Orchestrates the complete Two-Stage Referential-Integrity Pull pipeline:
 * 1. Introspect schema + run Tarjan SCC / Kahn Topo / Cycle Breaker / DSU planner.
 * 2. Open pinned read-only snapshot; run Stage 1 key-closure worklist.
 * 3. Stream Stage 2 full rows in canonical topo + sorted PK order through deterministic
 *    HMAC-SHA256 pseudonymizer and Phase 1/2 deferred splitter into the ExportSink.
 * 4. Guarantee rollback/abort & resource cleanup on error or cancellation.
 */
export async function executePull(
  deps: ExecutePullDeps,
  options: ExecutePullOptions,
  signal: AbortSignalLike,
): Promise<Result<PullSummary, GraftError>> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const startedAt = nowMs();
  const spillStore = deps.spillStore ?? new InMemoryDeferredUpdateStore();

  if (signal.aborted) {
    return err({ code: 'CANCELLED', message: 'Pull cancelled before start' });
  }

  const requestedSchemas = options.includeSchemas ?? options.config.schemas;
  const introspectOpts =
    requestedSchemas !== undefined && requestedSchemas.length > 0
      ? { includeSchemas: requestedSchemas }
      : {};
  const schemaResult = await deps.source.introspector.introspect(introspectOpts, signal);
  if (!schemaResult.ok) return err(schemaResult.error);
  const schema = schemaResult.value;
  deps.onProgress?.({ stage: 'introspect', tableCount: schema.tables.length });

  const virtualForeignKeys = options.config.virtualForeignKeys ?? [];
  const graph = buildSchemaGraph(schema, virtualForeignKeys);
  const planResult = planSchema(schema, {
    virtualForeignKeys,
    onUnbreakableCycle: options.config.onUnbreakableCycle,
  });
  if (!planResult.ok) return err(planResult.error);
  const plan = planResult.value;

  const defaultSchema =
    schema.dialect === 'sqlite'
      ? 'main'
      : schema.dialect === 'postgres'
        ? 'public'
        : (schema.tables[0]?.schema ?? 'public');

  // Ensure every table in the schema that will participate has a primary key.
  const skipPkless = options.skipPkless === true;
  const pullWarnings: string[] = [];
  const activeTargets = [];
  for (const target of options.config.targets) {
    const resolved = resolveTableId(target.table, graph.tablesById, defaultSchema);
    if (resolved === undefined) {
      return err({
        code: 'CONFIG_VALIDATION',
        message: `Target table "${target.table}" was not found in schema`,
        issues: [{ path: 'targets', message: `Unknown table "${target.table}"` }],
      });
    }
    const meta = graph.tablesById.get(resolved);
    if (meta === undefined || meta.primaryKey.length === 0) {
      if (skipPkless) {
        pullWarnings.push(
          `Skipped target table "${resolved}" because it has no primary key (--skip-pkless).`,
        );
        continue;
      }
      return err({
        code: 'MISSING_PRIMARY_KEY',
        message: `Table "${resolved}" has no primary key and cannot participate in deterministic subsetting.`,
        table: resolved,
      });
    }
    activeTargets.push(target);
  }
  if (activeTargets.length === 0) {
    return err({
      code: 'CONFIG_VALIDATION',
      message: 'No eligible target tables with primary keys remain after applying --skip-pkless.',
      issues: [{ path: 'targets', message: 'No targets with primary keys remain' }],
    });
  }

  const detectedFindings = classifySchemaPii(schema);
  const pseudonymizer = createPseudonymizer({
    secretBytes: options.secretBytes,
    hmacSha256: deps.hmacSha256,
    equivalenceClasses: plan.equivalenceClasses,
    explicitRules: options.config.pii ?? [],
    detectedFindings,
    tablesById: graph.tablesById,
    defaultSchema,
    autoAnonymizeDetected: options.autoAnonymizeDetected ?? true,
  });

  deps.onProgress?.({
    stage: 'plan',
    tableCount: graph.tableIds.length,
    deferredEdgeCount: plan.deferredEdges.length,
    anonymizedColumnCount: pseudonymizer.anonymizedColumns.length,
  });

  const edgesById = new Map<EdgeId, ForeignKeyEdge>();
  for (const edge of graph.edges) {
    edgesById.set(edge.id, edge);
  }

  const nullifyEdgeIds = new Set<EdgeId>();
  const childLimitByEdgeId = new Map<EdgeId, number>();
  for (const override of options.config.edges ?? []) {
    const matchedEdge = edgesById.get(asEdgeId(override.edgeId));
    if (matchedEdge === undefined) {
      pullWarnings.push(
        `Edge override "${override.edgeId}" did not match any edge in the schema graph and was ignored.`,
      );
      continue;
    }
    if (override.action === 'nullify') nullifyEdgeIds.add(matchedEdge.id);
    if (override.childLimit !== undefined) {
      childLimitByEdgeId.set(matchedEdge.id, override.childLimit);
    }
  }

  const nullifyColsRes = buildNullifyColumnsByTable(graph, nullifyEdgeIds);
  if (!nullifyColsRes.ok) {
    return err(nullifyColsRes.error);
  }
  const nullifyColsByTable = nullifyColsRes.value;

  const caps = defaultCaps(options.config, options.batchSize);
  const state: ClosureState = {
    graph,
    edgesById,
    caps,
    nullifyEdgeIds,
    childLimitByEdgeId,
    selectColsByTable: buildSelectColumnsByTable(graph),
    selectedKeysByTable: new Map(),
    seenAltKeysByEdge: new Map(),
    pendingUpward: new Map(),
    pendingDownward: new Map(),
    skippedKeylessChildren: new Set(),
    warnings: pullWarnings,
    totalSelected: 0,
  };

  const sessionResult = await deps.source.beginReadSnapshot(signal);
  if (!sessionResult.ok) return err(sessionResult.error);
  const session = sessionResult.value;
  let sinkStarted = false;

  try {
    // Stage 1A: Seed discovery
    const seedRes = await runSequential(activeTargets, async (target) => {
      const tableId = resolveTableId(target.table, graph.tablesById, defaultSchema);
      if (tableId === undefined) {
        return err({
          code: 'CONFIG_VALIDATION',
          message: `Unknown target table "${target.table}"`,
          issues: [{ path: 'targets', message: `Unknown table "${target.table}"` }],
        });
      }
      const columns = state.selectColsByTable.get(tableId) ?? [];
      const seedStream = session.querySeedKeys(
        target.mode === 'full'
          ? { table: tableId, columns, mode: 'full', batchSize: caps.batchSize }
          : {
              table: tableId,
              columns,
              mode: 'sample',
              limit: target.limit,
              ...(target.orderBy !== undefined
                ? {
                    orderBy: target.orderBy.map((o) => ({
                      column: asColumnName(o.column),
                      direction: o.direction,
                    })),
                  }
                : {}),
              ...(target.where !== undefined ? { where: target.where } : {}),
              batchSize: caps.batchSize,
            },
        signal,
      );
      return consumeSeedStream(state, tableId, seedStream, signal, deps.onProgress);
    });
    if (!seedRes.ok) return err(seedRes.error);

    // Stage 1B: Upward mandatory + downward bounded closure convergence
    const closureRes = await drainWorklist(state, session, signal, deps.onProgress);
    if (!closureRes.ok) return err(closureRes.error);

    // Release Stage 1 closure tracking sets before Stage 2 streaming starts.
    state.pendingUpward.clear();
    state.pendingDownward.clear();
    state.seenAltKeysByEdge.clear();

    // Ensure every selected table has a primary key (in case upward closure reached a PK-less parent).
    const keylessTables: TableId[] = [];
    for (const tableId of state.selectedKeysByTable.keys()) {
      const meta = graph.tablesById.get(tableId);
      if (meta === undefined || meta.primaryKey.length === 0) {
        if (skipPkless) {
          keylessTables.push(tableId);
          continue;
        }
        return err({
          code: 'MISSING_PRIMARY_KEY',
          message: `Referenced table "${tableId}" has no primary key.`,
          table: tableId,
        });
      }
    }
    for (const tableId of keylessTables) {
      state.selectedKeysByTable.delete(tableId);
      state.warnings.push(
        `Skipped referenced table "${tableId}" because it has no primary key (--skip-pkless).`,
      );
    }

    // Stage 2: Canonical topo-ordered streaming export
    sinkStarted = true;
    const beginOptions = {
      hasDeferrableCycles: plan.resolvedSccs.some((s) => s.strategy === 'defer-constraints'),
      disableFkChecks: plan.resolvedSccs.some((s) => s.strategy === 'disable-fk-checks'),
    };
    await deps.sink.begin(plan.insertionOrder, signal, beginOptions);

    const deferredByTable = buildDeferredEdgesByTable(plan);
    const tableRowCounts: Record<string, number> = {};
    let totalRows = 0;

    const exportRes = await runSequential(plan.insertionOrder, async (tableId) => {
      const table = graph.tablesById.get(tableId);
      const selectedKeys = state.selectedKeysByTable.get(tableId);
      if (table === undefined || selectedKeys === undefined || selectedKeys.size === 0) {
        return ok(undefined);
      }

      const countRes = await exportSingleTable({
        session,
        sink: deps.sink,
        spillStore,
        pseudonymizer,
        table,
        selectedKeys,
        nullifyCols: nullifyColsByTable.get(tableId) ?? new Set(),
        deferredEdges: deferredByTable.get(tableId) ?? [],
        batchSize: caps.batchSize,
        signal,
        ...(deps.onProgress !== undefined ? { onProgress: deps.onProgress } : {}),
      });
      state.selectedKeysByTable.delete(tableId);
      if (!countRes.ok) return err(countRes.error);
      tableRowCounts[tableId] = countRes.value;
      totalRows += countRes.value;
      return ok(undefined);
    });
    if (!exportRes.ok) {
      await deps.sink.abort(exportRes.error.message);
      return err(exportRes.error);
    }

    const deferredCount = spillStore.count;
    await deps.sink.writeDeferredUpdates(spillStore.iterate(), signal);
    deps.onProgress?.({ stage: 'deferred-updates', updatesApplied: deferredCount });

    const manifest: ExportManifest = {
      totalRows,
      tableRowCounts,
      deferredUpdateCount: deferredCount,
      insertionOrder: plan.insertionOrder.filter((t) => (tableRowCounts[t] ?? 0) > 0),
    };
    await deps.sink.finalize(manifest, signal);

    const durationMs = Math.max(0, nowMs() - startedAt);
    deps.onProgress?.({
      stage: 'complete',
      totalRows,
      deferredUpdateCount: deferredCount,
      durationMs,
    });

    return ok({
      dialect: schema.dialect,
      format: options.format,
      tableCount: Object.keys(tableRowCounts).length,
      totalRows,
      deferredUpdateCount: deferredCount,
      anonymizedColumnCount: pseudonymizer.anonymizedColumns.length,
      durationMs,
      tableRowCounts,
      warnings: [...plan.warnings, ...pseudonymizer.warnings, ...state.warnings],
    });
  } catch (error) {
    if (sinkStarted) {
      await deps.sink.abort(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    return err({ code: 'EXPORT_ERROR', message: `Pull failed during export: ${message}` });
  } finally {
    await spillStore.cleanup();
    await session.close();
  }
}
