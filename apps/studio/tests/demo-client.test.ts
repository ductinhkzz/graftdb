import { describe, expect, it } from 'vitest';
import type {
  DialectKind,
  StudioJobEvent,
  StudioStartPullRequest,
} from '@ghost-alpha/graftdb-contracts';
import { demoFetchPreview, demoFetchSchema, demoStreamPull } from '../src/lib/demo-client';
import { buildGraphLayout } from '../src/lib/graph-layout';

describe('demo-client', () => {
  const dialects: readonly DialectKind[] = ['postgres', 'mysql', 'sqlite'];

  it('produces valid cyclic schemas and graph layouts across all three dialects', () => {
    for (const dialect of dialects) {
      const schemaRes = demoFetchSchema(dialect);
      expect(schemaRes.dialect).toBe(dialect);
      expect(schemaRes.hasSecretEnv).toBe(true);
      expect(schemaRes.canSaveConfig).toBe(false);
      expect(schemaRes.schema.tables).toHaveLength(6);
      expect(schemaRes.plan.sccs.filter((s) => s.isCyclic)).toHaveLength(1);
      expect(schemaRes.plan.deferredEdges).toHaveLength(2);
      expect(schemaRes.piiFindings).toHaveLength(7);

      const layout = buildGraphLayout(
        schemaRes.schema,
        schemaRes.plan,
        schemaRes.piiFindings,
        schemaRes.config.targets,
        schemaRes.config.edges ?? [],
        schemaRes.schema.tables[1]?.id ?? null,
      );
      expect(layout.nodes).toHaveLength(6);
      expect(layout.edges.filter((e) => e.isDeferred)).toHaveLength(2);
    }
  });

  it('anonymizes PII deterministically and honors live rule overrides', () => {
    const schemaRes = demoFetchSchema('postgres');
    const first = demoFetchPreview(
      {
        table: 'public.users',
        limit: 10,
        piiRules: schemaRes.config.pii ?? [],
        autoAnonymize: true,
      },
      'postgres',
    );
    const second = demoFetchPreview(
      {
        table: 'public.users',
        limit: 10,
        piiRules: schemaRes.config.pii ?? [],
        autoAnonymize: true,
      },
      'postgres',
    );

    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.rows[0]?.anonymized.email).not.toBe(first.rows[0]?.raw.email);
    expect(String(first.rows[0]?.anonymized.email)).toMatch(/@fixture\.test$/);
    expect(first.rows).toEqual(second.rows);

    const overridden = demoFetchPreview(
      {
        table: 'public.users',
        limit: 5,
        piiRules: [
          { table: 'public.users', column: 'email', transformer: 'redact' },
          { table: 'public.users', column: 'phone', transformer: 'nullify' },
          { table: 'public.users', column: 'full_name', transformer: 'preserve' },
        ],
        autoAnonymize: false,
      },
      'postgres',
    );

    expect(String(overridden.rows[0]?.anonymized.email)).toMatch(/^\[REDACTED:[a-f0-9]{6}\]$/);
    expect(overridden.rows[0]?.anonymized.phone).toBeNull();
    expect(overridden.rows[0]?.anonymized.full_name).toBe(overridden.rows[0]?.raw.full_name);
  });

  it('streams deterministic pull events with matching SHA-256 and supports cancellation', async () => {
    const schemaRes = demoFetchSchema('mysql');
    const request: StudioStartPullRequest = {
      config: schemaRes.config,
      format: 'sql',
      outputName: 'seed.sql',
      framework: 'generic',
      includeDdl: true,
      autoAnonymize: true,
    };

    const runOnce = async (): Promise<readonly StudioJobEvent[]> => {
      const events: StudioJobEvent[] = [];
      const controller = new AbortController();
      await demoStreamPull(request, 'mysql', (ev) => events.push(ev), controller.signal);
      return events;
    };

    const [eventsA, eventsB] = await Promise.all([runOnce(), runOnce()]);
    expect(eventsA[0]?.type).toBe('started');
    const completeA = eventsA.find((ev) => ev.type === 'complete');
    const completeB = eventsB.find((ev) => ev.type === 'complete');
    expect(completeA?.type).toBe('complete');
    expect(completeB?.type).toBe('complete');
    if (completeA?.type === 'complete' && completeB?.type === 'complete') {
      expect(completeA.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(completeA.sha256).toBe(completeB.sha256);
    }

    const cancelController = new AbortController();
    cancelController.abort();
    const cancelledEvents: StudioJobEvent[] = [];
    await demoStreamPull(
      request,
      'mysql',
      (ev) => cancelledEvents.push(ev),
      cancelController.signal,
    );
    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
  });
});
