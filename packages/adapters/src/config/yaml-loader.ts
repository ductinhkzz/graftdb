import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import {
  err,
  parseGraftConfig,
  type GraftConfig,
  type GraftError,
  type Result,
} from '@graftdb/contracts';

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
