import test from 'node:test';
import assert from 'node:assert/strict';
import SQLite, { Database, SQLiteError, isSQLiteError, resultCodeName } from 'sqlite-typescript';
import { SQLiteError as SubpathError } from 'sqlite-typescript/errors';

function database(t, options) {
  const db = Database.open(':memory:', options);
  t.after(() => db.close());
  return db;
}

test('public exports, SQL version, metadata and empty result sets', (t) => {
  const db = database(t);
  assert.equal(Database, SQLite);
  assert.equal(SQLiteError, SubpathError);
  assert.equal(db.version, '3.55.0');
  assert.equal(db.get('select sqlite_source_id() id').id, db.sourceId);
  assert.deepEqual(db.query('select 1 x where false'), {
    columns: ['x'],
    rows: [],
    changes: 0,
    lastInsertRowid: 0,
  });
  assert.equal(db.get('select 1 where false'), undefined);
  db.exec('create table person(id integer primary key, name text)');
  const st = db.prepare(
    'select name as person_name, upper(name) as shout from person where id=:id; -- tail',
  );
  assert.equal(st.readOnly, true);
  assert.deepEqual(st.parameters, [':id']);
  assert.deepEqual(st.columns(), [
    { name: 'person_name', database: 'main', table: 'person', column: 'name', type: 'TEXT' },
    { name: 'shout', database: null, table: null, column: null, type: null },
  ]);
  assert.match(st.sql, /select name/);
  assert.match(st.expandedSQL({ id: 4 }), /id=4/);
});
test('scripts parse comments, semicolons, Unicode and trigger bodies', (t) => {
  const db = database(t);
  const sql = `CREATE TABLE logs(msg); CREATE TABLE t(id INTEGER PRIMARY KEY);
   CREATE TRIGGER echo AFTER INSERT ON t BEGIN
     INSERT INTO logs VALUES ('¡Hola;'); /* ; */
     INSERT INTO logs VALUES (NEW.id);
   END;
   INSERT INTO t DEFAULT VALUES; -- comment ;\n
   SELECT msg FROM logs; SELECT 1 AS x, 2 AS x; SELECT 3 WHERE false;`;
  assert.equal(db.complete(sql), true);
  assert.equal(db.complete("select 'unfinished;"), false);
  assert.deepEqual(db.execute(sql), [
    { columns: ['msg'], values: [['¡Hola;'], [1]] },
    { columns: ['x', 'x'], values: [[1, 2]] },
    { columns: ['3'], values: [] },
  ]);
  assert.equal(db.prepare("select ';'; ; /* extra */ -- end").values()[0][0], ';');
  assert.throws(() => db.prepare('select 1; drop table logs;'), { code: 'SQLITE_MISUSE' });
  assert.throws(() => db.prepare('-- empty'), { code: 'SQLITE_MISUSE' });
  assert.throws(() => db.exec('select 1\0; select 2'), TypeError);
  assert.equal(db.get('select count(*) n from logs').n, 2);
});
test('bindings are exact, reusable and separate from SQL text', (t) => {
  const db = database(t);
  db.exec('create table q(id integer primary key, s text unique, b blob)');
  const add = db.prepare('insert into q(s,b) values(:s,@b)');
  const value = "'); drop table q; --";
  assert.deepEqual(add.run({ s: value, b: Uint8Array.of(0, 255) }), { lastInsertRowid: 1, changes: 1 });
  assert.deepEqual(add.run({ ':s': '☃\0🌍', '@b': new Uint8Array() }), {
    lastInsertRowid: 2,
    changes: 1,
  });
  for (const bad of [{ s: 'missing' }, { s: 'extra', b: null, x: 1 }, [], ['short'], [1, 2, 3]])
    assert.throws(() => add.run(bad), { code: 'SQLITE_RANGE' });
  assert.throws(() => add.run([undefined, null]), TypeError);
  assert.throws(() => add.run([123, 1n << 63n]), RangeError);
  assert.equal(add.run(['ok', null]).changes, 1);
  assert.deepEqual(db.sql`select s,b from q where s=${value}`.rows, [
    { s: value, b: Uint8Array.of(0, 255) },
  ]);
  const row = db.get('select s,b,typeof(b) t from q where id=?', [2]);
  assert.deepEqual(row, { s: '☃\0🌍', b: new Uint8Array(), t: 'blob' });
  assert.deepEqual(db.get('select ?2 as b,?1 as a', 1, 2), { b: 2, a: 1 });
  assert.deepEqual(db.get('select $name as a, $name as b', { name: 'value' }), {
    a: 'value',
    b: 'value',
  });
  assert.throws(() => db.get('select :id,@id', { id: 1 }), /Ambiguous/);
  assert.deepEqual(db.get('select :id a,@id b', { ':id': 1, '@id': 2 }), { a: 1, b: 2 });
  assert.equal(db.get('select ? as x', true).x, 1);
  assert.equal(db.get('select ? as x', null).x, null);
  assert.equal(db.get('select ? as x', NaN).x, null);
  assert.deepEqual(db.prepare('select ? a, ? a').values([1.25, 4]), [[1.25, 4]]);
});
test('exact int64, safe integer mode and blob ownership', (t) => {
  const db = database(t);
  db.exec('create table data(id integer primary key,v blob)');
  for (const n of [-(1n << 63n), -9007199254740992n, 9007199254740992n, (1n << 63n) - 1n]) {
    const value = Uint8Array.of(0x61, 0, 0xff);
    assert.equal(db.run('insert into data values(?,?)', n, value).lastInsertRowid, n);
    value.fill(7);
    const read = db.get('select * from data where id=?', n);
    assert.deepEqual(read, { id: n, v: Uint8Array.of(97, 0, 255) });
    read.v.fill(3);
    assert.equal(db.get('select hex(v) v from data where id=?', n).v, '6100FF');
  }
  const big = database(t, { readBigInts: true });
  assert.deepEqual(big.get('select 42 n, 42.0 f, null x'), { n: 42n, f: 42, x: null });
  assert.equal(big.run('create table x(i)').lastInsertRowid, 0n);
  assert.equal(big.run('insert into x values(5)').lastInsertRowid, 1n);
  assert.equal(big.totalChanges, 1n);
});
test('column names stay data, including prototype keys and duplicate names', (t) => {
  const db = database(t);
  const row = db.get("select 1 as __proto__, 'x' as constructor, 3 as val, 4 as val");
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.equal(Object.hasOwn(row, '__proto__'), true);
  assert.equal(row.__proto__, 1);
  assert.equal(row.constructor, 'x');
  assert.equal(row.val, 4);
});
test('iterator cleanup, schema invalidation, and deterministic disposal', (t) => {
  const db = database(t);
  db.exec('create table t(a); insert into t values(1),(2),(3)');
  const st = db.prepare('select * from t order by a');
  const iter = st.iterate();
  assert.deepEqual(iter.next().value, { a: 1 });
  assert.throws(() => st.run(), /active iterator/);
  iter.return();
  assert.equal(st.busy, false);
  for (const row of st.iterate()) {
    assert.equal(row.a, 1);
    break;
  }
  db.exec('alter table t add column b default 7');
  assert.deepEqual(st.get(), { a: 1, b: 7 });
  const cursor = st.iterate();
  cursor.next();
  db.close();
  assert.equal(cursor.next().done, true);
  assert.equal(st.finalized, true);
  st.finalize();
  db.close();
  assert.throws(() => db.all('select 1'), { code: 'SQLITE_MISUSE' });
  assert.throws(() => st.get(), { code: 'SQLITE_MISUSE' });
});
test('extended error names, UTF-8 offsets and reusable failed statements', (t) => {
  const db = database(t);
  db.exec('create table t(i integer not null unique check(i>0)) strict');
  const st = db.prepare('insert into t values(?)');
  st.run(1);
  for (const [arg, type] of [
    [1, 'UNIQUE'],
    [null, 'NOTNULL'],
    [-2, 'CHECK'],
    ['bad', 'DATATYPE'],
  ]) {
    assert.throws(
      () => st.run(arg),
      (e) =>
        isSQLiteError(e) &&
        e.code === 'SQLITE_CONSTRAINT_' + type &&
        e.primaryCode === 'SQLITE_CONSTRAINT' &&
        resultCodeName(e.errcode) === e.code,
    );
  }
  assert.equal(st.run(2).changes, 1);
  assert.equal(db.run('insert or ignore into t values(2)').changes, 0);
  assert.equal(db.run('create index positive on t(i) where i>0').changes, 0);
  const bad = "select '🍁'; select 1 as a unexpected";
  assert.throws(
    () => db.exec(bad),
    (e) =>
      e.offset === Buffer.byteLength(bad.slice(0, bad.indexOf('unexpected'))) &&
      e.code === 'SQLITE_ERROR',
  );
});

