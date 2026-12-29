import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const cwd = mkdtempSync(join(tmpdir(), 'sqlite-ts-consumer-'));
const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
try {
  const [pkg] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cwd], {
      encoding: 'utf8',
    }),
  );
  assert(
    pkg.files.every(({ path }) =>
      /^(dist\/.*\.(js|d\.ts)|examples\/.*\.mjs|package\.json|LICENSE|NOTICE|.*\.md)$/.test(path),
    ),
  );
  assert(pkg.files.some((f) => f.path === 'dist/generated/engine.js'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', [
    'install',
    '--ignore-scripts',
    '--offline',
    '--no-audit',
    '--no-fund',
    './' + pkg.filename,
  ]);
  writeFileSync(
    join(cwd, 'consumer.mts'),
    `
    import SQLite, { Database, type OpenOptions, type RunResult, type Statement, type Value } from 'sqlite-typescript';
    import { SQLiteError } from 'sqlite-typescript/errors';
    const options:OpenOptions={foreignKeys:true};
    const db:Database = SQLite.open(':memory:',options);
    db.exec('create table t(id integer primary key, value text)');
    const result:RunResult=db.run('insert into t values(?,?)',[42,'answer']);
    const pick: Statement<{value:string}> = db.prepare('select value from t where id=:id');
    const value: string | undefined = pick.get({id:42})?.value;
    const data:Value[][]=pick.values(42);
    db.aggregate('total_js', {start:()=>0,step:(n,x)=>n+Number(x),result:n=>n});
    const n:number=db.transaction(conn=>conn.get<{n:number}>('select total_js(id) n from t')!.n);
    if(value!=='answer'||result.changes!==1||data[0][0]!==value||n!==42)throw Error('Wrong results');
    if(false) {
      // @ts-expect-error Date values need explicit conversion
      pick.run(new Date());
      // @ts-expect-error Missing property on typed result
      pick.get(42)?.missing;
    }
    db.close();
    try { pick.get(42); throw Error('Expected closed database error'); }
    catch (err) {if(!(err instanceof SQLiteError))throw err;}
  `,
  );
  run(process.execPath, [
    resolve('node_modules/typescript/bin/tsc'),
    '--module',
    'NodeNext',
    '--target',
    'ES2023',
    '--lib',
    'ES2023,ESNext.Disposable',
    '--strict',
    'consumer.mts',
  ]);
  run(process.execPath, ['consumer.mjs']);
  assert.equal(
    run(process.execPath, ['node_modules/sqlite-typescript/examples/orders.mjs']),
    'Oslo 2600\nParis 2100\n',
  );
  for (const bin of ['sqlite-ts', 'sqlite-typescript'])
    assert.equal(
      run(join(cwd, 'node_modules', '.bin', bin), ['-json', '-c', 'select 42 answer']),
      '[{"answer":42}]\n',
    );
  console.log(
    pkg.filename,
    pkg.size,
    'bytes. Offline install, strict declarations, imports, example and both commands passed.',
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
