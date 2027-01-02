import {
  makeDomainKey,
  type CellValue,
  type ColumnMeta,
  type ColumnName,
  type DomainKey,
  type PiiCategory,
  type PiiConfidence,
  type PiiFinding,
  type RawSchemaMetadata,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';

const NON_PERSON_NAME_TABLES = new Set([
  'product',
  'products',
  'category',
  'categories',
  'role',
  'roles',
  'permission',
  'permissions',
  'plan',
  'plans',
  'feature',
  'features',
  'organization',
  'organizations',
  'org',
  'orgs',
  'company',
  'companies',
  'team',
  'teams',
  'workspace',
  'workspaces',
  'project',
  'projects',
  'tag',
  'tags',
  'status',
  'statuses',
  'country',
  'countries',
  'currency',
  'currencies',
]);

const PERSON_NAME_TABLES = new Set([
  'user',
  'users',
  'customer',
  'customers',
  'member',
  'members',
  'person',
  'persons',
  'people',
  'employee',
  'employees',
  'contact',
  'contacts',
  'profile',
  'profiles',
  'patient',
  'patients',
  'student',
  'students',
  'lead',
  'leads',
  'account',
  'accounts',
  'author',
  'authors',
  'client',
  'clients',
  'admin',
  'admins',
  'owner',
  'owners',
  'guest',
  'guests',
  'subscriber',
  'subscribers',
  'recipient',
  'recipients',
]);

const BOOLEAN_PREFIX_TOKENS = new Set(['is', 'has', 'can', 'should', 'allow', 'enable']);
const BOOLEAN_SUFFIX_TOKENS = new Set(['verified', 'confirmed', 'enabled', 'active', 'flag']);
const NON_PII_SUFFIX_TOKENS = new Set([
  'at',
  'count',
  'cnt',
  'status',
  'state',
  'version',
  'type',
  'kind',
  'format',
  'length',
  'len',
  'provider',
  'domain',
]);

interface HeuristicRule {
  readonly category: PiiCategory;
  readonly confidence: PiiConfidence;
  readonly reason: string;
  readonly allowOnSurrogateKey: boolean;
  readonly matches: (
    tokens: readonly string[],
    normalizedCol: string,
    tableTokens: readonly string[],
  ) => boolean;
}

const HEURISTIC_RULES: readonly HeuristicRule[] = [
  {
    category: 'email',
    confidence: 'high',
    reason: 'Column identifier matches email pattern',
    allowOnSurrogateKey: true,
    matches: (tokens) =>
      tokens.includes('email') || tokens.includes('emails') || tokens.includes('mail'),
  },
  {
    category: 'phone',
    confidence: 'high',
    reason: 'Column identifier matches phone number pattern',
    allowOnSurrogateKey: true,
    matches: (tokens) =>
      tokens.includes('phone') ||
      tokens.includes('mobile') ||
      tokens.includes('telephone') ||
      tokens.includes('tel') ||
      tokens.includes('cell') ||
      tokens.includes('msisdn'),
  },
  {
    category: 'credit_card',
    confidence: 'high',
    reason: 'Column identifier matches payment card number pattern',
    allowOnSurrogateKey: false,
    matches: (tokens, col) =>
      col === 'pan' ||
      col === 'card_number' ||
      col === 'cardnumber' ||
      col === 'cc_number' ||
      (tokens.includes('card') && (tokens.includes('number') || tokens.includes('num'))),
  },
  {
    category: 'ssn_tax_id',
    confidence: 'high',
    reason: 'Column identifier matches government/tax ID pattern',
    allowOnSurrogateKey: false,
    matches: (tokens, col) =>
      tokens.includes('ssn') ||
      tokens.includes('sin') ||
      tokens.includes('nin') ||
      tokens.includes('passport') ||
      col === 'tax_id' ||
      col === 'national_id' ||
      col === 'social_security',
  },
  {
    category: 'secret_token',
    confidence: 'high',
    reason: 'Column identifier matches credential/secret pattern',
    allowOnSurrogateKey: false,
    matches: (tokens) =>
      tokens.includes('password') ||
      tokens.includes('passwd') ||
      tokens.includes('secret') ||
      (tokens.includes('api') && tokens.includes('key')) ||
      (tokens.includes('access') && tokens.includes('token')) ||
      (tokens.includes('refresh') && tokens.includes('token')),
  },
  {
    category: 'ip_address',
    confidence: 'high',
    reason: 'Column identifier matches IP address pattern',
    allowOnSurrogateKey: false,
    matches: (tokens, col) =>
      col === 'ip' ||
      col === 'ip_addr' ||
      col === 'ip_address' ||
      col === 'ipv4' ||
      col === 'ipv6' ||
      (tokens.includes('ip') && (tokens.includes('addr') || tokens.includes('address'))),
  },
  {
    category: 'first_name',
    confidence: 'high',
    reason: 'Column identifier matches given/first name',
    allowOnSurrogateKey: false,
    matches: (tokens) =>
      (tokens.includes('first') && tokens.includes('name')) ||
      (tokens.includes('given') && tokens.includes('name')) ||
      tokens.includes('fname') ||
      tokens.includes('firstname'),
  },
  {
    category: 'last_name',
    confidence: 'high',
    reason: 'Column identifier matches family/last name',
    allowOnSurrogateKey: false,
    matches: (tokens) =>
      (tokens.includes('last') && tokens.includes('name')) ||
      (tokens.includes('family') && tokens.includes('name')) ||
      tokens.includes('surname') ||
      tokens.includes('lname') ||
      tokens.includes('lastname'),
  },
  {
    category: 'full_name',
    confidence: 'medium',
    reason: 'Column identifier matches person full name in person-scoped table',
    allowOnSurrogateKey: false,
    matches: (tokens, col, tableTokens) => {
      const hasPersonToken = tableTokens.some((t) => PERSON_NAME_TABLES.has(t));
      const hasNonPersonToken = tableTokens.some((t) => NON_PERSON_NAME_TABLES.has(t));
      const isPersonScoped = hasPersonToken || !hasNonPersonToken;
      if (
        (tokens.includes('full') && tokens.includes('name')) ||
        col === 'fullname' ||
        (tokens.includes('display') && tokens.includes('name'))
      ) {
        return isPersonScoped;
      }
      if (col === 'name') {
        return hasPersonToken;
      }
      return false;
    },
  },
  {
    category: 'street_address',
    confidence: 'medium',
    reason: 'Column identifier matches street address pattern',
    allowOnSurrogateKey: false,
    matches: (tokens) =>
      tokens.includes('address') || tokens.includes('addr') || tokens.includes('street'),
  },
  {
    category: 'city',
    confidence: 'low',
    reason: 'Column identifier matches city name',
    allowOnSurrogateKey: false,
    matches: (tokens, col) => col === 'city' || tokens.includes('city'),
  },
  {
    category: 'postal_code',
    confidence: 'medium',
    reason: 'Column identifier matches postal/ZIP code pattern',
    allowOnSurrogateKey: false,
    matches: (tokens) =>
      tokens.includes('zip') ||
      tokens.includes('zipcode') ||
      tokens.includes('postal') ||
      tokens.includes('postcode'),
  },
  {
    category: 'date_of_birth',
    confidence: 'high',
    reason: 'Column identifier matches date of birth pattern',
    allowOnSurrogateKey: false,
    matches: (tokens, col) =>
      col === 'dob' ||
      col === 'birthdate' ||
      col === 'birthday' ||
      (tokens.includes('birth') && (tokens.includes('date') || tokens.includes('day'))),
  },
];

/**
 * Splits snake_case, kebab-case, and camelCase identifiers into lowercase tokens in O(len).
 */
export function tokenizeIdentifier(raw: string): string[] {
  const spaced = raw
    .replaceAll('-', '_')
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  return spaced.split('_').filter((part) => part.length > 0);
}

function isBooleanLikeGuard(column: ColumnMeta, tokens: readonly string[]): boolean {
  if (column.normalizedType === 'boolean') return true;
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (first !== undefined && BOOLEAN_PREFIX_TOKENS.has(first)) return true;
  if (last !== undefined && BOOLEAN_SUFFIX_TOKENS.has(last)) return true;
  return false;
}

function isNonPiiSuffixGuard(tokens: readonly string[]): boolean {
  const last = tokens[tokens.length - 1];
  return last !== undefined && NON_PII_SUFFIX_TOKENS.has(last);
}

function isTypeCompatibleWithCategory(
  normalizedType: ColumnMeta['normalizedType'],
  category: PiiCategory,
): boolean {
  if (category === 'date_of_birth') {
    return (
      normalizedType === 'date' ||
      normalizedType === 'datetime' ||
      normalizedType === 'string' ||
      normalizedType === 'unknown'
    );
  }
  return normalizedType === 'string' || normalizedType === 'unknown';
}

function isSurrogateKey(
  column: ColumnMeta,
  fkColumns: ReadonlySet<DomainKey>,
  tableId: TableId,
): boolean {
  const isKeyType =
    column.normalizedType === 'integer' ||
    column.normalizedType === 'uuid' ||
    column.name.toLowerCase() === 'id' ||
    column.name.toLowerCase().endsWith('_id');
  if (!isKeyType) return false;
  return column.isPrimaryKey || fkColumns.has(makeDomainKey(tableId, column.name));
}

function buildFkColumnSet(tables: readonly TableMeta[]): Set<DomainKey> {
  const fkCols = new Set<DomainKey>();
  for (const table of tables) {
    for (const fk of table.foreignKeys) {
      for (const col of fk.fromColumns) {
        fkCols.add(makeDomainKey(fk.fromTable, col));
      }
      for (const col of fk.toColumns) {
        fkCols.add(makeDomainKey(fk.toTable, col));
      }
    }
  }
  return fkCols;
}

/**
 * Pure O(C) heuristic PII classifier with boolean and surrogate-key false-positive guards.
 */
export function classifySchemaPii(schema: RawSchemaMetadata): PiiFinding[] {
  const fkCols = buildFkColumnSet(schema.tables);
  const findings: PiiFinding[] = [];

  for (const table of schema.tables) {
    const tableTokens = tokenizeIdentifier(table.name);
    for (const column of table.columns) {
      if (column.isGenerated) continue;
      if (
        column.normalizedType === 'binary' ||
        column.normalizedType === 'float' ||
        column.normalizedType === 'boolean' ||
        column.normalizedType === 'json' ||
        column.normalizedType === 'integer'
      ) {
        continue;
      }

      const tokens = tokenizeIdentifier(column.name);
      if (isBooleanLikeGuard(column, tokens)) continue;
      if (isNonPiiSuffixGuard(tokens)) continue;

      // Address-like tokens combined with "ip" belong to ip_address, checked earlier in rule order.
      const normalizedCol = tokens.join('_');
      const surrogate = isSurrogateKey(column, fkCols, table.id);

      for (const rule of HEURISTIC_RULES) {
        if (!isTypeCompatibleWithCategory(column.normalizedType, rule.category)) continue;
        if (surrogate && !rule.allowOnSurrogateKey) continue;
        if (rule.matches(tokens, normalizedCol, tableTokens)) {
          findings.push({
            table: table.id,
            column: column.name,
            category: rule.category,
            confidence: rule.confidence,
            reason: rule.reason,
            source: 'heuristic',
          });
          break;
        }
      }
    }
  }

  return findings;
}

/** Strictly linear email shape validator (zero nested quantifiers / zero ReDoS). */
function looksLikeEmail(value: string): boolean {
  if (value.length < 5 || value.length > 254) return false;
  if (value.includes(' ')) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.lastIndexOf('.');
  return dotIndex > 0 && dotIndex < domain.length - 2;
}

/** Strictly linear IPv4 validator. */
function looksLikeIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return false;
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code < 48 || code > 57) return false;
    }
    const num = Number(part);
    if (num < 0 || num > 255) return false;
  }
  return true;
}

