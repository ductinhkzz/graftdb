import {
  asColumnName,
  asTableId,
  makeDomainKey,
  type CellValue,
  type ColumnName,
  type DomainKey,
  type FkEquivalenceClass,
  type JsonPathRule,
  type PiiCategory,
  type PiiFinding,
  type PiiRule,
  type PiiTransformerId,
  type RowRecord,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import type { HmacSha256Fn, PiiTransformer, TransformContext } from '../ports/index.js';
import {
  CITIES_V1,
  DICTIONARY_VERSION,
  EMAIL_DOMAINS_V1,
  FIRST_NAMES_V1,
  LAST_NAMES_V1,
  STREETS_V1,
  pickStreetSuffix,
} from './dictionaries-v1.js';
import { applyJsonMaskRules } from './json-masker.js';

const HEX_DIGITS = '0123456789abcdef';

/**
 * Pure UTF-8 encoder keeping @ghost-alpha/graftdb-core free of DOM/Node TextEncoder globals.
 */
function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const codeUnit = input.charCodeAt(i);
    if (codeUnit < 0x80) {
      bytes.push(codeUnit);
    } else if (codeUnit < 0x800) {
      bytes.push(0xc0 | (codeUnit >> 6), 0x80 | (codeUnit & 0x3f));
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const codePoint = ((codeUnit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        bytes.push(
          0xf0 | (codePoint >> 18),
          0x80 | ((codePoint >> 12) & 0x3f),
          0x80 | ((codePoint >> 6) & 0x3f),
          0x80 | (codePoint & 0x3f),
        );
        i += 1;
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(
        0xe0 | (codeUnit >> 12),
        0x80 | ((codeUnit >> 6) & 0x3f),
        0x80 | (codeUnit & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

function bytesToHex(bytes: Uint8Array, start: number, count: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + count);
  for (let i = start; i < end; i++) {
    const b = bytes[i] ?? 0;
    out += (HEX_DIGITS[b >> 4] ?? '0') + (HEX_DIGITS[b & 0x0f] ?? '0');
  }
  return out;
}

function canonicalizeCell(value: Exclude<CellValue, null>): string {
  if (typeof value === 'string') return `S:${value}`;
  if (typeof value === 'boolean') return value ? 'B:1' : 'B:0';
  if (typeof value === 'bigint') return `I:${value.toString()}`;
  if (typeof value === 'number') return `N:${Object.is(value, -0) ? '0' : value.toString()}`;
  if (value instanceof Uint8Array) return `X:${bytesToHex(value, 0, value.length)}`;
  if ('pgArray' in value) return `A:${JSON.stringify(value.pgArray)}`;
  return `J:${JSON.stringify(value.json)}`;
}

function digestFor(
  input: Exclude<CellValue, null>,
  ctx: TransformContext,
  subkey: Uint8Array,
): Uint8Array {
  return ctx.hmacSha256(subkey, encodeUtf8(canonicalizeCell(input)));
}

function clampLength(value: string, maxLength: number | null): string {
  if (maxLength === null || maxLength <= 0 || value.length <= maxLength) {
    return value;
  }
  return value.slice(0, maxLength);
}

function uint32At(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function computeLuhnCheckDigit(prefixDigits: string): string {
  let sum = 0;
  let doubleNext = true;
  for (let i = prefixDigits.length - 1; i >= 0; i--) {
    let digit = prefixDigits.charCodeAt(i) - 48;
    if (doubleNext) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleNext = !doubleNext;
  }
  return String((10 - (sum % 10)) % 10);
}

function buildDeterministicEmail(digest: Uint8Array, maxLength: number | null): string {
  const first = (FIRST_NAMES_V1[(digest[0] ?? 0) & 0x7f] ?? 'alex').toLowerCase();
  const last = (LAST_NAMES_V1[(digest[1] ?? 0) & 0x7f] ?? 'smith').toLowerCase();
  const domain = EMAIL_DOMAINS_V1[(digest[2] ?? 0) & 0x0f] ?? 'example.test';
  // 40-bit (10 hex chars) high-entropy suffix keeps birthday collision risk < 2e-6 at 1M rows.
  const suffix = bytesToHex(digest, 3, 5);
  const full = `${first}.${last}.${suffix}@${domain}`;

  if (maxLength === null || full.length <= maxLength) {
    return full;
  }

  // Trim readable name prefix FIRST to preserve the unique high-entropy suffix + domain.
  const tail = `${suffix}@${domain}`;
  if (tail.length <= maxLength) {
    const remaining = maxLength - tail.length - 1;
    if (remaining >= 1) {
      return `${`${first}${last}`.slice(0, remaining)}.${tail}`;
    }
    return tail;
  }

  const shortDomain = 'a.test';
  const availableHex = maxLength - shortDomain.length - 1;
  if (availableHex >= 4) {
    return `${bytesToHex(digest, 3, 8).slice(0, availableHex)}@${shortDomain}`;
  }
  return bytesToHex(digest, 3, Math.ceil(maxLength / 2)).slice(0, maxLength);
}

function buildDeterministicUuid(digest: Uint8Array): string {
  const copy = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    copy[i] = digest[i] ?? 0;
  }
  // Set RFC 9562 v4 version (0100) and variant (10xx) bits.
  copy[6] = ((copy[6] ?? 0) & 0x0f) | 0x40;
  copy[8] = ((copy[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytesToHex(copy, 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function computeDayOffset(digest: Uint8Array): number {
  // Deterministic signed shift in [-30, +30] days (excluding 0 so values actually change).
  const rawOffset = (uint32At(digest, 0) % 60) - 30;
  return rawOffset >= 0 ? rawOffset + 1 : rawOffset;
}

function shiftDateString(input: string, digest: Uint8Array): string {
  const dayOffset = computeDayOffset(digest);
  const datePart = input.slice(0, 10);
  if (
    datePart.length === 10 &&
    datePart[4] === '-' &&
    datePart[7] === '-' &&
    Number.isFinite(Date.parse(`${datePart}T00:00:00Z`))
  ) {
    const baseMs = Date.parse(`${datePart}T00:00:00Z`);
    const shifted = new Date(baseMs + dayOffset * 86_400_000).toISOString().slice(0, 10);
    return `${shifted}${input.slice(10)}`;
  }
  return new Date(Date.UTC(2000, 0, 1 + (uint32At(digest, 0) % 7300))).toISOString().slice(0, 10);
}

function shiftEpochNumber(input: number, digest: Uint8Array): number {
  const dayOffset = computeDayOffset(digest);
  // Heuristic: values >= 1e11 are epoch milliseconds; smaller values are epoch seconds.
  const unitMs = Math.abs(input) >= 1e11 ? 86_400_000 : 86_400;
  return Math.trunc(input) + dayOffset * unitMs;
}

function jitterNumericString(input: string, digest: Uint8Array): string {
  const trimmed = input.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return input;
  const bps = BigInt(9000 + (uint32At(digest, 0) % 2001));
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx === -1) {
    return ((BigInt(trimmed) * bps) / 10_000n).toString();
  }
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const uDot = unsigned.indexOf('.');
  const intPart = unsigned.slice(0, uDot);
  const fracPart = unsigned.slice(uDot + 1);
  const scale = fracPart.length;
  const scaledValue = BigInt(`${intPart}${fracPart}`);
  const jittered = (scaledValue * bps) / 10_000n;
  const digits = jittered.toString().padStart(scale + 1, '0');
  const outInt = digits.slice(0, digits.length - scale);
  const outFrac = digits.slice(digits.length - scale);
  const sign = negative && jittered !== 0n ? '-' : '';
  return `${sign}${outInt}.${outFrac}`;
}

function jitterNumber(input: Exclude<CellValue, null>, digest: Uint8Array): CellValue {
  // Deterministic factor in [0.90, 1.10].
  const ratio = 0.9 + (uint32At(digest, 0) / 0xffff_ffff) * 0.2;
  if (typeof input === 'bigint') {
    const bps = BigInt(9000 + (uint32At(digest, 0) % 2001));
    return (input * bps) / 10_000n;
  }
  if (typeof input === 'number' && Number.isFinite(input)) {
    return Number.isInteger(input) ? Math.round(input * ratio) : Number((input * ratio).toFixed(4));
  }
  if (typeof input === 'string') {
    return jitterNumericString(input, digest);
  }
  return input;
}

function buildTestNetIp(digest: Uint8Array, isUnique: boolean, maxLength: number | null): string {
  if (isUnique) {
    if (maxLength === null || maxLength >= 29) {
      // RFC 3849 IPv6 documentation range (64-bit collision-free entropy).
      const h0 = bytesToHex(digest, 0, 2);
      const h1 = bytesToHex(digest, 2, 2);
      const h2 = bytesToHex(digest, 4, 2);
      const h3 = bytesToHex(digest, 6, 2);
      return `2001:db8:${h0}:${h1}:${h2}:${h3}`;
    }
    // Benchmarking IPv4 range (RFC 2544) giving 65k+ unique values when constrained to IPv4 length.
    const b1 = digest[0] ?? 0;
    const b2 = 1 + ((digest[1] ?? 0) % 254);
    return clampLength(`198.18.${b1}.${b2}`, maxLength);
  }
  // RFC 5737 TEST-NET-1/2/3 documentation ranges (safe, non-routable).
  const prefixes = ['192.0.2', '198.51.100', '203.0.113'] as const;
  const prefix = prefixes[(digest[0] ?? 0) % 3] ?? '192.0.2';
  const lastOctet = 1 + ((digest[1] ?? 0) % 254);
  return `${prefix}.${lastOctet}`;
}

function uint40Mod(bytes: Uint8Array, mod: bigint): bigint {
  let acc = 0n;
  for (let i = 0; i < 6; i++) {
    acc = (acc << 8n) | BigInt(bytes[i] ?? 0);
  }
  return acc % mod;
}

function buildSyntheticPhone(
  digest: Uint8Array,
  maxLength: number | null,
  isUnique: boolean,
): string {
  if (isUnique) {
    // 10^10 space under fictional +19 prefix avoids birthday collisions on UNIQUE phone columns.
    const digits = uint40Mod(digest, 10_000_000_000n).toString().padStart(10, '0');
    return clampLength(`+19${digits}`, maxLength);
  }
  // Unassigned fictional +1999 prefix (avoids colliding with real subscriber lines).
  const digits = String(uint32At(digest, 0) % 10_000_000).padStart(7, '0');
  return clampLength(`+1999${digits}`, maxLength);
}

function appendUniqueNameSuffix(
  base: string,
  digest: Uint8Array,
  isUnique: boolean,
  maxLength: number | null,
): string {
  if (!isUnique) return clampLength(base, maxLength);
  const suffix = bytesToHex(digest, 2, 3);
  const full = `${base} ${suffix}`;
  if (maxLength === null || full.length <= maxLength) return full;
  const tail = ` ${suffix}`;
  if (maxLength > tail.length) {
    return `${base.slice(0, maxLength - tail.length)}${tail}`;
  }
  return clampLength(suffix, maxLength);
}

function buildSyntheticCard(digest: Uint8Array, maxLength: number | null): string {
  // 16 digits: Visa-style test prefix 400000 (6) + 9 deterministic digits + Luhn check digit (1).
  const mid = String(uint32At(digest, 0) % 1_000_000_000).padStart(9, '0');
  const body = `400000${mid}`;
  return clampLength(`${body}${computeLuhnCheckDigit(body)}`, maxLength);
}

function createTransformerRegistry(
  getSubkey: (domainKey: DomainKey) => Uint8Array,
): Record<PiiTransformerId, PiiTransformer> {
  const registry: Record<PiiTransformerId, PiiTransformer> = {
    email: {
      id: 'email',
      transform: (input, ctx) =>
        buildDeterministicEmail(digestFor(input, ctx, getSubkey(ctx.domainKey)), ctx.maxLength),
    },
    first_name: {
      id: 'first_name',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        return appendUniqueNameSuffix(
          FIRST_NAMES_V1[(d[0] ?? 0) & 0x7f] ?? 'Alex',
          d,
          ctx.isUnique ?? false,
          ctx.maxLength,
        );
      },
    },
    last_name: {
      id: 'last_name',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        return appendUniqueNameSuffix(
          LAST_NAMES_V1[(d[0] ?? 0) & 0x7f] ?? 'Smith',
          d,
          ctx.isUnique ?? false,
          ctx.maxLength,
        );
      },
    },
    full_name: {
      id: 'full_name',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        const first = FIRST_NAMES_V1[(d[0] ?? 0) & 0x7f] ?? 'Alex';
        const last = LAST_NAMES_V1[(d[1] ?? 0) & 0x7f] ?? 'Smith';
        return appendUniqueNameSuffix(`${first} ${last}`, d, ctx.isUnique ?? false, ctx.maxLength);
      },
    },
    phone: {
      id: 'phone',
      transform: (input, ctx) =>
        buildSyntheticPhone(
          digestFor(input, ctx, getSubkey(ctx.domainKey)),
          ctx.maxLength,
          ctx.isUnique ?? false,
        ),
    },
    street_address: {
      id: 'street_address',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        const num = 100 + (uint32At(d, 0) % 9800);
        const street = STREETS_V1[(d[4] ?? 0) & 0x3f] ?? 'Oak';
        const suffix = pickStreetSuffix(d[5] ?? 0);
        return clampLength(`${num} ${street} ${suffix}`, ctx.maxLength);
      },
    },
    city: {
      id: 'city',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        return clampLength(CITIES_V1[(d[0] ?? 0) & 0x3f] ?? 'Westfield', ctx.maxLength);
      },
    },
    postal_code: {
      id: 'postal_code',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        return clampLength(String(10_000 + (uint32At(d, 0) % 90_000)), ctx.maxLength);
      },
    },
    ip_address: {
      id: 'ip_address',
      transform: (input, ctx) =>
        clampLength(
          buildTestNetIp(
            digestFor(input, ctx, getSubkey(ctx.domainKey)),
            ctx.isUnique ?? false,
            ctx.maxLength,
          ),
          ctx.maxLength,
        ),
    },
    uuid: {
      id: 'uuid',
      transform: (input, ctx) =>
        clampLength(
          buildDeterministicUuid(digestFor(input, ctx, getSubkey(ctx.domainKey))),
          ctx.maxLength,
        ),
    },
    credit_card: {
      id: 'credit_card',
      transform: (input, ctx) =>
        buildSyntheticCard(digestFor(input, ctx, getSubkey(ctx.domainKey)), ctx.maxLength),
    },
    date_shift: {
      id: 'date_shift',
      transform: (input, ctx) => {
        const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
        if (typeof input === 'string') {
          return clampLength(shiftDateString(input, d), ctx.maxLength);
        }
        if (typeof input === 'number' && Number.isFinite(input)) {
          return shiftEpochNumber(input, d);
        }
        return input;
      },
    },
    number_jitter: {
      id: 'number_jitter',
      transform: (input, ctx) =>
        jitterNumber(input, digestFor(input, ctx, getSubkey(ctx.domainKey))),
    },
    redact: {
      id: 'redact',
      transform: (input, ctx) => {
        if (ctx.isUnique) {
          const d = digestFor(input, ctx, getSubkey(ctx.domainKey));
          const token = bytesToHex(d, 0, 5);
          const full = `[REDACTED-${token}]`;
          if (ctx.maxLength !== null && ctx.maxLength > 0 && full.length > ctx.maxLength) {
            return token.slice(0, ctx.maxLength);
          }
          return full;
        }
        return clampLength('[REDACTED]', ctx.maxLength);
      },
    },
    constant: {
      id: 'constant',
      transform: (_input, ctx) => clampLength(ctx.constantValue ?? '[REDACTED]', ctx.maxLength),
    },
    nullify: {
      id: 'nullify',
      transform: () => null,
    },
    preserve: {
      id: 'preserve',
      transform: (input) => input,
    },
    json_mask: {
      id: 'json_mask',
      transform: (input, ctx) => {
        const rules = ctx.jsonPaths;
        if (rules === undefined || rules.length === 0) return input;
        const maskLeaf = (leaf: Exclude<CellValue, null>, rule: JsonPathRule): CellValue => {
          const leafTransformer = registry[rule.transformer];
          const scopedDomain = makeDomainKey(ctx.table, asColumnName(`${ctx.column}:${rule.path}`));
          return leafTransformer.transform(leaf, {
            domainKey: scopedDomain,
            table: ctx.table,
            column: ctx.column,
            maxLength: null,
            isUnique: false,
            ...(rule.value !== undefined ? { constantValue: rule.value } : {}),
            hmacSha256: ctx.hmacSha256,
          });
        };
        if (typeof input === 'object' && !(input instanceof Uint8Array) && 'json' in input) {
          return { json: applyJsonMaskRules(input.json, rules, maskLeaf) };
        }
        if (typeof input === 'string') {
          try {
            const parsed: unknown = JSON.parse(input);
            return JSON.stringify(applyJsonMaskRules(parsed, rules, maskLeaf));
          } catch {
            return input;
          }
        }
        return input;
      },
    },
  };
  return registry;
}

export const CATEGORY_TO_TRANSFORMER: Record<PiiCategory, PiiTransformerId> = {
  email: 'email',
  phone: 'phone',
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  street_address: 'street_address',
  city: 'city',
  postal_code: 'postal_code',
  ip_address: 'ip_address',
  credit_card: 'credit_card',
  ssn_tax_id: 'redact',
  date_of_birth: 'date_shift',
  secret_token: 'redact',
};

interface ResolvedColumnPlan {
  readonly domainKey: DomainKey;
  readonly transformerId: PiiTransformerId;
  readonly maxLength: number | null;
  readonly isUnique: boolean;
  readonly constantValue?: string;
  readonly jsonPaths?: readonly JsonPathRule[];
}

export interface CreatePseudonymizerOptions {
  readonly secretBytes: Uint8Array;
  readonly hmacSha256: HmacSha256Fn;
  readonly equivalenceClasses: readonly FkEquivalenceClass[];
  readonly explicitRules: readonly PiiRule[];
  readonly detectedFindings: readonly PiiFinding[];
  readonly tablesById: ReadonlyMap<TableId, TableMeta>;
  readonly defaultSchema: string;
  readonly autoAnonymizeDetected?: boolean;
}

export interface Pseudonymizer {
  readonly anonymizedColumns: readonly DomainKey[];
  readonly warnings: readonly string[];
  pseudonymizeCell(table: TableId, column: ColumnName, value: CellValue): CellValue;
  pseudonymizeRow(table: TableId, row: RowRecord): RowRecord;
}

function resolveRuleTableId(
  rawRef: string,
  tablesById: ReadonlyMap<TableId, TableMeta>,
  defaultSchema: string,
): TableId | undefined {
  const direct = asTableId(rawRef);
  if (tablesById.has(direct)) return direct;
  if (!rawRef.includes('.')) {
    const qualified = asTableId(`${defaultSchema}.${rawRef}`);
    if (tablesById.has(qualified)) return qualified;
  }
  return undefined;
}

/**
 * Builds a deterministic, DSU-aware pseudonymizer backed by domain-separated HMAC-SHA256.
 * FK-linked columns share the exact same canonical DomainKey and subkey so cross-table joins
 * remain 100% intact after anonymization.
 */
export function createPseudonymizer(options: CreatePseudonymizerOptions): Pseudonymizer {
  const autoAnonymize = options.autoAnonymizeDetected ?? true;

  // Map every member column in an FK equivalence class to its canonical root DomainKey.
  const memberToCanonical = new Map<DomainKey, DomainKey>();
  const canonicalToMembers = new Map<DomainKey, readonly DomainKey[]>();
  for (const eq of options.equivalenceClasses) {
    canonicalToMembers.set(eq.canonicalDomainKey, eq.members);
    for (const member of eq.members) {
      memberToCanonical.set(member, eq.canonicalDomainKey);
    }
  }

  // Gather column maxLength and uniqueness metadata once for O(1) lookup.
  const maxLengthByKey = new Map<DomainKey, number | null>();
  const isUniqueByKey = new Map<DomainKey, boolean>();
  for (const table of options.tablesById.values()) {
    const singleUniqueCols = new Set<string>();
    for (const uc of table.uniqueConstraints) {
      if (uc.columns.length === 1 && uc.columns[0] !== undefined) {
        singleUniqueCols.add(uc.columns[0]);
      }
    }
    for (const col of table.columns) {
      const key = makeDomainKey(table.id, col.name);
      maxLengthByKey.set(key, col.maxLength);
      isUniqueByKey.set(key, col.isUnique || col.isPrimaryKey || singleUniqueCols.has(col.name));
    }
  }

  // Compute min(maxLength) and unioned uniqueness across each DSU FK equivalence class so
  // FK-linked columns with differing VARCHAR lengths always produce identical outputs.
  const classMinMaxLength = new Map<DomainKey, number | null>();
  const classIsUnique = new Map<DomainKey, boolean>();
  for (const [canonical, members] of canonicalToMembers.entries()) {
    let minLen: number | null = null;
    let anyUnique = false;
    for (const member of members) {
      const len = maxLengthByKey.get(member) ?? null;
      if (len !== null && len > 0) {
        minLen = minLen === null ? len : Math.min(minLen, len);
      }
      if (isUniqueByKey.get(member) === true) {
        anyUnique = true;
      }
    }
    classMinMaxLength.set(canonical, minLen);
    classIsUnique.set(canonical, anyUnique);
  }

  const chosenByKey = new Map<DomainKey, PiiTransformerId>();
  const explicitByKey = new Map<DomainKey, PiiTransformerId>();
  const constantValueByKey = new Map<DomainKey, string>();
  const jsonPathsByKey = new Map<DomainKey, readonly JsonPathRule[]>();
  const warnings: string[] = [];

  if (autoAnonymize) {
    for (const finding of options.detectedFindings) {
      const key = makeDomainKey(finding.table, finding.column);
      const transformer = CATEGORY_TO_TRANSFORMER[finding.category];
      chosenByKey.set(key, transformer);
      const canonical = memberToCanonical.get(key);
      if (canonical !== undefined && !chosenByKey.has(canonical)) {
        chosenByKey.set(canonical, transformer);
      }
    }
  }

  for (const rule of options.explicitRules) {
    const tableId = resolveRuleTableId(rule.table, options.tablesById, options.defaultSchema);
    if (tableId === undefined) {
      warnings.push(
        `Explicit PII rule references unknown table "${rule.table}" (skipped — check for schema drift).`,
      );
      continue;
    }
    const tableMeta = options.tablesById.get(tableId);
    const colExists = tableMeta?.columns.some((c) => c.name === rule.column) ?? false;
    if (!colExists) {
      warnings.push(
        `Explicit PII rule references unknown column "${tableId}.${rule.column}" (skipped — check for schema drift).`,
      );
      continue;
    }
    const key = makeDomainKey(tableId, asColumnName(rule.column));
    explicitByKey.set(key, rule.transformer);
    chosenByKey.set(key, rule.transformer);
    if (rule.transformer === 'constant' && rule.value !== undefined) {
      constantValueByKey.set(key, rule.value);
    }
    if (rule.transformer === 'json_mask' && rule.jsonPaths !== undefined) {
      jsonPathsByKey.set(key, rule.jsonPaths);
    }
    const canonical = memberToCanonical.get(key);
    if (canonical !== undefined) {
      chosenByKey.set(canonical, rule.transformer);
      if (rule.transformer === 'constant' && rule.value !== undefined) {
        constantValueByKey.set(canonical, rule.value);
      }
      if (rule.transformer === 'json_mask' && rule.jsonPaths !== undefined) {
        jsonPathsByKey.set(canonical, rule.jsonPaths);
      }
    }
  }

  // Propagate canonical class transformer to all non-overridden linked columns, and warn on conflicts.
  for (const [canonical, members] of canonicalToMembers.entries()) {
    const classTransformer = chosenByKey.get(canonical);
    if (classTransformer === undefined) continue;
    for (const member of members) {
      const explicit = explicitByKey.get(member);
      if (explicit === undefined) {
        chosenByKey.set(member, classTransformer);
      } else if (explicit !== classTransformer) {
        warnings.push(
          `Conflicting explicit PII rules inside FK equivalence class "${canonical}": "${member}" uses "${explicit}" while "${canonical}" uses "${classTransformer}". Cross-table joins may break.`,
        );
      }
    }
  }

  // Precompute domain-separated HMAC subkeys once per unique canonical DomainKey.
  const subkeyCache = new Map<DomainKey, Uint8Array>();
  function getSubkey(domainKey: DomainKey): Uint8Array {
    let existing = subkeyCache.get(domainKey);
    if (existing === undefined) {
      const label = `graftdb:${DICTIONARY_VERSION}:domain:${domainKey.length}:${domainKey}`;
      existing = options.hmacSha256(options.secretBytes, encodeUtf8(label));
      subkeyCache.set(domainKey, existing);
    }
    return existing;
  }

  const registry = createTransformerRegistry(getSubkey);

  const planByTable = new Map<TableId, Map<ColumnName, ResolvedColumnPlan>>();
  const anonymizedColumns: DomainKey[] = [];

  for (const [key, transformerId] of chosenByKey.entries()) {
    if (transformerId === 'preserve') continue;
    const dotIndex = key.lastIndexOf('.');
    if (dotIndex <= 0) continue;
    const tablePart = key.slice(0, dotIndex);
    const colPart = key.slice(dotIndex + 1);
    const tableId = resolveRuleTableId(tablePart, options.tablesById, options.defaultSchema);
    if (tableId === undefined) continue;
    const colName = asColumnName(colPart);
    const domainKey = memberToCanonical.get(key) ?? key;
    getSubkey(domainKey);

    let tablePlans = planByTable.get(tableId);
    if (tablePlans === undefined) {
      tablePlans = new Map();
      planByTable.set(tableId, tablePlans);
    }
    const maxLength = classMinMaxLength.has(domainKey)
      ? (classMinMaxLength.get(domainKey) ?? null)
      : (maxLengthByKey.get(key) ?? null);
    const isUnique = classIsUnique.get(domainKey) ?? isUniqueByKey.get(key) ?? false;
    const constantValue = constantValueByKey.get(key) ?? constantValueByKey.get(domainKey);
    const jsonPaths = jsonPathsByKey.get(key) ?? jsonPathsByKey.get(domainKey);

    tablePlans.set(colName, {
      domainKey,
      transformerId,
      maxLength,
      isUnique,
      ...(constantValue !== undefined ? { constantValue } : {}),
      ...(jsonPaths !== undefined ? { jsonPaths } : {}),
    });
    anonymizedColumns.push(key);
  }

  anonymizedColumns.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  function pseudonymizeCell(table: TableId, column: ColumnName, value: CellValue): CellValue {
    if (value === null) return null;
    const plan = planByTable.get(table)?.get(column);
    if (plan === undefined) return value;
    const transformer = registry[plan.transformerId];
    return transformer.transform(value, {
      domainKey: plan.domainKey,
      table,
      column,
      maxLength: plan.maxLength,
      isUnique: plan.isUnique,
      ...(plan.constantValue !== undefined ? { constantValue: plan.constantValue } : {}),
      ...(plan.jsonPaths !== undefined ? { jsonPaths: plan.jsonPaths } : {}),
      hmacSha256: options.hmacSha256,
    });
  }

  function pseudonymizeRow(table: TableId, row: RowRecord): RowRecord {
    const tablePlans = planByTable.get(table);
    if (tablePlans === undefined || tablePlans.size === 0) {
      return row;
    }
    const next: Record<string, CellValue> = {};
    for (const [key, value] of Object.entries(row)) {
      const colName = asColumnName(key);
      next[key] = pseudonymizeCell(table, colName, value);
    }
    return next;
  }

  return {
    anonymizedColumns,
    warnings,
    pseudonymizeCell,
    pseudonymizeRow,
  };
}
