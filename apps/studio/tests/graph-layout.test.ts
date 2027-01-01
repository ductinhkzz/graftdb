import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  asDomainKey,
  asEdgeId,
  asTableId,
  type PiiFinding,
  type RawSchemaMetadata,
  type SchemaPlan,
} from '@ghost-alpha/graftdb-contracts';
import { buildGraphLayout } from '../src/lib/graph-layout';

describe('buildGraphLayout', () => {
  it('computes deterministic topological layers and flags cycles, targets, deferred, and nullified edges', () => {
    const orgsId = asTableId('main.orgs');
    const usersId = asTableId('main.users');
    const ordersId = asTableId('main.orders');
    const cycleEdgeId = asEdgeId('main.orgs.owner_id->main.users.id');
    const userOrgEdgeId = asEdgeId('main.users.org_id->main.orgs.id');
    const orderUserEdgeId = asEdgeId('main.orders.user_id->main.users.id');

    const schema: RawSchemaMetadata = {
      dialect: 'sqlite',
      capabilities: {
        kind: 'sqlite',
        supportsDeferrableConstraints: false,
        supportsWindowFunctions: true,
        supportsSerialSequences: false,
        maxBindParameters: 999,
      },
      tables: [
        {
          id: orgsId,
          schema: 'main',
          name: 'orgs',
          columns: [
            {
              name: asColumnName('id'),
              rawType: 'INTEGER',
              normalizedType: 'integer',
              nullable: false,
              isPrimaryKey: true,
              primaryKeyOrdinal: 1,
              isUnique: true,
              isGenerated: false,
              maxLength: null,
              defaultExpr: null,
            },
          ],
          primaryKey: [asColumnName('id')],
          uniqueConstraints: [],
          foreignKeys: [
            {
              id: cycleEdgeId,
              fromTable: orgsId,
              toTable: usersId,
              fromColumns: [asColumnName('owner_id')],
              toColumns: [asColumnName('id')],
              anyColumnNullable: true,
              allColumnsNullable: true,
              matchType: 'SIMPLE',
              deferrable: false,
              isVirtual: false,
            },
          ],
        },
        {
          id: usersId,
          schema: 'main',
          name: 'users',
          columns: [
            {
              name: asColumnName('id'),
              rawType: 'INTEGER',
              normalizedType: 'integer',
              nullable: false,
              isPrimaryKey: true,
              primaryKeyOrdinal: 1,
              isUnique: true,
              isGenerated: false,
              maxLength: null,
              defaultExpr: null,
            },
            {
              name: asColumnName('email'),
              rawType: 'TEXT',
              normalizedType: 'string',
              nullable: false,
              isPrimaryKey: false,
              primaryKeyOrdinal: 0,
              isUnique: true,
              isGenerated: false,
              maxLength: null,
              defaultExpr: null,
            },
          ],
          primaryKey: [asColumnName('id')],
          uniqueConstraints: [],
          foreignKeys: [
            {
              id: userOrgEdgeId,
              fromTable: usersId,
              toTable: orgsId,
              fromColumns: [asColumnName('org_id')],
              toColumns: [asColumnName('id')],
              anyColumnNullable: false,
              allColumnsNullable: false,
              matchType: 'SIMPLE',
              deferrable: false,
              isVirtual: false,
            },
          ],
        },
        {
          id: ordersId,
          schema: 'main',
          name: 'orders',
          columns: [
            {
              name: asColumnName('id'),
              rawType: 'INTEGER',
              normalizedType: 'integer',
              nullable: false,
              isPrimaryKey: true,
              primaryKeyOrdinal: 1,
              isUnique: true,
              isGenerated: false,
              maxLength: null,
              defaultExpr: null,
            },
          ],
          primaryKey: [asColumnName('id')],
          uniqueConstraints: [],
          foreignKeys: [
            {
              id: orderUserEdgeId,
              fromTable: ordersId,
              toTable: usersId,
              fromColumns: [asColumnName('user_id')],
              toColumns: [asColumnName('id')],
              anyColumnNullable: true,
              allColumnsNullable: true,
              matchType: 'SIMPLE',
              deferrable: false,
              isVirtual: false,
            },
          ],
        },
      ],
    };

    const plan: SchemaPlan = {
      dialect: 'sqlite',
      edgeCount: 3,
      sccs: [
        {
          id: orgsId,
          tables: [orgsId, usersId],
          isCyclic: true,
          hasSelfLoop: false,
          internalEdges: [],
        },
        {
          id: ordersId,
          tables: [ordersId],
          isCyclic: false,
          hasSelfLoop: false,
          internalEdges: [],
        },
      ],
      resolvedSccs: [],
      insertionOrder: [orgsId, usersId, ordersId],
      deferredEdges: [
        {
          edgeId: cycleEdgeId,
          fromTable: orgsId,
          toTable: usersId,
          nullableColumnsToDefer: [asColumnName('owner_id')],
        },
      ],
      equivalenceClasses: [
        {
          canonicalDomainKey: asDomainKey('main.orgs.id'),
          rootTable: orgsId,
          rootColumn: asColumnName('id'),
          members: [asDomainKey('main.orgs.id'), asDomainKey('main.users.org_id')],
        },
      ],
      warnings: [],
    };

    const piiFindings: readonly PiiFinding[] = [
      {
        table: usersId,
        column: asColumnName('email'),
        category: 'email',
        confidence: 'high',
        reason: 'Email column name',
        source: 'heuristic',
      },
    ];

    const result = buildGraphLayout(
      schema,
      plan,
      piiFindings,
      [{ mode: 'sample', table: 'main.users', limit: 50 }],
      [{ edgeId: orderUserEdgeId, action: 'nullify', childLimit: 5 }],
      usersId,
    );

    const orgNode = result.nodes.find((n) => n.id === orgsId);
    const userNode = result.nodes.find((n) => n.id === usersId);
    const orderNode = result.nodes.find((n) => n.id === ordersId);

    expect(orgNode?.data.layer).toBe(0);
    expect(userNode?.data.layer).toBe(1);
    expect(orderNode?.data.layer).toBe(2);

    expect(orgNode?.data.isCyclic).toBe(true);
    expect(userNode?.data.isCyclic).toBe(true);
    expect(orderNode?.data.isCyclic).toBe(false);

    expect(userNode?.data.isSelected).toBe(true);
    expect(userNode?.data.targetMode).toBe('sample');
    expect(userNode?.data.targetLimit).toBe(50);
    expect(userNode?.data.piiCount).toBe(1);

    const deferredEdge = result.edges.find((e) => e.id === cycleEdgeId);
    expect(deferredEdge?.isDeferred).toBe(true);

    const nullifiedEdge = result.edges.find((e) => e.id === orderUserEdgeId);
    expect(nullifiedEdge?.isNullified).toBe(true);
    expect(nullifiedEdge?.childLimit).toBe(5);
  });
});
