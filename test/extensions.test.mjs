import test from 'node:test';
import assert from 'node:assert/strict';
import { SQLite } from 'sqlite-typescript';

function open(t, options) {
  const db = SQLite.open(':memory:', options);
  t.after(() => db.close());
  return db;
}
test('custom functions bind all value classes and surface callback failures', (t) => {
  const db = open(t);
  db.function('identity', (x) => x, { deterministic: true });
  for (const v of [42, 1.5, null, 'n\0a', 9223372036854775807n, Uint8Array.of(0, 9), new Uint8Array()])
    assert.deepEqual(db.get('select identity(?) i', v).i, v);
  db.function('sum_all', (...xs) => xs.reduce((a, b) => a + b, 0), { arity: -1 });
  assert.equal(db.get('select sum_all(1,2,3,4) i').i, 10);
  const err = new RangeError('wrong amount');
  db.function('fail', () => {
    throw err;
  });
  assert.throws(
    () => db.get('select fail()'),
    (e) => e === err,
  );
  db.function('recurse', () => db.get('select 1').a);
  assert.throws(() => db.get('select recurse()'), { code: 'SQLITE_MISUSE' });
  assert.equal(db.get('select identity(7) i').i, 7);
  db.function('identity', (x) => x + 1);
  assert.equal(db.get('select identity(7) i').i, 8);
});
test('aggregates isolate groups, empty sets and sliding windows', (t) => {
  const db = open(t);
  db.exec("create table t(g,n);insert into t values('a',1),('a',2),('b',4),('b',8)");
  db.aggregate('js_sum', {
    start: () => 0,
    step: (state, x) => state + x,
    inverse: (state, x) => state - x,
    result: (s) => s,
  });
  assert.deepEqual(db.all('select g,js_sum(n) total from t group by g order by g'), [
    { g: 'a', total: 3 },
    { g: 'b', total: 12 },
  ]);
  assert.equal(db.get('select js_sum(n) total from t where 0').total, 0);
  assert.deepEqual(
    db.all('select js_sum(n) over (order by n rows 1 preceding) total from t').map((r) => r.total),
    [1, 3, 6, 12],
  );
  db.aggregate('collect', { start: () => [], step: (s, v) => [...s, v], result: (s) => s.join(',') });
  assert.equal(db.get('select collect(n order by n desc) x from t').x, '8,4,2,1');
});
test('custom collation can back a unique index', (t) => {
  const db = open(t);
  db.collation('ascii_fold', (a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en'));
  db.exec("create table t(x text collate ascii_fold unique);insert into t values('B'),('a')");
  assert.throws(() => db.run("insert into t values('A')"), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
  assert.deepEqual(db.all('select x from t order by x'), [{ x: 'a' }, { x: 'B' }]);
});
test('progress handlers interrupt work and preserve callback exceptions', (t) => {
  const db = open(t);
  const sql =
    'with recursive n(i) as (values(1) union all select i+1 from n where i<100000) select sum(i) from n';
  let calls = 0;
  db.setProgressHandler(100, () => ++calls >= 5);
  assert.throws(() => db.get(sql), { code: 'SQLITE_INTERRUPT' });
  assert.equal(calls, 5);
  db.setProgressHandler(10, () => {
    throw new Error('cancelled');
  });
  assert.throws(() => db.get(sql), /cancelled/);
  db.setProgressHandler(0);
  assert.equal(db.get('select 42 n').n, 42);
});
test('incremental blob writes stay bounded, can reopen and roll back', (t) => {
  const db = open(t);
  db.exec('create table files(data blob);insert into files values(zeroblob(8)),(zeroblob(12))');
  const handle = db.openBlob('files', 'data', 1, true);
  handle.write(Uint8Array.of(1, 2, 3), 4);
  assert.deepEqual(handle.read(3, 4), Uint8Array.of(0, 1, 2, 3));
  assert.throws(() => handle.write(Uint8Array.of(7), 8), RangeError);
  handle.reopen(2);
  assert.equal(handle.size, 12);
  handle.close();
  assert.throws(() => handle.read(), { code: 'SQLITE_MISUSE' });
  const reader = db.openBlob('files', 'data', 1);
  assert.throws(() => reader.write(Uint8Array.of(1)), { primaryCode: 'SQLITE_READONLY' });
  reader.close();
  assert.throws(
    () =>
      db.transaction(() => {
        const writer = db.openBlob('files', 'data', 1, true);
        writer.write(Uint8Array.of(7));
        writer.close();
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(db.get('select hex(data) v from files where rowid=1').v, '0000000001020300');
});
test('native changesets, inverse, patchsets and conflict handling', (t) => {
  const from = open(t),
    to = open(t);
  const schema =
    "create table t(id integer primary key,name text); insert into t values(1,'old'),(2,'gone');create table other(n primary key)";
  from.exec(schema);
  to.exec(schema);
  const session = from.createSession('t');
  from.exec(
    "update t set name='revised' where id=1;delete from t where id=2;insert into t values(3,'new');insert into other values(5)",
  );
  const changes = session.changeset(),
    patch = session.patchset();
  session.close();
  assert.throws(() => session.changeset(), { code: 'SQLITE_MISUSE' });
  const rows = (db) => db.all('select * from t order by id');
  to.applyChangeset(changes);
  assert.deepEqual(rows(to), rows(from));
  assert.deepEqual(to.all('select * from other'), []);
  to.applyChangeset(to.invertChangeset(changes));
  assert.deepEqual(rows(to), [
    { id: 1, name: 'old' },
    { id: 2, name: 'gone' },
  ]);
  to.applyChangeset(patch);
  assert.deepEqual(rows(to), rows(from));
  const target = open(t);
  target.exec(schema);
  target.exec("insert into t values(3,'local')");
  assert.throws(() => target.applyChangeset(changes), { primaryCode: 'SQLITE_ABORT' });
  assert.deepEqual(
    rows(target).map((r) => r.name),
    ['old', 'gone', 'local'],
  );
  const conflicts = [];
  target.applyChangeset(changes, (reason) => {
    conflicts.push(reason);
    return 'replace';
  });
  assert.deepEqual(conflicts, ['conflict']);
  assert.deepEqual(rows(target), rows(from));
});
test('FTS5, R-tree, JSON, generated columns, percentiles and planner statistics', (t) => {
  const db = open(t);
  db.exec(`create virtual table docs using fts5(title, body, tokenize='porter');
    insert into docs values('Coffee','freshly roasted beans'),('Tea','green leaves');
    create virtual table boxes using rtree(id,x0,x1,y0,y1);
    insert into boxes values(1,0,2,0,2),(2,100,102,100,102);
    create table orders(j text, price real generated always as (j->>'$.price') stored) strict;
    insert into orders(j) values('{"price":25}'),('{"price":10}'),('{"price":50}');
    create index orders_price on orders(price); analyze;`);
  assert.equal(
    db.get("select highlight(docs,1,'<','>') result from docs where docs match 'roast'").result,
    'freshly <roasted> beans',
  );
  assert.deepEqual(db.all('select id from boxes where x1>=1 and x0<=3 and y0<=3 and y1>=1'), [
    { id: 1 },
  ]);
  assert.deepEqual(db.get('select median(price) m,percentile_cont(price,0.75) p from orders'), {
    m: 25,
    p: 37.5,
  });
  assert.equal(db.get("select count(*) n from dbstat where name='orders_price'").n, 1);
  assert.equal(db.get('pragma integrity_check').integrity_check, 'ok');
});
