export {
  SQLITE_CAPABILITIES,
  SqliteReadSnapshotSession,
  SqliteSchemaIntrospector,
  SqliteSourceAdapter,
  compileSqliteFilter,
  quoteSqliteIdentifier,
} from './dialects/sqlite/index.js';
export type { CompiledSqliteFilter } from './dialects/sqlite/index.js';

export {
  PG_CAPABILITIES,
  PostgresReadSnapshotSession,
  PostgresSchemaIntrospector,
  PostgresSourceAdapter,
  compilePgFilter,
  pgValueToCell,
  quotePgIdentifier,
  quotePgTable,
  redactPgUrl,
  splitPgTableId,
  validatePostgresTargetSafety,
} from './dialects/postgres/index.js';
export type { CompiledPgFilter, SerialColumnRef } from './dialects/postgres/index.js';

export { nodeHmacSha256 } from './crypto/node-hmac.js';
export { loadGraftConfigFile, saveGraftConfigFile } from './config/yaml-loader.js';
export { FileBackedDeferredUpdateStore } from './spill/deferred-update-store.js';

export { SqlDumpSink, formatPgLiteral, formatSqliteLiteral } from './sinks/sql-dump-sink.js';
export type { SqlDumpSinkOptions } from './sinks/sql-dump-sink.js';

export { JsonlSink } from './sinks/jsonl-sink.js';

export { DirectSqliteSink, validateSqliteTargetSafety } from './sinks/direct-sqlite-sink.js';
export type { DirectSqliteSinkOptions } from './sinks/direct-sqlite-sink.js';

export { DirectPostgresSink } from './sinks/direct-postgres-sink.js';
export type { DirectPostgresSinkOptions } from './sinks/direct-postgres-sink.js';

export { SeedScriptSink } from './sinks/seed-script-sink.js';
export type { SeedScriptSinkOptions } from './sinks/seed-script-sink.js';

export {
  JsonlArtifactVerifier,
  PostgresDbVerifier,
  SqlDumpVerifier,
  SqliteDbVerifier,
} from './verify/verifiers.js';
