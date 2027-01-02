import { err, ok, type Result } from './result.js';
import type { ConfigValidationError } from './errors.js';
import type { FilterExpr, FilterScalar } from './filter.js';

const MAX_TOKENS = 512;
const MAX_DEPTH = 16;

type Token =
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' }
  | { readonly kind: 'comma' }
  | { readonly kind: 'op'; readonly value: '=' | '!=' | '<>' | '>=' | '<=' | '>' | '<' }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'ident'; readonly value: string }
  | { readonly kind: 'eof' };

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function whereError<T>(message: string): Result<T, ConfigValidationError> {
  return err({ code: 'CONFIG_VALIDATION', message, issues: [{ path: 'where', message }] });
}

function isKeyword(tok: Token, kw: string): boolean {
  return tok.kind === 'ident' && tok.value.toUpperCase() === kw;
}

function tokenizeWhere(input: string): Result<readonly Token[], ConfigValidationError> {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === undefined) break;

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (tokens.length >= MAX_TOKENS) {
      return whereError(`Filter expression exceeds maximum token limit (${MAX_TOKENS}).`);
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i += 1;
      continue;
    }

    const next = input[i + 1];
    if (ch === '!' && next === '=') {
      tokens.push({ kind: 'op', value: '!=' });
      i += 2;
      continue;
    }
    if (ch === '<' && next === '>') {
      tokens.push({ kind: 'op', value: '<>' });
      i += 2;
      continue;
    }
    if (ch === '>' && next === '=') {
      tokens.push({ kind: 'op', value: '>=' });
      i += 2;
      continue;
    }
    if (ch === '<' && next === '=') {
      tokens.push({ kind: 'op', value: '<=' });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '>' || ch === '<') {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let value = '';
      let closed = false;
      while (i < input.length) {
        const cur = input[i];
        if (cur === quote && input[i + 1] === quote) {
          value += quote;
          i += 2;
          continue;
        }
        if (cur === '\\' && input[i + 1] !== undefined) {
          value += input[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += cur ?? '';
        i += 1;
      }
      if (!closed) {
        return whereError(`Unterminated string literal in filter expression.`);
      }
      tokens.push({ kind: 'string', value });
      continue;
    }

    if (isDigit(ch) || (ch === '-' && next !== undefined && isDigit(next))) {
      let end = i + 1;
      let sawDot = false;
      while (end < input.length) {
        const c = input[end];
        if (c !== undefined && isDigit(c)) {
          end += 1;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          end += 1;
        } else {
          break;
        }
      }
      const num = Number(input.slice(i, end));
      if (!Number.isFinite(num)) {
        return whereError(`Invalid numeric literal "${input.slice(i, end)}" in filter expression.`);
      }
      tokens.push({ kind: 'number', value: num });
      i = end;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < input.length) {
        const c = input[end];
        if (c !== undefined && isIdentPart(c)) {
          end += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'ident', value: input.slice(i, end) });
      i = end;
      continue;
    }

    return whereError(`Unexpected character "${ch}" at position ${i} in filter expression.`);
  }

  tokens.push({ kind: 'eof' });
  return ok(tokens);
}

/**
 * Pure recursive-descent parser converting safe SQL-like WHERE expressions
 * (e.g. `status = 'failed' AND org_id IN (7, 8) AND deleted_at IS NULL`) into a
 * structured, SQL-injection-free `FilterExpr` AST.
 */
