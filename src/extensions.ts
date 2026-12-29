import { SQLiteError } from './errors.js';
import type { Connection } from './connection.js';
import { checkString, count, int64 } from './memory.js';
import type { ConflictHandler, Integer } from './types.js';

export class BlobHandle implements Disposable {
  readonly #c: Connection;
  #id: number;
  readonly #writable: boolean;
  private constructor(c: Connection, id: number, writable: boolean) {
    this.#c = c;
    this.#id = id;
    this.#writable = writable;
    c.resources.add(this);
  }
  /** @internal */
  static open(c: Connection, table: string, column: string, rowid: Integer, writable: boolean) {
    c.assertSQL();
    checkString(table, 'Table name');
    checkString(column, 'Column name');
    const m = c.memory;
    return m.withBytes('main', (db) =>
      m.withBytes(table, (t) =>
        m.withBytes(column, (col) =>
          m.withBytes(4, (p) => {
            c.check(c.api.sqlite3_blob_open(c.id, db, t, col, int64(rowid), +writable, p));
            return new BlobHandle(c, m.ptr(p), writable);
          }),
        ),
      ),
    );
  }
  #handle() {
    this.#c.assertOpen();
    if (!this.#id) throw new SQLiteError('Blob handle is closed', 21);
    return this.#id;
  }
  get size() {
    return this.#c.api.sqlite3_blob_bytes(this.#handle());
  }
  #range(offset: number, length: number) {
    count(offset, 'Offset');
    count(length, 'Length');
    if (offset + length > this.size) throw new RangeError('Range exceeds the blob size');
  }
  read(offset = 0, length = this.size - offset) {
    this.#range(offset, length);
    const c = this.#c;
    return c.memory.withBytes(length, (p) => {
      c.check(c.api.sqlite3_blob_read(this.#id, p, length, offset));
      return c.api.bytes.slice(p, p + length);
    });
  }
  write(data: Uint8Array, offset = 0) {
    if (!(data instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
    this.#range(offset, data.length);
    if (!this.#writable) throw new SQLiteError('Blob is read-only', 8);
    this.#c.assertSQL();
    const c = this.#c;
    c.memory.withBytes(data, (p, n) => c.check(c.api.sqlite3_blob_write(this.#id, p, n, offset)));
  }
  reopen(rowid: Integer) {
    const c = this.#c;
    c.check(c.api.sqlite3_blob_reopen(this.#handle(), int64(rowid)));
  }
  close() {
    if (!this.#id) return;
    const c = this.#c,
      rc = c.api.sqlite3_blob_close(this.#handle());
    this.#id = 0;
    c.resources.delete(this);
    c.check(rc);
  }
  [Symbol.dispose]() {
    this.close();
  }
}

function output(c: Connection, write: (n: number, p: number) => number) {
  const m = c.memory;
  return m.withBytes(8, (p) => {
    c.check(write(p, p + 4));
    const data = m.ptr(p + 4);
    try {
      return c.api.bytes.slice(data, data + m.ptr(p));
    } finally {
      c.api.sqlite3_free(data);
    }
  });
}
export class Session implements Disposable {
  readonly #c: Connection;
  #id: number;
  private constructor(c: Connection, id: number) {
    this.#c = c;
    this.#id = id;
    c.resources.add(this);
  }
  /** @internal */
  static create(c: Connection, table?: string) {
    c.assertSQL();
    if (table !== undefined) checkString(table, 'Table name');
    const m = c.memory;
    return m.withBytes('main', (db) =>
      m.withBytes(4, (p) => {
        c.check(c.api.sqlite3session_create(c.id, db, p));
        const id = m.ptr(p);
        try {
          const attach = (name: number) => c.check(c.api.sqlite3session_attach(id, name));
          if (table === undefined) attach(0);
          else m.withBytes(table, attach);
          return new Session(c, id);
        } catch (error) {
          c.api.sqlite3session_delete(id);
          throw error;
        }
      }),
    );
  }
  #handle() {
    this.#c.assertOpen();
    if (!this.#id) throw new SQLiteError('Session is closed', 21);
    return this.#id;
  }
  changeset() {
    const id = this.#handle();
    return output(this.#c, (n, p) => this.#c.api.sqlite3session_changeset(id, n, p));
  }
  patchset() {
    const id = this.#handle();
    return output(this.#c, (n, p) => this.#c.api.sqlite3session_patchset(id, n, p));
  }
  close() {
    if (!this.#id) return;
    this.#c.api.sqlite3session_delete(this.#handle());
    this.#id = 0;
    this.#c.resources.delete(this);
  }
  [Symbol.dispose]() {
    this.close();
  }
}
export function invert(c: Connection, data: Uint8Array) {
  c.assertSQL();
  if (!(data instanceof Uint8Array)) throw new TypeError('Expected a changeset');
  return c.memory.withBytes(data, (p, size) =>
    output(c, (n, out) => c.api.sqlite3changeset_invert(size, p, n, out)),
  );
}
export function apply(c: Connection, data: Uint8Array, conflict?: ConflictHandler) {
  c.assertSQL();
  if (!(data instanceof Uint8Array)) throw new TypeError('Expected a changeset');
  c.callbacks.conflict = conflict;
  try {
    c.memory.withBytes(data, (p, size) => c.check(c.api.ts_apply(c.id, size, p)));
  } finally {
    c.callbacks.conflict = undefined;
  }
}
