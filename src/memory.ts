import type { Engine } from './generated/engine.js';
import { SQLiteError } from './errors.js';
import type { Input, Integer, Value } from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
export const transient = -1;

export function int64(value: number | bigint) {
  if (typeof value === 'number' && !Number.isSafeInteger(value))
    throw new RangeError('Use bigint for exact 64-bit integers');
  const n = BigInt(value);
  if (BigInt.asIntN(64, n) !== n) throw new RangeError('Integer is outside the signed 64-bit range');
  return n;
}
export function count(value: number, label: string) {
  if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff)
    throw new RangeError(label + ' must be a nonnegative 32-bit integer');
  return value;
}
export function checkString(value: string, label: string) {
  if (typeof value !== 'string' || value.includes('\0'))
    throw new TypeError(label + ' must be a string without NUL bytes');
}

export class Memory {
  constructor(
    readonly api: Engine,
    public bigInts: boolean,
  ) {}
  integer(x: bigint): Integer {
    return this.bigInts || x > 9007199254740991n || x < -9007199254740991n ? x : Number(x);
  }
  alloc(n: number): number {
    const ptr = this.api.sqlite3_malloc(Math.max(1, count(n, 'Allocation size')));
    if (!ptr) throw new SQLiteError('Out of memory', 7);
    return ptr;
  }
  withBytes<T>(input: string | Uint8Array | number, fn: (ptr: number, size: number) => T): T {
    const data = typeof input === 'string' ? encoder.encode(input) : input;
    const n = typeof data === 'number' ? data : data.byteLength;
    const ptr = this.alloc(n + 1);
    try {
      if (typeof data !== 'number') this.api.bytes.set(data, ptr);
      this.api.bytes[ptr + n] = 0;
      return fn(ptr, n);
    } finally {
      this.api.sqlite3_free(ptr);
    }
  }
  text(ptr: number, len?: number): string {
    if (!ptr) return '';
    const data = this.api.bytes;
    const end = len === undefined ? data.indexOf(0, ptr) : ptr + len;
    return decoder.decode(data.subarray(ptr, end));
  }
  ptr(p: number): number {
    return this.api.view.getUint32(p, true);
  }
  value(p: number, col?: number): Value {
    const a = this.api;
    const isArg = col === undefined;
    const type = isArg ? a.sqlite3_value_type(p) : a.sqlite3_column_type(p, col);
    if (type === 1)
      return this.integer(isArg ? a.sqlite3_value_int64(p) : a.sqlite3_column_int64(p, col));
    if (type === 2) return isArg ? a.sqlite3_value_double(p) : a.sqlite3_column_double(p, col);
    if (type === 5) return null;
    const start =
      type === 3
        ? isArg
          ? a.sqlite3_value_text(p)
          : a.sqlite3_column_text(p, col)
        : isArg
          ? a.sqlite3_value_blob(p)
          : a.sqlite3_column_blob(p, col);
    const length = isArg ? a.sqlite3_value_bytes(p) : a.sqlite3_column_bytes(p, col);
    if (type === 3) return this.text(start, length);
    return a.bytes.slice(start, start + length);
  }
  put(p: number, value: Input, column?: number): number {
    const a = this.api;
    const result = column === undefined;
    if (value === null) {
      if (!result) return a.sqlite3_bind_null(p, column);
      a.sqlite3_result_null(p);
    } else if (
      typeof value === 'bigint' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isSafeInteger(value))
    ) {
      const n = int64(typeof value === 'boolean' ? +value : value);
      if (!result) return a.sqlite3_bind_int64(p, column, n);
      a.sqlite3_result_int64(p, n);
    } else if (typeof value === 'number') {
      if (!result) return a.sqlite3_bind_double(p, column, value);
      a.sqlite3_result_double(p, value);
    } else if (typeof value === 'string' || value instanceof Uint8Array) {
      return this.withBytes(value, (ptr, size) => {
        if (typeof value === 'string') {
          if (!result) return a.sqlite3_bind_text(p, column, ptr, size, transient);
          a.sqlite3_result_text(p, ptr, size, transient);
        } else {
          if (!result) return a.sqlite3_bind_blob(p, column, ptr, size, transient);
          a.sqlite3_result_blob(p, ptr, size, transient);
        }
        return 0;
      });
    } else throw new TypeError('Expected null, boolean, string, number, bigint or Uint8Array');
    return 0;
  }
}
