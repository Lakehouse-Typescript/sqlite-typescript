#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { SQLite, SQLiteError, type Value, type ResultSet } from './index.js';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'sqlite-typescript' ? invokedName : 'sqlite-ts';

const usage = `Usage: ${cliName} [options] [database] [SQL]
  -c SQL         Run a SQL script (repeatable)
  -json          Output one JSON array per result set
  -csv           Output comma-separated rows
  -header        Include column names in list and CSV output
  -separator S   Change the list delimiter (default |)
  -readonly      Open an existing file for reading
  --version      Display the SQLite version (also -version)
  -h, --help     Display this help (also -help)

Example:
  ${cliName} -json -c "SELECT 42 AS answer"

Read SQL from stdin or type .help at the prompt. The default database is :memory:.`;
const commands = `.tables             List tables and views
.schema             Print schema SQL
.mode list|json|csv Change the output format
.headers on|off     Toggle column names
.quit               End the session`;
const output = (s: string) => process.stdout.write(s + '\n');
const jsonValue = (_key: string, value: unknown) => {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex').toUpperCase();
  return value;
};
function cell(value: Value, csv: boolean) {
  const str = String(jsonValue('', value) ?? '');
  return csv && /[",\n\r]/.test(str) ? '"' + str.replaceAll('"', '""') + '"' : str;
}
function failure(err: unknown) {
  process.stderr.write(
    (err instanceof SQLiteError ? err.code + ': ' : '') +
      (err instanceof Error ? err.message : String(err)) +
      '\n',
  );
}
async function main(argv: string[]) {
  let readOnly = false,
    header = false,
    version = false,
    mode = 'list',
    delimiter = '|',
    flags = true;
  const positional: string[] = [],
    scripts: string[] = [];
  const next = (flag: string) => {
    if (!argv.length) throw new Error('Missing value for ' + flag);
    return argv.shift()!;
  };
  while (argv.length) {
    const arg = argv.shift()!;
    if (!flags || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    switch (arg) {
      case '--':
        flags = false;
        break;
      case '-h':
      case '--help':
      case '-help':
        output(usage);
        return;
      case '--version':
      case '-version':
        version = true;
        break;
      case '-json':
      case '--json':
        mode = 'json';
        break;
      case '-csv':
      case '--csv':
        mode = 'csv';
        break;
      case '-header':
      case '--header':
        header = true;
        break;
      case '-separator':
        delimiter = next(arg);
        break;
      case '-readonly':
      case '--readonly':
        readOnly = true;
        break;
      case '-c':
        scripts.push(next(arg));
        break;
      default:
        throw new Error(`Unknown option ${arg}. Run ${cliName} --help for usage.`);
    }
  }
  if (positional.length > 2) throw new Error(usage);
  using db = SQLite.open(version ? ':memory:' : positional[0], { readOnly });
  if (version) {
    output(db.version);
    return;
  }
  if (positional.length === 2) scripts.push(positional[1]);
  function show({ columns, values }: ResultSet) {
    if (mode === 'json') {
      const result = values.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])));
      output(JSON.stringify(result, jsonValue));
    } else {
      const write = (row: Value[]) =>
        output(row.map((v) => cell(v, mode === 'csv')).join(mode === 'csv' ? ',' : delimiter));
      if (header) write(columns);
      for (const row of values) write(row);
    }
  }
  function execute(sql: string) {
    const text = sql.trim();
    if (text.startsWith('.')) {
      if (text === '.help') output(commands);
      else if (text === '.tables')
        output(
          db
            .all(
              "SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' ORDER BY name",
            )
            .map((r) => r.name)
            .join(' '),
        );
      else if (text === '.schema')
        for (const { sql } of db.all(
          "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid",
        ))
          output(sql + ';');
      else if (/^\.mode (list|csv|json)$/.test(text)) mode = text.slice(6);
      else if (/^\.headers (on|off)$/.test(text)) header = text.endsWith('on');
      else if (text === '.quit' || text === '.exit') return false;
      else throw new Error('Unknown shell command. See .help.');
    } else for (const set of db.execute(sql)) show(set);
    return true;
  }
  if (scripts.length) {
    for (const script of scripts) if (!execute(script)) break;
    return;
  }
  if (!process.stdin.isTTY) {
    const script = readFileSync(0, 'utf8');
    if (!/^\s*\./m.test(script)) {
      execute(script);
      return;
    }
    let pending = '';
    for (const line of script.split(/\r?\n/)) {
      if (!pending.trim() && line.trim().startsWith('.')) {
        if (!execute(line)) return;
      } else {
        pending += line + '\n';
        if (db.complete(pending)) {
          execute(pending);
          pending = '';
        }
      }
    }
    if (pending.trim()) execute(pending);
    return;
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  output('SQLite ' + db.version + '\nType .help for shell commands.');
  let input = '';
  reader.setPrompt('sqlite> ');
  reader.prompt();
  try {
    for await (const line of reader) {
      input += line + '\n';
      if (!input.trim() || input.trimStart().startsWith('.') || db.complete(input)) {
        try {
          if (!execute(input)) break;
        } catch (error) {
          failure(error);
        }
        input = '';
      }
      reader.setPrompt(input ? '   ...> ' : 'sqlite> ');
      reader.prompt();
    }
  } finally {
    reader.close();
  }
}
main(process.argv.slice(2)).catch((error) => {
  failure(error);
  process.exitCode = 1;
});
