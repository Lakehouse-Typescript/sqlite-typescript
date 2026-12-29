import type { Memory } from './memory.js';

// The OFD lock fences external processes. Within a JS execution context only
// one pager runs at once. Transfer the WAL index on connection switches, not
// per page access. Each pager retains its own addresses across heap growth.
export class WalIndex {
  readonly #pages: Uint8Array[] = [];
  readonly #locks = Array.from({ length: 8 }, () => new Map<WalMapping, boolean>());
  readonly #clients = new Set<WalMapping>();
  #owner?: WalMapping;
  connect(memory: Memory) {
    const client = new WalMapping(this, memory);
    this.#clients.add(client);
    return client;
  }
  activate(client: WalMapping) {
    if (client === this.#owner) return;
    this.#owner?.transfer(this.#pages, true);
    client.transfer(this.#pages, false);
    this.#owner = client;
  }
  page(index: number, size: number, extend: boolean) {
    if (extend) while (this.#pages.length <= index) this.#pages.push(new Uint8Array(size));
    return this.#pages[index];
  }
  lock(client: WalMapping, first: number, n: number, flags: number) {
    const unlock = !!(flags & 1),
      exclusive = !!(flags & 8);
    if (first < 0 || n < 1 || first + n > this.#locks.length) return 5130;
    if (!unlock) {
      for (let i = first; i < first + n; i++)
        for (const [peer, writer] of this.#locks[i]) {
          if (peer !== client && (exclusive || writer)) return 5;
        }
    }
    for (let i = first; i < first + n; i++) {
      if (unlock) this.#locks[i].delete(client);
      else this.#locks[i].set(client, exclusive);
    }
    return 0;
  }
  remove(client: WalMapping) {
    for (const slot of this.#locks) slot.delete(client);
    this.#clients.delete(client);
    if (this.#owner === client) {
      client.transfer(this.#pages, true);
      this.#owner = undefined;
    }
    if (!this.#clients.size) this.#pages.length = 0;
  }
}

export class WalMapping {
  readonly #addresses = new Map<number, number>();
  constructor(
    readonly index: WalIndex,
    readonly memory: Memory,
  ) {}
  activate() {
    this.index.activate(this);
  }
  transfer(pages: Uint8Array[], publish: boolean) {
    for (const [index, ptr] of this.#addresses) {
      const shared = pages[index];
      const local = this.memory.api.bytes.subarray(ptr, ptr + shared.length);
      if (publish) shared.set(local);
      else local.set(shared);
    }
  }
  map(page: number, size: number, extend: boolean, out: number) {
    this.activate();
    const data = this.index.page(page, size, extend);
    let ptr = this.#addresses.get(page);
    if (data && !ptr) {
      ptr = this.memory.alloc(size);
      this.memory.api.bytes.set(data, ptr);
      this.#addresses.set(page, ptr);
    }
    this.memory.api.view.setInt32(out, ptr ?? 0, true);
    return 0;
  }
  close() {
    this.index.remove(this);
    for (const ptr of this.#addresses.values()) this.memory.api.sqlite3_free(ptr);
    this.#addresses.clear();
  }
}
