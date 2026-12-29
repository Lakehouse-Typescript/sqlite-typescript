import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

function cli(args = [], input = '', status = 0) {
  const run = spawnSync(process.execPath, ['dist/cli.js', ...args], {
    encoding: 'utf8',
    input,
    timeout: 30000,
  });
  assert.equal(run.status, status, run.stderr);
  return status ? run.stderr : run.stdout;
}
test('JSON output preserves unsafe integers, blobs, nulls and empty result sets', () => {
  const sql = "select 9223372036854775807 id, x'00ff' AS b, NULL n, '海' city; select 1 where 0;";
  assert.equal(
    cli(['-json', '-c', sql]),
    '[{"id":"9223372036854775807","b":"00FF","n":null,"city":"海"}]\n[]\n',
  );
});
test('CSV quoting, list headers and stdin shell commands', () => {
  assert.equal(
    cli(['-header', '-csv'], "select 'a,b' t, 'x\"y' q, 'a\nb' x, NULL n"),
    't,q,x,n\n"a,b","x""y","a\nb",\n',
  );
  assert.equal(cli(['-separator', '::', '-header', '-c', 'select 1 a,2 b']), 'a::b\n1::2\n');
  assert.equal(
    cli([], 'create table t(x);\n.tables\n.mode json\nselect 1 x;\n.quit\nselect 2;'),
    't\n[{"x":1}]\n',
  );
});
test('CLI reports SQL and option errors to stderr with nonzero exit status', () => {
  assert.match(cli([], 'select * from missing', 1), /SQLITE_ERROR: no such table: missing/);
  assert.match(cli(['--unknown'], '', 1), /Unknown option/);
  assert.match(cli(['-version']), /^3\.55\.0/);
});
test(
  'file remains usable across separate CLI processes',
  {
    skip:
      process.platform !== 'linux' ||
      !spawnSync('flock', ['--help'], { encoding: 'utf8' }).stdout?.includes('--fcntl'),
  },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'sqlite-cli-'));
    try {
      const path = join(root, 'a db.sqlite');
      cli([path, "create table t(x);insert into t values('a');"]);
      assert.equal(cli(['-readonly', path, 'select * from t']), 'a\n');
      assert.match(cli(['-readonly', path, 'drop table t'], '', 1), /SQLITE_READONLY/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
