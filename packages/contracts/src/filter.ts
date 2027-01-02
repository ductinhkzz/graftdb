import { z } from 'zod';

const FilterScalarSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

export type FilterScalar = z.infer<typeof FilterScalarSchema>;

export type FilterExpr =
  | {
      readonly kind: 'cmp';
      readonly column: string;
      readonly op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte';
      readonly value: FilterScalar;
    }
  | {
      readonly kind: 'in';
      readonly column: string;
      readonly values: readonly FilterScalar[];
      readonly negated?: boolean | undefined;
    }
  | {
      readonly kind: 'like';
      readonly column: string;
      readonly pattern: string;
      readonly caseInsensitive: boolean;
      readonly negated?: boolean | undefined;
    }
  | {
      readonly kind: 'between';
      readonly column: string;
      readonly low: FilterScalar;
      readonly high: FilterScalar;
      readonly negated?: boolean | undefined;
    }
  | {
      readonly kind: 'nullCheck';
      readonly column: string;
      readonly isNull: boolean;
    }
  | {
      readonly kind: 'not';
      readonly predicate: FilterExpr;
    }
  | {
      readonly kind: 'and' | 'or';
      readonly predicates: readonly FilterExpr[];
    };

const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Identifier must contain only letters, digits, or _');

export const FilterExprSchema: z.ZodType<FilterExpr> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('cmp'),
      column: IdentifierSchema,
      op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']),
      value: FilterScalarSchema,
    }),
    z.object({
      kind: z.literal('in'),
      column: IdentifierSchema,
      values: z.array(FilterScalarSchema).min(1).max(1000),
      negated: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('like'),
      column: IdentifierSchema,
      pattern: z.string().max(1024),
      caseInsensitive: z.boolean(),
      negated: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('between'),
      column: IdentifierSchema,
      low: FilterScalarSchema,
      high: FilterScalarSchema,
      negated: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('nullCheck'),
      column: IdentifierSchema,
      isNull: z.boolean(),
    }),
    z.object({
      kind: z.literal('not'),
      predicate: FilterExprSchema,
    }),
    z.object({
      kind: z.literal('and'),
      predicates: z.array(FilterExprSchema).min(1).max(64),
    }),
    z.object({
      kind: z.literal('or'),
      predicates: z.array(FilterExprSchema).min(1).max(64),
    }),
  ]),
);
