/**
 * Out-of-order deliveries. Providers do not promise ordering: a
 * `customer.updated` from 09:00 can arrive after the one from 09:01. The
 * guard keeps the highest version applied per aggregate and skips anything
 * older, which is the "ignore events older than the last one you saw"
 * approach Stripe documents. The version is whatever is monotonic for the
 * aggregate: the event's `created`, an `updated_at`, a sequence number.
 */
export interface VersionStore {
  /**
   * Record `version` for `aggregate` if it is newer than what is stored,
   * atomically. Reports whether it was applied and what was there before.
   */
  advance: (
    aggregate: string,
    version: number,
  ) => Promise<{ applied: boolean; previous: number | undefined }>;
  /** Put `previous` back, but only if `version` is still what is stored. */
  rollback: (aggregate: string, version: number, previous: number | undefined) => Promise<void>;
  get: (aggregate: string) => Promise<number | undefined>;
  close?: () => Promise<void>;
}

export type ApplyResult<T> =
  { applied: true; result: T } | { applied: false; reason: 'stale'; current: number };

export interface OrderingGuard {
  /**
   * Advance the aggregate to `version` and run `fn`. If `version` is not
   * newer than the stored one, `fn` never runs. If `fn` throws, the version
   * is rolled back so the queue's retry gets another chance.
   */
  apply: <T>(
    aggregate: string,
    version: number,
    fn: () => Promise<T> | T,
  ) => Promise<ApplyResult<T>>;
  /** Look without changing anything. */
  isStale: (aggregate: string, version: number) => Promise<boolean>;
}

export function createOrderingGuard(store: VersionStore = new MemoryVersionStore()): OrderingGuard {
  return {
    apply: async (aggregate, version, fn) => {
      const { applied, previous } = await store.advance(aggregate, version);
      if (!applied) return { applied: false, reason: 'stale', current: previous ?? version };
      try {
        return { applied: true, result: await fn() };
      } catch (error) {
        await store.rollback(aggregate, version, previous);
        throw error;
      }
    },
    isStale: async (aggregate, version) => {
      const current = await store.get(aggregate);
      return current !== undefined && current >= version;
    },
  };
}

export class MemoryVersionStore implements VersionStore {
  private readonly versions = new Map<string, number>();

  advance(
    aggregate: string,
    version: number,
  ): Promise<{ applied: boolean; previous: number | undefined }> {
    const previous = this.versions.get(aggregate);
    if (previous !== undefined && previous >= version) {
      return Promise.resolve({ applied: false, previous });
    }
    this.versions.set(aggregate, version);
    return Promise.resolve({ applied: true, previous });
  }

  rollback(aggregate: string, version: number, previous: number | undefined): Promise<void> {
    if (this.versions.get(aggregate) === version) {
      if (previous === undefined) this.versions.delete(aggregate);
      else this.versions.set(aggregate, previous);
    }
    return Promise.resolve();
  }

  get(aggregate: string): Promise<number | undefined> {
    return Promise.resolve(this.versions.get(aggregate));
  }
}
