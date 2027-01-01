import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asColumnName, makeTableId, type RowRecord } from '@ghost-alpha/graftdb-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteSourceAdapter } from '../src/dialects/sqlite/sqlite-snapshot-session.js';
import { splitRowsByBudget } from '../src/sinks/batch-budget.js';
import { SqlDumpSink } from '../src/sinks/sql-dump-sink.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-b-'));
  tempDirs.push(dir);
  return dir;
}

describe('Group B: byte-budget batching & composite-PK keyset paging', () => {
  it('splits rows respecting both parameter cap and byte budget while preserving oversized single rows', () => {
    const cols = [asColumnName('id'), asColumnName('body')];
    const rows: RowRecord[] = [
      { id: 1, body: 'a'.repeat(100) },
      { id: 2, body: 'b'.repeat(100) },
      { id: 3, body: 'c'.repeat(2000) }, // Oversized single row must stay intact in its own batch.
      { id: 4, body: 'd'.repeat(100) },
    ];

    const byBytes = splitRowsByBudget(rows, cols, 60_000, 600);
    expect(byBytes.map((chunk) => chunk.map((r) => r.id))).toEqual([[1, 2], [3], [4]]);

    const byParams = splitRowsByBudget(rows, cols, 3, 1_000_000);
    expect(byParams.map((chunk) => chunk.length)).toEqual([1, 1, 1, 1]);
  });

  it('pages SQLite composite primary keys cleanly via tuple keyset pagination', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'composite.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE memberships (
        tenant_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (tenant_id, user_id)
      );
      INSERT INTO memberships VALUES
        (1, 10, 'owner'),
        (1, 20, 'admin'),
        (1, 30, 'member'),
        (2, 5, 'owner'),
        (2, 15, 'member'),
        (3, 1, 'owner'),
        (3, 2, 'member');
    `);
    db.close();

    const source = new SqliteSourceAdapter(dbPath);
    const signal = new AbortController().signal;
    const sessionRes = await source.beginReadSnapshot(signal);
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    try {
      const pages: string[][] = [];
      for await (const batch of sessionRes.value.querySeedKeys(
        {
          table: makeTableId('main', 'memberships'),
          columns: [asColumnName('tenant_id'), asColumnName('user_id'), asColumnName('role')],
          mode: 'full',
          batchSize: 2,
        },
        signal,
      )) {
        expect(batch.ok).toBe(true);
        if (!batch.ok) return;
        pages.push(batch.value.map((r) => `${String(r.tenant_id)}:${String(r.user_id)}`));
      }
      expect(pages).toEqual([['1:10', '1:20'], ['1:30', '2:5'], ['2:15', '3:1'], ['3:2']]);
    } finally {
      await sessionRes.value.close();
      await source.close();
    }
  });

  it('streams wide SQL dump batches exceeding 256 KiB cleanly without data loss', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'wide.sql');
    const sink = new SqlDumpSink({ outputPath: outPath, dialect: 'sqlite' });
    const signal = new AbortController().signal;
    const table = makeTableId('main', 'documents');
    const cols = [asColumnName('id'), asColumnName('payload')];
    const rows: RowRecord[] = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      payload: `ROW${i + 1}_${'x'.repeat(90_000)}`,
    }));

    await sink.begin([table], signal);
    await sink.writeTableBatch(table, cols, rows, signal);
    await sink.finalize(
      {
        format: 'sql',
        dialect: 'sqlite',
        totalRows: rows.length,
        tableRowCounts: { [table]: rows.length },
        deferredUpdateCount: 0,
        insertionOrder: [table],
      },
      signal,
    );

    const content = readFileSync(outPath, 'utf8');
    for (let i = 1; i <= 6; i += 1) {
      expect(content).toContain(`'ROW${i}_${'x'.repeat(16)}`);
    }
    expect(content.length).toBeGreaterThan(500_000);
  });
});
