import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  asColumnName,
  asTableId,
  parseGraftConfig,
  StudioPreviewRequestSchema,
  StudioSaveConfigRequestSchema,
  StudioStartPullRequestSchema,
  type CellValue,
  type ColumnName,
  type DialectKind,
  type GraftConfig,
  type GraftError,
  type PiiFinding,
  type RawSchemaMetadata,
  type Result,
  type RowRecord,
  type SchemaPlan,
  type StudioDisplayCell,
  type StudioDisplayRow,
  type StudioJobEvent,
  type StudioPreviewResponse,
  type StudioSaveConfigResponse,
  type StudioSchemaResponse,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import {
  classifySchemaPii,
  createPseudonymizer,
  executePull,
  planSchema,
  type ExportSink,
  type ReadSnapshotSession,
  type SourceDialectAdapter,
} from '@ghost-alpha/graftdb-core';
import {
  DirectSqliteSink,
  FileBackedDeferredUpdateStore,
  JsonlSink,
  createSqliteTableNameResolver,
  synthesizeSqliteDdl,
  SeedScriptSink,
  SqlDumpSink,
  SqliteSourceAdapter,
  nodeHmacSha256,
  saveGraftConfigFile,
  validateSqliteTargetSafety,
  type SerialColumnRef,
  PostgresSourceAdapter,
} from '@ghost-alpha/graftdb-adapters';

const MAX_BODY_BYTES = 1_048_576; // 1 MiB
const LOOPBACK_HOST = '127.0.0.1';

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
]);

export interface StudioServerOptions {
  readonly source: SourceDialectAdapter;
  readonly dialect: DialectKind;
  readonly sourcePath?: string;
  readonly includeSchemas?: readonly string[];
  readonly initialConfig?: GraftConfig;
  readonly configPath?: string;
  readonly secretEnvName: string;
  readonly outputRootDir: string;
  readonly staticDir?: string;
  readonly port?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StudioServerHandle {
  readonly url: string;
  readonly origin: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

interface CachedState {
  readonly schema: RawSchemaMetadata;
  readonly tablesById: ReadonlyMap<TableId, TableMeta>;
  readonly plan: SchemaPlan;
  readonly piiFindings: readonly PiiFinding[];
}

interface ActiveJob {
  readonly jobId: string;
  readonly abortController: AbortController;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 1 MiB limit');
  }
}

class InvalidJsonError extends Error {}

function defaultStaticDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../studio-ui');
}

function resolveContainedLexical(baseDir: string, relPath: string): string | null {
  const root = resolve(baseDir);
  const full = resolve(root, relPath);
  if (full === root || full.startsWith(root + sep)) {
    return full;
  }
  return null;
}

/**
 * Resolves an existing file inside `baseDir`, rejecting both lexical traversal and symlinks
 * pointing outside the real canonical root.
 */
function resolveContainedExistingFile(baseDir: string, relPath: string): string | null {
  const full = resolveContainedLexical(baseDir, relPath);
  if (full === null || !existsSync(baseDir)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(baseDir);
  } catch {
    return null;
  }
  if (!existsSync(full)) return null;
  let realTarget: string;
  try {
    realTarget = realpathSync(full);
  } catch {
    return null;
  }
  if (!realTarget.startsWith(realRoot + sep)) {
    return null;
  }
  try {
    return statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a possibly non-existent output path inside `baseDir`, walking up to the deepest
 * existing ancestor and verifying via `realpathSync` that it stays strictly inside `baseDir`.
 */
function resolveContainedOutputPath(baseDir: string, relPath: string): string | null {
  const root = resolve(baseDir);
  const full = resolveContainedLexical(root, relPath);
  if (full === null || full === root || !existsSync(root)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return null;
  }

  let cursor = full;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }

  let realAncestor: string;
  try {
    realAncestor = realpathSync(cursor);
  } catch {
    return null;
  }
  if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + sep)) {
    return null;
  }
  return full;
}

function applySecurityHeaders(res: ServerResponse, isApi: boolean): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  isApi = true,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  applySecurityHeaders(res, isApi);
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  const extraHeaders = status === 413 ? { Connection: 'close' } : undefined;
  if (status === 413) {
    res.once('finish', () => {
      res.socket?.destroy();
    });
  }
  sendJson(res, status, { error: { code, message } }, true, extraHeaders);
}

function readSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined || cookieHeader.length === 0) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === 'graftdb_session') {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return undefined;
}

function constantTimeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided.length === 0) return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (hostHeader === undefined) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  const normalized = originHeader.trim().toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

function isAllowedFetchSite(fetchSite: string | undefined): boolean {
  if (fetchSite === undefined) return true;
  const normalized = fetchSite.trim().toLowerCase();
  return normalized === 'same-origin' || normalized === 'none';
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentLengthRaw = req.headers['content-length'];
  if (typeof contentLengthRaw === 'string') {
    const declaredLength = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      req.on('error', () => undefined);
      req.resume();
      return Promise.reject(new PayloadTooLargeError());
    }
  }

  return new Promise<unknown>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.on('error', () => undefined);
        req.resume();
        rejectPromise(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(text));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        rejectPromise(new InvalidJsonError(`Malformed JSON body: ${msg}`));
      }
    });

    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
  });
}

function serializeCellForDisplay(value: CellValue): StudioDisplayCell {
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).subarray(0, 16).toString('hex')}${value.length > 16 ? '...' : ''}`;
  }
  if ('pgArray' in value) return JSON.stringify(value.pgArray);
  return JSON.stringify(value.json);
}

function serializeRowForDisplay(row: RowRecord, columns: readonly ColumnName[]): StudioDisplayRow {
  const out: Record<string, StudioDisplayCell> = {};
  const entries = new Map<string, CellValue>(Object.entries(row));
  for (const col of columns) {
    out[col] = serializeCellForDisplay(entries.get(col) ?? null);
  }
  return out;
}

function drainAsyncIterable<T>(
  iterable: AsyncIterable<T>,
  handler: (item: T) => Promise<void>,
): Promise<void> {
  const iterator = iterable[Symbol.asyncIterator]();
  const next = (): Promise<void> =>
    iterator.next().then((step) => {
      if (step.done) return undefined;
      return handler(step.value).then(() => next());
    });
  return next();
}

function hashFileStreaming(filePath: string): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on('end', () => {
      resolvePromise(hash.digest('hex'));
    });
    stream.on('error', (error) => {
      stream.destroy();
      rejectPromise(error);
    });
  });
}

function computeArtifactDigest(
  format: 'sql' | 'jsonl' | 'ts-seed' | 'direct-sqlite',
  outPath: string,
): Promise<string | undefined> {
  if (format === 'sql') {
    return hashFileStreaming(outPath);
  }
  if (format === 'jsonl' || format === 'ts-seed') {
    return hashFileStreaming(join(outPath, 'manifest.json'));
  }
  return Promise.resolve(undefined);
}

function resolveTableMeta(
  rawRef: string,
  tablesById: ReadonlyMap<TableId, TableMeta>,
  defaultSchema: string,
): TableMeta | undefined {
  const direct = tablesById.get(asTableId(rawRef));
  if (direct !== undefined) return direct;
  if (!rawRef.includes('.')) {
    return tablesById.get(asTableId(`${defaultSchema}.${rawRef}`));
  }
  return undefined;
}

function synthesizeDefaultConfig(schema: RawSchemaMetadata, secretEnvName: string): GraftConfig {
  const firstTable = schema.tables[0];
  const targetTable = firstTable !== undefined ? firstTable.id : 'main.items';
  const built = parseGraftConfig({
    version: 1,
    dialect: schema.dialect,
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: secretEnvName,
    onUnbreakableCycle: 'error',
    targets: [{ mode: 'sample', table: targetTable, limit: 100 }],
  });
  if (built.ok) return built.value;
  return {
    version: 1,
    dialect: schema.dialect,
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: secretEnvName,
    onUnbreakableCycle: 'error',
    targets: [{ mode: 'sample', table: targetTable, limit: 100 }],
  };
}

function writeSseEvent(res: ServerResponse, event: StudioJobEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function formatStaticError(status: number, message: string): string {
  return message.length > 0 ? `${status} ${message}\n` : `${status}\n`;
}

export async function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle> {
  const env = options.env ?? process.env;
  const staticDir = resolve(options.staticDir ?? defaultStaticDir());
  const outputRootDir = resolve(options.outputRootDir);
  const sessionToken = randomBytes(32).toString('hex');
  const ephemeralPreviewKey = randomBytes(32);
  const defaultSchema =
    options.dialect === 'postgres'
      ? 'public'
      : options.dialect === 'mysql'
        ? (options.includeSchemas?.[0] ?? 'public')
        : 'main';

  let cachedState: CachedState | null = null;
  let currentConfig: GraftConfig | null = options.initialConfig ?? null;
  let activeJob: ActiveJob | null = null;
  let boundPort = 0;

  async function ensureState(
    forceRefresh: boolean,
    signal: AbortSignal,
  ): Promise<Result<CachedState, GraftError>> {
    if (cachedState !== null && !forceRefresh) {
      return { ok: true, value: cachedState };
    }
    const introspectOptions =
      options.includeSchemas !== undefined ? { includeSchemas: options.includeSchemas } : {};
    const schemaRes = await options.source.introspector.introspect(introspectOptions, signal);
    if (!schemaRes.ok) return schemaRes;
    const schema = schemaRes.value;

    const tablesById = new Map<TableId, TableMeta>();
    for (const table of schema.tables) {
      tablesById.set(table.id, table);
    }

    const planRes = planSchema(schema, {
      virtualForeignKeys: currentConfig?.virtualForeignKeys ?? [],
      onUnbreakableCycle: currentConfig?.onUnbreakableCycle ?? 'error',
    });
    if (!planRes.ok) return planRes;

    const piiFindings = classifySchemaPii(schema);
    if (currentConfig === null) {
      currentConfig = synthesizeDefaultConfig(schema, options.secretEnvName);
    }

    cachedState = {
      schema,
      tablesById,
      plan: planRes.value,
      piiFindings,
    };
    return { ok: true, value: cachedState };
  }

  function resolveSecretInfo(secretEnvName: string): {
    readonly bytes: Uint8Array;
    readonly ephemeral: boolean;
    readonly hasSecretEnv: boolean;
  } {
    const raw = env[secretEnvName];
    if (raw !== undefined && raw.trim().length > 0) {
      return { bytes: Buffer.from(raw, 'utf8'), ephemeral: false, hasSecretEnv: true };
    }
    return { bytes: ephemeralPreviewKey, ephemeral: true, hasSecretEnv: false };
  }

  async function handleGetSchema(reqUrl: URL, res: ServerResponse): Promise<void> {
    const refresh = reqUrl.searchParams.get('refresh') === '1';
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });
    const stateRes = await ensureState(refresh, controller.signal);
    if (!stateRes.ok) {
      sendError(res, 500, stateRes.error.code, stateRes.error.message);
      return;
    }
    const activeConfig =
      currentConfig ?? synthesizeDefaultConfig(stateRes.value.schema, options.secretEnvName);
    const secretEnvName = activeConfig.secretEnv;
    const secretInfo = resolveSecretInfo(secretEnvName);

    const payload: StudioSchemaResponse = {
      dialect: stateRes.value.schema.dialect,
      canSaveConfig: options.configPath !== undefined,
      configFileName: options.configPath !== undefined ? basename(options.configPath) : null,
      hasSecretEnv: secretInfo.hasSecretEnv,
      secretEnvName,
      schema: stateRes.value.schema,
      plan: stateRes.value.plan,
      piiFindings: stateRes.value.piiFindings,
      config: activeConfig,
    };
    sendJson(res, 200, payload);
  }

  async function handlePreview(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', error.message);
        return;
      }
      sendError(res, 400, 'INVALID_JSON', error instanceof Error ? error.message : String(error));
      return;
    }

    const parsed = StudioPreviewRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'CONFIG_VALIDATION',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });
    const stateRes = await ensureState(false, controller.signal);
    if (!stateRes.ok) {
      sendError(res, 500, stateRes.error.code, stateRes.error.message);
      return;
    }

    const tableMeta = resolveTableMeta(parsed.data.table, stateRes.value.tablesById, defaultSchema);
    if (tableMeta === undefined) {
      sendError(res, 404, 'TABLE_NOT_FOUND', `Table "${parsed.data.table}" was not found`);
      return;
    }

    const selectColumns = tableMeta.columns.filter((c) => !c.isGenerated).map((c) => c.name);
    if (selectColumns.length === 0) {
      sendError(res, 400, 'NO_COLUMNS', `Table "${tableMeta.id}" has no non-generated columns`);
      return;
    }

    const secretEnvName = currentConfig?.secretEnv ?? options.secretEnvName;
    const secretInfo = resolveSecretInfo(secretEnvName);
    const pseudonymizer = createPseudonymizer({
      secretBytes: secretInfo.bytes,
      hmacSha256: nodeHmacSha256,
      equivalenceClasses: stateRes.value.plan.equivalenceClasses,
      explicitRules: parsed.data.piiRules,
      detectedFindings: stateRes.value.piiFindings,
      tablesById: stateRes.value.tablesById,
      defaultSchema,
      autoAnonymizeDetected: parsed.data.autoAnonymize,
    });

    const tablePrefix = `${tableMeta.id}.`;
    const tableAnonymizedColumns: ColumnName[] = [];
    for (const domainKey of pseudonymizer.anonymizedColumns) {
      if (domainKey.startsWith(tablePrefix)) {
        tableAnonymizedColumns.push(asColumnName(domainKey.slice(tablePrefix.length)));
      }
    }

    const sessionRes = await options.source.beginReadSnapshot(controller.signal);
    if (!sessionRes.ok) {
      sendError(res, 500, sessionRes.error.code, sessionRes.error.message);
      return;
    }
    const session: ReadSnapshotSession = sessionRes.value;
    const collectedRows: RowRecord[] = [];
    const queryErrorRef: { current: GraftError | null } = { current: null };

    try {
      await drainAsyncIterable(
        session.querySeedKeys(
          {
            table: tableMeta.id,
            columns: selectColumns,
            mode: 'sample',
            limit: parsed.data.limit,
            batchSize: parsed.data.limit,
          },
          controller.signal,
        ),
        async (chunk) => {
          if (!chunk.ok) {
            queryErrorRef.current = chunk.error;
            return;
          }
          for (const row of chunk.value) {
            if (collectedRows.length < parsed.data.limit) {
              collectedRows.push(row);
            }
          }
        },
      );
    } finally {
      await session.close();
    }

    if (queryErrorRef.current !== null) {
      sendError(res, 500, queryErrorRef.current.code, queryErrorRef.current.message);
      return;
    }

    const previewRows = collectedRows.map((rawRow) => ({
      raw: serializeRowForDisplay(rawRow, selectColumns),
      anonymized: serializeRowForDisplay(
        pseudonymizer.pseudonymizeRow(tableMeta.id, rawRow),
        selectColumns,
      ),
    }));

    const response: StudioPreviewResponse = {
      table: tableMeta.id,
      columns: selectColumns,
      anonymizedColumns: tableAnonymizedColumns,
      warnings: pseudonymizer.warnings,
      ephemeralPreviewKey: secretInfo.ephemeral,
      rows: previewRows,
    };
    sendJson(res, 200, response);
  }

  async function handleSaveConfig(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (options.configPath === undefined) {
      sendError(
        res,
        400,
        'CONFIG_READ_ONLY',
        'Studio was launched without --config <graftdb.yaml>; saving to disk is disabled.',
      );
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', error.message);
        return;
      }
      sendError(res, 400, 'INVALID_JSON', error instanceof Error ? error.message : String(error));
      return;
    }

    const parsed = StudioSaveConfigRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'CONFIG_VALIDATION',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
      return;
    }

    const saved = await saveGraftConfigFile(options.configPath, parsed.data.config);
    if (!saved.ok) {
      sendError(res, 400, saved.error.code, saved.error.message);
      return;
    }

    currentConfig = parsed.data.config;
    cachedState = null;

    const payload: StudioSaveConfigResponse = {
      saved: true,
      fileName: basename(options.configPath),
    };
    sendJson(res, 200, payload);
  }

  async function handleStartPull(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (activeJob !== null) {
      sendError(res, 409, 'JOB_IN_PROGRESS', `Pull job "${activeJob.jobId}" is already running.`);
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', error.message);
        return;
      }
      sendError(res, 400, 'INVALID_JSON', error instanceof Error ? error.message : String(error));
      return;
    }

    const parsed = StudioStartPullRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'CONFIG_VALIDATION',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
      return;
    }

    if (parsed.data.config.dialect !== options.dialect) {
      sendError(
        res,
        400,
        'DIALECT_MISMATCH',
        `Config dialect "${parsed.data.config.dialect}" does not match running Studio source dialect "${options.dialect}".`,
      );
      return;
    }

    const allowedSecretEnvName = currentConfig?.secretEnv ?? options.secretEnvName;
    if (parsed.data.config.secretEnv !== allowedSecretEnvName) {
      sendError(
        res,
        400,
        'SECRET_ENV_MISMATCH',
        `Config secretEnv "${parsed.data.config.secretEnv}" must match server-configured "${allowedSecretEnvName}".`,
      );
      return;
    }
    const secretRaw = env[allowedSecretEnvName];
    if (secretRaw === undefined || secretRaw.trim().length === 0) {
      sendError(
        res,
        400,
        'MISSING_SECRET_ENV',
        `Environment variable "${allowedSecretEnvName}" must be set before running an export.`,
      );
      return;
    }

    const resolvedOutPath = resolveContainedOutputPath(outputRootDir, parsed.data.outputName);
    if (resolvedOutPath === null) {
      sendError(
        res,
        400,
        'OUTPUT_PATH_INVALID',
        'Output path must stay inside the configured output directory (symlinks escaping the directory are blocked).',
      );
      return;
    }

    if (existsSync(resolvedOutPath) && parsed.data.overwrite !== true) {
      sendError(
        res,
        409,
        'OUTPUT_EXISTS',
        `Output path "${parsed.data.outputName}" already exists. Pass overwrite: true to replace it.`,
      );
      return;
    }

    if (parsed.data.format === 'direct-sqlite' && options.sourcePath !== undefined) {
      const safety = validateSqliteTargetSafety(options.sourcePath, resolvedOutPath);
      if (!safety.ok) {
        sendError(res, 400, safety.error.code, safety.error.message);
        return;
      }
    }

    const jobId = randomBytes(12).toString('hex');
    const abortController = new AbortController();
    activeJob = { jobId, abortController };

    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    applySecurityHeaders(res, true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    writeSseEvent(res, { type: 'started', jobId, outputName: parsed.data.outputName });

    const spillStore = new FileBackedDeferredUpdateStore(10_000);
    try {
      let ddlStatements: readonly string[] | undefined;
      let sqliteTableNameResolver: ((tableId: TableId) => string) | undefined;
      if (
        options.source instanceof SqliteSourceAdapter &&
        (parsed.data.includeDdl || parsed.data.format === 'direct-sqlite')
      ) {
        const ddlRes = await options.source.readSourceDdl();
        if (!ddlRes.ok) {
          writeSseEvent(res, {
            type: 'error',
            jobId,
            code: ddlRes.error.code,
            message: ddlRes.error.message,
          });
          return;
        }
        ddlStatements = ddlRes.value;
      } else if (options.dialect !== 'sqlite' && parsed.data.format === 'direct-sqlite') {
        const stateRes = await ensureState(false, abortController.signal);
        if (!stateRes.ok) {
          writeSseEvent(res, {
            type: 'error',
            jobId,
            code: stateRes.error.code,
            message: stateRes.error.message,
          });
          return;
        }
        sqliteTableNameResolver = createSqliteTableNameResolver(stateRes.value.schema);
        ddlStatements = synthesizeSqliteDdl(stateRes.value.schema, {
          tableNameResolver: sqliteTableNameResolver,
        });
      }

      let serialColumns: readonly SerialColumnRef[] | undefined;
      if (options.source instanceof PostgresSourceAdapter && parsed.data.format === 'sql') {
        const serialRes = await options.source.readSerialColumns(abortController.signal);
        if (!serialRes.ok) {
          writeSseEvent(res, {
            type: 'error',
            jobId,
            code: serialRes.error.code,
            message: serialRes.error.message,
          });
          return;
        }
        serialColumns = serialRes.value;
      }

      if (parsed.data.format === 'sql' || parsed.data.format === 'direct-sqlite') {
        await mkdir(dirname(resolvedOutPath), { recursive: true });
      }

      let sink: ExportSink;
      switch (parsed.data.format) {
        case 'sql':
          sink = new SqlDumpSink({
            outputPath: resolvedOutPath,
            dialect: options.dialect,
            ...(ddlStatements !== undefined ? { ddlStatements } : {}),
            ...(serialColumns !== undefined ? { serialColumns } : {}),
          });
          break;
        case 'jsonl':
          sink = new JsonlSink(resolvedOutPath);
          break;
        case 'ts-seed':
          sink = new SeedScriptSink({
            outputDir: resolvedOutPath,
            framework: parsed.data.framework,
          });
          break;
        case 'direct-sqlite':
          sink = new DirectSqliteSink({
            ...(options.dialect === 'sqlite' && options.sourcePath !== undefined
              ? { sourcePath: options.sourcePath }
              : {}),
            targetPath: resolvedOutPath,
            ...(ddlStatements !== undefined ? { ddlStatements } : {}),
            ...(sqliteTableNameResolver !== undefined
              ? { tableNameResolver: sqliteTableNameResolver }
              : {}),
          });
          break;
      }

      const result = await executePull(
        {
          source: options.source,
          sink,
          hmacSha256: nodeHmacSha256,
          spillStore,
          onProgress: (event) => {
            writeSseEvent(res, { type: 'progress', jobId, event });
          },
        },
        {
          config: parsed.data.config,
          format: parsed.data.format,
          secretBytes: Buffer.from(secretRaw, 'utf8'),
          autoAnonymizeDetected: parsed.data.autoAnonymize,
        },
        abortController.signal,
      );

      if (!result.ok) {
        if (result.error.code === 'CANCELLED') {
          writeSseEvent(res, { type: 'cancelled', jobId });
        } else {
          writeSseEvent(res, {
            type: 'error',
            jobId,
            code: result.error.code,
            message: result.error.message,
          });
        }
        return;
      }

      const sha256 = await computeArtifactDigest(parsed.data.format, resolvedOutPath);
      writeSseEvent(res, {
        type: 'complete',
        jobId,
        summary: result.value,
        outputName: parsed.data.outputName,
        ...(sha256 !== undefined ? { sha256 } : {}),
      });
    } catch (error) {
      if (abortController.signal.aborted) {
        writeSseEvent(res, { type: 'cancelled', jobId });
      } else {
        writeSseEvent(res, {
          type: 'error',
          jobId,
          code: 'EXPORT',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (activeJob?.jobId === jobId) {
        activeJob = null;
      }
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  function handleCancelPull(jobId: string, res: ServerResponse): void {
    if (activeJob === null || activeJob.jobId !== jobId) {
      sendError(res, 404, 'JOB_NOT_FOUND', `No active pull job with id "${jobId}"`);
      return;
    }
    activeJob.abortController.abort();
    sendJson(res, 200, { cancelled: true, jobId });
  }

  function handleStaticAsset(pathname: string, method: string, res: ServerResponse): void {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      applySecurityHeaders(res, false);
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(400, 'Bad Request'));
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      applySecurityHeaders(res, false);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(403, 'Forbidden'));
      return;
    }

    const stripped = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const lexicalCandidate = resolveContainedLexical(staticDir, stripped);
    if (lexicalCandidate === null) {
      applySecurityHeaders(res, false);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(403, 'Forbidden'));
      return;
    }

    let filePath = resolveContainedExistingFile(staticDir, stripped);
    if (filePath === null && existsSync(lexicalCandidate)) {
      // Existing path escaped staticDir via symlink.
      applySecurityHeaders(res, false);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(403, 'Forbidden'));
      return;
    }

    if (filePath === null && extname(stripped) === '') {
      filePath = resolveContainedExistingFile(staticDir, 'index.html');
    }

    if (filePath === null) {
      applySecurityHeaders(res, false);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(404, 'Not Found'));
      return;
    }

    const stats = statSync(filePath);
    const mime = MIME_TYPES.get(extname(filePath).toLowerCase()) ?? 'application/octet-stream';
    applySecurityHeaders(res, false);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stats.size,
      'Cache-Control':
        extname(filePath) === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendError(res, 500, 'STATIC_ERROR', 'Failed to read static asset');
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  const server = createServer((req, res) => {
    const rawHost = req.headers.host;
    if (!isAllowedHost(rawHost, boundPort)) {
      sendError(res, 403, 'FORBIDDEN_HOST', 'Host header is not an allowed loopback origin.');
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}:${boundPort}`);
    const pathname = reqUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const isApi = pathname.startsWith('/api/');

    if (isApi) {
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        const originHeader = req.headers.origin;
        const fetchSiteHeader = req.headers['sec-fetch-site'];
        const fetchSite = typeof fetchSiteHeader === 'string' ? fetchSiteHeader : undefined;
        if (!isAllowedOrigin(originHeader, boundPort) || !isAllowedFetchSite(fetchSite)) {
          sendError(res, 403, 'FORBIDDEN_ORIGIN', 'Cross-origin mutating requests are blocked.');
          return;
        }
      }

      const rawToken = req.headers['x-graftdb-token'];
      const tokenHeader = typeof rawToken === 'string' ? rawToken : undefined;
      const cookieToken = readSessionCookie(req.headers.cookie);
      const headerValid = constantTimeTokenMatch(tokenHeader, sessionToken);
      const cookieValid = constantTimeTokenMatch(cookieToken, sessionToken);
      if (!headerValid && !cookieValid) {
        sendError(res, 401, 'UNAUTHORIZED', 'Missing or invalid X-GraftDB-Token header.');
        return;
      }

      if (method === 'POST' && pathname === '/api/session') {
        if (!headerValid) {
          sendError(res, 401, 'UNAUTHORIZED', 'X-GraftDB-Token header required to create session.');
          return;
        }
        sendJson(res, 200, { ok: true }, true, {
          'Set-Cookie': `graftdb_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/schema') {
        void handleGetSchema(reqUrl, res);
        return;
      }
      if (method === 'POST' && pathname === '/api/preview') {
        void handlePreview(req, res);
        return;
      }
      if (method === 'PUT' && pathname === '/api/config') {
        void handleSaveConfig(req, res);
        return;
      }
      if (method === 'POST' && pathname === '/api/pull') {
        void handleStartPull(req, res);
        return;
      }
      const cancelMatch = /^\/api\/pull\/([a-f0-9]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && cancelMatch?.[1] !== undefined) {
        handleCancelPull(cancelMatch[1], res);
        return;
      }

      sendError(res, 404, 'NOT_FOUND', `Unknown API endpoint: ${method} ${pathname}`);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      applySecurityHeaders(res, false);
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(405, 'Method Not Allowed'));
      return;
    }

    // Check raw request target for un-normalized traversal segments before URL collapses them.
    const rawTarget = (req.url ?? '/').split('?')[0] ?? '/';
    const decodedRaw = (() => {
      try {
        return decodeURIComponent(rawTarget);
      } catch {
        return rawTarget;
      }
    })();
    if (decodedRaw.split('/').some((segment) => segment === '..')) {
      applySecurityHeaders(res, false);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(formatStaticError(403, 'Forbidden'));
      return;
    }

    handleStaticAsset(pathname, method, res);
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (error: Error): void => {
      rejectPromise(error);
    };
    server.once('error', onError);
    server.listen(options.port ?? 0, LOOPBACK_HOST, () => {
      server.removeListener('error', onError);
      resolvePromise();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Studio server failed to bind to a TCP port');
  }
  boundPort = address.port;
  const origin = `http://${LOOPBACK_HOST}:${boundPort}`;
  const url = `${origin}/#token=${sessionToken}`;

  return {
    url,
    origin,
    port: boundPort,
    token: sessionToken,
    async close(): Promise<void> {
      if (activeJob !== null) {
        activeJob.abortController.abort();
        activeJob = null;
      }
      server.closeAllConnections();
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
