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
  ConfigIssue,
  ConfigValidationError,
  CycleUnbreakableError,
  DatabaseConnectionError,
  GraftError,
  IntrospectionError,
  MissingPrimaryKeyError,
} from './errors.js';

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
