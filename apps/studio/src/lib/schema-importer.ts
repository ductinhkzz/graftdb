import {
  type ColumnMeta,
  type DialectKind,
  type GraftConfig,
  type PiiCategory,
  type PiiRule,
  type StudioDisplayCell,
  type StudioDisplayRow,
  type StudioSchemaResponse,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';
import {
  classifySchemaPii,
  detectStaticSchemaFormat,
  parsePrismaSchemaText,
  parseSqlSchemaText,
  planSchema,
} from '@ghost-alpha/graftdb-core';

export interface ImportedSchemaResult {
  readonly kind: 'prisma' | 'sql';
  readonly response: StudioSchemaResponse;
  readonly rowsByTable: ReadonlyMap<TableId, readonly StudioDisplayRow[]>;
}

const CATEGORY_TRANSFORMER: Readonly<Record<PiiCategory, PiiRule['transformer']>> = {
  email: 'email',
  phone: 'phone',
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  street_address: 'street_address',
  city: 'city',
  postal_code: 'postal_code',
  ip_address: 'ip_address',
  credit_card: 'credit_card',
  ssn_tax_id: 'redact',
  date_of_birth: 'date_shift',
  secret_token: 'redact',
};

function synthesizeSampleCell(col: ColumnMeta, rowIndex: number): StudioDisplayCell {
  if (col.nullable && rowIndex === 2) return null;
  const lower = col.name.toLowerCase();
  if (col.normalizedType === 'boolean') return rowIndex % 2 === 0;
  if (col.normalizedType === 'integer') return rowIndex + 1;
  if (col.normalizedType === 'float') return Number(((rowIndex + 1) * 49.5).toFixed(2));
  if (col.normalizedType === 'uuid') {
    return `00000000-0000-4000-8000-00000000000${rowIndex + 1}`;
  }
  if (col.normalizedType === 'datetime') return `2026-06-0${rowIndex + 1}T10:00:00Z`;
  if (col.normalizedType === 'date') return `2026-06-0${rowIndex + 1}`;
  if (col.normalizedType === 'json') return '{"tier":"pro"}';
  if (lower.includes('email')) return `user${rowIndex + 1}@realcorp.example`;
  if (lower.includes('phone')) return `+1-555-010-100${rowIndex + 1}`;
  if (lower.includes('ip')) return `203.0.113.${10 + rowIndex}`;
  if (lower.includes('name'))
    return rowIndex === 0 ? 'Alice Mercer' : rowIndex === 1 ? 'Bob Hayes' : 'Carol Sutton';
  return `${col.name}_${rowIndex + 1}`;
}

/**
 * Parses a user-pasted `schema.prisma` or SQL DDL snippet 100% client-side,
 * runs the real `@ghost-alpha/graftdb-core` planner (Tarjan SCC, Kahn, cycle breaker, DSU)
 * and PII classifier, and produces a live `StudioSchemaResponse` with zero backend.
 */
export function importUserSchema(
  input: string,
  dialect: DialectKind,
):
  | { readonly ok: true; readonly data: ImportedSchemaResult }
  | { readonly ok: false; readonly error: string } {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Paste a schema.prisma or CREATE TABLE SQL snippet first.' };
  }

  const kind = detectStaticSchemaFormat(trimmed);

  const schema =
    kind === 'prisma'
      ? parsePrismaSchemaText(trimmed, dialect)
      : parseSqlSchemaText(trimmed, dialect);

  if (schema.tables.length === 0) {
    return {
      ok: false,
      error:
        'Could not find any tables or Prisma models. Paste valid CREATE TABLE SQL or model { ... } Prisma definitions.',
    };
  }

  const planRes = planSchema(schema, { onUnbreakableCycle: 'error' });
  if (!planRes.ok) {
    // Retry with defer-constraints so users can still visualize unbreakable cycles interactively.
    const fallbackPlan = planSchema(schema, { onUnbreakableCycle: 'disable-fk-checks' });
    if (!fallbackPlan.ok) {
      return { ok: false, error: planRes.error.message };
    }
    const piiFindings = classifySchemaPii(schema);
    const config: GraftConfig = {
      version: 1,
      dialect,
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      onUnbreakableCycle: 'disable-fk-checks',
      targets: fallbackPlan.value.insertionOrder.slice(0, 2).map((table) => ({
        mode: 'sample' as const,
        table,
        limit: 100,
      })),
      pii: piiFindings.map((f) => ({
        table: f.table,
        column: f.column,
        transformer: CATEGORY_TRANSFORMER[f.category],
      })),
    };
    const rowsByTable = new Map<TableId, readonly StudioDisplayRow[]>();
    for (const table of schema.tables) {
      rowsByTable.set(
        table.id,
        [0, 1, 2].map((i) => {
          const row: Record<string, StudioDisplayCell> = {};
          for (const col of table.columns) {
            row[col.name] = synthesizeSampleCell(col, i);
          }
          return row;
        }),
      );
    }
    return {
      ok: true,
      data: {
        kind,
        rowsByTable,
        response: {
          dialect,
          canSaveConfig: false,
          configFileName: 'graftdb.yaml',
          hasSecretEnv: true,
          secretEnvName: 'GRAFTDB_SECRET',
          schema,
          plan: fallbackPlan.value,
          piiFindings,
          config,
        },
      },
    };
  }

  const piiFindings = classifySchemaPii(schema);
  const config: GraftConfig = {
    version: 1,
    dialect,
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: 'GRAFTDB_SECRET',
    onUnbreakableCycle: 'error',
    targets: planRes.value.insertionOrder.slice(0, 2).map((table) => ({
      mode: 'sample' as const,
      table,
      limit: 100,
    })),
    pii: piiFindings.map((f) => ({
      table: f.table,
      column: f.column,
      transformer: CATEGORY_TRANSFORMER[f.category],
    })),
  };

  const rowsByTable = new Map<TableId, readonly StudioDisplayRow[]>();
  for (const table of schema.tables) {
    rowsByTable.set(
      table.id,
      [0, 1, 2].map((i) => {
        const row: Record<string, StudioDisplayCell> = {};
        for (const col of table.columns) {
          row[col.name] = synthesizeSampleCell(col, i);
        }
        return row;
      }),
    );
  }

  return {
    ok: true,
    data: {
      kind,
      rowsByTable,
      response: {
        dialect,
        canSaveConfig: false,
        configFileName: 'graftdb.yaml',
        hasSecretEnv: true,
        secretEnvName: 'GRAFTDB_SECRET',
        schema,
        plan: planRes.value,
        piiFindings,
        config,
      },
    },
  };
}