/** Strictly linear Luhn payment card validator (13-19 ASCII digits after stripping spaces/dashes). */
function looksLikeCreditCard(value: string): boolean {
  const digits: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 32 || ch === 45) continue; // space or hyphen
    if (ch < 48 || ch > 57) return false;
    digits.push(ch - 48);
  }
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = digits[i];
    if (digit === undefined) return false;
    let valueToAdd = digit;
    if (doubleNext) {
      valueToAdd *= 2;
      if (valueToAdd > 9) valueToAdd -= 9;
    }
    sum += valueToAdd;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

/** Strictly linear E.164 / international phone shape check (8-15 digits, optional leading +). */
function looksLikePhone(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 24) return false;
  let digitCount = 0;
  let hasSeparatorOrPlus = trimmed.startsWith('+');
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      digitCount += 1;
    } else if (ch === 32 || ch === 45 || ch === 40 || ch === 41 || (ch === 43 && i === 0)) {
      hasSeparatorOrPlus = true;
    } else {
      return false;
    }
  }
  return hasSeparatorOrPlus && digitCount >= 8 && digitCount <= 15;
}

interface SampleMatcher {
  readonly category: PiiCategory;
  readonly reason: string;
  readonly test: (value: string) => boolean;
}

const SAMPLE_MATCHERS: readonly SampleMatcher[] = [
  { category: 'email', reason: 'Sampled values match email format', test: looksLikeEmail },
  {
    category: 'credit_card',
    reason: 'Sampled values pass Luhn payment card check',
    test: looksLikeCreditCard,
  },
  { category: 'ip_address', reason: 'Sampled values match IPv4 format', test: looksLikeIpv4 },
  { category: 'phone', reason: 'Sampled values match phone number format', test: looksLikePhone },
];

