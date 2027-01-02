import { z } from 'zod';
import { FilterExprSchema, type FilterExpr, type FilterScalar } from './filter.js';
import { parseWhereExpression } from './filter-parser.js';
import { err, ok, type Result } from './result.js';
import type { ConfigValidationError } from './errors.js';

const ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const FORBIDDEN_URI_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

const EnvVarNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => !FORBIDDEN_URI_SCHEME.test(value) && !value.startsWith('file:'),
    'Inline connection URIs are forbidden; specify an environment variable name instead',
  )
  .refine(
    (value) => ENV_VAR_PATTERN.test(value),
    'Must be a valid uppercase environment variable name (e.g., GRAFTDB_SOURCE_URL)',
  );

const TableRefSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/,
    'Table reference must be "table" or "schema.table"',
  );

const ColumnRefSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Column name must be a plain SQL identifier');

const OrderByClauseSchema = z.object({
  column: ColumnRefSchema,
  direction: z.enum(['asc', 'desc']).default('desc'),
});

const ScalarRecordSchema = z.record(
  ColumnRefSchema,
  z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
);

function objectToFilterExpr(
  record: Readonly<Record<string, FilterScalar | null>>,
): FilterExpr | null {
  const entries = Object.entries(record);
  if (entries.length === 0) return null;
  const predicates: FilterExpr[] = entries.map(([column, value]) =>
    value === null
      ? { kind: 'nullCheck', column, isNull: true }
      : { kind: 'cmp', column, op: 'eq', value },
  );
  return predicates.length === 1 && predicates[0] !== undefined
    ? predicates[0]
    : { kind: 'and', predicates };
}

const FlexibleWhereSchema: z.ZodType<FilterExpr> = z
  .union([FilterExprSchema, z.string().min(1).max(2048), ScalarRecordSchema])
  .transform((raw, ctx) => {
    if (typeof raw === 'string') {
      const parsed = parseWhereExpression(raw);
      if (!parsed.ok) {
        ctx.addIssue({ code: 'custom', message: parsed.error.message });
        return z.NEVER;
      }
      return parsed.value;
    }
    if ('kind' in raw && typeof raw.kind === 'string') {
      return raw as FilterExpr;
    }
    const expr = objectToFilterExpr(raw as Readonly<Record<string, FilterScalar | null>>);
    if (expr === null) {
      ctx.addIssue({ code: 'custom', message: 'Object where filter cannot be empty' });
      return z.NEVER;
    }
    return expr;
  });

const TargetRuleSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('full'),
    table: TableRefSchema,
  }),
  z.object({
    mode: z.literal('sample'),
    table: TableRefSchema,
    limit: z.number().int().positive().max(500_000),
    orderBy: z.array(OrderByClauseSchema).max(8).optional(),
    where: FlexibleWhereSchema.optional(),
  }),
]);

const VirtualForeignKeySchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    fromTable: TableRefSchema,
    fromColumns: z.array(ColumnRefSchema).min(1).max(16),
    toTable: TableRefSchema,
    toColumns: z.array(ColumnRefSchema).min(1).max(16),
    nullable: z.boolean().default(true),
  })
  .refine((fk) => fk.fromColumns.length === fk.toColumns.length, {
    message: 'fromColumns and toColumns must have the same length',
  });

const EdgeOverrideSchema = z.object({
  edgeId: z.string().min(1).max(256),
  action: z.enum(['include', 'nullify']),
  childLimit: z.number().int().nonnegative().max(10_000).optional(),
});

const ScalarPiiTransformerSchema = z.enum([
  'email',
  'first_name',
  'last_name',
  'full_name',
  'phone',
  'street_address',
  'city',
  'postal_code',
  'ip_address',
  'uuid',
  'credit_card',
  'date_shift',
  'number_jitter',
  'redact',
  'constant',
  'nullify',
  'preserve',
]);

const JSON_PATH_PATTERN = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\*\]|\.\.[A-Za-z_][A-Za-z0-9_]*)+$/;

const JsonPathRuleSchema = z
  .object({
    path: z
      .string()
      .min(2)
      .max(256)
      .regex(
        JSON_PATH_PATTERN,
        'JSON path must start with "$" and contain .prop, [*], or ..prop segments (e.g. "$.customer.email", "$..phone")',
      ),
    transformer: ScalarPiiTransformerSchema,
    value: z.string().max(512).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.transformer === 'constant' && rule.value === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: 'Transformer "constant" requires a "value" field',
      });
    }
    if (rule.transformer !== 'constant' && rule.value !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: '"value" is only allowed when transformer is "constant"',
      });
    }
  });

export const PiiRuleSchema = z
  .object({
    table: TableRefSchema,
    column: ColumnRefSchema,
    transformer: z.enum([...ScalarPiiTransformerSchema.options, 'json_mask']),
    value: z.string().max(512).optional(),
    jsonPaths: z.array(JsonPathRuleSchema).min(1).max(64).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.transformer === 'constant' && rule.value === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: 'Transformer "constant" requires a "value" field',
      });
    }
    if (rule.transformer !== 'constant' && rule.value !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: '"value" is only allowed when transformer is "constant"',
      });
    }
    if (rule.transformer === 'json_mask' && rule.jsonPaths === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['jsonPaths'],
        message: 'Transformer "json_mask" requires a non-empty "jsonPaths" array',
      });
    }
    if (rule.transformer !== 'json_mask' && rule.jsonPaths !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['jsonPaths'],
        message: '"jsonPaths" is only allowed when transformer is "json_mask"',
      });
    }
  });

const CapsConfigSchema = z.object({
  maxRowsPerTable: z.number().int().positive().max(5_000_000).default(50_000),
  maxTotalRows: z.number().int().positive().max(20_000_000).default(250_000),
  maxDepth: z.number().int().nonnegative().max(32).default(6),
  defaultChildLimit: z.number().int().nonnegative().max(10_000).default(25),
});

export const GraftConfigSchema = z.object({
  version: z.literal(1),
  dialect: z.enum(['sqlite', 'postgres', 'mysql']),
  schemas: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
  sourceEnv: EnvVarNameSchema,
  targetEnv: EnvVarNameSchema.optional(),
  secretEnv: EnvVarNameSchema,
  onUnbreakableCycle: z.enum(['error', 'defer-constraints', 'disable-fk-checks']).default('error'),
  onConflict: z.enum(['error', 'do-nothing']).optional(),
  caps: CapsConfigSchema.optional(),
  targets: z.array(TargetRuleSchema).min(1),
  virtualForeignKeys: z.array(VirtualForeignKeySchema).optional(),
  edges: z.array(EdgeOverrideSchema).optional(),
  pii: z.array(PiiRuleSchema).optional(),
});

export type GraftConfig = z.infer<typeof GraftConfigSchema>;
export type TargetRule = z.infer<typeof TargetRuleSchema>;
export type VirtualForeignKeyInput = z.infer<typeof VirtualForeignKeySchema>;
export type EdgeOverride = z.infer<typeof EdgeOverrideSchema>;
export type PiiRule = z.infer<typeof PiiRuleSchema>;
export type JsonPathRule = z.infer<typeof JsonPathRuleSchema>;
export type OnUnbreakableCyclePolicy = GraftConfig['onUnbreakableCycle'];

export function parseGraftConfig(raw: unknown): Result<GraftConfig, ConfigValidationError> {
  const parsed = GraftConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return err({
      code: 'CONFIG_VALIDATION',
      message: 'Invalid graftdb configuration',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return ok(parsed.data);
}
