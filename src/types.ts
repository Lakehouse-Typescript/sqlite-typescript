export type Value = string | number | bigint | Uint8Array | null;
export type Input = Value | boolean;
export type Bindings = readonly Input[] | Readonly<Record<string, Input>>;
export type Parameters = Input[] | [Bindings];
export type Row = Record<string, Value>;
export type Integer = number | bigint;

export interface OpenOptions {
  /** Return every SQLite integer as bigint. Otherwise only unsafe integers use bigint. */
  readBigInts?: boolean;
  readOnly?: boolean;
  /** Create a missing file. Defaults to true for writable connections. */
  create?: boolean;
  /** Enforce foreign key constraints. Defaults to true. */
  foreignKeys?: boolean;
  /** Time in milliseconds to wait for a database lock. */
  timeout?: number;
}
export interface RunResult {
  changes: number;
  lastInsertRowid: Integer;
}
export interface QueryResult<T = Row> extends RunResult {
  columns: string[];
  rows: T[];
}
export interface Column {
  name: string;
  database: string | null;
  table: string | null;
  column: string | null;
  type: string | null;
}
export interface FunctionOptions {
  deterministic?: boolean;
  directOnly?: boolean;
  /** Number of arguments, or -1 for a variadic function. */
  arity?: number;
}
export type ScalarFunction = (...args: Value[]) => Input;
export interface AggregateOptions<T> extends FunctionOptions {
  start: () => T;
  step: (state: T, ...args: Value[]) => T;
  result: (state: T) => Input;
  /** Also register as a window function by supplying the inverse of step. */
  inverse?: (state: T, ...args: Value[]) => T;
}
export type TransactionMode = 'deferred' | 'immediate' | 'exclusive';
export type Conflict = 'data' | 'notFound' | 'conflict' | 'constraint' | 'foreignKey';
export type ConflictHandler = (reason: Conflict) => 'abort' | 'omit' | 'replace';
