import {
  err,
  ok,
  type ColumnName,
  type GraftError,
  type InspectReport,
  type OnUnbreakableCyclePolicy,
  type Result,
  type TableId,
  type VirtualForeignKeyInput,
} from '@ghost-alpha/graftdb-contracts';
import { planSchema } from './graph/planner.js';
import { classifySchemaPii, refinePiiWithSamples } from './pii/classifier.js';
import type { AbortSignalLike, SchemaIntrospector } from './ports/index.js';

export interface InspectSchemaOptions {
  readonly includeSchemas?: readonly string[];
  readonly virtualForeignKeys?: readonly VirtualForeignKeyInput[];
  readonly onUnbreakableCycle?: OnUnbreakableCyclePolicy;
  /** When true, samples up to `sampleLimit` rows per text-like table column for higher PII recall. */
  readonly samplePii?: boolean;
  readonly sampleLimit?: number;
  /** Bounded worker concurrency for PII sampling (default: 4, max: 16). */
  readonly sampleConcurrency?: number;
}

const DEFAULT_SAMPLE_LIMIT = 20;
const DEFAULT_SAMPLE_CONCURRENCY = 4;

interface TableSampleTask {
  readonly tableId: TableId;
  readonly candidateCols: readonly ColumnName[];
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * Runs async work across a bounded worker pool without spawning unbounded concurrent queries.
 * Checks `signal.aborted` before launching each task and stops scheduling on first error.
 */
async function runBoundedWorkers<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignalLike,
  worker: (item: T) => Promise<Result<R, GraftError>>,
): Promise<Result<readonly R[], GraftError>> {
  const results: Array<R | undefined> = Array.from<R | undefined>({ length: items.length }).fill(
    undefined,
  );
  let nextIndex = 0;
  let firstError: GraftError | null = null;

  function drain(): Promise<void> {
    if (firstError !== null) {
      return Promise.resolve();
    }
    if (signal.aborted) {
      firstError = { code: 'CANCELLED', message: 'Schema inspection cancelled' };
      return Promise.resolve();
    }
    const currentIndex = nextIndex;
    if (currentIndex >= items.length) {
      return Promise.resolve();
    }
    nextIndex += 1;

    const item = items[currentIndex];
    if (item === undefined) {
      return drain();
    }
    return worker(item).then((result) => {
      if (!result.ok) {
        if (firstError === null) {
          firstError = result.error;
        }
        return undefined;
      }
      results[currentIndex] = result.value;
      return drain();
    });
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => drain()));

  if (firstError !== null) {
    return err(firstError);
  }
  const completed: R[] = [];
  for (const item of results) {
    if (item !== undefined) {
      completed.push(item);
    }
  }
  return ok(completed);
}

export async function inspectSchema(
  deps: { readonly introspector: SchemaIntrospector },
  options: InspectSchemaOptions,
  signal: AbortSignalLike,
): Promise<Result<InspectReport, GraftError>> {
  if (signal.aborted) {
    return err({ code: 'CANCELLED', message: 'Schema inspection cancelled' });
  }

  const introspectOptions =
    options.includeSchemas !== undefined ? { includeSchemas: options.includeSchemas } : {};
  const schemaResult = await deps.introspector.introspect(introspectOptions, signal);
  if (!schemaResult.ok) {
    return err(schemaResult.error);
  }
  const schema = schemaResult.value;

  const planResult = planSchema(schema, {
    virtualForeignKeys: options.virtualForeignKeys ?? [],
    onUnbreakableCycle: options.onUnbreakableCycle ?? 'error',
  });
  if (!planResult.ok) {
    return err(planResult.error);
  }
  const plan = planResult.value;

  let piiFindings = classifySchemaPii(schema);

  if (options.samplePii) {
    const sampleLimit = clampInt(options.sampleLimit, DEFAULT_SAMPLE_LIMIT, 1, 50);
    const concurrency = clampInt(options.sampleConcurrency, DEFAULT_SAMPLE_CONCURRENCY, 1, 16);
    const sampleTasks: TableSampleTask[] = [];
    for (const table of schema.tables) {
      const candidateCols: ColumnName[] = [];
      for (const col of table.columns) {
        if (
          !col.isGenerated &&
          !col.isPrimaryKey &&
          (col.normalizedType === 'string' ||
            col.normalizedType === 'json' ||
            col.normalizedType === 'unknown')
        ) {
          candidateCols.push(col.name);
        }
      }
      if (candidateCols.length > 0) {
        sampleTasks.push({ tableId: table.id, candidateCols });
      }
    }

    if (sampleTasks.length > 0) {
      const sampled = await runBoundedWorkers(sampleTasks, concurrency, signal, async (task) => {
        const res = await deps.introspector.sampleColumnValues(
          task.tableId,
          task.candidateCols,
          sampleLimit,
          signal,
        );
        if (!res.ok) return err(res.error);
        return ok({ tableId: task.tableId, samples: res.value });
      });
      if (!sampled.ok) {
        return err(sampled.error);
      }
      for (const entry of sampled.value) {
        piiFindings = refinePiiWithSamples(piiFindings, entry.tableId, entry.samples);
      }
    }
  }

  let columnCount = 0;
  for (const table of schema.tables) {
    columnCount += table.columns.length;
  }

  let cyclicSccCount = 0;
  for (const scc of plan.sccs) {
    if (scc.isCyclic) cyclicSccCount += 1;
  }

  return ok({
    summary: {
      dialect: schema.dialect,
      tableCount: schema.tables.length,
      columnCount,
      foreignKeyCount: plan.edgeCount,
      cyclicSccCount,
      deferredEdgeCount: plan.deferredEdges.length,
      equivalenceClassCount: plan.equivalenceClasses.length,
      piiFindingCount: piiFindings.length,
    },
    plan,
    piiFindings,
  });
}
