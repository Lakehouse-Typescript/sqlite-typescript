import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { SQLite } from '../dist/index.js';

const dir = mkdtempSync(join(tmpdir(), 'sqlite-ts-reference-'));
const native = new DatabaseSync(':memory:');
const port = SQLite.open(':memory:', { readBigInts: true });
let comparisons = 0;
function oracle(db, sql, params = []) {
  const s = db.prepare(sql);
  s.setReadBigInts(true);
  return s.all(...params).map((r) => ({ ...r }));
}
function compare(sql, params = []) {
  assert.deepEqual(
    port.all(sql, ...params),
    oracle(native, sql, params),
    sql + ' ' + params.map(String).join(','),
  );
  comparisons++;
}
function compareExpressions() {
  const ints = [
    -9223372036854775808n,
    -9007199254740993n,
    -4294967295n,
    -65537n,
    -1n,
    0n,
    1n,
    32n,
    63n,
    64n,
    9007199254740993n,
    9223372036854775807n,
  ];
  let seed = 0x5a17d982bc34120dn;
  const next = () => (seed = BigInt.asIntN(64, seed * 6364136223846793005n + 1442695040888963407n));
  const arithmetic = `SELECT ?1+?2 a,?1-?2 b,?1*?2 c,?1/?2 d,?1%?2 e,?1<<?2 f,?1>>?2 g,
    ?1&?2 h,?1|?2 i,~?1 j,?1<?2 k,?1 IS ?2 l,printf('%lld',?1) m`;
  for (const a of ints) for (const b of ints) compare(arithmetic, [a, b]);
  for (let i = 0; i < 500; i++) compare(arithmetic, [next(), next()]);
  for (const v of [
    ...ints,
    null,
    Number.MIN_VALUE,
    Number.MAX_VALUE,
    0.25,
    -176.55,
    '',
    'λ🍁',
    '013',
    '1.23e-8',
    '∞',
    Uint8Array.of(0, 128, 255),
  ]) {
    compare(
      'SELECT typeof(?1) t, ?1 IS NULL n, cast(?1 as integer) i, cast(?1 as real) f, length(?1) l, hex(?1) h',
      [v],
    );
  }
  for (const sql of [
    "select date('2024-02-29','+1 year','floor') a,strftime('%Y-%m-%d %H:%M:%f','2000-01-01 01:02:03.125') b,unixepoch('2025-01-01') c",
    "select json_object('orders',json_array(1,'ä',null)) j,json_extract(jsonb('[1,2,3]'),'$[#-1]') n",
    'select key,value,type from json_each(\'[1,2.5,true,false,null,"a"]\') order by key',
    "select quote(x'000102') b, substr('δ🦊',2,1) s, replace('été','é','e') r, instr('abc','c') n",
    'with recursive x(n) as (values(1) union all select n+1 from x where n<200) select sum(n) filter(where n%2=0) s,avg(n) a from x',
  ])
    compare(sql);
}
function compareQueries() {
  const schema = `CREATE TABLE orders(id INTEGER PRIMARY KEY, region TEXT COLLATE NOCASE, amount INTEGER, doc TEXT, cents INTEGER AS (amount*100) STORED);
    CREATE INDEX amount_idx ON orders(region,amount DESC) WHERE amount IS NOT NULL;
    CREATE TABLE audit(id INTEGER,previous INTEGER);
    CREATE TRIGGER updated AFTER UPDATE ON orders BEGIN INSERT INTO audit VALUES (old.id,old.amount); END;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<150)
    INSERT INTO orders(id,region,amount,doc) SELECT i, CASE i%4 WHEN 0 THEN 'oslo' WHEN 1 THEN 'Paris' WHEN 2 THEN 'Oslo' END,
    CASE WHEN i%7<>0 THEN (i*19)%53 END,json_object('id',i) FROM ids;`;
  native.exec(schema);
  port.exec(schema);
  for (let i = 1; i <= 80; i++) {
    compare(
      'insert into orders(id,amount) values(?1,?2) on conflict(id) do update set amount=excluded.amount returning id,cents',
      [BigInt(i), BigInt(3 * i)],
    );
    compare(
      `select id,amount,region,cents,
       row_number() over w as r,lag(amount) over w as prev,
       sum(amount) over (partition by region order by id rows between 2 preceding and current row) as subtotal
       from orders where id between ?1 and ?1+12 window w as(partition by region order by id) order by id`,
      [BigInt(i)],
    );
  }
  for (const sql of [
    'select * from audit order by id',
    'select lower(region) r,count(*) n,sum(amount) s,min(id) first_id from orders group by lower(region) order by r',
    'select a.id,a.amount,b.previous from orders a left join audit b using(id) where a.amount is not null order by a.id',
    'select id,doc from orders where amount in (select previous from audit) order by id',
    'select region,count(distinct amount) n from orders group by region having count(*)>1 order by region',
    'select * from orders where amount between 20 and 30 order by region,amount,id limit 10 offset 3',
    'pragma integrity_check',
  ])
    compare(sql);
}
function fileRoundTrip(page, encoding) {
  const file = join(dir, 'orders-' + page + '.db');
  const init = new DatabaseSync(file);
  try {
    init.exec(`pragma page_size=${page}; pragma encoding='${encoding}'; pragma auto_vacuum=full;
      create table data(k integer primary key,v text unique,payload blob) without rowid;
      create index by_len on data(length(v),k);
      insert into data values(-9223372036854775808,'héllo 🌲',zeroblob(180000)),(9223372036854775807,'世界',x'00ff');
      pragma user_version=5;`);
  } finally {
    init.close();
  }
  const db = SQLite.open(file);
  try {
    assert.equal(db.get('pragma page_size').page_size, page);
    assert.equal(db.get('pragma user_version').user_version, 5);
    assert.equal(db.get('select v from data order by k').v, 'héllo 🌲');
    db.transaction(() => {
      db.run('update data set v=? where k=?', 'Été', -9223372036854775808n);
      db.run('insert into data values(?,?,?)', 0, '서울', new Uint8Array(72000).fill(241));
    });
    assert.equal(db.get('pragma integrity_check').integrity_check, 'ok');
    writeFileSync(file + '.image', db.serialize());
  } finally {
    db.close();
  }
  for (const dest of [file, file + '.image']) {
    const check = new DatabaseSync(dest);
    try {
      assert.deepEqual(
        oracle(check, 'select k,v,length(payload) n,hex(substr(payload,1,2)) h from data order by k'),
        [
          { k: -9223372036854775808n, v: 'Été', n: 180000n, h: '0000' },
          { k: 0n, v: '서울', n: 72000n, h: 'F1F1' },
          { k: 9223372036854775807n, v: '世界', n: 2n, h: '00FF' },
        ],
      );
      assert.equal(check.prepare('pragma integrity_check').get().integrity_check, 'ok');
      check.exec('delete from data where k=0');
    } finally {
      check.close();
    }
    const after = SQLite.deserialize(readFileSync(dest));
    try {
      assert.equal(after.get('select count(*) n from data').n, 2);
    } finally {
      after.close();
    }
  }
}
function sessions() {
  const schema = 'create table sync(k integer primary key, data blob)';
  native.exec(schema);
  port.exec(schema);
  const a = native.createSession({ table: 'sync' }),
    b = port.createSession('sync');
  try {
    native.exec("insert into sync values(9223372036854775807,x'00ff')");
    port.applyChangeset(a.changeset());
    assert.deepEqual(b.changeset(), a.changeset());
    b.close();
    const update = port.createSession('sync');
    try {
      port.exec("update sync set data=x'ffff' where k=9223372036854775807");
      assert.equal(native.applyChangeset(update.changeset()), true);
      compare('select * from sync');
    } finally {
      update.close();
    }
  } finally {
    a.close();
  }
}
try {
  compareExpressions();
  compareQueries();
  sessions();
  for (const [page, encoding] of [
    [512, 'UTF-8'],
    [4096, 'UTF-16le'],
    [65536, 'UTF-16be'],
  ])
    fileRoundTrip(page, encoding);
  console.log(
    comparisons,
    'SQL comparisons against SQLite',
    native.prepare('select sqlite_version() v').get().v,
    'passed. Three page sizes, three text encodings, two-way file and changeset exchange passed.',
  );
} finally {
  native.close();
  port.close();
  rmSync(dir, { recursive: true, force: true });
}
