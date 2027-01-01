import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface LoadEnvOptions {
  readonly envFile?: string;
  readonly noEnvFile?: boolean;
  readonly cwd?: string;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      return trimmed
        .slice(1, -1)
        .replaceAll('\\n', '\n')
        .replaceAll('\\r', '\r')
        .replaceAll('\\"', '"')
        .replaceAll('\\\\', '\\');
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1);
    }
  }
  const commentIdx = trimmed.indexOf(' #');
  return commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx).trim();
}

function parseDotenvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = normalized.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out[key] = stripQuotes(normalized.slice(eqIdx + 1));
  }
  return out;
}

/**
 * Loads `.env` / `.env.local` (or an explicit `--env-file`) without ever overwriting
 * variables already present in `baseEnv`.
 */
export function loadEnvWithDotenv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: LoadEnvOptions = {},
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  if (options.noEnvFile) {
    return merged;
  }

  const cwd = options.cwd ?? process.cwd();
  const candidates =
    options.envFile !== undefined
      ? [resolve(cwd, options.envFile)]
      : [resolve(cwd, '.env'), resolve(cwd, '.env.local')];

  const fileVars: Record<string, string> = {};
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = parseDotenvFile(filePath);
      for (const [k, v] of Object.entries(parsed)) {
        fileVars[k] = v;
      }
    } catch {
      // Skip unreadable dotenv files cleanly; missing vars will be reported explicitly by commands.
    }
  }

  for (const [k, v] of Object.entries(fileVars)) {
    if (merged[k] === undefined) {
      merged[k] = v;
    }
  }
  return merged;
}
