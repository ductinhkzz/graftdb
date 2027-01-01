type NodeSqliteModule = typeof import('node:sqlite');

let cachedModulePromise: Promise<NodeSqliteModule> | null = null;

/**
 * Lazily loads Node's built-in `node:sqlite` module so PostgreSQL and MySQL users
 * never pay startup crashes on Node 22.5-22.12 or ExperimentalWarning noise.
 */
export function loadNodeSqlite(): Promise<NodeSqliteModule> {
  if (cachedModulePromise === null) {
    cachedModulePromise = import('node:sqlite').catch((error: unknown) => {
      cachedModulePromise = null;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Built-in "node:sqlite" is unavailable (${detail}). Use Node.js >= 22.13 (or pass --experimental-sqlite on Node 22.5-22.12) when working with SQLite.`,
        { cause: error },
      );
    });
  }
  return cachedModulePromise;
}
