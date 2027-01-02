import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface PrismaModelMapping {
  readonly modelName: string;
  readonly delegateName: string;
  readonly tableNames: readonly string[];
  readonly columnToField: Readonly<Record<string, string>>;
  readonly dateTimeFields: readonly string[];
  readonly compoundIdName?: string;
  readonly compoundIdFields?: readonly string[];
}

const SCALAR_PRISMA_TYPES = new Set([
  'String',
  'Int',
  'BigInt',
  'Float',
  'Decimal',
  'Boolean',
  'DateTime',
  'Json',
  'Bytes',
]);

function lowerFirst(input: string): string {
  const first = input[0];
  return first === undefined ? input : `${first.toLowerCase()}${input.slice(1)}`;
}

function parseQuotedArg(attr: string, attrName: string): string | undefined {
  const pattern = new RegExp(`@${attrName}\\(\\s*"([^"]+)"\\s*\\)`);
  return pattern.exec(attr)?.[1];
}

function parseCompoundId(body: string): { name: string; fields: string[] } | undefined {
  const match = /@@id\(\s*\[([^\]]+)\](?:\s*,\s*name\s*:\s*"([^"]+)")?\s*\)/.exec(body);
  if (match === null || match[1] === undefined) return undefined;
  const fields = match[1]
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
  if (fields.length === 0) return undefined;
  return {
    name: match[2] ?? fields.join('_'),
    fields,
  };
}

/**
 * Pure zero-dependency parser for `prisma/schema.prisma` model definitions.
 * Extracts `@@map`, `@@schema`, `@map("snake_case")`, `DateTime` fields, and `@@id`
 * compound keys so `SeedScriptSink` can emit directly runnable Prisma seed scripts.
 */
export function parsePrismaSchema(content: string): readonly PrismaModelMapping[] {
  const modelNames = new Set<string>();
  const enumNames = new Set<string>();

  for (const enumMatch of content.matchAll(/^\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) {
    if (enumMatch[1] !== undefined) enumNames.add(enumMatch[1]);
  }
  const rawModels: { readonly modelName: string; readonly body: string }[] = [];
  for (const modelMatch of content.matchAll(
    /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm,
  )) {
    const modelName = modelMatch[1];
    const body = modelMatch[2];
    if (modelName === undefined || body === undefined) continue;
    modelNames.add(modelName);
    rawModels.push({ modelName, body });
  }

  const mappings: PrismaModelMapping[] = [];

  for (const { modelName, body } of rawModels) {
    const dbTable = parseQuotedArg(body, '@map') ?? modelName;
    const dbSchema = parseQuotedArg(body, '@schema') ?? 'public';
    const compoundId = parseCompoundId(body);

    const columnToField: Record<string, string> = {};
    const dateTimeFields: string[] = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const commentIdx = rawLine.indexOf('//');
      const line = (commentIdx === -1 ? rawLine : rawLine.slice(0, commentIdx)).trim();
      if (line.length === 0 || line.startsWith('@@')) continue;
      if (line.includes('@relation(') || line.includes('@ignore')) continue;

      const fieldMatch =
        /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[\])?\??(?:\s|$)(.*)$/.exec(line);
      if (fieldMatch === null) continue;
      const fieldName = fieldMatch[1];
      const fieldType = fieldMatch[2];
      const rest = fieldMatch[3] ?? '';
      if (fieldName === undefined || fieldType === undefined) continue;

      // Skip relation fields referencing another model (unless it's a scalar/enum).
      if (
        modelNames.has(fieldType) &&
        !SCALAR_PRISMA_TYPES.has(fieldType) &&
        !enumNames.has(fieldType)
      ) {
        continue;
      }

      const dbCol = parseQuotedArg(rest, 'map') ?? fieldName;
      columnToField[dbCol] = fieldName;
      if (fieldType === 'DateTime') {
        dateTimeFields.push(fieldName);
      }
    }

    const tableNames = new Set<string>([`${dbSchema}.${dbTable}`, dbTable]);
    mappings.push({
      modelName,
      delegateName: lowerFirst(modelName),
      tableNames: [...tableNames],
      columnToField,
      dateTimeFields,
      ...(compoundId !== undefined
        ? { compoundIdName: compoundId.name, compoundIdFields: compoundId.fields }
        : {}),
    });
  }

  return mappings;
}

function collectPrismaFiles(dirPath: string): string[] {
  const files: string[] = [];
  const entries = readdirSync(dirPath, { withFileTypes: true }).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectPrismaFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.prisma')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Loads Prisma model mappings from either a single `schema.prisma` file or a
 * multi-file `prisma/schema/` directory in deterministic sorted order.
 */
export function loadPrismaSchemaMappings(fileOrDirPath: string): readonly PrismaModelMapping[] {
  const abs = resolve(fileOrDirPath);
  const st = statSync(abs);
  if (st.isDirectory()) {
    const files = collectPrismaFiles(abs);
    if (files.length === 0) return [];
    const combined = files.map((file) => readFileSync(file, 'utf8')).join('\n\n');
    return parsePrismaSchema(combined);
  }
  return parsePrismaSchema(readFileSync(abs, 'utf8'));
}
