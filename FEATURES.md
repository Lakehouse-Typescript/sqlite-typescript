# Features and verification

[Project overview](README.md) · [Quick start](README.md#try-it-locally) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## SQL engine

The [SQLite 3.55.0](https://sqlite.org/chronology.html) source translation includes the tokenizer, parser, query planner, bytecode engine, B-trees, pager, rollback journal and write-ahead log. Query `SELECT sqlite_source_id()` for the upstream revision and `PRAGMA compile_options` for build settings.

| Area | Available features |
| --- | --- |
| SQL | Joins, subqueries, recursive CTEs, window frames, aggregate filters, compound queries, UPSERT and RETURNING |
| Schema | STRICT and WITHOUT ROWID tables, generated columns, partial and expression indexes, views, triggers, foreign keys |
| Extensions | JSON and JSONB, FTS5, R-tree, math, percentile, dbstat, STAT4, sqlite_stmt, session changesets |
| TypeScript | Prepared statements, synchronous iterators, tagged queries, custom functions, aggregates, window functions and collations |
| Storage | Memory, portable byte images, Linux files, backups, WAL checkpoints, incremental BLOBs and attached memory databases |
| Operational tools | Versioned migrations, extended errors, query limits, progress callbacks, statement counters, EXPLAIN QUERY PLAN and integrity checks |
| Shell | SQL arguments, stdin, interactive use, list, JSON, CSV, headers, table and schema listings |

## Runtime choices

- Node.js 22.18+ and modern browsers run the same JavaScript engine. The [guide](GUIDE.md) explains image exchange and local Linux file locking.
- Each synchronous connection has a separate heap. Keep a related group of file connections in one JavaScript context. The host protects their file with `flock --fcntl`, and the SQLite pagers coordinate read snapshots, writes and checkpoints within the group.
- The file interface grants SQL access to the selected database and its journal files. Use `ATTACH ':memory:' AS scratch` for additional in-memory schemas.
- Foreign keys start enabled. Use single quotes for string literals and double quotes for identifiers. Extensions are selected at translation time. Application functions are registered through the TypeScript API.
- JSON shell output uses strings for integers beyond the safe JavaScript range and uppercase hexadecimal for BLOBs. The API returns bigints and byte arrays for these values.

## Verification

Run `npm ci` from the repository root. Each longer suite is a separate local command.

| Command | Checks |
| --- | --- |
| `npm test` | API, statement lifetimes, rollback, SQL extensions, BLOBs, sessions, file isolation, WAL and the CLI |
| `npm run typecheck` | Strict checking of the handwritten and generated TypeScript |
| `npm run lint` | Formatting of the handwritten sources, tools, examples and tests |
| `npm run test:reference` | 840 comparisons with the SQLite library bundled with Node.js, plus two-way file and changeset exchange |
| `npm run test:sqllogic` | 8,884 queries and 1,822 setup statements in the five original [SQLLogicTest SELECT suites](https://github.com/gregrahn/sqllogictest/tree/c93ac416f05635ff5cc490009add936d9753d01d/test) |
| `npm run test:crash` | Forced process termination during a dirty write transaction, recovery and a new committed write in both DELETE and WAL modes |
| `npm run test:browser` | A Chrome ESM run with transactions, exact integers, randomness, image exchange and an integrity check |
| `npm run test:package` | Offline tarball installation, strict consumer declarations, example, package exports and both installed commands |
| `npm run benchmark -- 10000` | Prepared inserts, primary key lookups, aggregation and serialization with verified totals |

The direct-file suites use Linux with `flock --fcntl`. The default test run selects these cases when that capability is present. The browser check uses `google-chrome` or the executable named by `CHROME_BIN`. The SQLLogicTest runner verifies five pinned files by checksum. For offline use, pass the directory containing `select1.test` through `select5.test` as `npm run test:sqllogic -- /path/to/test`.

The reference file checks use 512, 4,096 and 65,536 byte pages, UTF-8 and both UTF-16 byte orders, overflow BLOBs, expression indexes and signed 64-bit key boundaries. Each side opens and modifies the other's files. Crash checks cover recovery by this port and by the native reference.
