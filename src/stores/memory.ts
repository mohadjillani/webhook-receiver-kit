import {
  archiveKey,
  DEFAULT_LIST_LIMIT,
  type ArchivedEvent,
  type ArchiveListOptions,
  type ArchiveStore,
  type DedupeStore,
} from './types.js';

export interface MemoryStoreOptions {
  /** Time source in Unix milliseconds. Tests inject a fake clock. */
  clock?: () => number;
}

/**
 * Single-process dedupe. Good for tests and for a receiver that runs as one
 * instance; anything with more than one replica needs a shared store, or the
 * replicas will each accept the same event once.
 */
export class MemoryDedupeStore implements DedupeStore {
  private readonly claims = new Map<string, number>();
  private readonly clock: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.clock = options.clock ?? Date.now;
  }

  claim(key: string, ttlMs: number): Promise<boolean> {
    const now = this.clock();
    const expiresAt = this.claims.get(key);
    if (expiresAt !== undefined && expiresAt > now) return Promise.resolve(false);
    this.claims.set(key, now + ttlMs);
    return Promise.resolve(true);
  }

  release(key: string): Promise<void> {
    this.claims.delete(key);
    return Promise.resolve();
  }

  /** Number of live claims; expired ones are dropped lazily on the next claim. */
  get size(): number {
    const now = this.clock();
    let live = 0;
    for (const expiresAt of this.claims.values()) if (expiresAt > now) live += 1;
    return live;
  }
}

export interface MemoryArchiveOptions {
  /** Keep at most this many events, evicting the oldest. Default unbounded. */
  max?: number;
}

/** Append-only in-memory archive, insertion ordered. */
export class MemoryArchiveStore implements ArchiveStore {
  private readonly events = new Map<string, ArchivedEvent>();
  private readonly max: number;

  constructor(options: MemoryArchiveOptions = {}) {
    this.max = options.max ?? Number.POSITIVE_INFINITY;
  }

  put(event: ArchivedEvent): Promise<void> {
    const key = archiveKey(event.provider, event.id);
    if (this.events.has(key)) return Promise.resolve();
    this.events.set(key, {
      ...event,
      headers: { ...event.headers },
      body: Buffer.from(event.body),
    });
    while (this.events.size > this.max) {
      const oldest = this.events.keys().next().value;
      if (oldest === undefined) break;
      this.events.delete(oldest);
    }
    return Promise.resolve();
  }

  get(provider: string, id: string): Promise<ArchivedEvent | undefined> {
    return Promise.resolve(this.events.get(archiveKey(provider, id)));
  }

  list(options: ArchiveListOptions = {}): Promise<ArchivedEvent[]> {
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    const out: ArchivedEvent[] = [];
    const all = [...this.events.values()].sort((a, b) => a.receivedAt - b.receivedAt);
    for (const event of all) {
      if (options.provider !== undefined && event.provider !== options.provider) continue;
      if (options.after !== undefined && event.receivedAt <= options.after) continue;
      out.push(event);
      if (out.length >= limit) break;
    }
    return Promise.resolve(out);
  }
}
