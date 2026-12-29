// Local, opt-in compatibility check for the five original SELECT suites.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { SQLite } from '../dist/index.js';
const revision = 'c93ac416f05635ff5cc490009add936d9753d01d';
const checksums = [
  'e93b83d64d06f78aee0e690455b6c604e86ad9a339f77d927a782cefb6b0e1d5',
  'a8ecc3d206c4d4b2cd6a154c18999e558ec97168cd7e327a4369e23aaf31be64',
  'd5c321683bfe903c9be95ebe80a8d23da4d8f4a39193b2087dbc34cb4e137623',
  '155ff6bb9bbf7c2dcf1e5659bb1688dec5dab58126f8dc66d23dcae6df43f59e',
  '049a5d0bf90999c56db2d5880ef28febdc88906526f87069cc96af9f84c99869',
];
async function load(name, hash) {
  const dir = process.argv[2];
  const text = dir
    ? readFileSync(join(dir, name), 'utf8')
    : await fetch(
        'https://raw.githubusercontent.com/gregrahn/sqllogictest/' + revision + '/test/' + name,
      ).then((r) => {
        if (!r.ok) throw Error(r.statusText);
        return r.text();
      });
  assert.equal(createHash('sha256').update(text).digest('hex'), hash, name);
  return text;
}
function verify(db, sql, types, sort, expected) {
  const stmt = db.prepare(sql);
  try {
    assert.equal(stmt.columns().length, types.length, sql);
    const rows = stmt
      .values()
      .map((row) =>
        row.map((v, i) =>
          v === null
            ? 'NULL'
            : types[i] === 'I'
              ? String(Math.trunc(Number(v)))
              : String(v) || '(empty)',
        ),
      );
    if (sort === 'rowsort')
      rows.sort((a, b) => {
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
        return 0;
      });
    const values = rows.flat();
    if (sort === 'valuesort') values.sort();
    if (expected[0]?.includes(' values hashing to ')) {
      const checksum = createHash('md5');
      for (const v of values) checksum.update(v + '\n');
      assert.equal(values.length + ' values hashing to ' + checksum.digest('hex'), expected[0], sql);
    } else assert.deepEqual(values, expected, sql);
  } finally {
    stmt.close();
  }
}
let total = 0;
for (const [i, hash] of checksums.entries()) {
  const name = 'select' + (i + 1) + '.test';
  const text = await load(name, hash);
  let queries = 0,
    statements = 0;
  const db = new SQLite();
  try {
    for (const block of text.trim().split(/\n\s*\n/)) {
      const [header, ...body] = block.split('\n');
      const [command, type, sort] = header.split(/\s+/);
      if (command === 'hash-threshold') continue;
      if (command === 'statement') {
        assert.equal(type, 'ok');
        db.exec(body.join('\n'));
        statements++;
        continue;
      }
      assert.equal(command, 'query', header);
      const split = body.indexOf('----');
      assert(split >= 0);
      verify(db, body.slice(0, split).join('\n'), type, sort, body.slice(split + 1));
      queries++;
    }
    assert.equal(db.get('pragma integrity_check').integrity_check, 'ok');
    total += queries;
    console.log(name, queries, 'queries and', statements, 'statements passed');
  } finally {
    db.close();
  }
}
assert.equal(total, 8884);
