import {
  asColumnName,
  asTableId,
  type ColumnName,
  type GraftConfig,
  type PiiConfidence,
  type PiiDriftFinding,
  type PiiFinding,
  type RawSchemaMetadata,
  type SchemaDiffReport,
  type StalePiiRuleFinding,
  type StaleTargetFinding,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from './graph/compare.js';
import { classifySchemaPii } from './pii/classifier.js';
import { CATEGORY_TO_TRANSFORMER } from './pii/pseudonymizer.js';

const CONFIDENCE_RANK: Record<PiiConfidence, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

interface DiffSchemaOptions {
  readonly minConfidence?: PiiConfidence;
  readonly allowStale?: boolean;
  readonly detectedPii?: readonly PiiFinding[];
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

/**
 * Pure schema-vs-config drift check for CI pull-request gates.
 * Detects newly added PII columns uncovered by `config.pii` (explicit `preserve`
 * counts as reviewed/covered) and stale `config.pii` / `config.targets` references.
 */
export function diffSchemaAgainstConfig(
  schema: RawSchemaMetadata,
  config: GraftConfig,
  options: DiffSchemaOptions = {},
): SchemaDiffReport {
  const minConfidence: PiiConfidence = options.minConfidence ?? 'medium';
  const minRank = CONFIDENCE_RANK[minConfidence];
  const allowStale = options.allowStale ?? false;

  const tablesById = new Map<TableId, TableMeta>();
  const columnsByTable = new Map<TableId, Set<ColumnName>>();
  for (const table of schema.tables) {
    tablesById.set(table.id, table);
    columnsByTable.set(table.id, new Set(table.columns.map((c) => c.name)));
  }

  const defaultSchema =
    schema.tables[0]?.schema ?? (schema.dialect === 'sqlite' ? 'main' : 'public');
  const coveredColumns = new Set<string>();
  const stalePiiRules: StalePiiRuleFinding[] = [];

  for (const rule of config.pii ?? []) {
    const resolvedTable = resolveTableId(rule.table, tablesById, defaultSchema);
    if (resolvedTable === undefined) {
      stalePiiRules.push({
        table: rule.table,
        column: rule.column,
        transformer: rule.transformer,
        reason: 'missing-table',
      });
      continue;
    }
    const cols = columnsByTable.get(resolvedTable);
    if (cols === undefined || !cols.has(asColumnName(rule.column))) {
      stalePiiRules.push({
        table: rule.table,
        column: rule.column,
        transformer: rule.transformer,
        reason: 'missing-column',
      });
      continue;
    }
    coveredColumns.add(`${resolvedTable}.${rule.column}`);
  }

  const staleTargets: StaleTargetFinding[] = [];
  for (const target of config.targets) {
    const resolvedTable = resolveTableId(target.table, tablesById, defaultSchema);
    if (resolvedTable === undefined) {
      staleTargets.push({ table: target.table, reason: 'missing-table' });
    }
  }

  const findings = options.detectedPii ?? classifySchemaPii(schema);
  const uncoveredPii: PiiDriftFinding[] = [];
  for (const finding of findings) {
    if (CONFIDENCE_RANK[finding.confidence] < minRank) continue;
    if (coveredColumns.has(`${finding.table}.${finding.column}`)) continue;
    const colMeta = tablesById.get(finding.table)?.columns.find((c) => c.name === finding.column);
    const suggestedTransformer =
      colMeta?.normalizedType === 'json' ? 'json_mask' : CATEGORY_TO_TRANSFORMER[finding.category];
    uncoveredPii.push({
      table: finding.table,
      column: finding.column,
      category: finding.category,
      confidence: finding.confidence,
      suggestedTransformer,
      reason: finding.reason,
    });
  }

  uncoveredPii.sort(
    (a, b) =>
      CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
      compareStrings(`${a.table}.${a.column}`, `${b.table}.${b.column}`),
  );
  stalePiiRules.sort((a, b) => compareStrings(`${a.table}.${a.column}`, `${b.table}.${b.column}`));
  staleTargets.sort((a, b) => compareStrings(a.table, b.table));

  const passed =
    uncoveredPii.length === 0 &&
    (allowStale || (stalePiiRules.length === 0 && staleTargets.length === 0));

  return {
    dialect: schema.dialect,
    tableCount: schema.tables.length,
    minConfidence,
    uncoveredPii,
    stalePiiRules,
    staleTargets,
    passed,
  };
}
