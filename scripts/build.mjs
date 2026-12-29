import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

rmSync('dist', { force: true, recursive: true });
execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], {
  stdio: 'inherit',
});
// Deeply nested parser jump tables produce megabytes of whitespace in tsc output.
const engine = 'dist/generated/engine.js';
writeFileSync(engine, readFileSync(engine, 'utf8').replace(/^ {24,}/gm, '                        '));
if (existsSync('dist/cli.js')) chmodSync('dist/cli.js', 0o755);
