export type {
  AbortSignalLike,
  DeferredUpdateRecord,
  ExportManifest,
  ExportSink,
  HmacSha256Fn,
  IntrospectOptions,
  PiiTransformer,
  SchemaIntrospector,
  TransformContext,
} from './ports/index.js';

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

export { classifySchemaPii, refinePiiWithSamples, tokenizeIdentifier } from './pii/index.js';

export { inspectSchema } from './inspect.js';
export type { InspectSchemaOptions } from './inspect.js';
