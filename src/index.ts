import { Connection } from './connection.js';
import { SQLiteError } from './errors.js';
import { Statement } from './statement.js';
import { BlobHandle, Session, apply, invert } from './extensions.js';
import { checkString, count } from './memory.js';
import { writeBackup } from './storage.js';
import type {
  AggregateOptions,
  ConflictHandler,
  FunctionOptions,
  Input,
  Integer,
  OpenOptions,
  Parameters,
  QueryResult,
  Row,
  RunResult,
  ScalarFunction,
  TransactionMode,
  Value,
} from './types.js';

export * from './types.js';
export { SQLiteError, isSQLiteError, resultCodeName } from './errors.js';
export { Statement, BlobHandle, Session };
export interface Migration {
  version: number;
  sql: string;
}
const limits = [
  'length',
  'sqlLength',
  'columns',
  'expressionDepth',
  'compoundSelect',
  'instructions',
  'functionArgs',
  'attached',
  'likePatternLength',
  'variables',
  'triggerDepth',
] as const;
export type Limit = (typeof limits)[number];
export interface ResultSet {
  columns: string[];
  values: Value[][];
}

export class SQLite implements Disposable {
  readonly #c: Connection;
  #serial = 0;
  constructor(source: string | Uint8Array = ':memory:', options: OpenOptions = {}) {
    this.#c = new Connection(source, options);
  }
  static open(source: string | Uint8Array = ':memory:', options?: OpenOptions) {
    return new SQLite(source, options);
  }
  static deserialize(image: Uint8Array, options?: OpenOptions) {
    return new SQLite(image, options);
  }
  get filename() {
    return this.#c.storage.path;
  }
  get isOpen() {
    return !!this.#c.id;
  }
  get readOnly() {
    return this.#c.readOnly;
  }
  get inTransaction() {
    const c = this.#c;
    c.assertOpen();
    return !c.api.sqlite3_get_autocommit(c.id);
  }
  get totalChanges() {
    const c = this.#c;
    c.assertOpen();
    return c.memory.integer(c.api.sqlite3_total_changes64(c.id));
  }
  get lastInsertRowid() {
    const c = this.#c;
    c.assertOpen();
    return c.memory.integer(c.api.sqlite3_last_insert_rowid(c.id));
  }
  get version() {
    const c = this.#c;
    c.assertOpen();
    return c.memory.text(c.api.sqlite3_libversion());
  }
  get sourceId() {
    const c = this.#c;
    c.assertOpen();
    return c.memory.text(c.api.sqlite3_sourceid());
  }
  /** Return the previous limit. Supplying a value updates it on this connection. */
  limit(name: Limit, value?: number) {
    const c = this.#c;
    c.assertOpen();
    const key = limits.indexOf(name);
    if (key < 0) throw new RangeError('Unknown SQLite limit');
    return c.api.sqlite3_limit(c.id, key, value === undefined ? -1 : count(value, 'Limit'));
  }
  complete(sql: string) {
    const c = this.#c;
    c.assertOpen();
    checkString(sql, 'SQL');
    return c.memory.withBytes(sql, (p) => !!c.api.sqlite3_complete(p));
  }
  exec(sql: string): void {
    this.#c.exec(sql);
  }
  /** Execute a script and collect a positional result set for each row-producing statement. */
  execute(sql: string): ResultSet[] {
    const sets: ResultSet[] = [];
    this.#c.exec(sql, (columns, values) => sets.push({ columns, values }));
    return sets;
  }
  prepare<T = Row>(sql: string): Statement<T> {
    return Statement.create<T>(this.#c, sql);
  }
  run(sql: string, ...args: Parameters): RunResult {
    using s = this.prepare(sql);
    return s.run(...args);
  }
  all<T = Row>(sql: string, ...args: Parameters): T[] {
    using s = this.prepare<T>(sql);
    return s.all(...args);
  }
  get<T = Row>(sql: string, ...args: Parameters): T | undefined {
    using s = this.prepare<T>(sql);
    return s.get(...args);
  }
  *iterate<T = Row>(sql: string, ...args: Parameters): Generator<T, void, unknown> {
    using s = this.prepare<T>(sql);
    yield* s.iterate(...args);
  }
  query<T = Row>(sql: string, ...args: Parameters): QueryResult<T> {
    using s = this.prepare<T>(sql);
    return s.query(...args);
  }
  /** Every substitution binds one value. SQL identifiers belong in the literal text. */
  sql<T = Row>(parts: TemplateStringsArray, ...values: Input[]): QueryResult<T> {
    return this.query<T>(parts.join('?'), values);
  }
  /** Run synchronously, using a savepoint inside an existing transaction. */
  transaction<T>(fn: (db: this) => T, mode: TransactionMode = 'deferred'): T {
    const c = this.#c;
    c.assertSQL();
    if (!['deferred', 'immediate', 'exclusive'].includes(mode))
      throw new TypeError('Invalid transaction mode');
    if (typeof fn !== 'function' || Object.prototype.toString.call(fn) === '[object AsyncFunction]')
      throw new TypeError('Transaction callbacks must be synchronous');
    const savepoint = this.inTransaction ? '__sqlite_ts_' + ++this.#serial : undefined;
    c.controlSQL(savepoint ? 'SAVEPOINT ' + savepoint : 'BEGIN ' + mode);
    const parent = c.managed;
    c.managed = [];
    try {
      // Invalidate cached transaction-control statements prepared before the callback.
      if (!parent) c.check(c.api.ts_authorize(c.id));
      const result = fn(this);
      if (result && typeof (result as { then?: unknown }).then === 'function')
        throw new TypeError('Transaction callbacks must be synchronous');
      c.assertSQL();
      c.endTransaction(savepoint, false);
      return result;
    } catch (error) {
      if (this.inTransaction) {
        try {
          c.endTransaction(savepoint, true);
        } catch (rollback) {
          throw new AggregateError([error, rollback], 'Transaction and rollback both failed');
        }
      }
      throw error;
    } finally {
      c.managed = parent;
    }
  }
  /** Apply pending versions in order in one immediate transaction. */
  migrate(migrations: readonly Migration[]): number {
    let previous = 0;
    for (const { version, sql } of migrations) {
      if (!Number.isInteger(version) || version <= previous || version > 2147483647)
        throw new RangeError('Migration versions must be increasing positive 32-bit integers');
      checkString(sql, 'Migration SQL');
      previous = version;
    }
    return this.transaction(() => {
      let current = Number(this.get('PRAGMA user_version')!.user_version);
      for (const { version, sql } of migrations)
        if (version > current) {
          this.exec(sql);
          this.exec('PRAGMA user_version=' + version);
          current = version;
        }
      return current;
    }, 'immediate');
  }
  function(name: string, fn: ScalarFunction, options: FunctionOptions = {}) {
    this.#c.callbacks.register(name, fn, options);
  }
  aggregate<T>(name: string, options: AggregateOptions<T>) {
    this.#c.callbacks.register(name, options as AggregateOptions<unknown>, options);
  }
  collation(name: string, compare: (left: string, right: string) => number) {
    this.#c.callbacks.collation(name, compare);
  }
  /** Return true to cancel a long statement. Pass 0 to remove the handler. */
  setProgressHandler(interval: number, handler?: () => boolean | void) {
    this.#c.callbacks.progress(interval, handler);
  }
  openBlob(table: string, column: string, rowid: Integer, writable = false) {
    return BlobHandle.open(this.#c, table, column, rowid, writable);
  }
  createSession(table?: string) {
    return Session.create(this.#c, table);
  }
  applyChangeset(data: Uint8Array, onConflict?: ConflictHandler) {
    apply(this.#c, data, onConflict);
  }
  invertChangeset(data: Uint8Array) {
    return invert(this.#c, data);
  }
  serialize() {
    return this.#c.serialize();
  }
  backup(path: string) {
    checkString(path, 'Backup path');
    if (this.inTransaction) throw new SQLiteError('Commit before creating a backup', 21);
    writeBackup(path, this.serialize());
  }
  close() {
    this.#c.close();
  }
  [Symbol.dispose]() {
    this.close();
  }
}
export { SQLite as Database, SQLite as default };
export type { StatementStats } from './statement.js';
