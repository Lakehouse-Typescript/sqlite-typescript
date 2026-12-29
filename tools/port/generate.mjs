// Translate a fresh compiler output. Only initialized data and ordinary typed
// functions are retained. Consumers need neither the input nor the toolchain.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { readModule } from './read.mjs';
import { emitFunction, signature } from './emit.mjs';

const mod = readModule(readFileSync(process.argv[2]));
const dir = new URL('../../src/generated/', import.meta.url);
mkdirSync(dir, { recursive: true });
const header = '// Generated from SQLite 3.55.0 by tools/port/generate.mjs. See NOTICE.\n';
const api = mod.exports.filter((e) => e.name !== '_initialize');
const entry = (name, type) => '  ' + name + signature(type) + ';';
const code = [
  header,
  "import {intBits, floatBits, longBits, doubleBits, copySign, ctz, clz64, popcount, rotl, rotl64, truncateInt, truncateUint, truncateLong, truncateUlong} from '../runtime.js';",
  "import { initializeData } from './data.js';",
  'export interface Host {',
  ...mod.imports.map((i) => entry(i.name, i.type)),
  '}',
  'export interface Engine {',
  '  readonly bytes: Uint8Array<ArrayBuffer>;',
  '  readonly view: DataView<ArrayBuffer>;',
  '  releaseMemory(): void;',
  ...api.map((e) => entry(e.name, mod.all[e.index].type)),
  '}',
  'export function createEngine(host: Host): Engine {',
  '  const { ' + mod.imports.map((i) => i.name).join(', ') + ' } = host;',
  '  let stackPointer = ' + mod.globals[0].value + ', memoryBase = 0;',
  '  let bytes = new Uint8Array(' + mod.memory.initial + ' * 65536);',
  '  let d = new DataView(bytes.buffer);',
  '  let pagesInUse = bytes.length >>> 16;',
  '  initializeData(bytes);',
  '  function grow(pages: number) {',
  '    const old = pagesInUse;',
  '    const next = old + (pages >>> 0);',
  '    if (next > ' + mod.memory.max + ') return -1;',
  '    if (next <= bytes.length >>> 16) { pagesInUse = next; return old; }',
  '    try {',
  '      const larger = new Uint8Array(Math.min(' +
    mod.memory.max +
    ', Math.max(next, old + (old >>> 1))) * 65536);',
  '      larger.set(bytes);',
  '      bytes = larger;',
  '      d = new DataView(bytes.buffer);',
  '      pagesInUse = next;',
  '      return old;',
  '    } catch { return -1; }',
  '  }',
  '  function copy(dst: number, src: number, count: number) { bytes.copyWithin(dst, src, src + count); }',
  '  function fill(dst: number, value: number, count: number) { bytes.fill(value, dst, dst + count); }',
  ...mod.functions.map((f) => emitFunction(mod, f)),
  '  const table: unknown[] = [null,',
  ...mod.table.map((id) => '    ' + mod.all[id].name + ','),
  '  ];',
  '  _initialize();',
  '  return {',
  '    get bytes() { return bytes; },',
  '    get view() { return d; },',
  '    releaseMemory() { bytes = new Uint8Array(0); d = new DataView(bytes.buffer); },',
  ...api.map((e) => '    ' + e.name + ','),
  '  };',
  '}',
  '',
];
assert.equal(mod.globals.length, 2);
assert.equal(mod.globals[1].value, 0);
assert(api.every((e) => mod.all[e.index].name === e.name));
const data = [
  header,
  '// Read-only data, parser tables, messages and initialized globals.',
  'const chunks: [number, Uint8Array][] = [',
];
for (const { offset, bytes } of mod.data) {
  data.push(
    '  [' + offset + ', Uint8Array.from(atob([',
    bytes
      .toString('base64')
      .match(/.{1,100}/g)
      .map((line) => "    '" + line + "'")
      .join(',\n'),
    "  ].join('')), c => c.charCodeAt(0))],",
  );
}
data.push(
  '];',
  'export function initializeData(bytes: Uint8Array) {',
  '  for (const [offset, chunk] of chunks) bytes.set(chunk, offset);',
  '}',
  '',
);
writeFileSync(new URL('data.ts', dir), data.join('\n'));
writeFileSync(new URL('engine.ts', dir), code.join('\n'));
console.log(
  'Translated ' + mod.functions.length + ' functions and ' + api.length + ' public entry points.',
);
