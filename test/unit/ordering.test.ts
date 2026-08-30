import { describe, expect, it, vi } from 'vitest';
import { createOrderingGuard, MemoryVersionStore } from '../../src/ordering.js';

describe('createOrderingGuard', () => {
  it('applies the first event and anything newer, skips anything older or equal', async () => {
    const guard = createOrderingGuard();
    const apply = vi.fn(() => 'done');
    expect(await guard.apply('cus_1', 100, apply)).toEqual({ applied: true, result: 'done' });
    expect(await guard.apply('cus_1', 300, apply)).toEqual({ applied: true, result: 'done' });
    expect(await guard.apply('cus_1', 200, apply)).toEqual({
      applied: false,
      reason: 'stale',
      current: 300,
    });
    expect(await guard.apply('cus_1', 300, apply)).toEqual({
      applied: false,
      reason: 'stale',
      current: 300,
    });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(await guard.isStale('cus_1', 299)).toBe(true);
    expect(await guard.isStale('cus_1', 301)).toBe(false);
    expect(await guard.isStale('cus_2', 1)).toBe(false);
  });

  it('keeps aggregates independent', async () => {
    const guard = createOrderingGuard();
    expect((await guard.apply('a', 5, () => 1)).applied).toBe(true);
    expect((await guard.apply('b', 1, () => 1)).applied).toBe(true);
  });

  it('rolls the version back when the handler throws so a retry can apply it', async () => {
    const store = new MemoryVersionStore();
    const guard = createOrderingGuard(store);
    await guard.apply('a', 1, () => undefined);
    await expect(
      guard.apply('a', 2, () => {
        throw new Error('db down');
      }),
    ).rejects.toThrow('db down');
    expect(await store.get('a')).toBe(1);
    expect((await guard.apply('a', 2, () => 'ok')).applied).toBe(true);

    await expect(guard.apply('fresh', 1, () => Promise.reject(new Error('again')))).rejects.toThrow(
      'again',
    );
    expect(await store.get('fresh')).toBeUndefined();
  });

  it('does not roll back over a newer version that landed meanwhile', async () => {
    const store = new MemoryVersionStore();
    const guard = createOrderingGuard(store);
    await expect(
      guard.apply('a', 2, async () => {
        await guard.apply('a', 3, () => undefined);
        throw new Error('slow handler failed');
      }),
    ).rejects.toThrow();
    expect(await store.get('a')).toBe(3);
  });
});
