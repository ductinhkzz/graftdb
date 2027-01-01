import {
  err,
  ok,
  type GraftError,
  type Result,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';

export function quoteMysqlIdentifier(identifier: string): string {
  return `\`${identifier.replaceAll('`', '``')}\``;
}

function splitMysqlTableId(tableId: TableId): {
  readonly schema: string | null;
  readonly name: string;
} {
  const dotIdx = tableId.indexOf('.');
  if (dotIdx <= 0) {
    return { schema: null, name: tableId };
  }
  return {
    schema: tableId.slice(0, dotIdx),
    name: tableId.slice(dotIdx + 1),
  };
}

export function quoteMysqlTable(tableId: TableId): string {
  const { schema, name } = splitMysqlTableId(tableId);
  if (schema === null) {
    return quoteMysqlIdentifier(name);
  }
  return `${quoteMysqlIdentifier(schema)}.${quoteMysqlIdentifier(name)}`;
}

/** Returns true when `insertionOrder` spans more than one distinct schema/database qualifier. */
export function hasMultipleMysqlSchemas(insertionOrder: readonly TableId[]): boolean {
  const schemas = new Set<string>();
  for (const id of insertionOrder) {
    const { schema } = splitMysqlTableId(id);
    if (schema !== null) schemas.add(schema);
    if (schemas.size > 1) return true;
  }
  return false;
}

/** Quotes a MySQL table with its database qualifier only when multiple databases are exported. */
export function quoteMysqlTableQualified(tableId: TableId, qualifySchema: boolean): string {
  if (qualifySchema) return quoteMysqlTable(tableId);
  return quoteMysqlIdentifier(splitMysqlTableId(tableId).name);
}

const SENSITIVE_QUERY_PARAM = /^(password|sslpassword|sslkey|token|secret)$/i;

/**
 * Redacts credentials inside MySQL connection URLs (both userinfo password
 * and sensitive query parameters) before formatting error messages.
 */
export function redactMysqlUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password.length > 0) {
      parsed.password = '***';
    }
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_PARAM.test(key)) {
        parsed.searchParams.set(key, '***');
      }
    }
    return parsed.toString();
  } catch {
    return '[redacted-mysql-url]';
  }
}

/** Extracts the database/schema name from a MySQL connection URL pathname, if present. */
export function parseMysqlDatabaseName(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const db = decodeURIComponent(parsed.pathname.replace(/^\//, '').trim());
    return db.length > 0 ? db : null;
  } catch {
    return null;
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizeMysqlEndpoint(rawUrl: string): {
  readonly isLocal: boolean;
  readonly canonicalHost: string;
  readonly host: string;
  readonly port: string;
  readonly database: string;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const socketPath = parsed.searchParams.get('socketPath');
    if (socketPath !== null && socketPath.trim().length > 0) {
      return {
        isLocal: true,
        canonicalHost: socketPath.trim(),
        host: socketPath.trim(),
        port: parsed.port || '3306',
        database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
      };
    }
    const hostname = parsed.hostname.toLowerCase();
    const isLocal = LOCAL_HOSTS.has(hostname);
    return {
      isLocal,
      // Treat all loopback aliases (localhost, 127.0.0.1, ::1) as the same host
      // so self-overwrite protection cannot be bypassed by alias switching.
      canonicalHost: isLocal ? '<loopback>' : hostname,
      host: hostname,
      port: parsed.port || '3306',
      database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    };
  } catch {
    return null;
  }
}

/**
 * Safety guard preventing accidental writes to remote hosts or overwriting the source database.
 */
export function validateMysqlTargetSafety(
  sourceUrl: string,
  targetUrl: string,
  allowRemoteTarget: boolean,
): Result<void, GraftError> {
  const target = normalizeMysqlEndpoint(targetUrl);
  if (target === null) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Invalid MySQL target URL: ${redactMysqlUrl(targetUrl)}`,
    });
  }

  if (!target.isLocal && !allowRemoteTarget) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Refusing to write to non-local MySQL host "${target.host}" (${redactMysqlUrl(targetUrl)}). Pass --allow-remote-target to override explicitly.`,
    });
  }

  const source = normalizeMysqlEndpoint(sourceUrl);
  if (
    source !== null &&
    source.canonicalHost === target.canonicalHost &&
    source.port === target.port &&
    source.database === target.database
  ) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Target MySQL database (${redactMysqlUrl(targetUrl)}) matches source database. Refusing self-overwrite.`,
    });
  }

  return ok(undefined);
}
