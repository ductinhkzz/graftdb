declare const tableIdBrand: unique symbol;
declare const columnNameBrand: unique symbol;
declare const domainKeyBrand: unique symbol;
declare const encodedTupleKeyBrand: unique symbol;
declare const edgeIdBrand: unique symbol;

export type TableId = string & { readonly [tableIdBrand]: 'TableId' };
export type ColumnName = string & { readonly [columnNameBrand]: 'ColumnName' };
export type DomainKey = string & { readonly [domainKeyBrand]: 'DomainKey' };
export type EncodedTupleKey = string & { readonly [encodedTupleKeyBrand]: 'EncodedTupleKey' };
export type EdgeId = string & { readonly [edgeIdBrand]: 'EdgeId' };

export function makeTableId(schema: string, name: string): TableId {
  return `${schema}.${name}` as TableId;
}

export function asTableId(raw: string): TableId {
  return raw as TableId;
}

export function asColumnName(raw: string): ColumnName {
  return raw as ColumnName;
}

export function asDomainKey(raw: string): DomainKey {
  return raw as DomainKey;
}

export function makeDomainKey(table: TableId, column: ColumnName): DomainKey {
  return `${table}.${column}` as DomainKey;
}

export function asEncodedTupleKey(raw: string): EncodedTupleKey {
  return raw as EncodedTupleKey;
}

export function asEdgeId(raw: string): EdgeId {
  return raw as EdgeId;
}
