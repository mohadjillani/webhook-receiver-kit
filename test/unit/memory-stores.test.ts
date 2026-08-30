import { describe, expect, it } from 'vitest';
import { MemoryArchiveStore, MemoryDedupeStore } from '../../src/stores/memory.js';
import type { ArchivedEvent } from '../../src/stores/types.js';

const event = (id: string, receivedAt: number, provider = 'p'): ArchivedEvent => ({
  provider,
  id,
  type: undefined,
  timestamp: undefined,
  receivedAt,
  headers: {},
  body: Buffer.from(id),
});

describe('MemoryDedupeStore', () => {
  it('expires claims by the injected clock', async () => {
    let now = 0;
    const store = new MemoryDedupeStore({ clock: () => now });
    expect(await store.claim('k', 100)).toBe(true);
    expect(await store.claim('k', 100)).toBe(false);
    expect(store.size).toBe(1);
    now = 100;
    expect(store.size).toBe(0);
    expect(await store.claim('k', 100)).toBe(true);
    await store.release('k');
    expect(await store.claim('k', 100)).toBe(true);
  });
});

describe('MemoryArchiveStore', () => {
  it('copies what it stores so later mutation cannot change the record', async () => {
    const store = new MemoryArchiveStore();
    const original = event('a', 1);
    await store.put(original);
    original.body.write('z');
    original.headers.x = 'y';
    const stored = await store.get('p', 'a');
    expect(stored?.body.toString()).toBe('a');
    expect(stored?.headers).toEqual({});
  });

  it('evicts the oldest record past max', async () => {
    const store = new MemoryArchiveStore({ max: 2 });
    await store.put(event('a', 1));
    await store.put(event('b', 2));
    await store.put(event('c', 3));
    expect(await store.get('p', 'a')).toBeUndefined();
    expect((await store.list()).map((e) => e.id)).toEqual(['b', 'c']);
  });

  it('lists oldest first with provider, after, and limit filters', async () => {
    const store = new MemoryArchiveStore();
    await store.put(event('c', 3));
    await store.put(event('a', 1));
    await store.put(event('b', 2, 'other'));
    expect((await store.list()).map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect((await store.list({ provider: 'p' })).map((e) => e.id)).toEqual(['a', 'c']);
    expect((await store.list({ after: 1 })).map((e) => e.id)).toEqual(['b', 'c']);
    expect((await store.list({ limit: 1 })).map((e) => e.id)).toEqual(['a']);
  });
});
