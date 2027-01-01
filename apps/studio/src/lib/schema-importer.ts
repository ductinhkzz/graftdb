import {
  asColumnName,
  asEdgeId,
  makeTableId,
  type ColumnMeta,
  type ColumnName,
  type DialectCapabilities,
  type DialectKind,
  type ForeignKeyEdge,
  type GraftConfig,
  type NormalizedColumnType,
  type PiiCategory,
  type PiiRule,
  type RawSchemaMetadata,
  type StudioDisplayCell,
  type StudioDisplayRow,
  type StudioSchemaResponse,
  type TableId,
  type TableMeta,
  type UniqueConstraintMeta,
} from '@ghost-alpha/graftdb-contracts';
import { classifySchemaPii, planSchema } from '@ghost-alpha/graftdb-core';

export interface ImportedSchemaResult {
  readonly kind: 'prisma' | 'sql';
  readonly response: StudioSchemaResponse;
  readonly rowsByTable: ReadonlyMap<TableId, readonly StudioDisplayRow[]>;
}

const CAPABILITIES: Readonly<Record<DialectKind, DialectCapabilities>> = {
  postgres: {
    kind: 'postgres',
    supportsDeferrableConstraints: true,
    supportsWindowFunctions: true,
    supportsSerialSequences: true,
    maxBindParameters: 32_767,
  },
  mysql: {
    kind: 'mysql',
    supportsDeferrableConstraints: false,
    supportsWindowFunctions: true,
    supportsSerialSequences: false,
    maxBindParameters: 65_535,
  },
  sqlite: {
    kind: 'sqlite',
    supportsDeferrableConstraints: false,
    supportsWindowFunctions: true,
    supportsSerialSequences: false,
    maxBindParameters: 999,
  },
};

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

const PRISMA_SCALARS = new Map<string, NormalizedColumnType>([
  ['Int', 'integer'],
  ['BigInt', 'integer'],
  ['Float', 'float'],
  ['Decimal', 'float'],
  ['Boolean', 'boolean'],
  ['DateTime', 'datetime'],
  ['Json', 'json'],
  ['Bytes', 'binary'],
  ['String', 'string'],
]);

