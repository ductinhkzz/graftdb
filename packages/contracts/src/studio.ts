import { z } from 'zod';
import type { ColumnName, TableId } from './brand.js';
import { GraftConfigSchema, PiiRuleSchema, type GraftConfig } from './config.js';
import type { PiiFinding, SchemaPlan } from './inspect.js';
import type { PullProgressEvent, PullSummary } from './pull.js';
import type { DialectKind, RawSchemaMetadata } from './schema.js';

export type StudioDisplayCell = string | number | boolean | null;

export type StudioDisplayRow = Readonly<Record<string, StudioDisplayCell>>;

const STUDIO_TABLE_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const STUDIO_OUTPUT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export const StudioPreviewRequestSchema = z.object({
  table: z
    .string()
    .min(1)
    .max(256)
    .regex(STUDIO_TABLE_REF_PATTERN, 'Table reference must be "table" or "schema.table"'),
  limit: z.number().int().min(1).max(20).default(10),
  piiRules: z.array(PiiRuleSchema).max(500).default([]),
  autoAnonymize: z.boolean().default(true),
});

export type StudioPreviewRequest = z.infer<typeof StudioPreviewRequestSchema>;

export interface StudioPreviewRow {
  readonly raw: StudioDisplayRow;
  readonly anonymized: StudioDisplayRow;
}

export interface StudioPreviewResponse {
  readonly table: TableId;
  readonly columns: readonly ColumnName[];
  readonly anonymizedColumns: readonly ColumnName[];
  readonly warnings: readonly string[];
  readonly ephemeralPreviewKey: boolean;
  readonly rows: readonly StudioPreviewRow[];
}

export interface StudioSchemaResponse {
  readonly dialect: DialectKind;
  readonly canSaveConfig: boolean;
  readonly configFileName: string | null;
  readonly hasSecretEnv: boolean;
  readonly secretEnvName: string;
  readonly schema: RawSchemaMetadata;
  readonly plan: SchemaPlan;
  readonly piiFindings: readonly PiiFinding[];
  readonly config: GraftConfig;
}

export const StudioSaveConfigRequestSchema = z.object({
  config: GraftConfigSchema,
});

export type StudioSaveConfigRequest = z.infer<typeof StudioSaveConfigRequestSchema>;

export interface StudioSaveConfigResponse {
  readonly saved: true;
  readonly fileName: string;
}

export const StudioPullFormatSchema = z.enum(['sql', 'jsonl', 'ts-seed', 'direct-sqlite']);

export type StudioPullFormat = z.infer<typeof StudioPullFormatSchema>;

export const StudioStartPullRequestSchema = z.object({
  config: GraftConfigSchema,
  format: StudioPullFormatSchema,
  outputName: z
    .string()
    .min(1)
    .max(128)
    .regex(
      STUDIO_OUTPUT_NAME_PATTERN,
      'Output name must start with an alphanumeric character and contain only letters, digits, ".", "_", "-", or "/"',
    )
    .refine(
      (value) => !value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'),
      'Output path must be a relative path without "." or ".." segments',
    ),
  framework: z.enum(['prisma', 'drizzle', 'generic']).default('generic'),
  includeDdl: z.boolean().default(true),
  autoAnonymize: z.boolean().default(true),
});

export type StudioStartPullRequest = z.infer<typeof StudioStartPullRequestSchema>;

export type StudioJobEvent =
  | { readonly type: 'started'; readonly jobId: string; readonly outputName: string }
  | { readonly type: 'progress'; readonly jobId: string; readonly event: PullProgressEvent }
  | {
      readonly type: 'complete';
      readonly jobId: string;
      readonly summary: PullSummary;
      readonly outputName: string;
      readonly sha256?: string;
    }
  | {
      readonly type: 'error';
      readonly jobId: string;
      readonly code: string;
      readonly message: string;
    }
  | { readonly type: 'cancelled'; readonly jobId: string };