export function parseWhereExpression(input: string): Result<FilterExpr, ConfigValidationError> {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return err({
      code: 'CONFIG_VALIDATION',
      message: 'Filter expression cannot be empty',
      issues: [{ path: 'where', message: 'Filter expression cannot be empty' }],
    });
  }

  const tokRes = tokenizeWhere(trimmed);
  if (!tokRes.ok) return tokRes;
  const tokens = tokRes.value;
  let pos = 0;

  const peek = (): Token => tokens[pos] ?? { kind: 'eof' };
  const consume = (): Token => {
    const tok = peek();
    pos += 1;
    return tok;
  };

  const parseScalar = (): Result<FilterScalar, ConfigValidationError> => {
    const tok = consume();
    if (tok.kind === 'string' || tok.kind === 'number') {
      return ok(tok.value);
    }
    if (isKeyword(tok, 'TRUE')) return ok(true);
    if (isKeyword(tok, 'FALSE')) return ok(false);
    return err({
      code: 'CONFIG_VALIDATION',
      message: 'Expected scalar literal (string, number, true, or false) in filter expression.',
      issues: [{ path: 'where', message: 'Expected scalar literal' }],
    });
  };

  const parsePrimary = (depth: number): Result<FilterExpr, ConfigValidationError> => {
    if (depth > MAX_DEPTH) {
      return whereError(`Filter expression exceeds maximum nesting depth (${MAX_DEPTH}).`);
    }

    const tok = peek();
    if (tok.kind === 'lparen') {
      consume();
      const inner = parseOr(depth + 1);
      if (!inner.ok) return inner;
      if (peek().kind !== 'rparen') {
        return whereError('Expected closing ")" in filter expression.');
      }
      consume();
      return inner;
    }

    if (tok.kind !== 'ident') {
      return whereError('Expected column identifier or "(" in filter expression.');
    }
    const colToken = consume();
    if (colToken.kind !== 'ident') {
      return whereError('Expected column identifier in filter expression.');
    }
    const column = colToken.value;
    const upperCol = column.toUpperCase();
    if (upperCol === 'AND' || upperCol === 'OR' || upperCol === 'NOT' || upperCol === 'SELECT') {
      return whereError(`Unexpected keyword "${column}" where column identifier was expected.`);
    }

    let opTok = peek();
    if (isKeyword(opTok, 'IS')) {
      consume();
      let isNull = true;
      if (isKeyword(peek(), 'NOT')) {
        consume();
        isNull = false;
      }
      if (!isKeyword(consume(), 'NULL')) {
        return whereError('Expected NULL after IS / IS NOT in filter expression.');
      }
      return ok({ kind: 'nullCheck', column, isNull });
    }

    let negated = false;
    if (isKeyword(opTok, 'NOT')) {
      consume();
      negated = true;
      opTok = peek();
    }

    if (isKeyword(opTok, 'IN')) {
      consume();
      if (consume().kind !== 'lparen') {
        return whereError('Expected "(" after IN in filter expression.');
      }
      const values: FilterScalar[] = [];
      for (;;) {
        const valRes = parseScalar();
        if (!valRes.ok) return valRes;
        values.push(valRes.value);
        if (values.length > 1000) {
          return whereError('IN list exceeds maximum of 1000 values.');
        }
        const sep = consume();
        if (sep.kind === 'rparen') break;
        if (sep.kind !== 'comma') {
          return whereError('Expected "," or ")" in IN list.');
        }
      }
      return ok({ kind: 'in', column, values, ...(negated ? { negated: true } : {}) });
    }

    if (isKeyword(opTok, 'LIKE') || isKeyword(opTok, 'ILIKE')) {
      const caseInsensitive = isKeyword(opTok, 'ILIKE');
      consume();
      const patTok = consume();
      if (patTok.kind !== 'string') {
        return whereError(`Expected string pattern after ${caseInsensitive ? 'ILIKE' : 'LIKE'}.`);
      }
      if (patTok.value.length > 1024) {
        return whereError('LIKE/ILIKE pattern exceeds maximum length of 1024 characters.');
      }
      return ok({
        kind: 'like',
        column,
        pattern: patTok.value,
        caseInsensitive,
        ...(negated ? { negated: true } : {}),
      });
    }

    if (isKeyword(opTok, 'BETWEEN')) {
      consume();
      const lowRes = parseScalar();
      if (!lowRes.ok) return lowRes;
      if (!isKeyword(consume(), 'AND')) {
        return whereError('Expected AND in BETWEEN expression.');
      }
      const highRes = parseScalar();
      if (!highRes.ok) return highRes;
      return ok({
        kind: 'between',
        column,
        low: lowRes.value,
        high: highRes.value,
        ...(negated ? { negated: true } : {}),
      });
    }

    if (negated) {
      return whereError(`Expected IN, LIKE, ILIKE, or BETWEEN after "${column} NOT".`);
    }

    if (opTok.kind !== 'op') {
      return whereError(
        `Expected comparison operator (=, !=, <>, <, <=, >, >=, [NOT] IN, [NOT] LIKE, [NOT] ILIKE, [NOT] BETWEEN, IS) after "${column}".`,
      );
    }
    consume();

    const scalarRes = parseScalar();
    if (!scalarRes.ok) return scalarRes;

    const opMap = new Map<
      '=' | '!=' | '<>' | '>=' | '<=' | '>' | '<',
      'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
    >([
      ['=', 'eq'],
      ['!=', 'neq'],
      ['<>', 'neq'],
      ['>', 'gt'],
      ['>=', 'gte'],
      ['<', 'lt'],
      ['<=', 'lte'],
    ]);
    const op = opMap.get(opTok.value);
    if (op === undefined) {
      return whereError(`Unsupported operator "${opTok.value}".`);
    }
    return ok({ kind: 'cmp', column, op, value: scalarRes.value });
  };

  const parseNot = (depth: number): Result<FilterExpr, ConfigValidationError> => {
    if (depth > MAX_DEPTH) {
      return whereError(`Filter expression exceeds maximum nesting depth (${MAX_DEPTH}).`);
    }
    if (isKeyword(peek(), 'NOT')) {
      consume();
      const inner = parseNot(depth + 1);
      if (!inner.ok) return inner;
      return ok({ kind: 'not', predicate: inner.value });
    }
    return parsePrimary(depth);
  };

  const parseAnd = (depth: number): Result<FilterExpr, ConfigValidationError> => {
    const first = parseNot(depth);
    if (!first.ok) return first;
    const predicates: FilterExpr[] = [first.value];
    while (isKeyword(peek(), 'AND')) {
      consume();
      const next = parseNot(depth);
      if (!next.ok) return next;
      predicates.push(next.value);
      if (predicates.length > 64) {
        return whereError('AND expression exceeds maximum of 64 predicates.');
      }
    }
    return predicates.length === 1 && predicates[0] !== undefined
      ? ok(predicates[0])
      : ok({ kind: 'and', predicates });
  };

  const parseOr = (depth: number): Result<FilterExpr, ConfigValidationError> => {
    const first = parseAnd(depth);
    if (!first.ok) return first;
    const predicates: FilterExpr[] = [first.value];
    while (isKeyword(peek(), 'OR')) {
      consume();
      const next = parseAnd(depth);
      if (!next.ok) return next;
      predicates.push(next.value);
      if (predicates.length > 64) {
        return whereError('OR expression exceeds maximum of 64 predicates.');
      }
    }
    return predicates.length === 1 && predicates[0] !== undefined
      ? ok(predicates[0])
      : ok({ kind: 'or', predicates });
  };

  const exprRes = parseOr(0);
  if (!exprRes.ok) return exprRes;
  if (peek().kind !== 'eof') {
    return whereError('Unexpected trailing tokens in filter expression.');
  }
  return exprRes;
}
