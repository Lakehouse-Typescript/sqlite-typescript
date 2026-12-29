import { createEngine, type Engine } from './generated/engine.js';
import { Callbacks } from './callbacks.js';
import { Memory, checkString, count } from './memory.js';
import { Storage } from './storage.js';
import { SQLiteError } from './errors.js';
import type { OpenOptions, Value } from './types.js';

export interface Resource {
  close(): void;
}

export class Connection {
  readonly storage: Storage;
  readonly api: Engine;
  readonly callbacks: Callbacks;
  readonly memory: Memory;
  readonly resources = new Set<Resource>();
  id = 0;
  managed = 0;
  control = false;
  readonly readOnly: boolean;
  controlSQL(sql: string) {
    this.control = true;
    try {
      this.exec(sql);
    } finally {
      this.control = false;
    }
  }
  constructor(source: string | Uint8Array, options: OpenOptions) {
    this.readOnly = !!options.readOnly;
    const bytes = source instanceof Uint8Array;
    const filename = bytes ? ':memory:' : source;
    checkString(filename, 'Database name');
    const timeout = count(options.timeout ?? 0, 'Timeout');
    this.storage = new Storage(filename, { ...options });
    this.callbacks = new Callbacks(this);
    const getMemory = () => this.memory;
    const a = (this.api = createEngine({
      ...this.storage.host(getMemory),
      ...this.callbacks.host(getMemory),
    }));
    const m = (this.memory = new Memory(a, !!options.readBigInts));
    const inMemory = filename === ':memory:';
    const flags = inMemory ? 6 : options.readOnly ? 1 : options.create === false ? 2 : 6;
    try {
      m.withBytes(this.storage.path, (name) =>
        m.withBytes(4, (p) => {
          const rc = a.sqlite3_open_v2(name, p, flags, 0);
          this.id = m.ptr(p);
          this.check(rc);
        }),
      );
      a.sqlite3_extended_result_codes(this.id, 1);
      this.check(a.sqlite3_busy_timeout(this.id, timeout));
      if (bytes && source.byteLength) {
        if (source[18] === 2 || source[19] === 2)
          throw new SQLiteError(
            'Provide a self-contained image from serialize() or a rollback-journal database',
            14,
          );
        const buffer = m.alloc(source.byteLength),
          size = BigInt(source.byteLength);
        a.bytes.set(source, buffer);
        // SQLite takes ownership even on failure with FREEONCLOSE.
        this.check(a.sqlite3_deserialize(this.id, 0, buffer, size, size, options.readOnly ? 5 : 3));
      }
      if (options.foreignKeys === false) this.exec('PRAGMA foreign_keys=OFF');
      if (inMemory && options.readOnly) this.exec('PRAGMA query_only=ON');
      this.check(a.ts_authorize(this.id));
      // Read the schema up front, so malformed images fail at open.
      if (!inMemory || bytes) this.exec('SELECT 1 FROM sqlite_schema LIMIT 1');
    } catch (error) {
      if (this.id) a.sqlite3_close(this.id);
      this.id = 0;
      throw error;
    }
  }
  assertOpen() {
    if (!this.id) throw new SQLiteError('Database is closed', 21);
    this.storage.activate();
    if (this.callbacks.inside)
      throw new SQLiteError('Use a separate connection inside a SQLite callback', 21);
  }
  assertSQL() {
    this.assertOpen();
    // A conflict with ROLLBACK can end the transaction even when the caller
    // catches the constraint error. Keep later statements out of autocommit.
    if (this.managed && !this.control && this.api.sqlite3_get_autocommit(this.id)) {
      throw new SQLiteError('Transaction was rolled back by SQLite', 516);
    }
  }
  check(rc: number, base = 0) {
    const callback = this.callbacks.error;
    const failure = this.storage.failure;
    this.callbacks.error = undefined;
    this.storage.failure = undefined;
    if (callback) throw callback;
    if (!rc || rc === 100 || rc === 101) return;
    if (failure instanceof SQLiteError) throw failure;
    const a = this.api,
      db = this.id;
    const fromDb = db && (a.sqlite3_extended_errcode(db) & 255) === (rc & 255);
    const code = fromDb ? a.sqlite3_extended_errcode(db) : rc;
    const message = this.memory.text(fromDb ? a.sqlite3_errmsg(db) : a.sqlite3_errstr(code));
    const offset = fromDb ? a.sqlite3_error_offset(db) : -1;
    throw new SQLiteError(
      message,
      code,
      offset < 0 ? -1 : base + offset,
      failure ? { cause: failure } : undefined,
    );
  }
  // The parser returns the byte after each statement. It understands trigger
  // bodies, quoted semicolons and comments, including multibyte SQL text.
  prepare(sql: string): number {
    this.assertSQL();
    checkString(sql, 'SQL');
    const a = this.api,
      m = this.memory;
    return m.withBytes(sql, (ptr, size) =>
      m.withBytes(8, (out) => {
        this.check(a.sqlite3_prepare_v3(this.id, ptr, size, 1, out, out + 4));
        const stmt = m.ptr(out);
        if (!stmt) throw new SQLiteError('Expected one SQL statement', 21);
        const tail = m.ptr(out + 4);
        if (tail < ptr + size && !onlyTrivia(m.text(tail, ptr + size - tail))) {
          a.sqlite3_finalize(stmt);
          throw new SQLiteError('Expected one SQL statement. Use exec() for scripts.', 21, tail - ptr);
        }
        return stmt;
      }),
    );
  }
  exec(sql: string, collect?: (columns: string[], values: Value[][]) => void) {
    this.assertSQL();
    checkString(sql, 'SQL');
    const a = this.api,
      m = this.memory;
    m.withBytes(sql, (ptr, size) =>
      m.withBytes(8, (out) => {
        let cursor = ptr;
        while (cursor < ptr + size) {
          this.check(
            a.sqlite3_prepare_v3(this.id, cursor, ptr + size - cursor, 0, out, out + 4),
            cursor - ptr,
          );
          const stmt = m.ptr(out);
          const next = m.ptr(out + 4);
          if (next <= cursor) throw new SQLiteError('SQL parser made no progress');
          cursor = next;
          if (!stmt) continue;
          try {
            const values: Value[][] = [];
            for (;;) {
              const rc = a.sqlite3_step(stmt);
              this.check(rc);
              if (rc === 101) break;
              if (collect)
                values.push(
                  Array.from({ length: a.sqlite3_column_count(stmt) }, (_, i) => m.value(stmt, i)),
                );
            }
            if (collect && a.sqlite3_column_count(stmt))
              collect(
                Array.from({ length: a.sqlite3_column_count(stmt) }, (_, i) =>
                  m.text(a.sqlite3_column_name(stmt, i)),
                ),
                values,
              );
          } finally {
            a.sqlite3_finalize(stmt);
          }
        }
      }),
    );
  }
  serialize(): Uint8Array {
    this.assertOpen();
    const a = this.api,
      m = this.memory;
    return m.withBytes(8, (p) => {
      const data = a.sqlite3_serialize(this.id, 0, p, 0);
      const size = Number(a.view.getBigInt64(p, true));
      if (!data && size !== 0) {
        this.check(a.sqlite3_extended_errcode(this.id) || 7);
        throw new SQLiteError('Unable to serialize database');
      }
      try {
        const image = a.bytes.slice(data, data + size);
        // serialize() includes the latest WAL pages. The independent byte image
        // uses rollback-journal header versions so it can open without sidecars.
        if (image[18] === 2 && image[19] === 2) image[18] = image[19] = 1;
        return image;
      } finally {
        a.sqlite3_free(data);
      }
    });
  }
  close() {
    if (!this.id) return;
    this.assertOpen();
    if (this.managed) throw new SQLiteError('Close after the transaction callback returns', 21);
    const errors: unknown[] = [];
    for (const resource of this.resources) {
      try {
        resource.close();
      } catch (error) {
        errors.push(error);
      }
    }
    this.check(this.api.sqlite3_close(this.id));
    this.id = 0;
    this.callbacks.close();
    this.api.releaseMemory();
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Failed to close database resources');
  }
}
function onlyTrivia(text: string) {
  let i = 0;
  while (i < text.length) {
    if (/[;\t\n\r\f ]/.test(text[i])) i++;
    else if (text.startsWith('--', i)) {
      i = text.indexOf('\n', i + 2);
      if (i < 0) return true;
    } else if (text.startsWith('/*', i)) {
      i = text.indexOf('*/', i + 2);
      if (i < 0) return true;
      i += 2;
    } else return false;
  }
  return true;
}