test('prepared reads track schema changes, empty results and resets independently of returned metadata', (t) => {
  const db = database(t, { readBigInts: true });
  const id = 9007199254740993n;
  db.exec('CREATE TABLE readings(id INTEGER PRIMARY KEY, note TEXT) STRICT');
  db.run('INSERT INTO readings VALUES (?, ?)', id, '\uFEFFcold\0chain');
  const st = db.prepare('SELECT * FROM readings WHERE id=?');
  const first = st.query(id);
  first.columns[0] = 'changed';
  assert.deepEqual(st.get(id), { id, note: '\uFEFFcold\0chain' });
  db.exec('ALTER TABLE readings RENAME COLUMN note TO label');
  assert.deepEqual(st.query(0n).columns, ['id', 'label']);
  assert.deepEqual(st.get(id), { id, label: '\uFEFFcold\0chain' });
  assert.ok(st.stats(true).reprepares);
  db.exec("ALTER TABLE readings ADD COLUMN payload BLOB DEFAULT x'00FF'");
  assert.deepEqual(st.values(id), [[id, '\uFEFFcold\0chain', Uint8Array.of(0, 255)]]);
  assert.deepEqual(st.query(id).columns, ['id', 'label', 'payload']);
  assert.deepEqual(st.get(id), { id, label: '\uFEFFcold\0chain', payload: Uint8Array.of(0, 255) });
});
test('automatic rollback prevents later writes after a caught conflict', (t) => {
  const db = database(t);
  db.exec('create table t(x primary key);insert into t values(1)');
  const prepared = db.prepare('insert into t values(99)');
  assert.throws(
    () =>
      db.transaction(() => {
        db.exec('insert into t values(2)');
        assert.throws(() => db.exec('insert or rollback into t values(1)'), {
          code: 'SQLITE_CONSTRAINT_PRIMARYKEY',
        });
        assert.throws(() => prepared.run(), { code: 'SQLITE_ABORT_ROLLBACK' });
        db.exec('insert into t values(3)');
      }),
    { code: 'SQLITE_ABORT_ROLLBACK' },
  );
  assert.deepEqual(db.all('select * from t'), [{ x: 1 }]);
  assert.equal(db.inTransaction, false);
});
test('nested transactions roll back to savepoints, including deferred foreign key failures', (t) => {
  const db = database(t);
  db.exec(
    'create table p(id integer primary key); create table c(pid references p(id) deferrable initially deferred);',
  );
  assert.throws(() => db.transaction(() => db.run('insert into c values(1)')), {
    code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  });
  assert.equal(db.inTransaction, false);
  const commit = db.prepare('COMMIT');
  assert.equal(
    db.transaction((cx) => {
      cx.exec('insert into c values(1)');
      assert.throws(
        () =>
          cx.transaction(() => {
            cx.exec('insert into p values(2)');
            throw Error('inner');
          }),
        /inner/,
      );
      assert.throws(() => commit.run(), { code: 'SQLITE_AUTH' });
      assert.throws(() => cx.exec('ROLLBACK'), { code: 'SQLITE_AUTH' });
      assert.throws(() => cx.close(), { code: 'SQLITE_MISUSE' });
      return cx.run('insert into p values(1)').changes;
    }, 'immediate'),
    1,
  );
  assert.deepEqual(db.all('select * from p'), [{ id: 1 }]);
  db.exec('begin');
  db.transaction(() => db.exec('insert into p values(3)'));
  db.exec('rollback');
  assert.deepEqual(db.all('select * from p'), [{ id: 1 }]);
  assert.throws(() => db.transaction(async () => db.exec('delete from p')), /synchronous/);
  assert.throws(
    () =>
      db.transaction(() => {
        db.exec('delete from c');
        return Promise.resolve();
      }),
    /synchronous/,
  );
  assert.deepEqual(db.all('select * from c'), [{ pid: 1 }]);
});
test('migrations are ordered, atomic and repeatable', (t) => {
  const db = database(t);
  const v1 = { version: 1, sql: 'create table t(id);insert into t values(1);' };
  assert.throws(() => db.migrate([v1, { version: 2, sql: 'oops' }]), /syntax/);
  assert.equal(db.get('pragma user_version').user_version, 0);
  const plan = [v1, { version: 4, sql: 'alter table t add column done default 0' }];
  assert.equal(db.migrate(plan), 4);
  assert.equal(db.migrate(plan), 4);
  assert.deepEqual(db.all('select * from t'), [{ id: 1, done: 0 }]);
  assert.throws(() => db.migrate([v1, v1]), RangeError);
  assert.throws(() => db.migrate([{ version: 5, sql: 'commit;' }]), { code: 'SQLITE_AUTH' });
  assert.equal(db.get('pragma user_version').user_version, 4);
});
test('runtime limits are per connection and statement counters reset', (t) => {
  const db = database(t);
  const max = db.limit('variables');
  assert(max >= 1000);
  assert.equal(db.limit('variables', 2), max);
  assert.throws(() => db.prepare('select ?,?,?'), /too many SQL variables/);
  assert.equal(db.limit('variables', max), 2);
  assert.throws(() => db.limit('invalid', 1), RangeError);
  db.exec('create table t(x);insert into t values(3),(1),(2)');
  const statement = db.prepare('select x from t order by x');
  statement.all();
  statement.all();
  const stats = statement.stats(true);
  assert.equal(stats.runs, 2);
  assert.equal(stats.sorts, 2);
  assert(stats.vmSteps > 0);
  assert(stats.fullScanSteps > 0);
  assert(stats.memoryBytes > 0);
  assert.equal(statement.stats().runs, 0);
});

