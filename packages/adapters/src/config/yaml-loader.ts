import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Document, isMap, parse, parseDocument } from 'yaml';
import {
  err,
  ok,
  parseGraftConfig,
  type GraftConfig,
  type GraftError,
  type Result,
} from '@ghost-alpha/graftdb-contracts';

/**
 * Loads and strictly validates a `graftdb.yaml` configuration file.
 * Inline credentials and raw database URIs are rejected by `parseGraftConfig`.
 */
export async function loadGraftConfigFile(
  filePath: string,
): Promise<Result<GraftConfig, GraftError>> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return err({
      code: 'CONFIG_IO',
      message: `Failed to read config file "${filePath}": ${message}`,
    });
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return err({ code: 'CONFIG_IO', message: `Invalid YAML in "${filePath}": ${message}` });
  }

  return parseGraftConfig(parsedYaml);
}

function normalizeConfigForYaml(config: GraftConfig): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    version: config.version,
    dialect: config.dialect,
    sourceEnv: config.sourceEnv,
  };
  if (config.targetEnv !== undefined) {
    normalized['targetEnv'] = config.targetEnv;
  }
  normalized['secretEnv'] = config.secretEnv;
  normalized['onUnbreakableCycle'] = config.onUnbreakableCycle;
  if (config.caps !== undefined) {
    normalized['caps'] = { ...config.caps };
  }
  normalized['targets'] = config.targets;
  if (config.virtualForeignKeys !== undefined && config.virtualForeignKeys.length > 0) {
    normalized['virtualForeignKeys'] = config.virtualForeignKeys;
  }
  if (config.edges !== undefined && config.edges.length > 0) {
    normalized['edges'] = config.edges;
  }
  if (config.pii !== undefined && config.pii.length > 0) {
    normalized['pii'] = config.pii;
  }
  return normalized;
}

const REQUIRED_KEYS = [
  'version',
  'dialect',
  'sourceEnv',
  'secretEnv',
  'onUnbreakableCycle',
  'targets',
] as const;

const OPTIONAL_KEYS = ['targetEnv', 'caps', 'virtualForeignKeys', 'edges', 'pii'] as const;

function isEnoentError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * Validates and atomically writes a `graftdb.yaml` configuration file.
 * Preserves top-level and untouched key YAML comments when updating a well-formed document
 * in place; updated collection values (`targets`, `edges`, `pii`, `virtualForeignKeys`)
 * are rewritten cleanly.
 */
export async function saveGraftConfigFile(
  filePath: string,
  config: GraftConfig,
): Promise<Result<void, GraftError>> {
  const validated = parseGraftConfig(config);
  if (!validated.ok) {
    return err(validated.error);
  }

  const normalized = normalizeConfigForYaml(validated.value);
  let existingRaw: string | null = null;
  try {
    existingRaw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (!isEnoentError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      return err({
        code: 'CONFIG_IO',
        message: `Failed to read existing config file "${filePath}": ${message}`,
      });
    }
  }

  let yamlOutput: string;
  if (existingRaw !== null) {
    const doc = parseDocument(existingRaw);
    if (doc.errors.length === 0 && isMap(doc.contents)) {
      for (const key of REQUIRED_KEYS) {
        doc.set(key, normalized[key]);
      }
      for (const key of OPTIONAL_KEYS) {
        if (key in normalized) {
          doc.set(key, normalized[key]);
        } else {
          doc.delete(key);
        }
      }
      yamlOutput = doc.toString();
    } else {
      yamlOutput = new Document(normalized).toString();
    }
  } else {
    yamlOutput = new Document(normalized).toString();
  }

  const tmpPath = `${filePath}.tmp-${randomBytes(8).toString('hex')}`;
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(tmpPath, yamlOutput, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
    return ok(undefined);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    return err({
      code: 'CONFIG_IO',
      message: `Failed to save config file "${filePath}": ${message}`,
    });
  }
}
