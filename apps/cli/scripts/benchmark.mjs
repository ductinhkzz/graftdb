import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import {
  asColumnName,
  asEdgeId,
  asTableId,
  parseGraftConfig,
} from '@ghost-alpha/graftdb-contracts';
import { classifySchemaPii, executePull, planSchema } from '@ghost-alpha/graftdb-core';
import {
  FileBackedDeferredUpdateStore,
  MysqlSourceAdapter,
  PostgresSourceAdapter,
  SqlDumpSink,
  SqlDumpVerifier,
  SqliteSourceAdapter,
  nodeHmacSha256,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';

const SQLITE_CAPABILITIES = {
  kind: 'sqlite',
  supportsDeferrableConstraints: false,
  supportsWindowFunctions: true,
  supportsSerialSequences: false,
  maxBindParameters: 999,
};

function makeCol(name, normalizedType, opts = {}) {
  return {
    name: asColumnName(name),
    rawType: opts.rawType ?? (normalizedType === 'integer' ? 'INTEGER' : 'TEXT'),
    normalizedType,
    nullable: opts.nullable ?? false,
    isPrimaryKey: opts.isPrimaryKey ?? false,
    primaryKeyOrdinal: opts.isPrimaryKey ? 1 : 0,
    isUnique: opts.isUnique ?? false,
    isGenerated: false,
    maxLength: null,
    defaultExpr: null,
  };
}

function makeEdge(fromTable, fromCol, toTable, toCol, nullable) {
  return {
    id: asEdgeId(`${fromTable}.${fromCol}->${toTable}.${toCol}`),
    fromTable: asTableId(fromTable),
    toTable: asTableId(toTable),
    fromColumns: [asColumnName(fromCol)],
    toColumns: [asColumnName(toCol)],
    anyColumnNullable: nullable,
    allColumnsNullable: nullable,
    matchType: 'SIMPLE',
    deferrable: false,
    isVirtual: false,
  };
}

function buildSyntheticSchema(tableCount) {
  const tables = [];
  const pairCount = Math.max(1, Math.floor(tableCount * 0.05));
  const selfCount = Math.max(1, Math.floor(tableCount * 0.02));
  const acyclicCount = tableCount - pairCount * 2 - selfCount;

  for (let i = 0; i < pairCount; i += 1) {
    const aId = `main.pair_a_${i}`;
    const bId = `main.pair_b_${i}`;
    tables.push({
      id: asTableId(aId),
      schema: 'main',
      name: `pair_a_${i}`,
      columns: [
        makeCol('id', 'integer', { isPrimaryKey: true, isUnique: true }),
        makeCol('partner_b_id', 'integer', { nullable: true }),
        makeCol('email', 'string'),
        makeCol('full_name', 'string'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [makeEdge(aId, 'partner_b_id', bId, 'id', true)],
    });
    tables.push({
      id: asTableId(bId),
      schema: 'main',
      name: `pair_b_${i}`,
      columns: [
        makeCol('id', 'integer', { isPrimaryKey: true, isUnique: true }),
        makeCol('owner_a_id', 'integer', { nullable: false }),
        makeCol('phone', 'string'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [makeEdge(bId, 'owner_a_id', aId, 'id', false)],
    });
  }

  for (let i = 0; i < selfCount; i += 1) {
    const selfId = `main.tree_node_${i}`;
    tables.push({
      id: asTableId(selfId),
      schema: 'main',
      name: `tree_node_${i}`,
      columns: [
        makeCol('id', 'integer', { isPrimaryKey: true, isUnique: true }),
        makeCol('parent_id', 'integer', { nullable: true }),
        makeCol('ip_address', 'string'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [makeEdge(selfId, 'parent_id', selfId, 'id', true)],
    });
  }

  for (let i = 0; i < acyclicCount; i += 1) {
    const tId = `main.entity_${i}`;
    const parentId =
      i === 0
        ? 'main.pair_a_0'
        : i % 10 === 0
          ? `main.tree_node_${(i / 10) % selfCount}`
          : `main.entity_${i - 1}`;
    const cols = [
      makeCol('id', 'integer', { isPrimaryKey: true, isUnique: true }),
      makeCol('parent_ref_id', 'integer', { nullable: false }),
      makeCol('label', 'string'),
    ];
    if (i % 4 === 0) {
      cols.push(makeCol('email', 'string'));
    }
    tables.push({
      id: asTableId(tId),
      schema: 'main',
      name: `entity_${i}`,
      columns: cols,
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [makeEdge(tId, 'parent_ref_id', parentId, 'id', false)],
    });
  }

  return {
    dialect: 'sqlite',
    capabilities: SQLITE_CAPABILITIES,
    tables,
  };
}

function seedBenchmarkSqlite(dbPath, counts) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = OFF;
      PRAGMA foreign_keys = OFF;
      CREATE TABLE orgs (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id INTEGER REFERENCES users(id)
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES orgs(id),
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        phone TEXT,
        ip_address TEXT
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        sku TEXT NOT NULL,
        qty INTEGER NOT NULL,
        unit_price_cents INTEGER NOT NULL
      );
    `);

    db.exec('BEGIN');
    const insertOrg = db.prepare('INSERT INTO orgs (id, name, owner_id) VALUES (?, ?, ?)');
    for (let i = 1; i <= counts.orgs; i += 1) {
      const ownerId = (i - 1) * Math.max(1, Math.floor(counts.users / counts.orgs)) + 1;
      insertOrg.run(i, `Organization ${i}`, Math.min(ownerId, counts.users));
    }

    const insertUser = db.prepare(
      'INSERT INTO users (id, org_id, email, full_name, phone, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (let i = 1; i <= counts.users; i += 1) {
      const orgId = ((i - 1) % counts.orgs) + 1;
      insertUser.run(
        i,
        orgId,
        `person${i}@synthetic.example`,
        `Synthetic User ${i}`,
        `+1-555-${String(i % 10_000).padStart(4, '0')}`,
        `10.${i % 250}.${Math.floor(i / 250) % 250}.${(i * 7) % 250}`,
      );
    }

    const insertOrder = db.prepare(
      'INSERT INTO orders (id, user_id, total_cents, status) VALUES (?, ?, ?, ?)',
    );
    for (let i = 1; i <= counts.orders; i += 1) {
      const userId = ((i - 1) % counts.users) + 1;
      insertOrder.run(i, userId, 1000 + (i % 9000), i % 3 === 0 ? 'paid' : 'pending');
    }

    const insertItem = db.prepare(
      'INSERT INTO order_items (id, order_id, sku, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?)',
    );
    for (let i = 1; i <= counts.items; i += 1) {
      const orderId = ((i - 1) % counts.orders) + 1;
      insertItem.run(i, orderId, `SKU-${(i % 500) + 1}`, (i % 5) + 1, 250 + (i % 2000));
    }
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA foreign_keys = ON;');
  } finally {
    db.close();
  }
}

function sha256File(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
    stream.on('error', (error) => {
      stream.destroy();
      rejectPromise(error);
    });
  });
}

function runSequential(items, fn) {
  let idx = 0;
  const step = () => {
    const item = items[idx];
    if (item === undefined) return Promise.resolve();
    idx += 1;
    return fn(item).then(() => step());
  };
  return step();
}

async function runSqlitePull(dbPath, outPath, targetLimit, verifyDump = false) {
  const source = new SqliteSourceAdapter(dbPath);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);
  const controller = new AbortController();

  const built = parseGraftConfig({
    version: 1,
    dialect: 'sqlite',
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: 'GRAFTDB_SECRET',
    onUnbreakableCycle: 'error',
    caps: {
      maxRowsPerTable: 300_000,
      maxTotalRows: 300_000,
      maxDepth: 8,
      defaultChildLimit: 1000,
    },
    targets: [
      targetLimit === null
        ? { mode: 'full', table: 'main.order_items' }
        : { mode: 'sample', table: 'main.order_items', limit: targetLimit },
    ],
  });
  if (!built.ok) {
    throw new Error(`Invalid benchmark config: ${built.error.message}`);
  }

  let peakRssBytes = process.memoryUsage().rss;
  const sampleRss = () => {
    const current = process.memoryUsage().rss;
    if (current > peakRssBytes) {
      peakRssBytes = current;
    }
  };

  try {
    const ddlRes = await source.readSourceDdl();
    const sink = new SqlDumpSink({
      outputPath: outPath,
      dialect: 'sqlite',
      ...(verifyDump && ddlRes.ok ? { ddlStatements: ddlRes.value } : {}),
    });
    const startMs = performance.now();
    const res = await executePull(
      {
        source,
        sink,
        hmacSha256: nodeHmacSha256,
        spillStore,
        onProgress: sampleRss,
      },
      {
        config: built.value,
        format: 'sql',
        secretBytes: Buffer.from('graftdb-benchmark-secret-key-v1', 'utf8'),
        autoAnonymizeDetected: true,
        batchSize: 2000,
      },
      controller.signal,
    );
    const durationMs = performance.now() - startMs;
    sampleRss();
    if (!res.ok) {
      throw new Error(`Benchmark pull failed [${res.error.code}]: ${res.error.message}`);
    }

    let riPassed = null;
    let canaryLeaks = null;
    if (verifyDump) {
      const verifier = new SqlDumpVerifier(outPath);
      const riRes = await verifier.checkReferentialIntegrity(controller.signal);
      const canaryRes = await verifier.scanForCanaries(
        ['person1@synthetic.example'],
        controller.signal,
      );
      await verifier.close();
      riPassed = riRes.ok && riRes.value.passed;
      canaryLeaks = canaryRes.ok && canaryRes.value.passed ? 0 : -1;
    }

    const fileStats = await stat(outPath);
    const digest = await sha256File(outPath);
    const rowsPerSec = Math.round(res.value.totalRows / (durationMs / 1000));
    return {
      totalRows: res.value.totalRows,
      deferredUpdateCount: res.value.deferredUpdateCount,
      anonymizedColumnCount: res.value.anonymizedColumnCount,
      durationMs: Math.round(durationMs),
      rowsPerSec,
      peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
      outputMb: Number((fileStats.size / (1024 * 1024)).toFixed(2)),
      outputBytes: fileStats.size,
      sha256: digest,
      riPassed,
      canaryLeaks,
    };
  } finally {
    await source.close();
  }
}

async function runPostgresBenchmark(pgUrl, tempDir) {
  const requireFromAdapters = createRequire(
    new URL('../../../packages/adapters/package.json', import.meta.url),
  );
  const { Pool } = requireFromAdapters('pg');
  const pool = new Pool({ connectionString: pgUrl });
  try {
    await pool.query(`
      DROP TABLE IF EXISTS order_items, orders, users, orgs CASCADE;
      CREATE TABLE orgs (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id INTEGER
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES orgs(id),
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        phone TEXT,
        ip_address TEXT
      );
      ALTER TABLE orgs
        ADD CONSTRAINT fk_orgs_owner FOREIGN KEY (owner_id) REFERENCES users(id) DEFERRABLE INITIALLY IMMEDIATE;
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        sku TEXT NOT NULL,
        qty INTEGER NOT NULL,
        unit_price_cents INTEGER NOT NULL
      );
    `);

    // 500 orgs + 4,500 users + 15,000 orders + 30,000 order_items = 50,000 rows
    await pool.query(
      `INSERT INTO orgs (id, name, owner_id) SELECT g, 'Organization ' || g, NULL FROM generate_series(1, 500) g`,
    );
    await pool.query(
      `INSERT INTO users (id, org_id, email, full_name, phone, ip_address)
       SELECT g, ((g - 1) % 500) + 1, 'person' || g || '@synthetic.example', 'Synthetic User ' || g,
              '+1-555-' || LPAD((g % 10000)::text, 4, '0'),
              '10.' || (g % 250) || '.' || ((g / 250) % 250) || '.' || ((g * 7) % 250)
       FROM generate_series(1, 4500) g`,
    );
    await pool.query(`UPDATE orgs SET owner_id = ((id - 1) * 9) + 1`);
    await pool.query(
      `INSERT INTO orders (id, user_id, total_cents, status)
       SELECT g, ((g - 1) % 4500) + 1, 1000 + (g % 9000), CASE WHEN g % 3 = 0 THEN 'paid' ELSE 'pending' END
       FROM generate_series(1, 15000) g`,
    );
    await pool.query(
      `INSERT INTO order_items (id, order_id, sku, qty, unit_price_cents)
       SELECT g, ((g - 1) % 15000) + 1, 'SKU-' || ((g % 500) + 1), (g % 5) + 1, 250 + (g % 2000)
       FROM generate_series(1, 30000) g`,
    );
  } finally {
    await pool.end();
  }

  const source = new PostgresSourceAdapter(pgUrl, ['public']);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);
  const outPath = join(tempDir, 'pg-50k.sql');
  const controller = new AbortController();

  const built = parseGraftConfig({
    version: 1,
    dialect: 'postgres',
    sourceEnv: 'GRAFTDB_BENCH_PG_URL',
    secretEnv: 'GRAFTDB_SECRET',
    onUnbreakableCycle: 'error',
    caps: {
      maxRowsPerTable: 100_000,
      maxTotalRows: 100_000,
      maxDepth: 8,
      defaultChildLimit: 1000,
    },
    targets: [{ mode: 'full', table: 'public.order_items' }],
  });
  if (!built.ok) throw new Error(built.error.message);

  let peakRssBytes = process.memoryUsage().rss;
  const sampleRss = () => {
    const cur = process.memoryUsage().rss;
    if (cur > peakRssBytes) peakRssBytes = cur;
  };

  try {
    const serialRes = await source.readSerialColumns(controller.signal);
    const sink = new SqlDumpSink({
      outputPath: outPath,
      dialect: 'postgres',
      ...(serialRes.ok ? { serialColumns: serialRes.value } : {}),
    });
    const startMs = performance.now();
    const res = await executePull(
      {
        source,
        sink,
        hmacSha256: nodeHmacSha256,
        spillStore,
        onProgress: sampleRss,
      },
      {
        config: built.value,
        format: 'sql',
        secretBytes: Buffer.from('graftdb-benchmark-secret-key-v1', 'utf8'),
        autoAnonymizeDetected: true,
        batchSize: 2000,
      },
      controller.signal,
    );
    const durationMs = performance.now() - startMs;
    sampleRss();
    if (!res.ok) throw new Error(`PG pull failed [${res.error.code}]: ${res.error.message}`);

    const verifier = new SqlDumpVerifier(outPath);
    const canaryRes = await verifier.scanForCanaries(
      ['person1@synthetic.example'],
      controller.signal,
    );
    await verifier.close();

    const fileStats = await stat(outPath);
    const digest = await sha256File(outPath);
    return {
      totalRows: res.value.totalRows,
      deferredUpdateCount: res.value.deferredUpdateCount,
      anonymizedColumnCount: res.value.anonymizedColumnCount,
      durationMs: Math.round(durationMs),
      rowsPerSec: Math.round(res.value.totalRows / (durationMs / 1000)),
      peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
      outputMb: Number((fileStats.size / (1024 * 1024)).toFixed(2)),
      canaryLeaks: canaryRes.ok && canaryRes.value.passed ? 0 : -1,
      sha256: digest,
    };
  } finally {
    await source.close();
  }
}

function parsePgUrlArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--pg-url' && argv[i + 1] !== undefined) {
      return argv[i + 1];
    }
  }
  return process.env['GRAFTDB_BENCH_PG_URL'];
}

function parseMysqlUrlArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mysql-url' && argv[i + 1] !== undefined) {
      return argv[i + 1];
    }
  }
  return process.env['GRAFTDB_BENCH_MYSQL_URL'];
}

async function runMysqlBenchmark(mysqlUrl, tempDir) {
  const requireFromAdapters = createRequire(
    new URL('../../../packages/adapters/package.json', import.meta.url),
  );
  const { createPool } = requireFromAdapters('mysql2/promise');
  const dbName = parseMysqlDatabaseName(mysqlUrl) ?? 'graftdb_bench';
  const pool = createPool({ uri: mysqlUrl, connectionLimit: 1, multipleStatements: false });
  const conn = await pool.getConnection();
  try {
    const setupStatements = [
      'SET FOREIGN_KEY_CHECKS = 0',
      'DROP TABLE IF EXISTS order_items',
      'DROP TABLE IF EXISTS orders',
      'DROP TABLE IF EXISTS users',
      'DROP TABLE IF EXISTS orgs',
      `CREATE TABLE orgs (
        id INT PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        owner_id INT NULL
      ) ENGINE=InnoDB`,
      `CREATE TABLE users (
        id INT PRIMARY KEY,
        org_id INT NOT NULL,
        email VARCHAR(120) NOT NULL,
        full_name VARCHAR(120) NOT NULL,
        phone VARCHAR(32) NULL,
        ip_address VARCHAR(64) NULL,
        UNIQUE KEY uq_users_email (email),
        CONSTRAINT fk_users_org FOREIGN KEY (org_id) REFERENCES orgs(id)
      ) ENGINE=InnoDB`,
      `ALTER TABLE orgs ADD CONSTRAINT fk_orgs_owner FOREIGN KEY (owner_id) REFERENCES users(id)`,
      `CREATE TABLE orders (
        id INT PRIMARY KEY,
        user_id INT NOT NULL,
        total_cents INT NOT NULL,
        status VARCHAR(32) NOT NULL,
        CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
      ) ENGINE=InnoDB`,
      `CREATE TABLE order_items (
        id INT PRIMARY KEY,
        order_id INT NOT NULL,
        sku VARCHAR(64) NOT NULL,
        qty INT NOT NULL,
        unit_price_cents INT NOT NULL,
        CONSTRAINT fk_oi_order FOREIGN KEY (order_id) REFERENCES orders(id)
      ) ENGINE=InnoDB`,
      'SET FOREIGN_KEY_CHECKS = 1',
      'SET @@cte_max_recursion_depth = 50000',
      `INSERT INTO orgs (id, name, owner_id)
       WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 500)
       SELECT n, CONCAT('Organization ', n), NULL FROM seq`,
      `INSERT INTO users (id, org_id, email, full_name, phone, ip_address)
       WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 4500)
       SELECT n, ((n - 1) % 500) + 1, CONCAT('person', n, '@synthetic.example'),
              CONCAT('Synthetic User ', n),
              CONCAT('+1-555-', LPAD(MOD(n, 10000), 4, '0')),
              CONCAT('10.', MOD(n, 250), '.', MOD(FLOOR(n / 250), 250), '.', MOD(n * 7, 250))
       FROM seq`,
      'UPDATE orgs SET owner_id = ((id - 1) * 9) + 1',
      `INSERT INTO orders (id, user_id, total_cents, status)
       WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 15000)
       SELECT n, ((n - 1) % 4500) + 1, 1000 + MOD(n, 9000), IF(MOD(n, 3) = 0, 'paid', 'pending')
       FROM seq`,
      `INSERT INTO order_items (id, order_id, sku, qty, unit_price_cents)
       WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 30000)
       SELECT n, ((n - 1) % 15000) + 1, CONCAT('SKU-', MOD(n, 500) + 1), MOD(n, 5) + 1, 250 + MOD(n, 2000)
       FROM seq`,
    ];
    await setupStatements.reduce(
      (chain, stmt) => chain.then(() => conn.query(stmt).then(() => undefined)),
      Promise.resolve(),
    );
  } finally {
    conn.release();
    await pool.end();
  }

  const source = new MysqlSourceAdapter(mysqlUrl, [dbName]);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);
  const outPath = join(tempDir, 'mysql-50k.sql');
  const controller = new AbortController();

  const built = parseGraftConfig({
    version: 1,
    dialect: 'mysql',
    sourceEnv: 'GRAFTDB_BENCH_MYSQL_URL',
    secretEnv: 'GRAFTDB_SECRET',
    onUnbreakableCycle: 'error',
    caps: {
      maxRowsPerTable: 100_000,
      maxTotalRows: 100_000,
      maxDepth: 8,
      defaultChildLimit: 1000,
    },
    targets: [{ mode: 'full', table: `${dbName}.order_items` }],
  });
  if (!built.ok) throw new Error(built.error.message);

  let peakRssBytes = process.memoryUsage().rss;
  const sampleRss = () => {
    const cur = process.memoryUsage().rss;
    if (cur > peakRssBytes) peakRssBytes = cur;
  };

  try {
    const sink = new SqlDumpSink({ outputPath: outPath, dialect: 'mysql' });
    const startMs = performance.now();
    const res = await executePull(
      {
        source,
        sink,
        hmacSha256: nodeHmacSha256,
        spillStore,
        onProgress: sampleRss,
      },
      {
        config: built.value,
        format: 'sql',
        secretBytes: Buffer.from('graftdb-benchmark-secret-key-v1', 'utf8'),
        autoAnonymizeDetected: true,
        batchSize: 2000,
      },
      controller.signal,
    );
    const durationMs = performance.now() - startMs;
    sampleRss();
    if (!res.ok) throw new Error(`MySQL pull failed [${res.error.code}]: ${res.error.message}`);

    const verifier = new SqlDumpVerifier(outPath);
    const canaryRes = await verifier.scanForCanaries(
      ['person1@synthetic.example'],
      controller.signal,
    );
    await verifier.close();

    const fileStats = await stat(outPath);
    const digest = await sha256File(outPath);
    return {
      totalRows: res.value.totalRows,
      deferredUpdateCount: res.value.deferredUpdateCount,
      anonymizedColumnCount: res.value.anonymizedColumnCount,
      durationMs: Math.round(durationMs),
      rowsPerSec: Math.round(res.value.totalRows / (durationMs / 1000)),
      peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
      outputMb: Number((fileStats.size / (1024 * 1024)).toFixed(2)),
      canaryLeaks: canaryRes.ok && canaryRes.value.passed ? 0 : -1,
      sha256: digest,
    };
  } finally {
    await source.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const jsonOutput = args.has('--json');
  const assertBudgets = !args.has('--no-assert');
  const pgUrl = parsePgUrlArg(argv);
  const mysqlUrl = parseMysqlUrlArg(argv);

  // Suite 1: Schema complexity scaling (50 -> 1,000 tables with cyclic SCCs)
  const schemaScales = [50, 200, 500, 1000];
  const schemaResults = [];
  for (const tableCount of schemaScales) {
    const schema = buildSyntheticSchema(tableCount);
    const start = performance.now();
    const planRes = planSchema(schema, {
      virtualForeignKeys: [],
      onUnbreakableCycle: 'error',
    });
    if (!planRes.ok) {
      throw new Error(`${tableCount}-table planSchema failed: ${planRes.error.message}`);
    }
    const piiFindings = classifySchemaPii(schema);
    const durationMs = performance.now() - start;
    schemaResults.push({
      tableCount: schema.tables.length,
      cyclicSccCount: planRes.value.sccs.filter((s) => s.isCyclic).length,
      deferredEdgeCount: planRes.value.deferredEdges.length,
      piiFindingCount: piiFindings.length,
      durationMs: Number(durationMs.toFixed(2)),
    });
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'graftdb-bench-'));
  try {
    // Suite 2: SQLite row volume scaling curve (10k -> 50k -> 100k -> 250k)
    const rowConfigs = [
      { label: '10k', orgs: 100, users: 900, orders: 3_000, items: 6_000, verify: true },
      { label: '50k', orgs: 500, users: 4_500, orders: 15_000, items: 30_000, verify: false },
      { label: '100k', orgs: 1_000, users: 9_000, orders: 30_000, items: 60_000, verify: false },
      { label: '250k', orgs: 2_000, users: 28_000, orders: 70_000, items: 150_000, verify: false },
    ];
    const rowResults = [];
    let db250kPath = '';
    let db50kPath = '';
    let full250k = null;

    await runSequential(rowConfigs, async (cfg) => {
      const dbPath = join(tempDir, `bench-${cfg.label}.sqlite`);
      const outPath = join(tempDir, `dump-${cfg.label}.sql`);
      seedBenchmarkSqlite(dbPath, cfg);
      const result = await runSqlitePull(dbPath, outPath, null, cfg.verify);
      rowResults.push({ label: cfg.label, ...result });
      if (cfg.label === '250k') {
        db250kPath = dbPath;
        full250k = result;
      }
      if (cfg.label === '50k') {
        db50kPath = dbPath;
      }
    });

    // Suite 3: Head-to-head comparison — full 250k dump vs targeted 5% bug-repro subset
    const subset5Pct = await runSqlitePull(db250kPath, join(tempDir, 'subset-5pct.sql'), 7_500);
    const sizeReductionPct = Number(
      ((1 - subset5Pct.outputBytes / full250k.outputBytes) * 100).toFixed(1),
    );
    const speedupRatio = Number(
      (full250k.durationMs / Math.max(1, subset5Pct.durationMs)).toFixed(2),
    );

    // Determinism check (50k rows x 2 runs)
    const detRunA = await runSqlitePull(db50kPath, join(tempDir, 'det-a.sql'), null);
    const detRunB = await runSqlitePull(db50kPath, join(tempDir, 'det-b.sql'), null);
    const deterministic = detRunA.sha256 === detRunB.sha256;

    // Suite 5: Optional live PostgreSQL benchmark
    const postgres50k = pgUrl !== undefined ? await runPostgresBenchmark(pgUrl, tempDir) : null;
    // Suite 6: Optional live MySQL 8+ benchmark
    const mysql50k = mysqlUrl !== undefined ? await runMysqlBenchmark(mysqlUrl, tempDir) : null;

    const cpuInfo = cpus()[0];
    const report = {
      environment: {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        cpu: cpuInfo?.model ?? 'unknown',
        cores: cpus().length,
      },
      schemaScaling: schemaResults,
      rowScaling: rowResults,
      fullVsSubset: {
        full250k,
        subset5Pct,
        sizeReductionPct,
        speedupRatio,
      },
      determinism50k: {
        totalRows: detRunA.totalRows,
        sha256: detRunA.sha256,
        deterministic,
      },
      postgres50k,
      mysql50k,
    };

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const lines = [
        `GraftDB Evidence Benchmark Report`,
        `Environment: Node ${report.environment.node} | ${report.environment.platform} | ${report.environment.cpu} (${report.environment.cores} cores)`,
        ``,
        `1. Schema Complexity Scaling (Cyclic SCCs + Kahn Topo + DSU + PII)`,
        ...schemaResults.map(
          (r) =>
            `   ${String(r.tableCount).padStart(4)} tables | ${String(r.cyclicSccCount).padStart(2)} cyclic SCCs | ${String(r.durationMs).padStart(5)} ms | ${r.piiFindingCount} PII`,
        ),
        ``,
        `2. SQLite Row Volume Scaling (End-to-End Pull + HMAC-SHA256 + Streaming SQL)`,
        ...rowResults.map(
          (r) =>
            `   ${r.label.padStart(4)} (${String(r.totalRows).padStart(7)} rows) | ${String(r.durationMs).padStart(4)} ms | ${r.rowsPerSec.toLocaleString('en-US').padStart(7)} rows/s | ${r.peakRssMb} MB RSS | ${r.outputMb} MB dump${r.riPassed === true ? ' | RI PASS | 0 canaries' : ''}`,
        ),
        ``,
        `3. Full 250k Dump vs. Targeted 5% Bug-Repro Subset`,
        `   Full 250k: ${full250k.totalRows.toLocaleString('en-US')} rows | ${full250k.durationMs} ms | ${full250k.outputMb} MB | ${full250k.peakRssMb} MB RSS`,
        `   5% Subset: ${subset5Pct.totalRows.toLocaleString('en-US')} rows | ${subset5Pct.durationMs} ms | ${subset5Pct.outputMb} MB | ${subset5Pct.peakRssMb} MB RSS`,
        `   Impact:    ${sizeReductionPct}% smaller dump | ${speedupRatio}x faster extraction`,
        ``,
        `4. Cross-Run Determinism (50,000 rows x 2 runs)`,
        `   Match: ${deterministic ? 'IDENTICAL' : 'MISMATCH'} | SHA-256: ${detRunA.sha256}`,
      ];
      if (postgres50k !== null) {
        lines.push(
          ``,
          `5. Live PostgreSQL 17 (50,000 rows, REPEATABLE READ READ ONLY + pg-cursor)`,
          `   Rows: ${postgres50k.totalRows.toLocaleString('en-US')} | ${postgres50k.durationMs} ms | ${postgres50k.rowsPerSec.toLocaleString('en-US')} rows/s | ${postgres50k.peakRssMb} MB RSS | ${postgres50k.outputMb} MB dump | ${postgres50k.canaryLeaks === 0 ? '0 canaries' : 'CANARY LEAK'}`,
          `   SHA-256: ${postgres50k.sha256}`,
        );
      }
      if (mysql50k !== null) {
        lines.push(
          ``,
          `6. Live MySQL 8.4 (50,000 rows, REPEATABLE READ CONSISTENT SNAPSHOT + keyset paging)`,
          `   Rows: ${mysql50k.totalRows.toLocaleString('en-US')} | ${mysql50k.durationMs} ms | ${mysql50k.rowsPerSec.toLocaleString('en-US')} rows/s | ${mysql50k.peakRssMb} MB RSS | ${mysql50k.outputMb} MB dump | ${mysql50k.canaryLeaks === 0 ? '0 canaries' : 'CANARY LEAK'}`,
          `   SHA-256: ${mysql50k.sha256}`,
        );
      }
      process.stdout.write(`${lines.join('\n')}\n`);
    }

    if (assertBudgets) {
      const failures = [];
      if (full250k.totalRows !== 250_000) {
        failures.push(`Expected 250,000 rows, got ${full250k.totalRows}`);
      }
      if (full250k.peakRssMb >= 256) {
        failures.push(`Peak RSS ${full250k.peakRssMb} MB exceeded 256 MB budget`);
      }
      if (full250k.rowsPerSec < 10_000) {
        failures.push(`Throughput ${full250k.rowsPerSec} rows/s fell below 10,000 rows/s`);
      }
      if (!deterministic) {
        failures.push('Determinism check failed: SHA-256 digests differed across runs');
      }
      if (postgres50k !== null && postgres50k.canaryLeaks !== 0) {
        failures.push('PostgreSQL benchmark canary leak check failed');
      }
      if (mysql50k !== null && mysql50k.canaryLeaks !== 0) {
        failures.push('MySQL benchmark canary leak check failed');
      }
      if (failures.length > 0) {
        process.stderr.write(`Benchmark budget failures:\n- ${failures.join('\n- ')}\n`);
        process.exitCode = 1;
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

await main();
