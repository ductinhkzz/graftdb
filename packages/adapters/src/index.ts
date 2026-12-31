export {
  SQLITE_CAPABILITIES,
  SqliteReadSnapshotSession,
  SqliteSchemaIntrospector,
  SqliteSourceAdapter,
  compileSqliteFilter,
  quoteSqliteIdentifier,
} from './dialects/sqlite/index.js';
export type { CompiledSqliteFilter } from './dialects/sqlite/index.js';

export { nodeHmacSha256 } from './crypto/node-hmac.js';
export { loadGraftConfigFile } from './config/yaml-loader.js';
export { FileBackedDeferredUpdateStore } from './spill/deferred-update-store.js';

export { SqlDumpSink, formatSqliteLiteral } from './sinks/sql-dump-sink.js';
export type { SqlDumpSinkOptions } from './sinks/sql-dump-sink.js';

export { JsonlSink } from './sinks/jsonl-sink.js';

export { DirectSqliteSink, validateSqliteTargetSafety } from './sinks/direct-sqlite-sink.js';
export type { DirectSqliteSinkOptions } from './sinks/direct-sqlite-sink.js';
