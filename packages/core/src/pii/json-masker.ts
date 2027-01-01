import type { CellValue, JsonPathRule } from '@ghost-alpha/graftdb-contracts';

type PathSegment =
  | { readonly kind: 'prop'; readonly key: string }
  | { readonly kind: 'wildcard' }
  | { readonly kind: 'descend'; readonly key: string };

function parseJsonPath(path: string): readonly PathSegment[] {
  const segments: PathSegment[] = [];
  let i = 1; // skip leading '$'
  while (i < path.length) {
    if (path[i] === '.' && path[i + 1] === '.') {
      i += 2;
      let end = i;
      while (end < path.length && path[end] !== '.' && path[end] !== '[') {
        end += 1;
      }
      segments.push({ kind: 'descend', key: path.slice(i, end) });
      i = end;
      continue;
    }
    if (path[i] === '.') {
      i += 1;
      let end = i;
      while (end < path.length && path[end] !== '.' && path[end] !== '[') {
        end += 1;
      }
      segments.push({ kind: 'prop', key: path.slice(i, end) });
      i = end;
      continue;
    }
    if (path[i] === '[' && path[i + 1] === '*' && path[i + 2] === ']') {
      segments.push({ kind: 'wildcard' });
      i += 3;
      continue;
    }
    i += 1;
  }
  return segments;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toScalarCell(value: unknown): Exclude<CellValue, null> | null {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  return null;
}

export type JsonLeafTransformFn = (leaf: Exclude<CellValue, null>, rule: JsonPathRule) => CellValue;

function applySegments(
  node: unknown,
  segments: readonly PathSegment[],
  index: number,
  rule: JsonPathRule,
  transformLeaf: JsonLeafTransformFn,
): unknown {
  const seg = segments[index];
  if (seg === undefined) {
    const scalar = toScalarCell(node);
    return scalar === null ? node : transformLeaf(scalar, rule);
  }

  if (seg.kind === 'wildcard') {
    if (!Array.isArray(node)) return node;
    return node.map((item) => applySegments(item, segments, index + 1, rule, transformLeaf));
  }

  if (seg.kind === 'prop') {
    if (!isPlainRecord(node) || !Object.prototype.hasOwnProperty.call(node, seg.key)) {
      return node;
    }
    const current = node[seg.key];
    const updated = applySegments(current, segments, index + 1, rule, transformLeaf);
    if (Object.is(updated, current)) return node;
    return { ...node, [seg.key]: updated };
  }

  // Recursive descent (`..key`): transform matching keys at this level AND recurse into children.
  if (Array.isArray(node)) {
    return node.map((item) => applySegments(item, segments, index, rule, transformLeaf));
  }
  if (!isPlainRecord(node)) return node;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    let updated = applySegments(v, segments, index, rule, transformLeaf);
    if (k === seg.key) {
      updated = applySegments(updated, segments, index + 1, rule, transformLeaf);
    }
    if (!Object.is(updated, v)) {
      changed = true;
    }
    next[k] = updated;
  }
  return changed ? next : node;
}

/**
 * Deterministically masks nested JSON/JSONB values according to `JsonPathRule` entries
 * without mutating the input or altering untouched keys/structures.
 */
export function applyJsonMaskRules(
  value: unknown,
  rules: readonly JsonPathRule[],
  transformLeaf: JsonLeafTransformFn,
): unknown {
  let current = value;
  for (const rule of rules) {
    const segments = parseJsonPath(rule.path);
    if (segments.length === 0) continue;
    current = applySegments(current, segments, 0, rule, transformLeaf);
  }
  return current;
}
