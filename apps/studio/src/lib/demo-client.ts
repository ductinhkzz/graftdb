import {
  asColumnName,
  asEdgeId,
  makeDomainKey,
  makeTableId,
  type ColumnMeta,
  type ColumnName,
  type DialectCapabilities,
  type DialectKind,
  type ForeignKeyEdge,
  type GraftConfig,
  type NormalizedColumnType,
  type PiiCategory,
  type PiiFinding,
  type PiiRule,
  type PiiTransformerId,
  type RawSchemaMetadata,
  type SchemaPlan,
  type StudioDisplayCell,
  type StudioDisplayRow,
  type StudioJobEvent,
  type StudioPreviewRequest,
  type StudioPreviewResponse,
  type StudioSchemaResponse,
  type StudioStartPullRequest,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';

const SCHEMA_NAME_BY_DIALECT: Readonly<Record<DialectKind, string>> = {
  postgres: 'public',
  mysql: 'saas_prod',
  sqlite: 'main',
};

const CAPABILITIES_BY_DIALECT: Readonly<Record<DialectKind, DialectCapabilities>> = {
  postgres: {
    kind: 'postgres',
    supportsDeferrableConstraints: true,
    supportsWindowFunctions: true,
    supportsSerialSequences: true,
    maxBindParameters: 32_767,
  },
  mysql: {
    kind: 'mysql',
    supportsDeferrableConstraints: false,
    supportsWindowFunctions: true,
    supportsSerialSequences: false,
    maxBindParameters: 65_535,
  },
  sqlite: {
    kind: 'sqlite',
    supportsDeferrableConstraints: false,
    supportsWindowFunctions: true,
    supportsSerialSequences: false,
    maxBindParameters: 999,
  },
};

const RAW_TYPE_MAP: Readonly<Record<DialectKind, Readonly<Record<NormalizedColumnType, string>>>> =
  {
    postgres: {
      integer: 'BIGINT',
      float: 'DOUBLE PRECISION',
      boolean: 'BOOLEAN',
      string: 'TEXT',
      uuid: 'UUID',
      date: 'DATE',
      datetime: 'TIMESTAMPTZ',
      json: 'JSONB',
      binary: 'BYTEA',
      unknown: 'TEXT',
    },
    mysql: {
      integer: 'BIGINT',
      float: 'DOUBLE',
      boolean: 'TINYINT(1)',
      string: 'VARCHAR(255)',
      uuid: 'CHAR(36)',
      date: 'DATE',
      datetime: 'DATETIME(3)',
      json: 'JSON',
      binary: 'VARBINARY(255)',
      unknown: 'TEXT',
    },
    sqlite: {
      integer: 'INTEGER',
      float: 'REAL',
      boolean: 'INTEGER',
      string: 'TEXT',
      uuid: 'TEXT',
      date: 'TEXT',
      datetime: 'TEXT',
      json: 'TEXT',
      binary: 'BLOB',
      unknown: 'TEXT',
    },
  };

const FIRST_NAMES = [
  'Noah',
  'Maya',
  'Ethan',
  'Nora',
  'Liam',
  'Clara',
  'Owen',
  'Aria',
  'Miles',
  'Elena',
] as const;

const LAST_NAMES = [
  'Bennett',
  'Holloway',
  'Mercer',
  'Caldwell',
  'Sutton',
  'Keller',
  'Vargas',
  'Hayes',
  'Porter',
  'Patel',
] as const;

const STREETS = [
  '142 Maple Ave',
  '890 Cedar Blvd',
  '315 Oak Lane',
  '64 Birch St',
  '510 Pine Court',
] as const;

const CITIES = ['Austin', 'Seattle', 'Denver', 'Boston', 'Chicago'] as const;

const PII_CATEGORY_TRANSFORMER: Readonly<Record<PiiCategory, PiiTransformerId>> = {
  email: 'email',
  phone: 'phone',
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  street_address: 'street_address',
  city: 'city',
  postal_code: 'postal_code',
  ip_address: 'ip_address',
  credit_card: 'credit_card',
  ssn_tax_id: 'redact',
  date_of_birth: 'date_shift',
  secret_token: 'redact',
};

const DEMO_ROW_COUNTS = new Map<string, number>([
  ['organizations', 25],
  ['users', 94],
  ['subscriptions', 25],
  ['orders', 100],
  ['payments', 98],
  ['audit_logs', 180],
]);

const activeDemoJobs = new Map<string, AbortController>();
let demoJobSeq = 0;

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const partA = (h1 >>> 0).toString(16).padStart(8, '0');
  const partB = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${partA}${partB}`;
}

function deterministicDigestFallback(canonical: string): string {
  const chunks: string[] = [];
  for (let i = 0; i < 4; i++) {
    chunks.push(fnv1aHex(`${i}:${canonical}`));
  }
  return chunks.join('');
}

async function computeSha256Hex(payload: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle !== undefined) {
    const bytes = new TextEncoder().encode(payload);
    const digestBuffer = await subtle.digest('SHA-256', bytes);
    const view = new Uint8Array(digestBuffer);
    return Array.from(view, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return deterministicDigestFallback(payload);
}

function makeColumn(
  dialect: DialectKind,
  name: string,
  normalizedType: NormalizedColumnType,
  opts?: {
    readonly nullable?: boolean;
    readonly pk?: number;
    readonly unique?: boolean;
  },
): ColumnMeta {
  const pk = opts?.pk ?? 0;
  return {
    name: asColumnName(name),
    rawType: RAW_TYPE_MAP[dialect][normalizedType],
    normalizedType,
    nullable: opts?.nullable ?? false,
    isPrimaryKey: pk > 0,
    primaryKeyOrdinal: pk,
    isUnique: opts?.unique ?? pk > 0,
    isGenerated: false,
    maxLength: normalizedType === 'string' && dialect === 'mysql' ? 255 : null,
    defaultExpr: null,
  };
}

function makeFk(
  schema: string,
  fromTable: string,
  fromCol: string,
  toTable: string,
  toCol: string,
  nullable: boolean,
  deferrable: boolean,
): ForeignKeyEdge {
  const fromTableId = makeTableId(schema, fromTable);
  const toTableId = makeTableId(schema, toTable);
  return {
    id: asEdgeId(`${fromTableId}.${fromCol}->${toTableId}.${toCol}`),
    fromTable: fromTableId,
    toTable: toTableId,
    fromColumns: [asColumnName(fromCol)],
    toColumns: [asColumnName(toCol)],
    anyColumnNullable: nullable,
    allColumnsNullable: nullable,
    matchType: 'SIMPLE',
    deferrable,
    isVirtual: false,
  };
}

interface DemoFixture {
  readonly schema: RawSchemaMetadata;
  readonly plan: SchemaPlan;
  readonly piiFindings: readonly PiiFinding[];
  readonly config: GraftConfig;
  readonly tableRows: ReadonlyMap<TableId, readonly StudioDisplayRow[]>;
}

function buildDemoFixture(dialect: DialectKind): DemoFixture {
  const schemaName = SCHEMA_NAME_BY_DIALECT[dialect];
  const deferrable = dialect === 'postgres';

  const orgsId = makeTableId(schemaName, 'organizations');
  const usersId = makeTableId(schemaName, 'users');
  const subsId = makeTableId(schemaName, 'subscriptions');
  const ordersId = makeTableId(schemaName, 'orders');
  const paymentsId = makeTableId(schemaName, 'payments');
  const auditLogsId = makeTableId(schemaName, 'audit_logs');

  const orgOwnerFk = makeFk(
    schemaName,
    'organizations',
    'owner_user_id',
    'users',
    'id',
    true,
    deferrable,
  );
  const userOrgFk = makeFk(schemaName, 'users', 'org_id', 'organizations', 'id', false, deferrable);
  const userManagerFk = makeFk(schemaName, 'users', 'manager_id', 'users', 'id', true, deferrable);
  const subOrgFk = makeFk(
    schemaName,
    'subscriptions',
    'org_id',
    'organizations',
    'id',
    false,
    deferrable,
  );
  const orderOrgFk = makeFk(
    schemaName,
    'orders',
    'org_id',
    'organizations',
    'id',
    false,
    deferrable,
  );
  const orderUserFk = makeFk(schemaName, 'orders', 'user_id', 'users', 'id', false, deferrable);
  const paymentOrderFk = makeFk(
    schemaName,
    'payments',
    'order_id',
    'orders',
    'id',
    false,
    deferrable,
  );
  const auditUserFk = makeFk(schemaName, 'audit_logs', 'user_id', 'users', 'id', false, deferrable);

  const tables: readonly TableMeta[] = [
    {
      id: orgsId,
      schema: schemaName,
      name: 'organizations',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'name', 'string'),
        makeColumn(dialect, 'plan', 'string'),
        makeColumn(dialect, 'billing_email', 'string', { unique: true }),
        makeColumn(dialect, 'owner_user_id', 'integer', { nullable: true }),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [
        { name: 'uq_orgs_billing_email', columns: [asColumnName('billing_email')] },
      ],
      foreignKeys: [orgOwnerFk],
    },
    {
      id: usersId,
      schema: schemaName,
      name: 'users',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'org_id', 'integer'),
        makeColumn(dialect, 'manager_id', 'integer', { nullable: true }),
        makeColumn(dialect, 'email', 'string', { unique: true }),
        makeColumn(dialect, 'full_name', 'string'),
        makeColumn(dialect, 'phone', 'string', { nullable: true }),
        makeColumn(dialect, 'last_login_ip', 'string', { nullable: true }),
        makeColumn(dialect, 'created_at', 'datetime'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [{ name: 'uq_users_email', columns: [asColumnName('email')] }],
      foreignKeys: [userOrgFk, userManagerFk],
    },
    {
      id: subsId,
      schema: schemaName,
      name: 'subscriptions',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'org_id', 'integer', { unique: true }),
        makeColumn(dialect, 'status', 'string'),
        makeColumn(dialect, 'seats', 'integer'),
        makeColumn(dialect, 'monthly_cents', 'integer'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [{ name: 'uq_subs_org', columns: [asColumnName('org_id')] }],
      foreignKeys: [subOrgFk],
    },
    {
      id: ordersId,
      schema: schemaName,
      name: 'orders',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'org_id', 'integer'),
        makeColumn(dialect, 'user_id', 'integer'),
        makeColumn(dialect, 'status', 'string'),
        makeColumn(dialect, 'total_cents', 'integer'),
        makeColumn(dialect, 'created_at', 'datetime'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [orderOrgFk, orderUserFk],
    },
    {
      id: paymentsId,
      schema: schemaName,
      name: 'payments',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'order_id', 'integer'),
        makeColumn(dialect, 'card_last4_token', 'string'),
        makeColumn(dialect, 'provider', 'string'),
        makeColumn(dialect, 'amount_cents', 'integer'),
        makeColumn(dialect, 'status', 'string'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [paymentOrderFk],
    },
    {
      id: auditLogsId,
      schema: schemaName,
      name: 'audit_logs',
      columns: [
        makeColumn(dialect, 'id', 'integer', { pk: 1 }),
        makeColumn(dialect, 'user_id', 'integer'),
        makeColumn(dialect, 'action', 'string'),
        makeColumn(dialect, 'actor_ip', 'string'),
        makeColumn(dialect, 'created_at', 'datetime'),
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [auditUserFk],
    },
  ];

  const schema: RawSchemaMetadata = {
    dialect,
    capabilities: CAPABILITIES_BY_DIALECT[dialect],
    tables,
  };

  const insertionOrder: readonly TableId[] = [
    orgsId,
    usersId,
    subsId,
    ordersId,
    paymentsId,
    auditLogsId,
  ];

  const deferredEdges = [
    {
      edgeId: orgOwnerFk.id,
      fromTable: orgsId,
      toTable: usersId,
      nullableColumnsToDefer: [asColumnName('owner_user_id')],
    },
    {
      edgeId: userManagerFk.id,
      fromTable: usersId,
      toTable: usersId,
      nullableColumnsToDefer: [asColumnName('manager_id')],
    },
  ] as const;

  const plan: SchemaPlan = {
    dialect,
    edgeCount: 8,
    sccs: [
      {
        id: orgsId,
        tables: [orgsId, usersId],
        isCyclic: true,
        hasSelfLoop: true,
        internalEdges: [orgOwnerFk, userOrgFk, userManagerFk],
      },
      { id: subsId, tables: [subsId], isCyclic: false, hasSelfLoop: false, internalEdges: [] },
      { id: ordersId, tables: [ordersId], isCyclic: false, hasSelfLoop: false, internalEdges: [] },
      {
        id: paymentsId,
        tables: [paymentsId],
        isCyclic: false,
        hasSelfLoop: false,
        internalEdges: [],
      },
      {
        id: auditLogsId,
        tables: [auditLogsId],
        isCyclic: false,
        hasSelfLoop: false,
        internalEdges: [],
      },
    ],
    resolvedSccs: [
      {
        sccId: orgsId,
        strategy: 'two-phase-null-update',
        insertionOrder: [orgsId, usersId],
        deferredEdges,
      },
    ],
    insertionOrder,
    deferredEdges,
    equivalenceClasses: [
      {
        canonicalDomainKey: makeDomainKey(orgsId, asColumnName('id')),
        rootTable: orgsId,
        rootColumn: asColumnName('id'),
        members: [
          makeDomainKey(orgsId, asColumnName('id')),
          makeDomainKey(usersId, asColumnName('org_id')),
          makeDomainKey(subsId, asColumnName('org_id')),
          makeDomainKey(ordersId, asColumnName('org_id')),
        ],
      },
      {
        canonicalDomainKey: makeDomainKey(usersId, asColumnName('id')),
        rootTable: usersId,
        rootColumn: asColumnName('id'),
        members: [
          makeDomainKey(usersId, asColumnName('id')),
          makeDomainKey(orgsId, asColumnName('owner_user_id')),
          makeDomainKey(usersId, asColumnName('manager_id')),
          makeDomainKey(ordersId, asColumnName('user_id')),
          makeDomainKey(auditLogsId, asColumnName('user_id')),
        ],
      },
      {
        canonicalDomainKey: makeDomainKey(ordersId, asColumnName('id')),
        rootTable: ordersId,
        rootColumn: asColumnName('id'),
        members: [
          makeDomainKey(ordersId, asColumnName('id')),
          makeDomainKey(paymentsId, asColumnName('order_id')),
        ],
      },
    ],
    warnings: [
      `Cyclic SCC [${orgsId}, ${usersId}] resolved automatically via 2-phase NULL → UPDATE (owner_user_id, manager_id).`,
    ],
  };

  const piiFindings: readonly PiiFinding[] = [
    {
      table: orgsId,
      column: asColumnName('billing_email'),
      category: 'email',
      confidence: 'high',
      reason: 'Column matches email naming pattern',
      source: 'heuristic',
    },
    {
      table: usersId,
      column: asColumnName('email'),
      category: 'email',
      confidence: 'high',
      reason: 'Column matches email naming pattern',
      source: 'heuristic',
    },
    {
      table: usersId,
      column: asColumnName('full_name'),
      category: 'full_name',
      confidence: 'high',
      reason: 'Column matches full name pattern',
      source: 'heuristic',
    },
    {
      table: usersId,
      column: asColumnName('phone'),
      category: 'phone',
      confidence: 'high',
      reason: 'Column matches phone pattern',
      source: 'heuristic',
    },
    {
      table: usersId,
      column: asColumnName('last_login_ip'),
      category: 'ip_address',
      confidence: 'medium',
      reason: 'Column matches IP address pattern',
      source: 'heuristic',
    },
    {
      table: paymentsId,
      column: asColumnName('card_last4_token'),
      category: 'secret_token',
      confidence: 'high',
      reason: 'Column matches payment token pattern',
      source: 'heuristic',
    },
    {
      table: auditLogsId,
      column: asColumnName('actor_ip'),
      category: 'ip_address',
      confidence: 'medium',
      reason: 'Column matches IP address pattern',
      source: 'heuristic',
    },
  ];

  const defaultPiiRules: readonly PiiRule[] = piiFindings.map((finding) => ({
    table: finding.table,
    column: finding.column,
    transformer: PII_CATEGORY_TRANSFORMER[finding.category],
  }));

  const config: GraftConfig = {
    version: 1,
    dialect,
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: 'GRAFTDB_DEMO_KEY',
    onUnbreakableCycle: 'error',
    caps: {
      maxRowsPerTable: 50_000,
      maxTotalRows: 250_000,
      maxDepth: 6,
      defaultChildLimit: 25,
    },
    targets: [
      { mode: 'sample', table: orgsId, limit: 25 },
      { mode: 'sample', table: ordersId, limit: 100 },
    ],
    pii: [...defaultPiiRules],
  };

  const tableRows = new Map<TableId, readonly StudioDisplayRow[]>([
    [
      orgsId,
      [
        {
          id: 1,
          name: 'Acme Robotics',
          plan: 'enterprise',
          billing_email: 'ap@acme.example',
          owner_user_id: 101,
        },
        {
          id: 2,
          name: 'Northwind Cloud',
          plan: 'pro',
          billing_email: 'billing@northwind.example',
          owner_user_id: 103,
        },
        {
          id: 3,
          name: 'Kestrel Analytics',
          plan: 'pro',
          billing_email: 'finance@kestrel.example',
          owner_user_id: 104,
        },
        {
          id: 4,
          name: 'Helios Systems',
          plan: 'starter',
          billing_email: 'ops@helios.example',
          owner_user_id: 105,
        },
        {
          id: 5,
          name: 'Redwood Labs',
          plan: 'enterprise',
          billing_email: 'accounts@redwood.example',
          owner_user_id: 106,
        },
      ],
    ],
    [
      usersId,
      [
        {
          id: 101,
          org_id: 1,
          manager_id: null,
          email: 'alice.chen@acme.example',
          full_name: 'Alice Chen',
          phone: '+1-415-555-0142',
          last_login_ip: '198.51.100.14',
          created_at: '2026-02-11T09:12:00Z',
        },
        {
          id: 102,
          org_id: 1,
          manager_id: 101,
          email: 'david.kim@acme.example',
          full_name: 'David Kim',
          phone: '+1-415-555-0198',
          last_login_ip: '198.51.100.27',
          created_at: '2026-03-04T14:40:00Z',
        },
        {
          id: 103,
          org_id: 2,
          manager_id: null,
          email: 'sofia.garcia@northwind.example',
          full_name: 'Sofia Garcia',
          phone: '+1-206-555-0115',
          last_login_ip: '203.0.113.8',
          created_at: '2026-04-19T11:05:00Z',
        },
        {
          id: 104,
          org_id: 3,
          manager_id: null,
          email: 'marcus.lee@kestrel.example',
          full_name: 'Marcus Lee',
          phone: '+1-303-555-0164',
          last_login_ip: '203.0.113.42',
          created_at: '2026-06-08T16:22:00Z',
        },
        {
          id: 105,
          org_id: 4,
          manager_id: null,
          email: 'priya.nair@helios.example',
          full_name: 'Priya Nair',
          phone: '+1-617-555-0131',
          last_login_ip: '198.51.100.88',
          created_at: '2026-08-21T08:51:00Z',
        },
        {
          id: 106,
          org_id: 5,
          manager_id: null,
          email: 'lucas.brown@redwood.example',
          full_name: 'Lucas Brown',
          phone: '+1-312-555-0177',
          last_login_ip: '203.0.113.91',
          created_at: '2026-10-03T18:15:00Z',
        },
      ],
    ],
    [
      subsId,
      [
        { id: 201, org_id: 1, status: 'active', seats: 85, monthly_cents: 425000 },
        { id: 202, org_id: 2, status: 'active', seats: 24, monthly_cents: 96000 },
        { id: 203, org_id: 3, status: 'past_due', seats: 18, monthly_cents: 72000 },
        { id: 204, org_id: 4, status: 'trialing', seats: 6, monthly_cents: 12000 },
        { id: 205, org_id: 5, status: 'active', seats: 120, monthly_cents: 600000 },
      ],
    ],
    [
      ordersId,
      [
        {
          id: 3001,
          org_id: 1,
          user_id: 101,
          status: 'paid',
          total_cents: 425000,
          created_at: '2026-12-01T10:00:00Z',
        },
        {
          id: 3002,
          org_id: 1,
          user_id: 102,
          status: 'failed',
          total_cents: 15000,
          created_at: '2026-12-10T12:30:00Z',
        },
        {
          id: 3003,
          org_id: 2,
          user_id: 103,
          status: 'paid',
          total_cents: 96000,
          created_at: '2026-12-14T15:18:00Z',
        },
        {
          id: 3004,
          org_id: 3,
          user_id: 104,
          status: 'failed',
          total_cents: 72000,
          created_at: '2026-12-18T09:45:00Z',
        },
        {
          id: 3005,
          org_id: 5,
          user_id: 106,
          status: 'paid',
          total_cents: 600000,
          created_at: '2026-12-22T17:10:00Z',
        },
      ],
    ],
    [
      paymentsId,
      [
        {
          id: 4001,
          order_id: 3001,
          card_last4_token: 'tok_demo_4242_acme',
          provider: 'stripe',
          amount_cents: 425000,
          status: 'succeeded',
        },
        {
          id: 4002,
          order_id: 3002,
          card_last4_token: 'tok_demo_1111_acme',
          provider: 'stripe',
          amount_cents: 15000,
          status: 'declined',
        },
        {
          id: 4003,
          order_id: 3003,
          card_last4_token: 'tok_demo_4444_nwnd',
          provider: 'stripe',
          amount_cents: 96000,
          status: 'succeeded',
        },
        {
          id: 4004,
          order_id: 3004,
          card_last4_token: 'tok_demo_8210_kstr',
          provider: 'stripe',
          amount_cents: 72000,
          status: 'requires_action',
        },
        {
          id: 4005,
          order_id: 3005,
          card_last4_token: 'tok_demo_5556_rdwd',
          provider: 'stripe',
          amount_cents: 600000,
          status: 'succeeded',
        },
      ],
    ],
    [
      auditLogsId,
      [
        {
          id: 5001,
          user_id: 101,
          action: 'billing.plan_upgraded',
          actor_ip: '198.51.100.14',
          created_at: '2026-12-01T10:01:00Z',
        },
        {
          id: 5002,
          user_id: 102,
          action: 'order.retry_failed',
          actor_ip: '198.51.100.27',
          created_at: '2026-12-10T12:31:00Z',
        },
        {
          id: 5003,
          user_id: 103,
          action: 'api_key.rotated',
          actor_ip: '203.0.113.8',
          created_at: '2026-12-15T11:12:00Z',
        },
        {
          id: 5004,
          user_id: 104,
          action: 'webhook.endpoint_updated',
          actor_ip: '203.0.113.42',
          created_at: '2026-12-19T14:04:00Z',
        },
        {
          id: 5005,
          user_id: 106,
          action: 'sso.saml_enabled',
          actor_ip: '203.0.113.91',
          created_at: '2026-12-23T08:40:00Z',
        },
      ],
    ],
  ]);

  return { schema, plan, piiFindings, config, tableRows };
}

function applyTransformer(
  transformer: PiiTransformerId,
  value: StudioDisplayCell,
  scope: string,
): StudioDisplayCell {
  if (value === null) return null;
  if (transformer === 'preserve') return value;
  if (transformer === 'nullify') return null;

  const raw = String(value);
  const hash = fnv1aHex(`${scope}:${raw}`);
  const seed = Number.parseInt(hash.slice(0, 8), 16);

  switch (transformer) {
    case 'email': {
      const first = FIRST_NAMES[seed % FIRST_NAMES.length] ?? 'alex';
      const last = LAST_NAMES[(seed >>> 4) % LAST_NAMES.length] ?? 'morgan';
      return `${first.toLowerCase()}.${last.toLowerCase()}.${hash.slice(0, 10)}@fixture.test`;
    }
    case 'first_name':
      return FIRST_NAMES[seed % FIRST_NAMES.length] ?? 'Alex';
    case 'last_name':
      return LAST_NAMES[seed % LAST_NAMES.length] ?? 'Morgan';
    case 'full_name': {
      const first = FIRST_NAMES[seed % FIRST_NAMES.length] ?? 'Alex';
      const last = LAST_NAMES[(seed >>> 4) % LAST_NAMES.length] ?? 'Morgan';
      return `${first} ${last}`;
    }
    case 'phone': {
      const tail = String(seed % 10_000).padStart(4, '0');
      return `+1-555-010-${tail}`;
    }
    case 'street_address':
      return STREETS[seed % STREETS.length] ?? '100 Main St';
    case 'city':
      return CITIES[seed % CITIES.length] ?? 'Austin';
    case 'postal_code':
      return String(10_000 + (seed % 89_999));
    case 'ip_address':
      return `198.51.100.${(seed % 250) + 1}`;
    case 'uuid':
      return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(1, 4)}-${hash.slice(0, 12)}`;
    case 'credit_card':
      return `tok_anon_${hash.slice(0, 12)}`;
    case 'date_shift': {
      const parsed = Date.parse(raw);
      if (Number.isNaN(parsed)) return '2026-01-15';
      const shiftDays = ((seed % 60) - 30) * 86_400_000;
      return new Date(parsed + shiftDays).toISOString().slice(0, 10);
    }
    case 'number_jitter': {
      const numeric = typeof value === 'number' ? value : Number(raw);
      if (!Number.isFinite(numeric)) return value;
      const delta = ((seed % 19) - 9) * 0.01;
      return Math.round(numeric * (1 + delta));
    }
    case 'redact':
      return `[REDACTED:${hash.slice(0, 6)}]`;
    case 'constant':
      return '[CONSTANT]';
    case 'json_mask':
      return value;
  }
}

