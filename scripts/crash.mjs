import assert from 'node:assert/strict';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SQLite } from '../dist/index.js';

const [, self, role, path, mode] = process.argv;
if (role) {
  const writer = role === 'native' ? new DatabaseSync(path) : SQLite.open(path);
  // Dirty more pages than the cache can hold, forcing an actual spill before death.
  writer.exec(`PRAGMA page_size=1024; PRAGMA journal_mode=${mode}; PRAGMA synchronous=FULL;
    PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=4;
    CREATE TABLE orders(id INTEGER PRIMARY KEY, state TEXT, value BLOB);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<250)
    INSERT INTO orders SELECT i,'paid',zeroblob(1600) FROM n;
    BEGIN IMMEDIATE;
    UPDATE orders SET state='refunded',value=randomblob(1600);
    DELETE FROM orders WHERE id % 2 = 0;
    INSERT INTO orders VALUES (500,'incomplete',zeroblob(16000));`);
  process.kill(process.pid, 'SIGKILL');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-ts-crash-'));
  try {
    for (const mode of ['DELETE', 'WAL'])
      for (const [from, to] of [
        ['typescript', 'native'],
        ['native', 'typescript'],
        ['typescript', 'typescript'],
      ]) {
        const file = join(dir, [mode, from, to].join('-') + '.db');
        const run = spawnSync(process.execPath, [self, from, file, mode], {
          encoding: 'utf8',
          timeout: 60000,
        });
        assert.equal(run.signal, 'SIGKILL', run.stderr || run.error?.message);
        assert(statSync(file + (mode === 'WAL' ? '-wal' : '-journal')).size > 1024);
        const db = to === 'native' ? new DatabaseSync(file) : SQLite.open(file);
        try {
          const one = (sql) => (to === 'native' ? { ...db.prepare(sql).get() } : db.get(sql));
          assert.deepEqual(
            one(
              "select count(*) n,sum(id) total,sum(length(value)) bytes,sum(state='paid') paid from orders",
            ),
            { n: 250, total: 31375, bytes: 400000, paid: 250 },
          );
          assert.deepEqual(one('pragma integrity_check'), { integrity_check: 'ok' });
          db.exec("insert into orders values(251,'paid',null)");
        } finally {
          db.close();
        }
        const verify = new DatabaseSync(file);
        try {
          assert.equal(verify.prepare('select count(*) n from orders').get().n, 251);
        } finally {
          verify.close();
        }
        console.log(mode, from, 'to', to, 'recovered');
      }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
