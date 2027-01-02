import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  err,
  ok,
  type DialectKind,
  type GraftError,
  type RawSchemaMetadata,
  type Result,
} from '@ghost-alpha/graftdb-contracts';
import {
  detectStaticSchemaFormat,
  parsePrismaSchemaText,
  parseSqlSchemaText,
} from '@ghost-alpha/graftdb-core';

function inferPrismaDialect(content: string): DialectKind | null {
  const dsMatch = /datasource\s+[A-Za-z_][A-Za-z0-9_]*\s*\{([\s\S]*?)\}/.exec(content);
  const body = dsMatch?.[1];
  if (body === undefined) return null;
  const provider = /provider\s*=\s*"([^"]+)"/.exec(body)?.[1]?.toLowerCase();
  if (provider === 'postgresql' || provider === 'postgres' || provider === 'cockroachdb') {
    return 'postgres';
  }
  if (provider === 'mysql') return 'mysql';
  if (provider === 'sqlite') return 'sqlite';
  return null;
}

function collectSchemaFiles(dirPath: string): { prismaFiles: string[]; sqlFiles: string[] } {
  const prismaFiles: string[] = [];
  const sqlFiles: string[] = [];

  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === 'meta' && entry.isDirectory()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.prisma')) prismaFiles.push(full);
        else if (entry.name.endsWith('.sql')) sqlFiles.push(full);
      }
    }
  };

  walk(dirPath);
  return { prismaFiles, sqlFiles };
}

/**
 * Loads canonical `RawSchemaMetadata` offline from a `.prisma` file, a multi-file
 * `prisma/schema/` directory, a `.sql` DDL file, or a SQL migrations directory.
 * Requires zero database credentials.
 */
export function loadStaticSchemaFile(
  pathOrDir: string,
  options: { readonly dialect?: DialectKind } = {},
): Result<RawSchemaMetadata, GraftError> {
  const abs = resolve(pathOrDir);
  if (!existsSync(abs)) {
    return err({
      code: 'INTROSPECTION',
      message: `Schema file or directory not found: ${pathOrDir}`,
    });
  }

  try {
    const st = statSync(abs);
    if (st.isDirectory()) {
      const { prismaFiles, sqlFiles } = collectSchemaFiles(abs);
      if (prismaFiles.length > 0) {
        const combined = prismaFiles.map((file) => readFileSync(file, 'utf8')).join('\n\n');
        const dialect = options.dialect ?? inferPrismaDialect(combined) ?? 'postgres';
        return ok(parsePrismaSchemaText(combined, dialect));
      }
      if (sqlFiles.length > 0) {
        const combined = sqlFiles.map((file) => readFileSync(file, 'utf8')).join('\n\n');
        const dialect = options.dialect ?? 'postgres';
        return ok(parseSqlSchemaText(combined, dialect));
      }
      return err({
        code: 'INTROSPECTION',
        message: `No .prisma or .sql schema files found under directory: ${pathOrDir}`,
      });
    }

    const content = readFileSync(abs, 'utf8');
    const format = abs.endsWith('.prisma')
      ? 'prisma'
      : abs.endsWith('.sql')
        ? 'sql'
        : detectStaticSchemaFormat(content);
    const dialect =
      options.dialect ?? (format === 'prisma' ? inferPrismaDialect(content) : null) ?? 'postgres';
    const schema =
      format === 'prisma'
        ? parsePrismaSchemaText(content, dialect)
        : parseSqlSchemaText(content, dialect);
    return ok(schema);
  } catch (error) {
    return err({
      code: 'INTROSPECTION',
      message: `Failed to parse static schema "${pathOrDir}": ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}
