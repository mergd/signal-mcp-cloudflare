export type SqlBinding = string | number | null | ArrayBuffer;

export function queryRows<T>(sql: SqlStorage, statement: string, ...bindings: SqlBinding[]): T[] {
  return sql.exec(statement, ...bindings).toArray() as T[];
}

export function changes(sql: SqlStorage): number {
  const row = queryRows<{ n: number }>(sql, "SELECT changes() AS n")[0];
  return row?.n ?? 0;
}

export function asBlob(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function asBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}
