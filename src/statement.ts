import type { Connection } from './connection.js';
import type { Savepoint } from './callbacks.js';
import { SQLiteError } from './errors.js';
import type { Column, Input, Parameters, QueryResult, Row, RunResult, Value } from './types.js';

function bindValues(args: Parameters, names: (string | null)[]): readonly Input[] {
  const first = args[0];
  if (
    args.length === 1 &&
    first !== null &&
    typeof first === 'object' &&
    !(first instanceof Uint8Array) &&
    !Array.isArray(first)
  ) {
    const values = first as Readonly<Record<string, Input>>;
    const keys = new Set(Object.keys(values));
    const bareNames = new Map<string, number>();
    for (const name of names)
      if (name) bareNames.set(name.slice(1), (bareNames.get(name.slice(1)) ?? 0) + 1);
    const result = names.map((name, i) => {
      if (!name)
        throw new SQLiteError('Pass positional parameters as an array or separate arguments', 25);
      let key = name;
      if (!keys.has(key)) {
        key = key.slice(1);
        if (!keys.has(key))
          throw new SQLiteError('Missing parameter ' + name + ' at position ' + (i + 1), 25);
        if (bareNames.get(key)! > 1)
          throw new SQLiteError('Ambiguous parameter ' + key + '. Include its SQL prefix.', 25);
      }
      keys.delete(key);
      return values[key];
    });
    if (keys.size) throw new SQLiteError('Unknown parameter ' + keys.values().next().value, 25);
    return result;
  }
  const values = args.length === 1 && Array.isArray(first) ? first : args;
  if (values.length !== names.length)
    throw new SQLiteError('Expected ' + names.length + ' parameters, received ' + values.length, 25);
  return values as readonly Input[];
}