const MAX_JSON_SCAN_DEPTH = 4;
const MAX_JSON_SCAN_NODES = 64;

interface JsonPiiHit {
  readonly path: string;
  readonly category: PiiCategory;
}

const PII_CATEGORY_PRIORITY: Readonly<Record<PiiCategory, number>> = {
  credit_card: 1,
  ssn_tax_id: 2,
  secret_token: 3,
  email: 4,
  phone: 5,
  date_of_birth: 6,
  full_name: 7,
  first_name: 8,
  last_name: 9,
  ip_address: 10,
  street_address: 11,
  postal_code: 12,
  city: 13,
};

function scanJsonValueForPii(root: unknown, hitsByPath: Map<string, PiiCategory>): void {
  let visited = 0;

  const walk = (node: unknown, path: string, depth: number, keyName?: string): void => {
    if (visited >= MAX_JSON_SCAN_NODES || depth > MAX_JSON_SCAN_DEPTH || node === null) return;
    visited += 1;

    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.length === 0) return;
      for (const matcher of SAMPLE_MATCHERS) {
        if (matcher.test(trimmed)) {
          if (!hitsByPath.has(path)) hitsByPath.set(path, matcher.category);
          return;
        }
      }
      if (keyName !== undefined) {
        const tokens = tokenizeIdentifier(keyName);
        if (
          !BOOLEAN_PREFIX_TOKENS.has(tokens[0] ?? '') &&
          !BOOLEAN_SUFFIX_TOKENS.has(tokens[tokens.length - 1] ?? '') &&
          !isNonPiiSuffixGuard(tokens)
        ) {
          const normalizedKey = tokens.join('_');
          for (const rule of HEURISTIC_RULES) {
            if (rule.confidence === 'low') continue;
            if (rule.matches(tokens, normalizedKey, ['users'])) {
              if (!hitsByPath.has(path)) hitsByPath.set(path, rule.category);
              return;
            }
          }
        }
      }
      return;
    }

    if (Array.isArray(node)) {
      const arrLimit = Math.min(node.length, 4);
      for (let i = 0; i < arrLimit; i += 1) {
        walk(node[i], `${path}[*]`, depth + 1, keyName);
      }
      return;
    }

    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        walk(v, `${path}.${k}`, depth + 1, k);
      }
    }
  };

  walk(root, '$', 0);
}

