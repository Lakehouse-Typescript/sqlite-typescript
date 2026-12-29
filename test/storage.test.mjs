import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SQLite } from 'sqlite-typescript';
const disk = test.skip;
const canLock =
  process.platform === 'linux' &&
  spawnSync('flock', ['--help'], { encoding: 'utf8' }).stdout?.includes('--fcntl');
const fileTest = canLock ? test : disk;
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-ts-'));
  const open = [];
  t.after(() => {
    for (const db of open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path: join(dir, 'main.db'),
    open(source, options) {
      const db = new SQLite(source, options);
      open.push(db);
      return db;
    },
  };
}
test('self-contained images support repeated import, growth, read-only and malformed data', (t) => {
  const { open } = temp(t);
  const db = open();
  db.exec("create table t(id integer primary key,s text,b blob);insert into t values (1,'ü',x'0102');");
  const image = db.serialize();
  assert.equal(Buffer.from(image.subarray(0, 16)).toString(), 'SQLite format 3\0');
  const copy = open(image);
  const reader = open(image, { readOnly: true });
  image.fill(0);
  copy.exec("insert into t values (2,'later',zeroblob(3100000))");
  assert.equal(copy.get('select sum(length(b)) n from t').n, 3100002);
  const back = open(copy.serialize());
  assert.equal(back.get('pragma integrity_check').integrity_check, 'ok');
  assert.equal(back.get('select count(*) n from t').n, 2);
  for (const original of [db, reader])
    assert.deepEqual(original.all('select * from t'), [{ id: 1, s: 'ü', b: Uint8Array.of(1, 2) }]);
  assert.throws(() => reader.exec('drop table t'), { primaryCode: 'SQLITE_READONLY' });
  assert.throws(() => reader.exec('pragma query_only=off'), { code: 'SQLITE_AUTH' });
  assert.throws(() => open(Uint8Array.of(1, 2, 3)), { code: 'SQLITE_NOTADB' });
  assert.throws(() => open(copy.serialize().slice(0, 5000)), /malformed|disk|database/);
});
fileTest('durable files, backups, explicit read-only and application data', (t) => {
  const { path, open } = temp(t);
  assert.throws(() => open(path, { create: false }), { code: 'SQLITE_CANTOPEN' });
  assert.equal(existsSync(path), false);
  const db = open(path);
  db.exec("pragma application_id=12345;create table t(x);insert into t values('hello');");
  db.backup(path + '.bak');
  assert.throws(() => db.backup(path + '.bak'), { code: 'EEXIST' });
  db.exec("begin;insert into t values('discard')");
  assert.throws(() => db.backup(path + '.bad'), { code: 'SQLITE_MISUSE' });
  db.close();
  for (const file of [path, path + '.bak']) {
    const reader = open(file, { readOnly: true });
    assert.deepEqual(reader.all('select * from t'), [{ x: 'hello' }]);
    assert.equal(reader.get('pragma application_id').application_id, 12345);
    assert.throws(() => reader.run('delete from t'), { primaryCode: 'SQLITE_READONLY' });
    reader.close();
  }
  writeFileSync(path, 'ordinary text');
  assert.throws(() => open(path), { code: 'SQLITE_NOTADB' });
  assert.equal(readFileSync(path, 'utf8'), 'ordinary text');
});
fileTest('rollback journal isolation, busy retry, and a stale path', (t) => {
  const { path, open } = temp(t);
  const a = open(path),
    b = open(path);
  a.exec('create table t(x);insert into t values(1)');
  a.exec('begin immediate;insert into t values(2)');
  assert.deepEqual(b.all('select * from t'), [{ x: 1 }]);
  assert.throws(() => b.exec('begin immediate'), { code: 'SQLITE_BUSY' });
  b.exec('begin;select * from t');
  assert.throws(() => a.exec('commit'), { code: 'SQLITE_BUSY' });
  b.exec('commit');
  a.exec('commit');
  assert.deepEqual(b.all('select * from t'), [{ x: 1 }, { x: 2 }]);
  b.close();
  renameSync(path, path + '.moved');
  assert.throws(() => a.run('delete from t'), { code: 'SQLITE_READONLY_DBMOVED' });
  a.close();
  assert.deepEqual(open(path + '.moved').all('select * from t'), [{ x: 1 }, { x: 2 }]);
});
fileTest('WAL readers retain their snapshots through commits, checkpoint and reuse', (t) => {
  const { path, open } = temp(t);
  const a = open(path);
  assert.equal(a.get('pragma journal_mode=wal').journal_mode, 'wal');
  a.exec(
    "pragma wal_autocheckpoint=0; create table t(k integer primary key,v text); insert into t values(1,'a')",
  );
  const b = open(path),
    ro = open(path, { readOnly: true });
  b.exec('begin');
  assert.deepEqual(b.all('select * from t'), [{ k: 1, v: 'a' }]);
  a.run("insert into t values(2,'b')");
  assert.equal(ro.get('select count(*) n from t').n, 2);
  assert.deepEqual(b.all('select * from t'), [{ k: 1, v: 'a' }]);
  assert.throws(() => b.run("insert into t values(3,'c')"), { primaryCode: 'SQLITE_BUSY' });
  assert.equal(a.get('pragma wal_checkpoint(truncate)').busy, 1);
  b.exec('rollback');
  b.run("update t set v='B' where k=2");
  assert.equal(a.get('select v from t where k=2').v, 'B');
  assert.equal(open(a.serialize()).get('select v from t where k=2').v, 'B');
  assert.equal(a.get('pragma wal_checkpoint(truncate)').busy, 0);
  assert.equal(b.get('pragma integrity_check').integrity_check, 'ok');
  ro.close();
  a.close();
  b.close();
  const fresh = open(path, { readOnly: true });
  assert.deepEqual(fresh.all('select * from t order by k'), [
    { k: 1, v: 'a' },
    { k: 2, v: 'B' },
  ]);
  fresh.close();
  assert.equal(open(path).get('pragma journal_mode=delete').journal_mode, 'delete');
});
fileTest('WAL index follows reentrant reads on peer connections and cursor switches', (t) => {
  const { path, open } = temp(t);
  const a = open(path);
  a.exec(
    'pragma journal_mode=wal; create table t(x integer primary key);insert into t values(1),(2),(3)',
  );
  const b = open(path);
  a.function('count_peer', () => b.get('select count(*) n from t').n);
  const cursor = a.iterate('select x,count_peer() as n from t order by x');
  assert.equal(cursor.next().value.n, 3);
  b.run('insert into t values(4)');
  assert.deepEqual(
    [...cursor],
    [
      { x: 2, n: 4 },
      { x: 3, n: 4 },
    ],
  );
  assert.equal(a.get('select count(*) n from t').n, 4);
});
fileTest('ATTACH stays scoped to in-memory databases', (t) => {
  const { open, path } = temp(t);
  const db = open(path);
  db.exec("attach ':memory:' as scratch;create table scratch.t(a);insert into scratch.t values(1)");
  assert.equal(db.get('select a from scratch.t').a, 1);
  assert.throws(() => db.run('attach ? as other', path + '.other'), { code: 'SQLITE_CANTOPEN' });
  assert.equal(existsSync(path + '.other'), false);
});