export class Statement<T = Row> implements Disposable {
  readonly #c: Connection;
  readonly #savepoint?: Savepoint;
  #columnNames?: string[];
  #reprepares = 0;
  #stmt: number;
  #active = false;
  readonly #parameters: (string | null)[];
  private constructor(c: Connection, sql: string) {
    this.#c = c;
    const { stmt: s, savepoint } = c.prepare(sql);
    this.#stmt = s;
    this.#savepoint = savepoint;
    this.#parameters = Array.from({ length: c.api.sqlite3_bind_parameter_count(s) }, (_, i) => {
      const p = c.api.sqlite3_bind_parameter_name(s, i + 1);
      return p ? c.memory.text(p) : null;
    });
    c.resources.add(this);
  }
  /** @internal */
  static create<T>(c: Connection, sql: string) {
    return new Statement<T>(c, sql);
  }
  #handle() {
    this.#c.assertOpen();
    if (!this.#stmt) throw new SQLiteError('Statement is finalized', 21);
    return this.#stmt;
  }
  get sql() {
    return this.#c.memory.text(this.#c.api.sqlite3_sql(this.#handle()));
  }
  get readOnly() {
    return !!this.#c.api.sqlite3_stmt_readonly(this.#handle());
  }
  get parameters() {
    return this.#parameters.slice();
  }
  get finalized() {
    return !this.#stmt;
  }
  get busy() {
    return this.#active;
  }
  /** SQLite statement counters since prepare or the last reset. */
  stats(reset = false) {
    const s = this.#handle(),
      status = (op: number) => this.#c.api.sqlite3_stmt_status(s, op, +reset);
    if (reset) this.#columnNames = undefined;
    return {
      fullScanSteps: status(1),
      sorts: status(2),
      autoIndexRows: status(3),
      vmSteps: status(4),
      reprepares: status(5),
      runs: status(6),
      memoryBytes: status(99),
    };
  }
  columns(): Column[] {
    const { api: a, memory: m } = this.#c,
      s = this.#handle();
    const text = (p: number) => (p ? m.text(p) : null);
    return Array.from({ length: a.sqlite3_column_count(s) }, (_, i) => ({
      name: m.text(a.sqlite3_column_name(s, i)),
      database: text(a.sqlite3_column_database_name(s, i)),
      table: text(a.sqlite3_column_table_name(s, i)),
      column: text(a.sqlite3_column_origin_name(s, i)),
      type: text(a.sqlite3_column_decltype(s, i)),
    }));
  }
  #start(args: Parameters) {
    const c = this.#c,
      s = this.#handle();
    c.assertSQL();
    if (this.#active) throw new SQLiteError('Statement already has an active iterator', 21);
    this.#active = true;
    try {
      const values = bindValues(args, this.#parameters);
      for (let i = 0; i < values.length; i++) c.check(c.memory.put(s, values[i], i + 1));
      return s;
    } catch (error) {
      this.#finish(false);
      throw error;
    }
  }
  #finish(check: boolean) {
    this.#active = false;
    if (!this.#stmt) return;
    this.#c.storage.activate();
    const { api: a } = this.#c;
    const rc = a.sqlite3_reset(this.#stmt);
    a.sqlite3_clear_bindings(this.#stmt);
    if (check) this.#c.check(rc);
  }
  expandedSQL(...args: Parameters) {
    const s = this.#start(args);
    const { api: a, memory: m } = this.#c;
    try {
      const text = a.sqlite3_expanded_sql(s);
      if (!text) throw new SQLiteError('Unable to expand SQL', 7);
      try {
        return m.text(text);
      } finally {
        a.sqlite3_free(text);
      }
    } finally {
      this.#finish(false);
    }
  }
  #names(s: number) {
    const { api: a, memory: m } = this.#c;
    // SQLite can recompile SELECT * at the first step after a schema change.
    const generation = a.sqlite3_stmt_status(s, 5, 0);
    if (this.#columnNames && this.#reprepares === generation) return this.#columnNames;
    this.#reprepares = generation;
    this.#columnNames = Array.from({ length: a.sqlite3_column_count(s) }, (_, i) =>
      m.text(a.sqlite3_column_name(s, i)),
    );
    return this.#columnNames;
  }
  // Define properties as data even for column aliases such as __proto__.
  #row(s: number, keys: string[]): T {
    const row: Row = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i],
        value = this.#c.memory.value(s, i);
      if (key === '__proto__')
        Object.defineProperty(row, key, { value, enumerable: true, configurable: true, writable: true });
      else row[key] = value;
    }
    return row as T;
  }
  *iterate(...args: Parameters): Generator<T, void, unknown> {
    const c = this.#c,
      s = this.#start(args);
    let names: string[] | undefined,
      failed = false;
    try {
      while (this.#stmt) {
        c.assertSQL();
        const rc = c.step(s, this.#savepoint);
        c.check(rc);
        if (rc === 101) return;
        names ??= this.#names(s);
        yield this.#row(s, names);
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.#finish(!failed);
    }
  }
  get(...args: Parameters): T | undefined {
    for (const row of this.iterate(...args)) return row;
    return undefined;
  }
  all(...args: Parameters): T[] {
    return Array.from(this.iterate(...args));
  }
  values(...args: Parameters): Value[][] {
    const c = this.#c,
      s = this.#start(args),
      rows: Value[][] = [];
    let width: number | undefined;
    try {
      for (;;) {
        const rc = c.step(s, this.#savepoint);
        c.check(rc);
        if (rc === 101) return rows;
        width ??= c.api.sqlite3_column_count(s);
        const row = new Array<Value>(width);
        for (let i = 0; i < width; i++) row[i] = c.memory.value(s, i);
        rows.push(row);
      }
    } finally {
      this.#finish(false);
    }
  }
  #result(before: bigint): RunResult {
    const { api: a, id, memory: m } = this.#c;
    return {
      changes: a.sqlite3_total_changes64(id) === before ? 0 : Number(a.sqlite3_changes64(id)),
      lastInsertRowid: m.integer(a.sqlite3_last_insert_rowid(id)),
    };
  }
  query(...args: Parameters): QueryResult<T> {
    this.#handle();
    const c = this.#c,
      before = c.api.sqlite3_total_changes64(c.id);
    const rows = this.all(...args);
    return { columns: this.#names(this.#stmt).slice(), rows, ...this.#result(before) };
  }
  run(...args: Parameters): RunResult {
    const c = this.#c,
      s = this.#start(args),
      before = c.api.sqlite3_total_changes64(c.id);
    try {
      for (;;) {
        const rc = c.step(s, this.#savepoint);
        c.check(rc);
        if (rc === 101) return this.#result(before);
      }
    } finally {
      this.#finish(false);
    }
  }
  finalize() {
    if (!this.#stmt) return;
    this.#c.assertOpen();
    const rc = this.#c.api.sqlite3_finalize(this.#stmt);
    this.#stmt = 0;
    this.#active = false;
    this.#c.resources.delete(this);
    this.#c.check(rc);
  }
  close() {
    this.finalize();
  }
  [Symbol.dispose]() {
    this.finalize();
  }
}

export type StatementStats = ReturnType<Statement['stats']>;
