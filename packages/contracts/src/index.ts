export {
  asColumnName,
  asDomainKey,
  asEdgeId,
  asEncodedTupleKey,
  asTableId,
  makeDomainKey,
  makeTableId,
} from './brand.js';
export type { ColumnName, DomainKey, EdgeId, EncodedTupleKey, TableId } from './brand.js';

export { err, isErr, isOk, ok } from './result.js';
export type { Result } from './result.js';

export type {
  CellValue,
  ColumnMeta,
  DialectCapabilities,
  DialectKind,
  ForeignKeyEdge,
  MatchType,
  NormalizedColumnType,
  RawSchemaMetadata,
  RowRecord,
  TableMeta,
  UniqueConstraintMeta,
} from './schema.js';

export { FilterExprSchema } from './filter.js';
export type { FilterExpr, FilterScalar } from './filter.js';

export {
  CapsConfigSchema,
  EdgeOverrideSchema,
  GraftConfigSchema,
  OrderByClauseSchema,
  PiiRuleSchema,
  TargetRuleSchema,
  VirtualForeignKeySchema,
  parseGraftConfig,
} from './config.js';
export type {
  CapsConfig,
  EdgeOverride,
  GraftConfig,
  OnUnbreakableCyclePolicy,
  PiiRule,
  TargetRule,
  VirtualForeignKeyInput,
} from './config.js';

export type {
  CancelledError,
  ConfigIoError,
  ConfigIssue,
  ConfigValidationError,
  CycleUnbreakableError,
  DatabaseConnectionError,
  ExportError,
  FilterInvalidError,
  GraftError,
  IntrospectionError,
  MissingPrimaryKeyError,
  ReferentialIntegrityError,
  RowCapExceededError,
  TargetUnsafeError,
} from './errors.js';

export type {
  BoundedChildQuery,
  DeferredUpdateRecord,
  ExportFormat,
  ExportManifest,
  OrderBySpec,
  PiiTransformerId,
  PullCaps,
  PullProgressEvent,
  PullSummary,
  SeedFramework,
  SeedKeyQuery,
  SinkBeginOptions,
  TupleKeyLookupQuery,
} from './pull.js';

export type {
  VerifyCheckKind,
  VerifyCheckResult,
  VerifyReport,
  VerifyTargetKind,
} from './verify.js';

export type {
  CycleResolutionStrategy,
  DeferredEdgePlan,
  FkEquivalenceClass,
  InspectReport,
  InspectSummary,
  PiiCategory,
  PiiConfidence,
  PiiFinding,
  ResolvedSccPlan,
  SccGroup,
  SchemaPlan,
} from './inspect.js';

export {
  StudioPullFormatSchema,
  StudioPreviewRequestSchema,
  StudioSaveConfigRequestSchema,
  StudioStartPullRequestSchema,
} from './studio.js';
export type {
  StudioDisplayCell,
  StudioDisplayRow,
  StudioJobEvent,
  StudioPreviewRequest,
  StudioPreviewResponse,
  StudioPreviewRow,
  StudioPullFormat,
  StudioSaveConfigRequest,
  StudioSaveConfigResponse,
  StudioSchemaResponse,
  StudioStartPullRequest,
} from './studio.js';
