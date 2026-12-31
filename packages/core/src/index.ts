export type {
  AbortSignalLike,
  ArtifactVerifierPort,
  DeferredUpdateSpillStore,
  ExportSink,
  HmacSha256Fn,
  IntrospectOptions,
  PiiTransformer,
  ReadSnapshotSession,
  SchemaIntrospector,
  SourceDialectAdapter,
  TransformContext,
} from './ports/index.js';

export type { DeferredUpdateRecord, ExportManifest } from '@graftdb/contracts';

export {
  BinaryMinHeap,
  buildFkEquivalenceClasses,
  buildSchemaGraph,
  findStronglyConnectedComponents,
  planSchema,
  resolveSccCycle,
  topologicalSortSccs,
} from './graph/index.js';
export type { PlanSchemaOptions, SchemaGraph } from './graph/index.js';

export {
  DICTIONARY_VERSION,
  classifySchemaPii,
  createPseudonymizer,
  refinePiiWithSamples,
  tokenizeIdentifier,
} from './pii/index.js';
export type { CreatePseudonymizerOptions, Pseudonymizer } from './pii/index.js';

export {
  InMemoryDeferredUpdateStore,
  decodeTupleKey,
  encodeTupleKey,
  executePull,
} from './subset/index.js';
export type { ExecutePullDeps, ExecutePullOptions } from './subset/index.js';

export { inspectSchema } from './inspect.js';
export type { InspectSchemaOptions } from './inspect.js';

export { verifyArtifact } from './verify/index.js';
export type { VerifyArtifactOptions } from './verify/index.js';
