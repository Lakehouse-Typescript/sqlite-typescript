// Lower the compiler's structured control flow to labelled blocks. Keep i64 as bigint
// throughout, including integer arithmetic, indirect calls and unaligned memory access.
import assert from 'node:assert/strict';
import { Reader } from './read.mjs';

const i32 = 127,
  i64 = 126,
  f32 = 125,
  f64 = 124;
export const tsType = (t) => (t === i64 ? 'bigint' : t ? 'number' : 'void');
const localType = (t) => (t === i64 ? '0n' : '0');
export const signature = ({ params, result }) =>
  '(' + params.map((t, i) => 'v' + i + ': ' + tsType(t)).join(', ') + '): ' + tsType(result);
const reads = [
  'Int32',
  'BigInt64',
  'Float32',
  'Float64',
  'Int8',
  'Uint8',
  'Int16',
  'Uint16',
  'Int8',
  'Uint8',
  'Int16',
  'Uint16',
  'Int32',
  'Uint32',
];
const writes = ['Int32', 'BigInt64', 'Float32', 'Float64', 'Int8', 'Int16', 'Int8', 'Int16', 'Int32'];
const comparisons = ['===', '!==', '<', '<', '>', '>', '<=', '<=', '>=', '>='];
const ops = ['+', '-', '*', '/', '/', '%', '%', '&', '|', '^', '<<', '>>', '>>>'];
const names = ['stackPointer', 'memoryBase'];
const asInt = (s) => 'BigInt.asIntN(64, ' + s + ')',
  asUint = (s) => 'BigInt.asUintN(64, ' + s + ')';