test('transaction callbacks preserve the caller’s savepoints across raw and prepared SQL', (t) => {
  const db = database(t);
  db.exec(
    'CREATE TABLE readings(id INTEGER PRIMARY KEY); SAVEPOINT batch; INSERT INTO readings VALUES(1)',
  );
  const release = db.prepare('RELEASE batch');
  const restore = db.prepare('ROLLBACK TO SAVEPOINT "BaTcH"');
  const expected = [{ id: 1 }];
  for (const attempt of [
    () => db.exec('RELEASE batch'),
    () => db.execute('ROLLBACK TO batch'),
    () => release.run(),
    () => restore.values(),
    () => restore.get(),
    () => release.all(),
  ]) {
    assert.throws(
      () =>
        db.transaction(() => {
          db.run('INSERT INTO readings VALUES(2)');
          attempt();
          throw Error('manual operation escaped the callback');
        }),
      { code: 'SQLITE_AUTH' },
    );
    assert.equal(db.inTransaction, true);
    assert.deepEqual(db.all('SELECT * FROM readings'), expected);
  }
  db.transaction(() => {
    db.exec('SAVEPOINT "Batch"; INSERT INTO readings VALUES(2)');
    db.exec('SAVEPOINT BATCH; INSERT INTO readings VALUES(3)');
    restore.run();
    release.run();
    assert.deepEqual(db.all('SELECT * FROM readings'), [...expected, { id: 2 }]);
    assert.throws(() => db.transaction(() => release.run()), { code: 'SQLITE_AUTH' });
    restore.run();
    release.run();
    assert.throws(() => release.run(), { code: 'SQLITE_AUTH' });
  });
  assert.deepEqual(db.all('SELECT * FROM readings'), expected);
  release.run();
  assert.equal(db.inTransaction, false);
});

