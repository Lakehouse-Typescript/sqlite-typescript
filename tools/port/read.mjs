// Read the sections used by the pinned compiler. Reject changes to the ABI at generation time.
import assert from 'node:assert/strict';

export class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.index = 0;
  }
  byte() {
    if (this.index >= this.bytes.length) throw new Error('Truncated input');
    return this.bytes[this.index++];
  }
  take(n) {
    const start = this.index;
    this.index += n;
    assert(this.index <= this.bytes.length);
    return this.bytes.subarray(start, this.index);
  }
  uint() {
    let value = 0,
      shift = 0,
      b;
    do {
      b = this.byte();
      value |= (b & 127) << shift;
      shift += 7;
    } while (b & 128);
    return value >>> 0;
  }
  signed() {
    let value = 0n,
      shift = 0n,
      b;
    do {
      b = this.byte();
      value |= BigInt(b & 127) << shift;
      shift += 7n;
    } while (b & 128);
    return b & 64 ? value - (1n << shift) : value;
  }
  string() {
    return this.take(this.uint()).toString();
  }
  array(fn) {
    return Array.from({ length: this.uint() }, fn);
  }
  offset() {
    assert.equal(this.byte(), 0x41);
    const x = Number(this.signed());
    assert.equal(this.byte(), 0x0b);
    return x;
  }
  get more() {
    return this.index < this.bytes.length;
  }
}
export function readModule(bytes) {
  const file = new Reader(bytes);
  assert.equal(file.take(8).toString('hex'), '0061736d01000000');
  const sections = new Map();
  while (file.more) {
    const id = file.byte();
    const part = new Reader(file.take(file.uint()));
    sections.set(id || part.string(), part);
  }
  function vector(id, fn) {
    const part = sections.get(id);
    const list = part.array(() => fn(part));
    assert(!part.more);
    return list;
  }
  const types = vector(1, (r) => {
    assert.equal(r.byte(), 0x60);
    const params = r.array(() => r.byte());
    const result = r.array(() => r.byte());
    assert(result.length <= 1);
    return { params, result: result[0] };
  });
  const imports = vector(2, (r) => {
    assert.equal(r.string(), 'env');
    const name = r.string();
    assert(name.startsWith('host_'), name);
    assert.equal(r.byte(), 0);
    return { name, type: types[r.uint()] };
  });
  const functions = vector(3, (r) => ({ type: types[r.uint()] }));
  const [memory] = vector(5, (r) => {
    assert.equal(r.uint(), 1);
    return { initial: r.uint(), max: r.uint() };
  });
  const globals = vector(6, (r) => {
    assert.equal(r.byte(), 127);
    return { mutable: r.byte(), value: r.offset() };
  });
  const exports = vector(7, (r) => ({ name: r.string(), kind: r.byte(), index: r.uint() })).filter(
    (e) => !e.kind,
  );
  const [table] = vector(9, (r) => {
    assert.equal(r.uint(), 0);
    assert.equal(r.offset(), 1);
    return r.array(() => r.uint());
  });
  const code = vector(10, (r) => r.take(r.uint()));
  const data = vector(11, (r) => {
    assert.equal(r.uint(), 0);
    return { offset: r.offset(), bytes: r.take(r.uint()) };
  });
  const names = sections.get('name'),
    symbols = new Map();
  while (names.more) {
    const id = names.byte(),
      section = new Reader(names.take(names.uint()));
    if (id === 1) section.array(() => symbols.set(section.uint(), section.string()));
  }
  const used = new Set();
  functions.forEach((f, i) => {
    const id = imports.length + i;
    let name = symbols.get(id);
    assert(/^[a-zA-Z_]\w*$/.test(name), name);
    if (used.has(name)) name += '_' + id;
    used.add(name);
    f.name = name;
    f.body = code[i];
  });
  return {
    types,
    imports,
    functions,
    all: [...imports, ...functions],
    memory,
    globals,
    exports,
    table,
    data,
  };
}
