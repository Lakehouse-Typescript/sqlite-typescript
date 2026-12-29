import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { SQLite } from '../dist/index.js';

const count = Number(process.argv[2] ?? 10000);
if (!Number.isSafeInteger(count) || count < 1 || count > 1000000)
  throw new RangeError('Choose a row count from 1 to 1000000');
const db = SQLite.open();
function measure(label, n, work) {
  const start = performance.now();
  const result = work();
  const ms = performance.now() - start;
  console.log(
    label,
    ms.toFixed(1) + ' ms',
    Math.round((1000 * n) / ms).toLocaleString('en-US') + ' rows/s',
  );
  return result;
}
try {
  db.exec(
    'CREATE TABLE orders(id INTEGER PRIMARY KEY,city TEXT,cents INTEGER);CREATE INDEX by_city ON orders(city,cents);',
  );
  const add = db.prepare('INSERT INTO orders VALUES (?,?,?)');
  const one = db.prepare('SELECT cents FROM orders WHERE id=?');
  const populate = (n) =>
    db.transaction(() => {
      for (let i = 1; i <= n; i++) add.run(i, 'city-' + (i % 20), i);
    });
  populate(500);
  for (let i = 1; i <= 500; i++) one.get(i);
  db.exec('DELETE FROM orders');
  measure('Prepared inserts in a transaction', count, () => populate(count));
  const sum = measure('Primary key lookups', count, () => {
    let total = 0;
    for (let i = 1; i <= count; i++) total += one.get(i).cents;
    return total;
  });
  assert.equal(sum, (count * (count + 1)) / 2);
  const rows = measure('Grouped sum', count, () =>
    db.all('SELECT city,sum(cents) total FROM orders GROUP BY city'),
  );
  assert.equal(
    rows.reduce((n, r) => n + r.total, 0),
    sum,
  );
  const image = measure('Serialize', count, () => db.serialize());
  const copy = SQLite.deserialize(image);
  try {
    assert.equal(copy.get('SELECT count(*) n FROM orders').n, count);
  } finally {
    copy.close();
  }
  console.log(count, 'rows verified in', image.length, 'bytes');
} finally {
  db.close();
}
