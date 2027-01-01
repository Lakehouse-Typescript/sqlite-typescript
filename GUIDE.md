# SQLite TypeScript guide

[Project overview](README.md) · [Quick start](README.md#try-it-locally) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Connections and results](#connections-and-results) · [Values and statements](#values-and-statements) · [Transactions and migrations](#transactions-and-migrations) · [File handling](#file-handling) · [Extend SQL](#extend-sql) · [BLOBs and changesets](#blobs-and-changesets) · [Diagnostics and limits](#diagnostics-and-limits)

## Connections and results

`SQLite` is the named and default export. `Database` is an alias. Both `SQLite.open(source, options)` and `new SQLite(source, options)` open synchronously. The default source is `:memory:`.

| Method | Result |
| --- | --- |
| `exec(sql)` | Runs a SQL script, including triggers and multiple statements |
| `execute(sql)` | One `{ columns, values }` per row-producing statement, with positional rows |
| `run(sql, ...args)` | `{ changes, lastInsertRowid }` |
| `get<T>(sql, ...args)` | First object row or `undefined` |
| `all<T>(sql, ...args)` | Array of object rows |
| `iterate<T>(sql, ...args)` | Synchronous generator with cleanup on early exit |
| `query<T>(sql, ...args)` | `{ columns, rows, changes, lastInsertRowid }` |
| `prepare<T>(sql)` | Reusable single-statement handle |
| `complete(sql)` | Whether the input ends in a complete semicolon-terminated statement |

`changes` counts direct changes for the statement. `lastInsertRowid` tracks the most recent successful rowid insert on the connection. `totalChanges`, `version`, `sourceId`, `inTransaction`, `isOpen`, `filename` and `readOnly` expose connection state.

Supply a row type to describe the projected columns to TypeScript. The SQL determines the runtime fields.

```ts
import { SQLite } from 'sqlite-typescript';

using db = SQLite.open();
db.exec("CREATE TABLE people(name TEXT); INSERT INTO people VALUES ('Ada'), ('Jo')");
using find = db.prepare<{ name: string }>(
  'SELECT name FROM people WHERE name LIKE :prefix ORDER BY name'
);
const ada = find.get({ prefix: 'A%' });
console.log(ada?.name);
```

The `using` examples target TypeScript with explicit resource management. In JavaScript, use `try` and `finally` with `close()`. Closing a database releases its statements, sessions and BLOB handles. Closing a statement and calling `finalize()` are equivalent.

## Values and statements

Pass separate arguments, an array, or an object keyed by named parameters. `?1` through `?N` use one-based SQLite slot numbers. Give arrays one entry per slot through the highest index. Named bindings accept `:name`, `@name` and `$name`. A bare key works when the prefix is unambiguous. Supply the exact parameter set on every execution. Repeated occurrences of a named parameter share one binding.

| JavaScript input | SQLite storage | JavaScript result |
| --- | --- | --- |
| `null` | NULL | `null` |
| Boolean | INTEGER | 0 or 1 |
| Safe integer or signed 64-bit `bigint` | INTEGER | Safe `number`, otherwise `bigint` |
| Other numbers | REAL | `number`, with NaN mapped to NULL |
| String | TEXT | String, including embedded zero characters |
| `Uint8Array` or Node Buffer | BLOB | Independent `Uint8Array` |

For exact large integers, start with a bigint literal such as `9223372036854775807n`. Set `{ readBigInts: true }` for all integer results as bigint. Column affinity still applies during a write.

A prepared statement has `run`, `get`, `all`, `query` and `iterate` methods. Use `values()` for arrays that preserve duplicate column names. Object rows keep the last value for each name. Finish an iterator before reusing the statement. `columns()` returns column names, declared types and source metadata. `stats(true)` reads and resets execution counters. `expandedSQL(...args)` includes the actual bound values, so keep its output private.

## Transactions and migrations

`transaction(fn, mode)` calls a synchronous function immediately and returns its result after commit. A thrown error rolls back the work. The modes are `deferred` (default), `immediate` and `exclusive`. Nested calls use savepoints. Let the callback helper own the transaction boundary. Use `exec()` for manually managed transactions.

Each callback can create, roll back to and release its own savepoints. Savepoints opened by a caller stay under that caller’s control. A `RELEASE` or `ROLLBACK TO` that crosses the callback boundary raises `SQLITE_AUTH`, including when a statement was prepared earlier.

```js
db.migrate([
  { version: 1, sql: 'CREATE TABLE stock(sku TEXT PRIMARY KEY, qty INTEGER CHECK(qty >= 0))' },
  { version: 2, sql: 'CREATE INDEX by_qty ON stock(qty)' },
]);

db.transaction(() => {
  db.run('INSERT OR IGNORE INTO stock VALUES (?, ?)', 'tea', 10);
  db.run('UPDATE stock SET qty = qty - ? WHERE sku = ?', 2, 'tea');
}, 'immediate');
```

Migrations use increasing positive versions. The helper reads `PRAGMA user_version` inside one immediate transaction, runs pending scripts in order and commits the new version with the schema. Foreign key enforcement starts enabled. Set `{ foreignKeys: false }` when importing a schema that manages this setting itself.

## File handling

For direct paths use Linux, Node.js 22.18+ and a local filesystem supporting open-file-description locks. Check `flock --help` for `--fcntl`. Use an ordinary file with a single link. The library opens files with owner-only permissions on creation. Set `{ create: false }` to require an existing database or `{ readOnly: true }` for a reader. The optional `timeout` is a lock wait in milliseconds and defaults to zero.

Within one module instance, connections to a path share the file description and coordinate through SQLite locks. Open the writer first when mixing writable and read-only connections. A writable handle holds an exclusive OS lock until the last connection closes. A read-only group holds a shared lock. Separate workers and processes should hand off ownership by closing all handles before opening a writer. Run lengthy synchronous work in a worker to keep the UI responsive.

```js
const db = SQLite.open('orders.db');
try {
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, body TEXT)');
  db.run('INSERT INTO events(body) VALUES (?)', 'order shipped');
  db.backup('orders-copy.db');
} finally {
  db.close();
}
```

Choose a fresh destination for each backup. The backup is a self-contained database image. Save committed snapshots with `serialize()`. For WAL databases, open the original path with its sidecars present and use `serialize()` to include the committed WAL pages. The resulting copy uses rollback-journal header versions. Keep the main file and its journals together through recovery.

In a browser, import the ESM entry through a bundler or serve the built `dist` directory. Serialize to bytes for IndexedDB, a download or a worker message. Opening a byte image copies it into connection memory. Snapshot creation needs room for the database image in addition to the working set. Each engine starts with a 2 MiB heap and grows toward a 2 GiB ceiling, subject to the host's memory limit.

## Extend SQL

```js
db.function('double_it', x => x * 2, { deterministic: true });
db.aggregate('running_sum', {
  start: () => 0,
  step: (s, x) => s + x,
  inverse: (s, x) => s - x,
  result: s => s,
});
db.collation('by_length', (a, b) => a.length - b.length || a.localeCompare(b));
```

The function arity defaults to the declared argument count. Use `{ arity: -1 }` for variadic functions. An aggregate with `inverse` also works in sliding windows. Keep callbacks synchronous and use a separate connection for any nested queries.

## BLOBs and changesets

For incremental writes, insert a fixed-size `zeroblob(N)`. Use `db.openBlob(table, column, rowid, true)` to get a writable handle. Read with `read(offset, length)`, patch with `write(bytes, offset)`, and switch to another row with `reopen(rowid)`. Close the handle before committing.

`db.createSession('orders')` records changes to a table with an explicit primary key. Omit the name to track all eligible tables. Use `session.changeset()` for reversible edits or `session.patchset()` for a compact patch. Apply the bytes with `target.applyChangeset(data)` on a matching schema. For a full changeset, use `db.invertChangeset(data)` to reverse it. Close the session when finished.

The default conflict policy aborts the apply operation. A callback can choose `'omit'`, `'abort'`, or `'replace'` for data and primary-key conflicts. The callback receives `'data'`, `'notFound'`, `'conflict'`, `'constraint'`, or `'foreignKey'`.

## Diagnostics and limits

Catch `SQLiteError` from the main package or the `sqlite-typescript/errors` export. Check `code` for the extended result name such as `SQLITE_CONSTRAINT_UNIQUE`, `primaryCode` for the family, and `errcode` for the numeric code. A nonnegative `offset` marks the UTF-8 byte position in the SQL.

`db.limit('variables', 100)` sets a connection limit and returns the previous value. Omit the value to read the current limit. Use `db.setProgressHandler(1000, () => Date.now() >= deadline)` for cooperative cancellation, then `db.setProgressHandler(0)` in a `finally` block. Treat SQL scripts and database files as trusted input and bind external values through parameters.