test('managed savepoints follow successful execution, including shadowed names and changesets', (t) => {
  const db = database(t);
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY); SAVEPOINT original');
  const session = db.createSession('t');
  db.run('INSERT INTO t VALUES(1)');
  const changes = session.changeset();
  session.close();
  db.run('DELETE FROM t');
  const child = db.prepare('SAVEPOINT original');
  const release = db.prepare('RELEASE original');
  db.transaction(() => {
    db.applyChangeset(changes);
    db.exec('EXPLAIN SAVEPOINT original');
    assert.throws(() => release.run(), { code: 'SQLITE_AUTH' });
    child.run();
    db.exec('SAVEPOINT x; INSERT INTO t VALUES(2); ROLLBACK TO original');
    assert.throws(() => db.exec('RELEASE x'), { code: 'SQLITE_AUTH' });
    release.run();
    assert.throws(() => release.run(), { code: 'SQLITE_AUTH' });
    db.exec('SAVEPOINT __sqlite_ts_1; SAVEPOINT __SQLITE_TS_1; INSERT INTO t VALUES(3)');
  });
  assert.deepEqual(db.all('SELECT * FROM t'), [{ id: 1 }, { id: 3 }]);
  assert.throws(() => db.exec('RELEASE __sqlite_ts_1'), /no such savepoint/);
  db.exec('ROLLBACK TO original; RELEASE original');
  assert.deepEqual(db.all('SELECT * FROM t'), []);
});