const unsigned = (s, wide) => (wide ? asUint(s) : '(' + s + ' >>> 0)');
export function emitFunction(mod, fn) {
  const r = new Reader(fn.body);
  const locals = r
    .array(() => {
      const count = r.uint(),
        type = r.byte();
      return Array(count).fill(type);
    })
    .flat();
  const types = [...fn.type.params, ...locals];
  const declarations = locals.map((t, i) => 'v' + (i + fn.type.params.length) + ' = ' + localType(t));
  const lines = [],
    stack = [],
    blocks = [],
    temps = new Set();
  let sequence = 0;
  function out(s) {
    lines.push('  '.repeat(Math.min(14, blocks.length + 2)) + s);
  }
  function push(t, expr) {
    stack.push({ t, expr });
  }
  function pop() {
    assert(stack.length, 'empty operand stack');
    return stack.pop().expr;
  }
  function temp(t, index) {
    const name = (t === i64 ? 'wide' : 'tmp') + index;
    if (!temps.has(name)) {
      temps.add(name);
      declarations.push(name + ' = ' + localType(t));
    }
    return name;
  }
  // Keep reads in program order across writes and calls. Constants and stable
  // locals can remain inline unless this instruction modifies them.
  function flush(changing) {
    for (const [i, item] of stack.entries()) {
      if (/^(?:(?:wide|tmp)\d+|-?\d+n?)$/.test(item.expr)) continue;
      if (changing && !new RegExp('\\b' + changing + '\\b').test(item.expr)) continue;
      if (!changing && /^v\d+$/.test(item.expr)) continue;
      const name = temp(item.t, i);
      out(name + ' = ' + item.expr + ';');
      item.expr = name;
    }
  }
  function call(t, expr) {
    flush();
    if (!t) out(expr + ';');
    else {
      const name = temp(t, stack.length);
      out(name + ' = ' + expr + ';');
      push(t, name);
    }
  }
  function jump(depth) {
    const dest = blocks.at(-1 - depth);
    if (!dest) {
      assert.equal(depth, blocks.length);
      return fn.type.result ? 'return ' + stack.at(-1).expr + ';' : 'return;';
    }
    return (dest.loop ? 'continue ' : 'break ') + dest.name + ';';
  }
  function terminate() {
    if (blocks.length) blocks.at(-1).dead = true;
  }
  function compare(code, wide = false) {
    const b = pop(),
      a = pop();
    const u = code > 1 && code % 2 === 1;
    push(
      i32,
      '+(' +
        (u ? unsigned(a, wide) : a) +
        ' ' +
        comparisons[code] +
        ' ' +
        (u ? unsigned(b, wide) : b) +
        ')',
    );
  }
  function unary(t, prefix, suffix = ')') {
    push(t, prefix + pop() + suffix);
  }
  while (r.more) {
    const op = r.byte();
    if (op === 0) {
      out('throw new Error("SQLite internal trap in ' + fn.name + '");');
      terminate();
    } else if (op === 2 || op === 3) {
      flush();
      const type = r.byte(),
        loop = op === 3,
        name = 'b' + sequence++;
      assert(type === 64 || loop);
      assert.equal(stack.length, 0);
      out(name + ': ' + (loop ? 'while (true) ' : '') + '{');
      blocks.push({ type, loop, name });
    } else if (op === 0x0b) {
      if (!blocks.length) {
        if (stack.length) out('return ' + pop() + ';');
        assert(!r.more);
        break;
      }
      const block = blocks.at(-1);
      if (block.loop) {
        if (block.type !== 64) {
          const result = block.dead ? null : pop(),
            name = temp(block.type, stack.length);
          if (result) out(name + ' = ' + result + ';');
          push(block.type, name);
        }
        if (!block.dead) out('break;');
      } else assert.equal(stack.length, 0);
      blocks.pop();
      out('}');
    } else if (op === 12 || op === 13) {
      const cond = op === 13 ? pop() : null;
      out((cond ? 'if (' + cond + ') ' : '') + jump(r.uint()));
      if (!cond) {
        terminate();
        stack.length = 0;
      }
    } else if (op === 14) {
      const cases = r.array(() => r.uint()),
        fallback = r.uint();
      out('switch (' + pop() + ') {');
      cases.forEach((d, i) => {
        if (d !== fallback) out('  case ' + i + ': ' + jump(d));
      });
      out('  default: ' + jump(fallback));
      out('}');
      terminate();
    } else if (op === 15) {
      out(fn.type.result ? 'return ' + pop() + ';' : 'return;');
      terminate();
    } else if (op === 16 || op === 17) {
      const idx = r.uint(),
        indirect = op === 17;
      const type = indirect ? mod.types[idx] : mod.all[idx].type;
      let target;
      if (indirect) {
        assert.equal(r.uint(), 0);
        target = '(table[' + pop() + '] as ' + signature(type).replace('): ', ') => ') + ')';
      } else target = mod.all[idx].name;
      const args = type.params.map(() => pop()).reverse();
      call(type.result, target + '(' + args.join(', ') + ')');
    } else if (op === 26) {
      pop();
    } else if (op === 27) {
      const cond = pop(),
        b = pop(),
        t = stack.at(-1).t,
        a = pop();
      push(t, '(' + cond + ' ? ' + a + ' : ' + b + ')');
    } else if (op >= 32 && op <= 36) {
      const index = r.uint(),
        name = op >= 35 ? names[index] : 'v' + index;
      if (op === 32 || op === 35) push(op === 32 ? types[index] : i32, name);
      else {
        const value = pop();
        flush(name);
        out(name + ' = ' + value + ';');
        if (op === 34) push(types[index], name);
      }
    } else if (op >= 40 && op <= 62) {
      r.uint();
      const offset = r.uint(),
        store = op >= 54;
      const val = store ? pop() : null,
        base = pop();
      const addr = offset ? '(' + base + ' + ' + offset + ')' : base;
      const kind = store ? writes[op - 54] : reads[op - 40];
      const little = kind.endsWith('8') ? '' : ', true';
      if (store) {
        flush();
        const v = op >= 60 ? 'Number(BigInt.asIntN(32, ' + val + '))' : val;
        out('d.set' + kind + '(' + addr + ', ' + v + little + ');');
      } else {
        const expr = 'd.get' + kind + '(' + addr + little + ')';
        const type = op >= 48 ? i64 : op <= 43 ? i32 - (op - 40) : i32;
        push(type, op >= 48 ? 'BigInt(' + expr + ')' : expr);
      }
    } else if (op === 63 || op === 64) {
      assert.equal(r.uint(), 0);
      if (op === 63) push(i32, 'pagesInUse');
      else call(i32, 'grow(' + pop() + ')');
    } else if (op === 65) push(i32, String(r.signed()));
    else if (op === 66) push(i64, r.signed() + 'n');
    else if (op === 67 || op === 68) {
      const x = op === 67 ? r.take(4).readFloatLE() : r.take(8).readDoubleLE();
      push(op === 67 ? f32 : f64, Object.is(x, -0) ? '-0' : String(x));
    } else if (op === 69 || op === 80) {
      const value = pop();
      push(
        i32,
        /^-?\d+n?$/.test(value) ? String(+!BigInt(value.replace('n', ''))) : '+(!' + value + ')',
      );
    } else if (op >= 70 && op <= 79) compare(op - 70);
    else if (op >= 81 && op <= 90) compare(op - 81, true);
    else if (op >= 91 && op <= 102) compare([0, 1, 2, 4, 6, 8][(op - 91) % 6]);
    else if (op === 103) unary(i32, 'Math.clz32(');
    else if (op === 104) unary(i32, 'ctz(');
    else if (op === 121) unary(i64, 'clz64(');
    else if (op === 123) unary(i64, 'popcount(');
    else if ((op >= 106 && op <= 119) || (op >= 124 && op <= 137)) {
      const wide = op >= 124,
        idx = op - (wide ? 124 : 106),
        t = wide ? i64 : i32;
      let b = pop(),
        a = pop();
      if (idx === 13) {
        push(t, (wide ? 'rotl64' : 'rotl') + '(' + a + ', ' + b + ')');
        continue;
      }
      if (idx === 4 || idx === 6 || idx === 12) a = unsigned(a, wide);
      if (idx === 4 || idx === 6) b = unsigned(b, wide);
      if (wide && idx >= 10) b = '(' + b + ' & 63n)';
      const raw = '(' + a + ' ' + (wide && idx === 12 ? '>>' : ops[idx]) + ' ' + b + ')';
      if (wide) push(t, idx <= 6 || idx === 10 || idx === 12 ? asInt(raw) : raw);
      else if (idx === 2) push(t, 'Math.imul(' + a + ', ' + b + ')');
      else push(t, idx <= 6 || idx === 12 ? '(' + raw + ' | 0)' : raw);
    } else if (op === 140) unary(f32, '(-');
    else if (op === 147) {
      const b = pop();
      push(f32, 'Math.fround(' + pop() + ' - ' + b + ')');
    } else if (op >= 153 && op <= 159)
      unary(
        f64,
        ['Math.abs(', '(-', 'Math.ceil(', 'Math.floor(', 'Math.trunc(', null, 'Math.sqrt('][op - 153],
      );
    else if (op >= 160 && op <= 163) {
      const b = pop();
      push(f64, '(' + pop() + ' ' + ops[op - 160] + ' ' + b + ')');
    } else if (op === 166) {
      const b = pop();
      push(f64, 'copySign(' + pop() + ', ' + b + ')');
    } else if (op === 167) unary(i32, 'Number(BigInt.asIntN(32, ', '))');
    else if (op === 172) unary(i64, 'BigInt(');
    else if (op === 173) unary(i64, 'BigInt(', ' >>> 0)');
    else if (op === 182) unary(f32, 'Math.fround(');
    else if (op === 183 || op === 187) push(f64, pop());
    else if (op === 184) unary(f64, '(', ' >>> 0)');
    else if (op === 185) unary(f64, 'Number(');
    else if (op === 186) push(f64, 'Number(' + asUint(pop()) + ')');
    else if (op >= 188 && op <= 191)
      unary(
        [i32, i64, f32, f64][op - 188],
        ['intBits(', 'longBits(', 'floatBits(', 'doubleBits('][op - 188],
      );
    else if (op === 192 || op === 193) {
      const n = op === 192 ? 24 : 16;
      unary(i32, '(', ' << ' + n + ' >> ' + n + ')');
    } else if (op >= 194 && op <= 196) unary(i64, 'BigInt.asIntN(' + (8 << (op - 194)) + ', ');
    else if (op === 252) {
      const sub = r.uint();
      if (sub === 2 || sub === 3) unary(i32, sub === 2 ? 'truncateInt(' : 'truncateUint(');
      else if (sub === 6 || sub === 7) unary(i64, sub === 6 ? 'truncateLong(' : 'truncateUlong(');
      else if (sub === 10 || sub === 11) {
        assert.equal(r.uint(), 0);
        if (sub === 10) assert.equal(r.uint(), 0);
        const count = pop(),
          src = pop(),
          addr = pop();
        flush();
        out((sub === 10 ? 'copy' : 'fill') + '(' + addr + ', ' + src + ', ' + count + ');');
      } else throw Error('Extended opcode ' + sub);
    } else throw Error('Opcode ' + op + ' in ' + fn.name);
  }
  assert(!stack.length && !blocks.length);
  const head = '  function ' + fn.name + signature(fn.type) + ' {';
  const vars = declarations.length ? ['    let ' + declarations.join(', ') + ';'] : [];
  return [head, ...vars, ...lines, '  }'].join('\n');
}
