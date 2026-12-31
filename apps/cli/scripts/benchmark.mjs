import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { asColumnName, asEdgeId, asTableId, parseGraftConfig } from '@graftdb/contracts';
import { classifySchemaPii, executePull, planSchema } from '@graftdb/core';
import {
  FileBackedDeferredUpdateStore,
  SqlDumpSink,
  SqliteSourceAdapter,
  nodeHmacSha256,
} from '@graftdb/adapters';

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

function buildSynthetic500TableSchema() {
  const tables = [];

  // 25 mutually cyclic 2-table pairs (50 tables total, 25 cyclic SCCs)
  for (let i = 0; i < 25; i += 1) {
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

  // 10 self-referential tables (10 cyclic SCCs)
  for (let i = 0; i < 10; i += 1) {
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

  // 440 acyclic tables forming multi-hop chains anchored to pairs/trees
  for (let i = 0; i < 440; i += 1) {
    const tId = `main.entity_${i}`;
    const parentId =
      i === 0
        ? 'main.pair_a_0'
        : i % 10 === 0
          ? `main.tree_node_${(i / 10) % 10}`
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
      const ownerId = (i - 1) * Math.floor(counts.users / counts.orgs) + 1;
      insertOrg.run(i, `Organization ${i}`, ownerId);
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

async function runSinglePull(dbPath, outPath, targetLimit) {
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
    const sink = new SqlDumpSink({ outputPath: outPath, dialect: 'sqlite' });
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
    const fileStats = await stat(outPath);
    const digest = await sha256File(outPath);
    return {
      summary: res.value,
      durationMs,
      peakRssMb: peakRssBytes / (1024 * 1024),
      outputBytes: fileStats.size,
      sha256: digest,
    };
  } finally {
    await source.close();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const jsonOutput = args.has('--json');
  const assertBudgets = !args.has('--no-assert');

  // Suite 1: 500-table schema planning & PII classification
  const schema500 = buildSynthetic500TableSchema();
  const planStart = performance.now();
  const planRes = planSchema(schema500, {
    virtualForeignKeys: [],
    onUnbreakableCycle: 'error',
  });
  if (!planRes.ok) {
    throw new Error(`500-table planSchema failed: ${planRes.error.message}`);
  }
  const piiFindings = classifySchemaPii(schema500);
  const planMs = performance.now() - planStart;
  const cyclicSccCount = planRes.value.sccs.filter((s) => s.isCyclic).length;

  const tempDir = await mkdtemp(join(tmpdir(), 'graftdb-bench-'));
  try {
    // Suite 2: 250,000-row full pull + HMAC-SHA256 anonymization + streaming SQL dump
    const db250kPath = join(tempDir, 'bench-250k.sqlite');
    const out250kPath = join(tempDir, 'dump-250k.sql');
    seedBenchmarkSqlite(db250kPath, {
      orgs: 2_000,
      users: 28_000,
      orders: 70_000,
      items: 150_000,
    });
    const fullRun = await runSinglePull(db250kPath, out250kPath, null);
    const rowsPerSec = Math.round(fullRun.summary.totalRows / (fullRun.durationMs / 1000));

    // Suite 3: 50,000-row cross-run determinism verification
    const db50kPath = join(tempDir, 'bench-50k.sqlite');
    seedBenchmarkSqlite(db50kPath, {
      orgs: 500,
      users: 4_500,
      orders: 15_000,
      items: 30_000,
    });
    const detRunA = await runSinglePull(db50kPath, join(tempDir, 'det-a.sql'), null);
    const detRunB = await runSinglePull(db50kPath, join(tempDir, 'det-b.sql'), null);
    const deterministic = detRunA.sha256 === detRunB.sha256;

    const cpuInfo = cpus()[0];
    const report = {
      environment: {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        cpu: cpuInfo?.model ?? 'unknown',
        cores: cpus().length,
      },
      schema500: {
        tableCount: schema500.tables.length,
        cyclicSccCount,
        deferredEdgeCount: planRes.value.deferredEdges.length,
        piiFindingCount: piiFindings.length,
        durationMs: Number(planMs.toFixed(2)),
      },
      pull250k: {
        totalRows: fullRun.summary.totalRows,
        deferredUpdateCount: fullRun.summary.deferredUpdateCount,
        anonymizedColumnCount: fullRun.summary.anonymizedColumnCount,
        durationMs: Math.round(fullRun.durationMs),
        rowsPerSec,
        peakRssMb: Number(fullRun.peakRssMb.toFixed(1)),
        outputMb: Number((fullRun.outputBytes / (1024 * 1024)).toFixed(1)),
        sha256: fullRun.sha256,
      },
      determinism50k: {
        totalRows: detRunA.summary.totalRows,
        sha256A: detRunA.sha256,
        sha256B: detRunB.sha256,
        deterministic,
      },
    };

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `GraftDB Benchmark Report`,
          `Environment: Node ${report.environment.node} | ${report.environment.platform} | ${report.environment.cpu} (${report.environment.cores} cores)`,
          ``,
          `1. Schema Planning & PII Classification (500 tables, 35 cyclic SCCs)`,
          `   Duration: ${report.schema500.durationMs} ms | Deferred edges: ${report.schema500.deferredEdgeCount} | PII findings: ${report.schema500.piiFindingCount}`,
          ``,
          `2. End-to-End Pull + HMAC-SHA256 + Streaming SQL Dump (250,000 rows)`,
          `   Rows: ${report.pull250k.totalRows.toLocaleString('en-US')} | Duration: ${report.pull250k.durationMs} ms | Throughput: ${report.pull250k.rowsPerSec.toLocaleString('en-US')} rows/s`,
          `   Peak RSS: ${report.pull250k.peakRssMb} MB | Deferred updates: ${report.pull250k.deferredUpdateCount} | Dump size: ${report.pull250k.outputMb} MB`,
          `   SHA-256: ${report.pull250k.sha256}`,
          ``,
          `3. Cross-Run Determinism (50,000 rows x 2 runs)`,
          `   Match: ${report.determinism50k.deterministic ? 'IDENTICAL' : 'MISMATCH'} | SHA-256: ${report.determinism50k.sha256A}`,
          ``,
        ].join('\n'),
      );
    }

    if (assertBudgets) {
      const failures = [];
      if (report.schema500.tableCount !== 500 || report.schema500.cyclicSccCount !== 35) {
        failures.push(
          `Expected 500 tables and 35 cyclic SCCs, got ${report.schema500.tableCount}/${report.schema500.cyclicSccCount}`,
        );
      }
      if (report.pull250k.totalRows !== 250_000) {
        failures.push(`Expected 250,000 rows, got ${report.pull250k.totalRows}`);
      }
      if (report.pull250k.peakRssMb >= 256) {
        failures.push(`Peak RSS ${report.pull250k.peakRssMb} MB exceeded 256 MB budget`);
      }
      if (report.pull250k.rowsPerSec < 10_000) {
        failures.push(`Throughput ${report.pull250k.rowsPerSec} rows/s fell below 10,000 rows/s`);
      }
      if (!report.determinism50k.deterministic) {
        failures.push('Determinism check failed: SHA-256 digests differed across runs');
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
