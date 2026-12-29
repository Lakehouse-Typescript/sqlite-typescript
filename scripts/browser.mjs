import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';

const html = `<!doctype html><meta charset="utf-8"><body>Pending
<script type="module">
import { SQLite } from '/index.js';
try {

  const db = new SQLite();
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, label TEXT);');
  db.transaction(() => db.run('INSERT INTO t VALUES (?,?)', 9223372036854775807n, '海'));
  const copy = SQLite.deserialize(db.serialize());
  const row = copy.get('SELECT id, label, hex(randomblob(4)) nonce FROM t');
  const ok = copy.get('PRAGMA integrity_check').integrity_check;
  db.close(); copy.close();
  document.body.textContent = [row.id, row.label, row.nonce.length, ok].join('|');
} catch (error) { document.body.textContent = String(error.stack || error); }
</script>`;
const server = createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'");
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html;charset=UTF-8');
    return res.end(html);
  }
  if (/^\/(generated\/)?[\w-]+\.js$/.test(req.url)) {
    res.setHeader('Content-Type', 'text/javascript;charset=UTF-8');
    return res.end(readFileSync('dist' + req.url));
  }
  res.writeHead(404);
  res.end();
});
const profile = mkdtempSync(join(tmpdir(), 'sqlite-browser-'));
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { stdout } = await promisify(execFile)(
    process.env.CHROME_BIN ?? 'google-chrome',
    [
      '--headless',
      '--virtual-time-budget=15000',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=' + profile,
      '--dump-dom',
      'http://127.0.0.1:' + server.address().port + '/',
    ],
    { timeout: 60000 },
  );
  assert.match(stdout, /9223372036854775807\|海\|8\|ok/);
  console.log('Browser ESM, int64, transactions, randomness and image round trip passed.');
} finally {
  server.close();
  rmSync(profile, { force: true, recursive: true, maxRetries: 5 });
}