function tryParseJsonSample(
  value: CellValue,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false } {
  if (value !== null && typeof value === 'object' && 'json' in value) {
    return { ok: true, data: value.json };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return { ok: true, data: JSON.parse(trimmed) as unknown };
      } catch {
        return { ok: false };
      }
    }
  }
  return { ok: false };
}

/**
 * Refines heuristic PII findings using bounded non-null string and JSON/JSONB samples per column.
 * Boosts matching heuristics to `high`, detects nested PII inside JSON/JSONB objects,
 * or surfaces generically named columns (e.g., `contact`, `metadata`).
 */
export function refinePiiWithSamples(
  existingFindings: readonly PiiFinding[],
  tableId: TableId,
  samplesByColumn: ReadonlyMap<ColumnName, readonly CellValue[]>,
): PiiFinding[] {
  const findingsByKey = new Map<DomainKey, PiiFinding>();
  for (const finding of existingFindings) {
    findingsByKey.set(makeDomainKey(finding.table, finding.column), finding);
  }

  for (const [column, values] of samplesByColumn.entries()) {
    const nonEmptyStrings: string[] = [];
    const jsonHits = new Map<string, PiiCategory>();

    for (const v of values) {
      const jsonSample = tryParseJsonSample(v);
      if (jsonSample.ok) {
        scanJsonValueForPii(jsonSample.data, jsonHits);
        continue;
      }
      if (typeof v === 'string' && v.trim().length > 0) {
        nonEmptyStrings.push(v.trim());
      }
    }

    const key = makeDomainKey(tableId, column);

    if (jsonHits.size > 0) {
      const rankedHits: JsonPiiHit[] = [...jsonHits.entries()]
        .map(([path, category]) => ({ path, category }))
        .toSorted((a, b) => PII_CATEGORY_PRIORITY[a.category] - PII_CATEGORY_PRIORITY[b.category]);
      const primary = rankedHits[0];
      if (primary !== undefined) {
        const previewPaths = rankedHits
          .slice(0, 4)
          .map((h) => h.path)
          .join(', ');
        const current = findingsByKey.get(key);
        if (current === undefined || current.confidence !== 'high') {
          findingsByKey.set(key, {
            table: tableId,
            column,
            category: primary.category,
            confidence: 'high',
            reason: `Nested JSON PII paths detected: ${previewPaths}`,
            source: 'sample',
          });
        }
      }
      continue;
    }

    if (nonEmptyStrings.length === 0) continue;

    const threshold = Math.max(1, Math.ceil(nonEmptyStrings.length * 0.6));

    for (const matcher of SAMPLE_MATCHERS) {
      let hits = 0;
      for (const sample of nonEmptyStrings) {
        if (matcher.test(sample)) hits += 1;
      }
      if (hits >= threshold) {
        const current = findingsByKey.get(key);
        if (current === undefined || current.confidence !== 'high') {
          findingsByKey.set(key, {
            table: tableId,
            column,
            category: matcher.category,
            confidence: 'high',
            reason: `${matcher.reason} (${hits}/${nonEmptyStrings.length} sampled rows)`,
            source: 'sample',
          });
        }
        break;
      }
    }
  }

  return [...findingsByKey.values()].toSorted((a, b) => {
    if (a.table !== b.table) return a.table < b.table ? -1 : 1;
    if (a.column !== b.column) return a.column < b.column ? -1 : 1;
    return 0;
  });
}
