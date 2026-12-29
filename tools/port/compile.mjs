// Run with the SQLite amalgamation and WASI SDK paths described in tools/port/README.md.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const [sdk, sqlite, output] = process.argv.slice(2);
assert.match(readFileSync(join(sdk, 'VERSION'), 'utf8'), /^27\.0\n/);
for (const [file, expected] of Object.entries({
  'sqlite3.c': 'd16663a4682aed21b2e595c68d94758b94c1efba655636093cf18f12b4c1df5a',
  'sqlite3.h': '40f64c4288bb9ec835d5f8926bfcbb610e715af625d4041a4d82beaaa3945ed6',
}))
  assert.equal(
    createHash('sha256')
      .update(readFileSync(join(sqlite, file)))
      .digest('hex'),
    expected,
    file,
  );
const options = [
  'OS_OTHER=1',
  'THREADSAFE=0',
  'TEMP_STORE=3',
  'DQS=0',
  'DEFAULT_FOREIGN_KEYS=1',
  'DEFAULT_MEMSTATUS=0',
  'OMIT_LOAD_EXTENSION',
  'OMIT_SHARED_CACHE',
  'ENABLE_COLUMN_METADATA',
  'ENABLE_MATH_FUNCTIONS',
  'ENABLE_FTS5',
  'ENABLE_RTREE',
  'ENABLE_DBSTAT_VTAB',
  'ENABLE_STMTVTAB',
  'ENABLE_STAT4',
  'ENABLE_PERCENTILE',
  'ENABLE_PREUPDATE_HOOK',
  'ENABLE_SESSION',
  'ENABLE_SOUNDEX',
  'ENABLE_EXPLAIN_COMMENTS',
  'DEFAULT_WAL_SYNCHRONOUS=1',
  'MAX_MMAP_SIZE=0',
  'DEFAULT_DEFENSIVE=1',
  'TRUSTED_SCHEMA=0',
];
const api = `
  libversion sourceid compileoption_get open_v2 close errmsg errstr extended_errcode
  error_offset extended_result_codes busy_timeout interrupt get_autocommit
  changes64 total_changes64 last_insert_rowid malloc free prepare_v3 step reset finalize
  sql expanded_sql stmt_readonly stmt_busy stmt_status clear_bindings complete
  bind_parameter_count bind_parameter_name bind_parameter_index bind_null bind_text bind_int64 bind_double bind_blob
  column_count column_type column_name column_decltype column_table_name column_origin_name column_database_name
  column_text column_bytes column_int64 column_double column_blob
  serialize deserialize user_data value_type value_int64 value_double value_blob value_bytes value_text
  result_int64 result_null result_double result_blob result_text result_error result_error_nomem
  aggregate_context limit db_status blob_open blob_close blob_read blob_write blob_bytes blob_reopen
  session_create session_attach session_delete session_changeset session_patchset changeset_apply changeset_invert
`
  .trim()
  .split(/\s+/)
  .map((name) =>
    name.startsWith('session_') || name.startsWith('changeset_') ? 'sqlite3' + name : 'sqlite3_' + name,
  );
execFileSync(
  join(sdk, 'bin/clang'),
  [
    '-Os',
    '-fno-inline-functions',
    '-fno-strict-aliasing',
    '-fwrapv',
    '-mexec-model=reactor',
    '-DHAVE_LOCALTIME_R=1',
    ...options.map((value) => '-DSQLITE_' + value),
    '-I',
    sqlite,
    join(sqlite, 'sqlite3.c'),
    join(import.meta.dirname, 'platform.c'),
    '-Wl,--allow-undefined',
    '-Wl,-z,stack-size=1048576',
    '-Wl,--initial-memory=2097152',
    '-Wl,--max-memory=2147483648',
    ...[...api, 'ts_progress', 'ts_function', 'ts_collation', 'ts_apply', 'ts_authorize'].map(
      (name) => '-Wl,--export=' + name,
    ),
    '-o',
    output,
  ],
  { stdio: 'inherit' },
);
