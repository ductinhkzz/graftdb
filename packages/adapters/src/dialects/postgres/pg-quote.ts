import {
  err,
  ok,
  type GraftError,
  type Result,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';

export function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function splitPgTableId(tableId: TableId): {
  readonly schema: string;
  readonly name: string;
} {
  const dotIdx = tableId.indexOf('.');
  if (dotIdx <= 0) {
    return { schema: 'public', name: tableId };
  }
  return {
    schema: tableId.slice(0, dotIdx),
    name: tableId.slice(dotIdx + 1),
  };
}

export function quotePgTable(tableId: TableId): string {
  const { schema, name } = splitPgTableId(tableId);
  return `${quotePgIdentifier(schema)}.${quotePgIdentifier(name)}`;
}

const SENSITIVE_QUERY_PARAM = /^(password|sslpassword|sslkey|token|secret)$/i;

/**
 * Redacts credentials inside PostgreSQL connection URLs (both userinfo password
 * and sensitive query parameters) before formatting error messages.
 */
export function redactPgUrl(rawUrl: string): string {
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
    return '[redacted-postgres-url]';
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizePgEndpoint(rawUrl: string): {
  readonly isLocal: boolean;
  readonly canonicalHost: string;
  readonly host: string;
  readonly port: string;
  readonly database: string;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const hostParam = parsed.searchParams.get('host');
    if (hostParam !== null && hostParam.startsWith('/')) {
      return {
        isLocal: true,
        canonicalHost: hostParam,
        host: hostParam,
        port: parsed.port || '5432',
        database: parsed.pathname.replace(/^\//, ''),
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
      port: parsed.port || '5432',
      database: parsed.pathname.replace(/^\//, ''),
    };
  } catch {
    return null;
  }
}

/**
 * Safety guard preventing accidental writes to remote hosts or overwriting the source database.
 */
export function validatePostgresTargetSafety(
  sourceUrl: string,
  targetUrl: string,
  allowRemoteTarget: boolean,
): Result<void, GraftError> {
  const target = normalizePgEndpoint(targetUrl);
  if (target === null) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Invalid PostgreSQL target URL: ${redactPgUrl(targetUrl)}`,
    });
  }

  if (!target.isLocal && !allowRemoteTarget) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Refusing to write to non-local PostgreSQL host "${target.host}" (${redactPgUrl(targetUrl)}). Pass --allow-remote-target to override explicitly.`,
    });
  }

  const source = normalizePgEndpoint(sourceUrl);
  if (
    source !== null &&
    source.canonicalHost === target.canonicalHost &&
    source.port === target.port &&
    source.database === target.database
  ) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Target PostgreSQL database (${redactPgUrl(targetUrl)}) matches source database. Refusing self-overwrite.`,
    });
  }

  return ok(undefined);
}
