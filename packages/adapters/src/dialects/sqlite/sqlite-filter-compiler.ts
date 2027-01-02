import type { SQLInputValue } from 'node:sqlite';
import {
  asColumnName,
  err,
  ok,
  type ColumnName,
  type FilterExpr,
  type FilterScalar,
  type GraftError,
  type Result,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';
import { quoteSqliteIdentifier } from './sqlite-introspector.js';

export interface CompiledSqliteFilter {
  readonly sql: string;
  readonly params: readonly SQLInputValue[];
}

function scalarToSqliteParam(value: FilterScalar): SQLInputValue {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

const CMP_SQL_OP: Record<'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', string> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

/**
 * Compiles a validated FilterExpr AST into parameterized SQLite SQL.
 * Validates every referenced column against the table's introspected allowlist (zero SQLi).
 */
export function compileSqliteFilter(
  expr: FilterExpr,
  tableId: TableId,
  allowedColumns: ReadonlySet<ColumnName>,
): Result<CompiledSqliteFilter, GraftError> {
  const params: SQLInputValue[] = [];

  function checkColumn(rawColumn: string): Result<string, GraftError> {
    const colName = asColumnName(rawColumn);
    if (!allowedColumns.has(colName)) {
      return err({
        code: 'FILTER_INVALID',
        message: `Filter references unknown column "${rawColumn}" on table "${tableId}".`,
        table: tableId,
        column: rawColumn,
      });
    }
    return ok(quoteSqliteIdentifier(colName));
  }

  function compileNode(node: FilterExpr): Result<string, GraftError> {
    switch (node.kind) {
      case 'cmp': {
        const colRes = checkColumn(node.column);
        if (!colRes.ok) return err(colRes.error);
        params.push(scalarToSqliteParam(node.value));
        return ok(`${colRes.value} ${CMP_SQL_OP[node.op]} ?`);
      }
      case 'in': {
        const colRes = checkColumn(node.column);
        if (!colRes.ok) return err(colRes.error);
        const placeholders = node.values.map((v) => {
          params.push(scalarToSqliteParam(v));
          return '?';
        });
        const keyword = node.negated ? 'NOT IN' : 'IN';
        return ok(`${colRes.value} ${keyword} (${placeholders.join(', ')})`);
      }
      case 'like': {
        const colRes = checkColumn(node.column);
        if (!colRes.ok) return err(colRes.error);
        params.push(node.pattern);
        const op = node.negated ? 'NOT LIKE' : 'LIKE';
        if (node.caseInsensitive) {
          return ok(`LOWER(${colRes.value}) ${op} LOWER(?)`);
        }
        return ok(`${colRes.value} ${op} ?`);
      }
      case 'between': {
        const colRes = checkColumn(node.column);
        if (!colRes.ok) return err(colRes.error);
        params.push(scalarToSqliteParam(node.low));
        params.push(scalarToSqliteParam(node.high));
        const op = node.negated ? 'NOT BETWEEN' : 'BETWEEN';
        return ok(`${colRes.value} ${op} ? AND ?`);
      }
      case 'nullCheck': {
        const colRes = checkColumn(node.column);
        if (!colRes.ok) return err(colRes.error);
        return ok(`${colRes.value} IS ${node.isNull ? 'NULL' : 'NOT NULL'}`);
      }
      case 'not': {
        const inner = compileNode(node.predicate);
        if (!inner.ok) return err(inner.error);
        return ok(`NOT (${inner.value})`);
      }
      case 'and':
      case 'or': {
        const parts: string[] = [];
        const joiner = node.kind === 'and' ? ' AND ' : ' OR ';
        for (const predicate of node.predicates) {
          const compiled = compileNode(predicate);
          if (!compiled.ok) return err(compiled.error);
          parts.push(`(${compiled.value})`);
        }
        return ok(parts.join(joiner));
      }
    }
  }

  const sqlResult = compileNode(expr);
  if (!sqlResult.ok) return err(sqlResult.error);
  return ok({ sql: sqlResult.value, params });
}
