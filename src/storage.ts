import { SQLiteError } from './errors.js';
import { WalIndex, type WalMapping } from './wal.js';
import type { Host } from './generated/engine.js';
import type { Memory } from './memory.js';
import type { OpenOptions } from './types.js';

type Files = typeof import('node:fs');
type Locks = Map<Storage, number>;
interface OpenFile {
  fd: number;
  writable: boolean;
  owners: Locks;
  wal: WalIndex;
}
const databases = new Map<string, OpenFile>();
const SHARED = 1,
  RESERVED = 2,
  PENDING = 3,
  EXCLUSIVE = 4;
const BUSY = 5,
  READONLY = 8,
  CANTOPEN = 14;
export type IOHost = Pick<
  Host,
  | 'host_moved'
  | 'host_map'
  | 'host_shmlock'
  | 'host_unmap'
  | 'host_open'
  | 'host_close'
  | 'host_delete'
  | 'host_access'
  | 'host_read'
  | 'host_write'
  | 'host_size'
  | 'host_truncate'
  | 'host_sync'
  | 'host_lock'
  | 'host_unlock'
  | 'host_reserved'
>;

function node() {
  if (typeof process === 'undefined' || !process.getBuiltinModule)
    throw new SQLiteError('Use Node.js for filesystem paths or open a Uint8Array', CANTOPEN);
  return process;
}
function syncDirectory(fs: Files, path: string) {
  const dir = fs.openSync(node().getBuiltinModule('node:path').dirname(path), 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}
function openRegular(fs: Files, path: string, flags: number) {
  const fd = fs.openSync(path, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new SQLiteError('Expected a regular database file with a single link', CANTOPEN);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// A Linux OFD lock conflicts with SQLite's POSIX byte locks. It belongs to the
// open file description, so the kernel releases it even on process termination.
// Inside this module the participating pagers use SQLite's four lock levels.
function lockFile(fd: number, readOnly: boolean, timeout: number) {
  const result = node()
    .getBuiltinModule('node:child_process')
    .spawnSync(
      'flock',
      [
        '--fcntl',
        readOnly ? '--shared' : '--exclusive',
        '--conflict-exit-code',
        '77',
        ...(timeout ? ['--timeout', String(timeout / 1000)] : ['--nonblock']),
        '3',
      ],
      { stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8' },
    );
  if (result.status === 77) throw new SQLiteError('Database is locked', BUSY);
  if (result.status !== 0)
    throw new SQLiteError(
      'Opening a database path requires Linux flock with --fcntl support',
      CANTOPEN,
      -1,
      { cause: result.error ?? result.stderr },
    );
}

export class Storage {
  readonly path: string;
  readonly #fs?: Files;
  readonly #options: OpenOptions;
  #main?: OpenFile;
  #mapping?: WalMapping;
  activate() {
    this.#mapping?.activate();
  }
  #handles = new Map<number, number>();
  #directoryDirty = false;
  failure?: unknown;

  constructor(filename: string, options: OpenOptions) {
    this.#options = options;
    if (filename === ':memory:') {
      this.path = filename;
      return;
    }
    const system = node();
    const fs = (this.#fs = system.getBuiltinModule('node:fs'));
    const path = system.getBuiltinModule('node:path');
    if (system.platform !== 'linux')
      throw new SQLiteError(
        'Use a SQLite byte image on this platform. Direct file locking requires Linux.',
        CANTOPEN,
      );
    if (!filename) throw new TypeError('Supply a path or :memory:');
    try {
      this.path = path.join(
        fs.realpathSync(path.dirname(path.resolve(filename))),
        path.basename(path.resolve(filename)),
      );
    } catch (cause) {
      throw new SQLiteError('Unable to resolve database directory', CANTOPEN, -1, { cause });
    }
  }

  #acquire(): OpenFile {
    const fs = this.#fs!;
    const readOnly = !!this.#options.readOnly;
    const existing = databases.get(this.path);
    if (existing) {
      if (this.#moved(existing)) throw new SQLiteError('The database file was moved or replaced', 1032);
      if (!readOnly && !existing.writable)
        throw new SQLiteError('Close read-only connections before upgrading the file lock', BUSY);
      existing.owners.set(this, 0);
      return existing;
    }
    const { O_RDWR, O_RDONLY, O_CREAT } = fs.constants;
    const flags = readOnly ? O_RDONLY : O_RDWR | (this.#options.create === false ? 0 : O_CREAT);
    const fd = openRegular(fs, this.path, flags);
    try {
      lockFile(fd, readOnly, this.#options.timeout ?? 0);
      const main = { fd, writable: !readOnly, owners: new Map([[this, 0]]), wal: new WalIndex() };
      databases.set(this.path, main);
      return main;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  #moved(file: OpenFile) {
    const fs = this.#fs!;
    const stat = fs.statSync(this.path, { throwIfNoEntry: false, bigint: true });
    const opened = fs.fstatSync(file.fd, { bigint: true });
    return !stat || stat.dev !== opened.dev || stat.ino !== opened.ino || stat.nlink !== 1n;
  }
  #release() {
    const main = this.#main;
    if (!main) return;
    this.#mapping?.close();
    this.#mapping = undefined;
    this.#main = undefined;
    main.owners.delete(this);
    if (!main.owners.size) {
      databases.delete(this.path);
      this.#fs!.closeSync(main.fd);
    }
  }
  #otherLock() {
    let level = 0;
    for (const [owner, n] of this.#main!.owners) if (owner !== this) level = Math.max(level, n);
    return level;
  }
  #lock(level: number) {
    const locks = this.#main!.owners;
    const other = this.#otherLock();
    if (level === SHARED && other >= PENDING) return BUSY;
    if (level >= RESERVED && other >= RESERVED) return BUSY;
    if (level === EXCLUSIVE && other >= SHARED) {
      locks.set(this, PENDING);
      return BUSY;
    }
    locks.set(this, level);
    return 0;
  }
  #guard(fallback: number, action: () => number): number {
    try {
      return action();
    } catch (error) {
      this.failure = error;
      return error instanceof SQLiteError ? error.errcode : fallback;
    }
  }
  host(memory: () => Memory): IOHost {
    const fs = this.#fs!;
    const journal = this.path + '-journal',
      wal = this.path + '-wal';
    const fd = (handle: number) => this.#handles.get(handle)!;
    const isMain = (handle: number) => this.#main !== undefined && fd(handle) === this.#main.fd;
    return {
      host_moved: (_h, out) =>
        this.#guard(1802, () => {
          memory().api.view.setInt32(out, +this.#moved(this.#main!), true);
          return 0;
        }),
      host_map: (_h, page, size, extend, out) =>
        this.#guard(5386, () => {
          this.#mapping ??= this.#main!.wal.connect(memory());
          return this.#mapping.map(page, size, !!extend, out);
        }),
      host_shmlock: (_h, first, n, flags) =>
        this.#guard(5130, () => {
          this.#mapping ??= this.#main!.wal.connect(memory());
          this.activate();
          return this.#main!.wal.lock(this.#mapping, first, n, flags);
        }),
      host_unmap: () =>
        this.#guard(5386, () => {
          this.#mapping?.close();
          this.#mapping = undefined;
          return 0;
        }),
      host_open: (h, name, flags, out) =>
        this.#guard(CANTOPEN, () => {
          const file = memory().text(name);
          if (!fs || !name) return CANTOPEN;
          if (flags & 0x100 && file === this.path && !this.#main) {
            this.#main = this.#acquire();
            this.#handles.set(h, this.#main.fd);
          } else if (flags & 0x80000 && file === wal && this.#main) {
            const { O_RDONLY, O_RDWR, O_CREAT } = fs.constants;
            if (this.#options.readOnly) {
              this.#handles.set(h, fs.existsSync(wal) ? openRegular(fs, wal, O_RDONLY) : -1);
              flags = (flags & ~6) | 1;
            } else {
              this.#handles.set(h, openRegular(fs, wal, O_RDWR | O_CREAT));
              this.#directoryDirty = true;
            }
          } else if (flags & 0x800 && file === journal && this.#main) {
            if (this.#options.readOnly) return READONLY;
            const { O_RDWR, O_CREAT, O_EXCL } = fs.constants;
            this.#handles.set(
              h,
              openRegular(fs, journal, O_RDWR | (flags & 4 ? O_CREAT : 0) | (flags & 16 ? O_EXCL : 0)),
            );
            this.#directoryDirty = !!(flags & 4);
          } else return CANTOPEN;
          if (out) memory().api.view.setInt32(out, flags, true);
          return 0;
        }),
      host_close: (h) =>
        this.#guard(4106, () => {
          const file = fd(h);
          this.#handles.delete(h);
          if (file === this.#main?.fd) this.#release();
          else if (file >= 0) fs.closeSync(file);
          return 0;
        }),
      host_access: (_v, name, _flags, out) =>
        this.#guard(3338, () => {
          const path = memory().text(name);
          const exists =
            !!fs &&
            (path === journal || path === wal || path === this.path) &&
            fs.statSync(path, { throwIfNoEntry: false })?.size;
          memory().api.view.setInt32(out, exists ? 1 : 0, true);
          return 0;
        }),
      host_delete: (_v, name, sync) =>
        this.#guard(2570, () => {
          const file = memory().text(name);
          if (!this.#main || (file !== journal && file !== wal) || this.#options.readOnly)
            return READONLY;
          try {
            fs.unlinkSync(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 5898;
            throw error;
          }
          if (sync) syncDirectory(fs, journal);
          return 0;
        }),
      host_read: (h, p, n, offset) =>
        this.#guard(266, () => {
          const buf = memory().api.bytes;
          let read = 0;
          while (read < n) {
            const size =
              fd(h) === -1 ? 0 : fs.readSync(fd(h), buf, p + read, n - read, Number(offset) + read);
            if (!size) {
              buf.fill(0, p + read, p + n);
              return 522;
            }
            read += size;
          }
          return 0;
        }),
      host_write: (h, p, n, offset) =>
        this.#guard(778, () => {
          if (this.#options.readOnly) return READONLY;
          let written = 0;
          while (written < n) {
            const size = fs.writeSync(
              fd(h),
              memory().api.bytes,
              p + written,
              n - written,
              Number(offset) + written,
            );
            if (!size) return 13;
            written += size;
          }
          return 0;
        }),
      host_truncate: (h, n) =>
        this.#guard(1546, () => {
          if (this.#options.readOnly) return READONLY;
          fs.ftruncateSync(fd(h), Number(n));
          return 0;
        }),
      host_sync: (h) =>
        this.#guard(1034, () => {
          fs.fsyncSync(fd(h));
          if (this.#directoryDirty && !isMain(h)) {
            syncDirectory(fs, this.path);
            this.#directoryDirty = false;
          }
          return 0;
        }),
      host_size: (h, out) =>
        this.#guard(1802, () => {
          memory().api.view.setBigInt64(
            out,
            fd(h) === -1 ? 0n : fs.fstatSync(fd(h), { bigint: true }).size,
            true,
          );
          return 0;
        }),
      host_lock: (_h, level) => this.#lock(level),
      host_unlock: (_h, level) => {
        this.#main!.owners.set(this, level);
        return 0;
      },
      host_reserved: (_h, out) => {
        memory().api.view.setInt32(out, +(this.#otherLock() >= RESERVED), true);
        return 0;
      },
    };
  }
}

// A link publishes a complete copy only when the destination is still free.
export function writeBackup(path: string, image: Uint8Array) {
  const fs = node().getBuiltinModule('node:fs');
  const temp = path + '.' + globalThis.crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, image);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (['-wal', '-shm', '-journal'].some((suffix) => fs.existsSync(path + suffix)))
      throw new SQLiteError('Choose a new backup path', 14);
    fs.linkSync(temp, path);
    if (node().platform !== 'win32') syncDirectory(fs, path);
  } finally {
    fs.unlinkSync(temp);
  }
}
