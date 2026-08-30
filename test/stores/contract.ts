import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createReceiver } from '../../src/core/receiver.js';
import type { VersionStore } from '../../src/ordering.js';
import { hmac } from '../../src/providers/hmac.js';
import type { ArchivedEvent, ArchiveStore, DedupeStore } from '../../src/stores/types.js';

export interface ContractOptions<S> {
  /** Build a fresh store. Called once per suite. */
  create: () => Promise<S> | S;
  /** Tear it down. Defaults to `store.close?.()`. */
  destroy?: (store: S) => Promise<void> | void;
  /**
   * Whether the store expires claims on its own clock at millisecond
   * resolution. MongoDB's TTL monitor runs once a minute, so its store checks
   * expiry on read instead; both satisfy the contract.
   */
  expiresPromptly?: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const BURST = 50;

/**
 * What every dedupe store must do. The memory store passes it by
 * construction; the Redis and MongoDB stores prove their atomic operations
 * agree with it. Keys are random so suites can share a live backend.
 */
export function describeDedupeContract(name: string, options: ContractOptions<DedupeStore>): void {
  describe(`dedupe store contract: ${name}`, () => {
    let store: DedupeStore;
    const key = () => `contract:${randomUUID()}`;

    beforeAll(async () => {
      store = await options.create();
    });
    afterAll(async () => {
      if (options.destroy) await options.destroy(store);
      else await store.close?.();
    });

    it('grants the first claim and refuses the second', async () => {
      const k = key();
      expect(await store.claim(k, 60_000)).toBe(true);
      expect(await store.claim(k, 60_000)).toBe(false);
      expect(await store.claim(k, 60_000)).toBe(false);
    });

    it('keeps keys independent', async () => {
      const a = key();
      const b = key();
      expect(await store.claim(a, 60_000)).toBe(true);
      expect(await store.claim(b, 60_000)).toBe(true);
    });

    it('lets a released key be claimed again', async () => {
      const k = key();
      expect(await store.claim(k, 60_000)).toBe(true);
      await store.release(k);
      expect(await store.claim(k, 60_000)).toBe(true);
    });

    it('ignores a release of a key that was never claimed', async () => {
      await expect(store.release(key())).resolves.toBeUndefined();
    });

    it('forgets a claim once its ttl passes', async () => {
      const k = key();
      expect(await store.claim(k, 60)).toBe(true);
      expect(await store.claim(k, 60)).toBe(false);
      await sleep(options.expiresPromptly === false ? 120 : 90);
      expect(await store.claim(k, 60_000)).toBe(true);
    });

    it(`grants exactly one of ${String(BURST)} concurrent claims`, async () => {
      const k = key();
      const results = await Promise.all(
        Array.from({ length: BURST }, () => store.claim(k, 60_000)),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });
}

/** A body with bytes that are not valid UTF-8, so a store that round-trips through a string would corrupt it. */
const binaryBody = (): Buffer =>
  Buffer.concat([Buffer.from('{"id":"x","note":"café"}'), Buffer.from([0xff, 0x00, 0xfe])]);

const event = (overrides: Partial<ArchivedEvent> = {}): ArchivedEvent => ({
  provider: 'contract',
  id: randomUUID(),
  type: 'ping',
  timestamp: 1_700_000_000,
  receivedAt: Date.now(),
  headers: { 'stripe-signature': 't=1,v1=ab', 'content-type': 'application/json' },
  body: binaryBody(),
  ...overrides,
});

export function describeArchiveContract(
  name: string,
  options: ContractOptions<ArchiveStore>,
): void {
  describe(`archive store contract: ${name}`, () => {
    let store: ArchiveStore;

    beforeAll(async () => {
      store = await options.create();
    });
    afterAll(async () => {
      if (options.destroy) await options.destroy(store);
      else await store.close?.();
    });

    it('returns exactly what was stored, bytes and headers included', async () => {
      const e = event();
      await store.put(e);
      const got = await store.get(e.provider, e.id);
      expect(got).toBeDefined();
      expect(got?.body.equals(e.body)).toBe(true);
      expect({ ...got, body: undefined }).toEqual({ ...e, body: undefined });
    });

    it('keeps the first record when the same event is written twice', async () => {
      const e = event();
      await store.put(e);
      await store.put({ ...e, type: 'changed', body: Buffer.from('other') });
      const got = await store.get(e.provider, e.id);
      expect(got?.type).toBe('ping');
      expect(got?.body.equals(e.body)).toBe(true);
    });

    it('answers undefined for an unknown event', async () => {
      expect(await store.get('contract', randomUUID())).toBeUndefined();
    });

    it('handles events without type or timestamp', async () => {
      const e = event({ type: undefined, timestamp: undefined });
      await store.put(e);
      const got = await store.get(e.provider, e.id);
      expect(got?.type).toBeUndefined();
      expect(got?.timestamp).toBeUndefined();
    });

    it('lists oldest first with provider, after, and limit filters', async () => {
      const provider = `list-${randomUUID()}`;
      const base = Date.now() - 10_000;
      await store.put(event({ provider, id: 'c', receivedAt: base + 3 }));
      await store.put(event({ provider, id: 'a', receivedAt: base + 1 }));
      await store.put(event({ provider, id: 'b', receivedAt: base + 2 }));
      await store.put(event({ provider: `${provider}-other`, id: 'z', receivedAt: base + 4 }));

      expect((await store.list({ provider })).map((e) => e.id)).toEqual(['a', 'b', 'c']);
      expect((await store.list({ provider, after: base + 1 })).map((e) => e.id)).toEqual([
        'b',
        'c',
      ]);
      expect((await store.list({ provider, limit: 2 })).map((e) => e.id)).toEqual(['a', 'b']);
    });
  });
}

/**
 * The receiver-level version of the race: a burst of identical deliveries
 * through the whole pipeline yields exactly one accepted outcome and one
 * hand-off, whatever the store.
 */
export function describeDuplicateRace(name: string, options: ContractOptions<DedupeStore>): void {
  describe(`duplicate race: ${name}`, () => {
    let store: DedupeStore;

    beforeAll(async () => {
      store = await options.create();
    });
    afterAll(async () => {
      if (options.destroy) await options.destroy(store);
      else await store.close?.();
    });

    it(`hands off exactly once for ${String(BURST)} concurrent identical deliveries`, async () => {
      const provider = hmac({
        name: `race-${randomUUID()}`,
        secrets: 'race',
        eventId: (p) => (p as { id: string }).id,
      });
      const enqueue = vi.fn();
      const receiver = createReceiver({ provider, enqueue, dedupe: store });
      const body = Buffer.from(`{"id":"${randomUUID()}"}`);
      const headers = provider.sign(body);
      const outcomes = await Promise.all(
        Array.from({ length: BURST }, () => receiver.handle({ rawBody: body, headers })),
      );
      const statuses = outcomes.map((o) => o.status);
      expect(statuses.filter((s) => s === 'accepted')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'duplicate')).toHaveLength(BURST - 1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    });
  });
}

export function describeVersionContract(
  name: string,
  options: ContractOptions<VersionStore>,
): void {
  describe(`version store contract: ${name}`, () => {
    let store: VersionStore;
    const aggregate = () => `agg:${randomUUID()}`;

    beforeAll(async () => {
      store = await options.create();
    });
    afterAll(async () => {
      if (options.destroy) await options.destroy(store);
      else await store.close?.();
    });

    it('advances only forward and reports the previous version', async () => {
      const a = aggregate();
      expect(await store.get(a)).toBeUndefined();
      expect(await store.advance(a, 10)).toEqual({ applied: true, previous: undefined });
      expect(await store.advance(a, 20)).toEqual({ applied: true, previous: 10 });
      expect(await store.advance(a, 15)).toEqual({ applied: false, previous: 20 });
      expect(await store.advance(a, 20)).toEqual({ applied: false, previous: 20 });
      expect(await store.get(a)).toBe(20);
    });

    it('rolls back only when the version is still the one that failed', async () => {
      const a = aggregate();
      await store.advance(a, 1);
      await store.advance(a, 2);
      await store.rollback(a, 2, 1);
      expect(await store.get(a)).toBe(1);
      await store.rollback(a, 2, 0);
      expect(await store.get(a)).toBe(1);
      await store.rollback(a, 1, undefined);
      expect(await store.get(a)).toBeUndefined();
    });

    it(`settles on the highest of ${String(BURST)} concurrent versions`, async () => {
      const a = aggregate();
      const versions = Array.from({ length: BURST }, (_, i) => i + 1).sort(
        () => Math.random() - 0.5,
      );
      const results = await Promise.all(versions.map((v) => store.advance(a, v)));
      expect(await store.get(a)).toBe(BURST);
      const applied = results.filter((r) => r.applied);
      expect(applied.length).toBeGreaterThanOrEqual(1);
      expect(results[versions.indexOf(BURST)]?.applied).toBe(true);
    });
  });
}