function defaultSchemaFor(dialect: DialectKind): string {
  return dialect === 'sqlite' ? 'main' : dialect === 'mysql' ? 'app' : 'public';
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`')))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitSchemaTable(
  rawRef: string,
  defaultSchema: string,
): { readonly schema: string; readonly name: string } {
  const parts = rawRef
    .split('.')
    .map(stripQuotes)
    .filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return {
      schema: parts[parts.length - 2] ?? defaultSchema,
      name: parts[parts.length - 1] ?? rawRef,
    };
  }
  return { schema: defaultSchema, name: parts[0] ?? rawRef };
}

function normalizeSqlType(rawType: string): NormalizedColumnType {
  const lower = rawType.toLowerCase();
  if (lower.includes('bool')) return 'boolean';
  if (lower.includes('uuid')) return 'uuid';
  if (lower.includes('json')) return 'json';
  if (lower.includes('bytea') || lower.includes('blob') || lower.includes('binary')) {
    return 'binary';
  }
  if (lower.includes('timestamp') || lower.includes('datetime')) return 'datetime';
  if (lower === 'date' || lower.startsWith('date ')) return 'date';
  if (
    lower.includes('int') ||
    lower.includes('serial') ||
    lower.includes('bigint') ||
    lower.includes('smallint')
  ) {
    return 'integer';
  }
  if (
    lower.includes('float') ||
    lower.includes('double') ||
    lower.includes('real') ||
    lower.includes('numeric') ||
    lower.includes('decimal')
  ) {
    return 'float';
  }
  return 'string';
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote !== null) {
      if (ch === quote && body[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parseSqlSchema(input: string, dialect: DialectKind): RawSchemaMetadata {
  const defaultSchema = defaultSchemaFor(dialect);
  const cleaned = input.replaceAll(/--[^\n]*/g, '').replaceAll(/\/\*[\s\S]*?\*\//g, '');

  interface MutableTable {
    readonly id: TableId;
    readonly schema: string;
    readonly name: string;
    readonly columns: ColumnMeta[];
    readonly pkSet: Set<ColumnName>;
    readonly primaryKey: ColumnName[];
    readonly uniqueConstraints: UniqueConstraintMeta[];
    readonly foreignKeys: ForeignKeyEdge[];
  }

  const tables = new Map<TableId, MutableTable>();
  const pendingFks: {
    readonly fromId: TableId;
    readonly name: string;
    readonly fromCols: ColumnName[];
    readonly toRef: string;
    readonly toCols: ColumnName[];
    readonly deferrable: boolean;
  }[] = [];

  let fkCounter = 0;
  const createTableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)\s*\(/gi;

  for (
    let match = createTableRe.exec(cleaned);
    match !== null;
    match = createTableRe.exec(cleaned)
  ) {
    const rawTableRef = match[1];
    if (rawTableRef === undefined) continue;
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < cleaned.length; i += 1) {
      if (cleaned[i] === '(') depth += 1;
      else if (cleaned[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx === -1) continue;

    const { schema, name } = splitSchemaTable(rawTableRef, defaultSchema);
    const tableId = makeTableId(schema, name);
    const mutable: MutableTable = {
      id: tableId,
      schema,
      name,
      columns: [],
      pkSet: new Set(),
      primaryKey: [],
      uniqueConstraints: [],
      foreignKeys: [],
    };
    tables.set(tableId, mutable);

    const body = cleaned.slice(openIdx + 1, closeIdx);
    const items = splitTopLevelCommas(body);
    let pkOrdinal = 1;

    for (const item of items) {
      const upper = item.toUpperCase();
      if (upper.startsWith('PRIMARY KEY')) {
        const pkMatch = /PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(item);
        if (pkMatch?.[1] !== undefined) {
          for (const colRaw of pkMatch[1].split(',')) {
            const c = asColumnName(stripQuotes(colRaw));
            if (!mutable.pkSet.has(c)) {
              mutable.pkSet.add(c);
              mutable.primaryKey.push(c);
            }
          }
        }
        continue;
      }

      if (upper.startsWith('UNIQUE')) {
        const uqMatch = /UNIQUE(?:\s+KEY|\s+INDEX)?(?:\s+[A-Za-z0-9_"`]+)?\s*\(([^)]+)\)/i.exec(
          item,
        );
        if (uqMatch?.[1] !== undefined) {
          const cols = uqMatch[1].split(',').map((c) => asColumnName(stripQuotes(c)));
          mutable.uniqueConstraints.push({ name: `uq_${name}_${cols.join('_')}`, columns: cols });
        }
        continue;
      }

      if (upper.startsWith('CONSTRAINT') || upper.startsWith('FOREIGN KEY')) {
        const fkMatch =
          /(?:CONSTRAINT\s+([A-Za-z0-9_"`]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([A-Za-z0-9_."`]+)(?:\s*\(([^)]+)\))?/i.exec(
            item,
          );
        if (fkMatch?.[2] !== undefined && fkMatch[3] !== undefined) {
          fkCounter += 1;
          pendingFks.push({
            fromId: tableId,
            name: stripQuotes(fkMatch[1] ?? `fk_${name}_${fkCounter}`),
            fromCols: fkMatch[2].split(',').map((c) => asColumnName(stripQuotes(c))),
            toRef: fkMatch[3],
            toCols: (fkMatch[4] ?? 'id').split(',').map((c) => asColumnName(stripQuotes(c))),
            deferrable: /\bDEFERRABLE\b/i.test(item),
          });
        }
        continue;
      }

      if (upper.startsWith('CHECK') || upper.startsWith('KEY ') || upper.startsWith('INDEX ')) {
        continue;
      }

      const colMatch =
        /^("[^"]+"|`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z0-9_()[\]\s]+?)(?:\s+(?:NOT\s+NULL|NULL|PRIMARY\s+KEY|UNIQUE|DEFAULT|REFERENCES|CHECK|GENERATED|AUTO_INCREMENT|COLLATE).*)?$/i.exec(
          item,
        );
      if (colMatch?.[1] === undefined) continue;
      const colName = asColumnName(stripQuotes(colMatch[1]));
      const rawType = (colMatch[2] ?? 'TEXT').trim();
      const isPrimaryKey = /\bPRIMARY\s+KEY\b/i.test(item);
      const isUnique = isPrimaryKey || /\bUNIQUE\b/i.test(item);
      const notNull = isPrimaryKey || /\bNOT\s+NULL\b/i.test(item);
      const isGenerated = /\bGENERATED\s+ALWAYS\s+AS\b(?!.*IDENTITY)/i.test(item);

      if (isPrimaryKey && !mutable.pkSet.has(colName)) {
        mutable.pkSet.add(colName);
        mutable.primaryKey.push(colName);
      }

      const refMatch = /REFERENCES\s+([A-Za-z0-9_."`]+)(?:\s*\(([^)]+)\))?/i.exec(item);
      if (refMatch?.[1] !== undefined) {
        fkCounter += 1;
        pendingFks.push({
          fromId: tableId,
          name: `fk_${name}_${colName}_${fkCounter}`,
          fromCols: [colName],
          toRef: refMatch[1],
          toCols: [(refMatch[2] ?? 'id').split(',')[0] ?? 'id'].map((c) =>
            asColumnName(stripQuotes(c)),
          ),
          deferrable: /\bDEFERRABLE\b/i.test(item),
        });
      }

      const maxLenMatch = /\((\d+)\)/.exec(rawType);
      const maxLength =
        maxLenMatch?.[1] !== undefined && rawType.toLowerCase().includes('char')
          ? Number.parseInt(maxLenMatch[1], 10)
          : null;

      mutable.columns.push({
        name: colName,
        rawType,
        normalizedType: normalizeSqlType(rawType),
        nullable: !notNull,
        isPrimaryKey,
        primaryKeyOrdinal: isPrimaryKey ? pkOrdinal : 0,
        isUnique,
        isGenerated,
        maxLength,
        defaultExpr: null,
      });
      if (isPrimaryKey) pkOrdinal += 1;
    }

    // Backfill table-level PRIMARY KEY metadata onto ColumnMeta entries.
    if (mutable.pkSet.size > 0) {
      mutable.columns.forEach((col, idx) => {
        const pkIdx = mutable.primaryKey.indexOf(col.name);
        if (pkIdx >= 0 && !col.isPrimaryKey) {
          mutable.columns[idx] = {
            ...col,
            nullable: false,
            isPrimaryKey: true,
            primaryKeyOrdinal: pkIdx + 1,
            isUnique: true,
          };
        }
      });
    }
  }

  // Capture ALTER TABLE ... ADD [CONSTRAINT ...] FOREIGN KEY (...) REFERENCES ... (common for cyclic schemas!)
  const alterFkRe =
    /ALTER\s+TABLE\s+([A-Za-z0-9_."`]+)\s+ADD\s+(?:CONSTRAINT\s+([A-Za-z0-9_"`]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([A-Za-z0-9_."`]+)(?:\s*\(([^)]+)\))?([^;]*)/gi;
  for (let match = alterFkRe.exec(cleaned); match !== null; match = alterFkRe.exec(cleaned)) {
    const fromRef = match[1];
    const fromColsRaw = match[3];
    const toRef = match[4];
    if (fromRef === undefined || fromColsRaw === undefined || toRef === undefined) continue;
    const { schema, name } = splitSchemaTable(fromRef, defaultSchema);
    fkCounter += 1;
    pendingFks.push({
      fromId: makeTableId(schema, name),
      name: stripQuotes(match[2] ?? `fk_${name}_${fkCounter}`),
      fromCols: fromColsRaw.split(',').map((c) => asColumnName(stripQuotes(c))),
      toRef,
      toCols: (match[5] ?? 'id').split(',').map((c) => asColumnName(stripQuotes(c))),
      deferrable: /\bDEFERRABLE\b/i.test(match[6] ?? ''),
    });
  }

  for (const fk of pendingFks) {
    const fromTable = tables.get(fk.fromId);
    const { schema: toSchema, name: toName } = splitSchemaTable(fk.toRef, defaultSchema);
    const toId = makeTableId(toSchema, toName);
    if (fromTable === undefined || !tables.has(toId)) continue;
    const colNullMap = new Map(fromTable.columns.map((c) => [c.name, c.nullable]));
    fromTable.foreignKeys.push({
      id: asEdgeId(`fk:${fk.fromId}:${fk.name}`),
      fromTable: fk.fromId,
      toTable: toId,
      fromColumns: fk.fromCols,
      toColumns: fk.toCols,
      anyColumnNullable: fk.fromCols.some((c) => colNullMap.get(c) ?? false),
      allColumnsNullable: fk.fromCols.every((c) => colNullMap.get(c) ?? false),
      matchType: 'SIMPLE',
      deferrable: fk.deferrable,
      isVirtual: false,
    });
  }

  const finalTables: TableMeta[] = [...tables.values()].map((t) => ({
    id: t.id,
    schema: t.schema,
    name: t.name,
    columns: t.columns,
    primaryKey: t.primaryKey,
    uniqueConstraints: t.uniqueConstraints,
    foreignKeys: t.foreignKeys,
  }));

  return { dialect, capabilities: CAPABILITIES[dialect], tables: finalTables };
}

