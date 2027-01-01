# SQLite TypeScript

Run SQLite queries in Node.js or a browser, exchange database files with other SQLite applications, and use the same SQL from a command line.

The package includes a TypeScript port of SQLite 3.55.0. Its parser, query planner, virtual machine, B-trees and pager run as JavaScript. Each connection owns its memory. The package has zero npm runtime dependencies.

Node.js 22.18+ · [Quick start](#try-it-locally) · [Install from source](#install-from-source) · [CLI](#command-line) · [Guide](https://github.com/Lakehouse-Typescript/sqlite-typescript/blob/main/GUIDE.md) · [Features and verification](https://github.com/Lakehouse-Typescript/sqlite-typescript/blob/main/FEATURES.md) · [Orders example](examples/orders.mjs) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Attribution](NOTICE)

## Try it locally

From the checkout, build and try both interfaces.

```sh
npm ci
npm run build
node examples/orders.mjs
node dist/cli.js -json -c "SELECT 40 + 2 AS answer"
```

The example prints `Oslo 2600` and `Paris 2100`. The shell prints `[{"answer":42}]`.

[Install from source](#install-from-source) to use this checkout in another project.

## Query orders

Save this as `orders.mjs` in the project and run `node orders.mjs`.

```js
import { SQLite } from 'sqlite-typescript';

const db = SQLite.open();
try {
  db.exec('CREATE TABLE orders(city TEXT, cents INTEGER) STRICT');
  const insert = db.prepare('INSERT INTO orders VALUES (?, ?)');
  db.transaction(() => {
    insert.run('Oslo', 1200);
    insert.run('Paris', 2100);
    insert.run('Oslo', 1400);
  });
  insert.close();

  const minimum = 2200;
  const report = db.sql`
    SELECT city, sum(cents) AS total
    FROM orders
    GROUP BY city
    HAVING total >= ${minimum}
    ORDER BY total DESC`;
  console.log(report.rows); // [{ city: 'Oslo', total: 2600 }]
} finally {
  db.close();
}
```

The tagged template binds each substitution as a value. Lower `minimum` to `2000` to include Paris. Use `get()` for a single row, `all()` for a list, and `iterate()` to read rows as the engine produces them.

## Keep the database

| Environment | Open a database | Keep the changes |
| --- | --- | --- |
| Node.js and browsers | `SQLite.open()` | Save the `Uint8Array` returned by `db.serialize()` |
| Existing SQLite image | `SQLite.deserialize(bytes)` | Serialize the updated copy |
| Node.js on Linux with `flock --fcntl` | `SQLite.open('shop.db')` | SQLite commits pages and recovers its journal on reopen |

File connections use a Linux open-file-description lock for the lifetime of the shared handle. Open related connections in the same JavaScript context, and close them before handing the file to another writer. See [file handling](GUIDE.md#file-handling) for WAL, snapshots and backups.

## Use the shell

```sh
node dist/cli.js shop.db "CREATE TABLE IF NOT EXISTS notes(body TEXT)"
node dist/cli.js shop.db "INSERT INTO notes VALUES ('hello')"
node dist/cli.js -readonly -header -csv shop.db "SELECT rowid, body FROM notes"
```

With an installed package, use `sqlite-ts` or `sqlite-typescript`. Run the command by itself for an in-memory prompt and type `.help` to list shell commands.

## How it works

A reproducible source translation turns the public-domain [SQLite amalgamation](https://sqlite.org/amalgamation.html) into TypeScript functions and data tables. The repository includes those sources. A normal build runs the TypeScript compiler. The API, file operations, WAL index coordination and shell live in handwritten TypeScript. See the [verification commands](FEATURES.md#verification) and [source notices](THIRD_PARTY_LICENSES.md).

## Command line

The package provides `sqlite-ts`. In a built checkout, run `node dist/cli.js --help` for shell options.

Compare the JSON result above with `node dist/cli.js -csv -header -c "SELECT 40 + 2 AS answer"`. The first CSV line holds the column name and the second holds `42`. Both `-version` and `--version` report the SQLite engine version.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/orders.mjs). Oslo totals 2,600 cents and Paris totals 2,100 cents.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `sqlite-ts`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

From the repository root, install this checkout in a temporary project. The installed `sqlite-ts` command reports its compatibility version.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/sqlite-ts" --version
```