import type { ImportedSchemaResult } from './schema-importer';

let customDemoSchema: ImportedSchemaResult | null = null;

export function setCustomDemoSchema(next: ImportedSchemaResult | null): void {
  customDemoSchema = next;
}

export function demoFetchSchema(dialect: DialectKind): StudioSchemaResponse {
  if (customDemoSchema !== null) {
    return customDemoSchema.response;
  }
  const fixture = buildDemoFixture(dialect);
  return {
    dialect,
    canSaveConfig: false,
    configFileName: 'graftdb.yaml',
    hasSecretEnv: true,
    secretEnvName: 'GRAFTDB_DEMO_KEY',
    schema: fixture.schema,
    plan: fixture.plan,
    piiFindings: fixture.piiFindings,
    config: fixture.config,
  };
}

export function demoFetchPreview(
  req: StudioPreviewRequest,
  dialect: DialectKind,
): StudioPreviewResponse {
  const activeCustom = customDemoSchema;
  const fixture = activeCustom === null ? buildDemoFixture(dialect) : null;
  const tables =
    activeCustom !== null ? activeCustom.response.schema.tables : (fixture?.schema.tables ?? []);
  const piiFindings =
    activeCustom !== null ? activeCustom.response.piiFindings : (fixture?.piiFindings ?? []);
  const table = tables.find((t) => t.id === req.table || t.name === req.table);
  if (table === undefined) {
    throw new Error(`Demo table "${req.table}" not found.`);
  }

  const ruleMap = new Map<string, PiiTransformerId>();
  for (const rule of req.piiRules) {
    if (rule.table === table.id || rule.table === table.name) {
      ruleMap.set(rule.column, rule.transformer);
    }
  }

  const findingMap = new Map<string, PiiFinding>();
  for (const finding of piiFindings) {
    if (finding.table === table.id) {
      findingMap.set(finding.column, finding);
    }
  }

  const effectiveTransformers = new Map<ColumnName, PiiTransformerId>();
  const anonymizedColumns: ColumnName[] = [];

  for (const col of table.columns) {
    const explicit = ruleMap.get(col.name);
    const finding = findingMap.get(col.name);
    const transformer =
      explicit ??
      (req.autoAnonymize && finding !== undefined
        ? PII_CATEGORY_TRANSFORMER[finding.category]
        : undefined);
    if (transformer !== undefined) {
      effectiveTransformers.set(col.name, transformer);
      if (transformer !== 'preserve') {
        anonymizedColumns.push(col.name);
      }
    }
  }

  const sourceRows =
    activeCustom !== null
      ? (activeCustom.rowsByTable.get(table.id) ?? [])
      : (fixture?.tableRows.get(table.id) ?? []);
  const limitedRows = sourceRows.slice(0, Math.min(Math.max(req.limit, 1), 20));
  const rows = limitedRows.map((raw) => {
    const anonymized: Record<string, StudioDisplayCell> = { ...raw };
    for (const [column, transformer] of effectiveTransformers) {
      anonymized[column] = applyTransformer(
        transformer,
        raw[column] ?? null,
        `${table.id}.${column}`,
      );
    }
    return { raw, anonymized };
  });

  return {
    table: table.id,
    columns: table.columns.map((c) => c.name),
    anonymizedColumns,
    warnings: [
      'Browser demo mode: synthetic B2B SaaS fixture anonymized deterministically in-memory.',
    ],
    ephemeralPreviewKey: false,
    rows,
  };
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      resolve(false);
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function demoStreamPull(
  req: StudioStartPullRequest,
  dialect: DialectKind,
  onEvent: (event: StudioJobEvent) => void,
  externalSignal: AbortSignal,
): Promise<void> {
  demoJobSeq += 1;
  const jobId = `demo-job-${demoJobSeq}`;
  const controller = new AbortController();
  activeDemoJobs.set(jobId, controller);

  const forwardAbort = (): void => controller.abort();
  externalSignal.addEventListener('abort', forwardAbort, { once: true });
  if (externalSignal.aborted) {
    controller.abort();
  }

  const fixture = buildDemoFixture(dialect);
  const startTime = Date.now();

  const tableRowCounts: Record<string, number> = {};
  let totalRows = 0;
  for (const table of fixture.schema.tables) {
    const count = DEMO_ROW_COUNTS.get(table.name) ?? 0;
    tableRowCounts[table.id] = count;
    totalRows += count;
  }

  const anonymizedColumnCount = req.autoAnonymize
    ? fixture.piiFindings.length
    : (req.config.pii?.filter((r) => r.transformer !== 'preserve').length ?? 0);

  const steps: readonly { readonly delayMs: number; readonly emit: () => void }[] = [
    {
      delayMs: 0,
      emit: () => onEvent({ type: 'started', jobId, outputName: req.outputName }),
    },
    {
      delayMs: 120,
      emit: () =>
        onEvent({
          type: 'progress',
          jobId,
          event: { stage: 'introspect', tableCount: fixture.schema.tables.length },
        }),
    },
    {
      delayMs: 120,
      emit: () =>
        onEvent({
          type: 'progress',
          jobId,
          event: {
            stage: 'plan',
            tableCount: fixture.schema.tables.length,
            deferredEdgeCount: fixture.plan.deferredEdges.length,
            anonymizedColumnCount,
          },
        }),
    },
    ...fixture.plan.insertionOrder.map((tableId, idx) => ({
      delayMs: 85,
      emit: () =>
        onEvent({
          type: 'progress',
          jobId,
          event: {
            stage: 'closure',
            table: tableId,
            discoveredKeys: tableRowCounts[tableId] ?? 0,
            totalDiscovered: fixture.plan.insertionOrder
              .slice(0, idx + 1)
              .reduce((sum, id) => sum + (tableRowCounts[id] ?? 0), 0),
          },
        }),
    })),
    ...fixture.plan.insertionOrder.map((tableId) => {
      const count = tableRowCounts[tableId] ?? 0;
      return {
        delayMs: 90,
        emit: () =>
          onEvent({
            type: 'progress',
            jobId,
            event: {
              stage: 'export',
              table: tableId,
              rowsExported: count,
              tableTotal: count,
            },
          }),
      };
    }),
    {
      delayMs: 95,
      emit: () =>
        onEvent({
          type: 'progress',
          jobId,
          event: { stage: 'deferred-updates', updatesApplied: 118 },
        }),
    },
  ];

  const canonicalPayload = JSON.stringify({
    dialect,
    format: req.format,
    framework: req.framework,
    includeDdl: req.includeDdl,
    autoAnonymize: req.autoAnonymize,
    config: req.config,
  });

  try {
    // Chain promises sequentially to respect oxlint no-await-in-loop.
    const completed = await steps.reduce<Promise<boolean>>(
      (chain, step) =>
        chain.then(async (ok) => {
          if (!ok || controller.signal.aborted) return false;
          if (step.delayMs > 0) {
            const alive = await waitAbortable(step.delayMs, controller.signal);
            if (!alive) return false;
          }
          step.emit();
          return true;
        }),
      Promise.resolve(true),
    );

    if (!completed || controller.signal.aborted) {
      onEvent({ type: 'cancelled', jobId });
      return;
    }

    const sha256 = await computeSha256Hex(canonicalPayload);
    const durationMs = Math.max(1, Date.now() - startTime);

    onEvent({
      type: 'progress',
      jobId,
      event: { stage: 'complete', totalRows, deferredUpdateCount: 118, durationMs },
    });
    onEvent({
      type: 'complete',
      jobId,
      outputName: req.outputName,
      sha256,
      summary: {
        dialect,
        format: req.format,
        tableCount: fixture.schema.tables.length,
        totalRows,
        deferredUpdateCount: 118,
        anonymizedColumnCount,
        durationMs,
        tableRowCounts,
        warnings: [
          'Simulated in-browser pull over synthetic B2B SaaS fixture (deterministic SHA-256).',
        ],
      },
    });
  } finally {
    externalSignal.removeEventListener('abort', forwardAbort);
    activeDemoJobs.delete(jobId);
  }
}

export function demoCancelPull(jobId: string): void {
  const controller = activeDemoJobs.get(jobId);
  if (controller !== undefined) {
    controller.abort();
    activeDemoJobs.delete(jobId);
  }
}