function parsePrismaSchemaForStudio(input: string, dialect: DialectKind): RawSchemaMetadata {
  const defaultSchema = defaultSchemaFor(dialect);
  const enumNames = new Set<string>();
  for (const m of input.matchAll(/^\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) {
    if (m[1] !== undefined) enumNames.add(m[1]);
  }

  const rawModels: { readonly modelName: string; readonly body: string }[] = [];
  const modelToTable = new Map<string, TableId>();
  const modelNames = new Set<string>();

  for (const m of input.matchAll(/^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm)) {
    const modelName = m[1];
    const body = m[2];
    if (modelName === undefined || body === undefined) continue;
    modelNames.add(modelName);
    const dbTable = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)?.[1] ?? modelName;
    const dbSchema = /@@schema\(\s*"([^"]+)"\s*\)/.exec(body)?.[1] ?? defaultSchema;
    modelToTable.set(modelName, makeTableId(dbSchema, dbTable));
    rawModels.push({ modelName, body });
  }

  const tables: TableMeta[] = [];

  for (const { modelName, body } of rawModels) {
    const tableId = modelToTable.get(modelName);
    if (tableId === undefined) continue;
    const { schema, name } = splitSchemaTable(tableId, defaultSchema);
    const fieldToCol = new Map<string, ColumnName>();
    const colNullMap = new Map<ColumnName, boolean>();
    const columns: ColumnMeta[] = [];
    const primaryKey: ColumnName[] = [];
    const uniqueConstraints: UniqueConstraintMeta[] = [];
    const pendingRelations: {
      readonly fields: string[];
      readonly refs: string[];
      readonly toModel: string;
      readonly relName: string;
    }[] = [];

    let compoundPkFields: string[] = [];
    const compoundPkMatch = /@@id\(\s*\[([^\]]+)\]/i.exec(body);
    if (compoundPkMatch?.[1] !== undefined) {
      compoundPkFields = compoundPkMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }

    for (const rawLine of body.split(/\r?\n/)) {
      const commentIdx = rawLine.indexOf('//');
      const line = (commentIdx === -1 ? rawLine : rawLine.slice(0, commentIdx)).trim();
      if (line.length === 0 || line.startsWith('@@')) continue;

      const fieldMatch =
        /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?(\?)?(?:\s|$)(.*)$/.exec(line);
      if (fieldMatch === null) continue;
      const fieldName = fieldMatch[1];
      const fieldType = fieldMatch[2];
      const isOptional = fieldMatch[4] === '?';
      const rest = fieldMatch[5] ?? '';
      if (fieldName === undefined || fieldType === undefined) continue;

      if (
        modelNames.has(fieldType) &&
        !PRISMA_SCALARS.has(fieldType) &&
        !enumNames.has(fieldType)
      ) {
        const relMatch =
          /@relation\([^)]*fields:\s*\[([^\]]+)\][^)]*references:\s*\[([^\]]+)\][^)]*\)/.exec(rest);
        if (relMatch?.[1] !== undefined && relMatch[2] !== undefined) {
          const relName = /@relation\(\s*"([^"]+)"/.exec(rest)?.[1] ?? `${fieldName}_fk`;
          pendingRelations.push({
            fields: relMatch[1].split(',').map((s) => s.trim()),
            refs: relMatch[2].split(',').map((s) => s.trim()),
            toModel: fieldType,
            relName,
          });
        }
        continue;
      }

      const dbCol = asColumnName(/@map\(\s*"([^"]+)"\s*\)/.exec(rest)?.[1] ?? fieldName);
      fieldToCol.set(fieldName, dbCol);
      colNullMap.set(dbCol, isOptional);
      const isPk = /\b@id\b/.test(rest) || compoundPkFields.includes(fieldName);
      const isUnique = isPk || /\b@unique\b/.test(rest);
      const normalizedType = PRISMA_SCALARS.get(fieldType) ?? 'string';
      if (isPk) primaryKey.push(dbCol);

      columns.push({
        name: dbCol,
        rawType: fieldType,
        normalizedType,
        nullable: isOptional && !isPk,
        isPrimaryKey: isPk,
        primaryKeyOrdinal: isPk ? primaryKey.length : 0,
        isUnique,
        isGenerated: false,
        maxLength: null,
        defaultExpr: null,
      });
    }

    const foreignKeys: ForeignKeyEdge[] = [];
    for (const rel of pendingRelations) {
      const toTable = modelToTable.get(rel.toModel);
      if (toTable === undefined) continue;
      const fromColumns = rel.fields.map((f) => fieldToCol.get(f) ?? asColumnName(f));
      const toColumns = rel.refs.map(asColumnName);
      foreignKeys.push({
        id: asEdgeId(`fk:${tableId}:${rel.relName}`),
        fromTable: tableId,
        toTable,
        fromColumns,
        toColumns,
        anyColumnNullable: fromColumns.some((c) => colNullMap.get(c) ?? false),
        allColumnsNullable: fromColumns.every((c) => colNullMap.get(c) ?? false),
        matchType: 'SIMPLE',
        deferrable: false,
        isVirtual: false,
      });
    }

    tables.push({
      id: tableId,
      schema,
      name,
      columns,
      primaryKey,
      uniqueConstraints,
      foreignKeys,
    });
  }

  return { dialect, capabilities: CAPABILITIES[dialect], tables };
}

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

  const kind: 'prisma' | 'sql' = /\bmodel\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.test(trimmed)
    ? 'prisma'
    : 'sql';

  const schema =
    kind === 'prisma'
      ? parsePrismaSchemaForStudio(trimmed, dialect)
      : parseSqlSchema(trimmed, dialect);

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
