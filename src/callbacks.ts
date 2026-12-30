import type { Memory } from './memory.js';
import { checkString, count } from './memory.js';
import type {
  AggregateOptions,
  Conflict,
  ConflictHandler,
  FunctionOptions,
  ScalarFunction,
} from './types.js';
import type { Host } from './generated/engine.js';
import type { IOHost } from './storage.js';
import type { Connection } from './connection.js';

type Aggregate = AggregateOptions<unknown>;
type Collation = (a: string, b: string) => number;
export interface Savepoint {
  operation: string;
  name: string;
}
const conflicts: Conflict[] = ['data', 'notFound', 'conflict', 'constraint', 'foreignKey'];

export class Callbacks {
  #connection: Connection;
  #next = 1;
  #functions = new Map<number, ScalarFunction | Aggregate | Collation>();
  #states = new Map<number, unknown>();
  #progress?: () => boolean | void;
  conflict?: ConflictHandler;
  inside = false;
  error?: Error;
  savepoint?: Savepoint;
  constructor(connection: Connection) {
    this.#connection = connection;
  }

  register(name: string, fn: ScalarFunction | Aggregate, options: FunctionOptions) {
    const c = this.#connection;
    c.assertOpen();
    checkString(name, 'Function name');
    const scalar = typeof fn === 'function';
    const arity = options.arity ?? (scalar ? fn.length : Math.max(0, fn.step.length - 1));
    if (!Number.isInteger(arity) || arity < -1 || arity > 1000)
      throw new RangeError('Invalid function arity');
    const key = this.#next++;
    const flags = 1 | (options.deterministic ? 2048 : 0) | (options.directOnly ? 524288 : 0);
    this.#functions.set(key, fn);
    try {
      c.memory.withBytes(name, (p) =>
        c.check(c.api.ts_function(c.id, p, arity, flags, key, scalar ? 0 : fn.inverse ? 2 : 1)),
      );
    } catch (error) {
      this.#functions.delete(key);
      throw error;
    }
  }
  collation(name: string, compare: Collation) {
    const c = this.#connection;
    c.assertOpen();
    checkString(name, 'Collation name');
    const key = this.#next++;
    this.#functions.set(key, compare);
    try {
      c.memory.withBytes(name, (p) => c.check(c.api.ts_collation(c.id, p, key)));
    } catch (error) {
      this.#functions.delete(key);
      throw error;
    }
  }
  close() {
    this.#progress = undefined;
    this.#states.clear();
    this.#functions.clear();
  }
  progress(interval: number, fn?: () => boolean | void) {
    const c = this.#connection;
    c.assertOpen();
    const n = count(interval, 'Interval');
    this.#progress = n ? fn : undefined;
    c.api.ts_progress(c.id, fn ? n : 0);
  }
  #invoke<T>(callback: () => T, onError: T, ctx?: number): T {
    this.inside = true;
    try {
      return callback();
    } catch (e) {
      this.error ??= e instanceof Error ? e : new Error(String(e));
      const { api, id, memory } = this.#connection;
      if (ctx) {
        try {
          memory.withBytes(this.error.message, (p, n) => api.sqlite3_result_error(ctx, p, n));
        } catch {
          api.sqlite3_result_error_nomem(ctx);
        }
      } else if (id) api.sqlite3_interrupt(id);
      return onError;
    } finally {
      this.inside = false;
      this.#connection.storage.activate();
    }
  }
  #call(kind: 'scalar' | 'step' | 'inverse' | 'value' | 'final', ctx: number, n = 0, argv = 0) {
    const { api, memory: m } = this.#connection;
    const key = api.sqlite3_user_data(ctx);
    this.#invoke(
      () => {
        const args = Array.from({ length: n }, (_, i) => m.value(m.ptr(argv + i * 4)));
        if (kind === 'scalar') {
          m.put(ctx, (this.#functions.get(key) as ScalarFunction)(...args));
          return;
        }
        const fn = this.#functions.get(key) as Aggregate;
        const address = api.sqlite3_aggregate_context(ctx, 1);
        if (!address) {
          api.sqlite3_result_error_nomem(ctx);
          return;
        }
        try {
          if (!this.#states.has(address)) this.#states.set(address, fn.start());
          const state = this.#states.get(address);
          if (kind === 'value' || kind === 'final') m.put(ctx, fn.result(state));
          else this.#states.set(address, fn[kind]!(state, ...args));
        } finally {
          if (kind === 'final') this.#states.delete(address);
        }
      },
      undefined,
      ctx,
    );
  }
  host(memory: () => Memory): Omit<Host, keyof IOHost> {
    return {
      host_authorize: (_user, action, first, second) => {
        const c = this.#connection;
        if (action === 22 && c.managed && !c.control) return 1;
        // SQLITE_SAVEPOINT reports the parsed name, including quoted identifiers.
        // SQLite folds ASCII case when matching a name to an open savepoint.
        if (action === 32) {
          this.savepoint = {
            operation: memory().text(first),
            name: memory()
              .text(second)
              .replace(/[A-Z]/g, (ch) => ch.toLowerCase()),
          };
        }
        if (action === 19 && c.readOnly && second && memory().text(first).toLowerCase() === 'query_only')
          return 1;
        return 0;
      },
      host_scalar: (ctx, n, args) => this.#call('scalar', ctx, n, args),
      host_step: (ctx, n, args) => this.#call('step', ctx, n, args),
      host_inverse: (ctx, n, args) => this.#call('inverse', ctx, n, args),
      host_final: (ctx) => this.#call('final', ctx),
      host_value: (ctx) => this.#call('value', ctx),
      host_destroy: (key) => {
        this.#functions.delete(key);
      },
      host_collate: (key, na, a, nb, b) =>
        this.#invoke(() => {
          const cmp = (this.#functions.get(key) as Collation)(
            memory().text(a, na),
            memory().text(b, nb),
          );
          if (!Number.isFinite(cmp)) throw new TypeError('A collation must return a finite number');
          return Math.sign(cmp);
        }, 0),
      host_progress: () =>
        this.#connection.control ? 0 : this.#invoke(() => (this.#progress?.() ? 1 : 0), 1),
      host_conflict: (_id, reason) =>
        this.#invoke(() => {
          const action = this.conflict?.(conflicts[reason - 1]) ?? 'abort';
          if (action === 'replace' && reason !== 1 && reason !== 3)
            throw new RangeError('Replace applies to data and primary key conflicts');
          if (action === 'replace') return 1;
          if (action === 'omit') return 0;
          return 2;
        }, 2),
      host_time: (_v, p) => {
        memory().api.view.setBigInt64(p, 210866760000000n + BigInt(Date.now()), true);
        return 0;
      },
      host_localtime: (seconds, p) => {
        const d = new Date(seconds * 1000);
        if (Number.isNaN(+d)) return 1;
        [
          d.getFullYear(),
          d.getMonth(),
          d.getDate(),
          d.getHours(),
          d.getMinutes(),
          d.getSeconds(),
        ].forEach((x, i) => memory().api.view.setInt32(p + i * 4, x, true));
        return 0;
      },
      host_random: (_v, n, p) => {
        const data = memory().api.bytes.subarray(p, p + n);
        if (!globalThis.crypto?.getRandomValues) return 0;
        for (let i = 0; i < data.length; i += 65536)
          globalThis.crypto.getRandomValues(data.subarray(i, i + 65536));
        return n;
      },
      host_sleep: (_v, micros) => {
        if (typeof SharedArrayBuffer !== 'undefined') {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, micros / 1000);
          } catch {
            return 0;
          }
        }
        return micros;
      },
    };
  }
}
