// Run `npm run demo` from the repository root.

import { SQLite } from 'sqlite-typescript';

const db = SQLite.open();
try {
  db.exec(`CREATE TABLE orders(
    id INTEGER PRIMARY KEY, city TEXT NOT NULL, cents INTEGER CHECK (cents >= 0)
  ) STRICT`);
  const insert = db.prepare('INSERT INTO orders(city, cents) VALUES (?, ?)');
  db.transaction(() => {
    insert.run('Oslo', 1200);
    insert.run('Paris', 2100);
    insert.run('Oslo', 1400);
  });
  insert.close();

  const minimum = 2000;
  const { rows } = db.sql`
    SELECT city, sum(cents) AS total
    FROM orders GROUP BY city
    HAVING total >= ${minimum}
    ORDER BY total DESC`;
  for (const { city, total } of rows) console.log(city, total);
} finally {
  db.close();
}
