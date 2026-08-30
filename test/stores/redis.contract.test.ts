import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { RedisArchiveStore, RedisDedupeStore, RedisVersionStore } from '../../src/redis.js';
import {
  describeArchiveContract,
  describeDedupeContract,
  describeDuplicateRace,
  describeVersionContract,
} from './contract.js';

/**
 * Runs only with REDIS_URL (CI provides a redis:7 service). Every key carries
 * a unique prefix and is deleted at the end, so a shared instance is fine.
 */
const url = process.env.REDIS_URL;

if (!url) {
  describe.skip('redis stores (set REDIS_URL to run against a live server)', () => {
    it('skipped: REDIS_URL is not set', () => undefined);
  });
} else {
  const prefix = `webhook-test:${randomUUID()}:`;
  const connections: Redis[] = [];
  const connect = async (): Promise<Redis> => {
    const redis = new Redis(url, { lazyConnect: true });
    await redis.connect();
    connections.push(redis);
    return redis;
  };

  afterAll(async () => {
    const sweeper = await connect();
    let position = '0';
    do {
      const [next, keys] = await sweeper.scan(position, 'MATCH', `${prefix}*`, 'COUNT', 500);
      position = next;
      if (keys.length > 0) await sweeper.del(...keys);
    } while (position !== '0');
    await Promise.all(connections.map((c) => c.quit()));
  });

  describeDedupeContract('redis', {
    create: async () => new RedisDedupeStore(await connect(), { prefix }),
    destroy: () => undefined,
  });

  describeArchiveContract('redis', {
    create: async () => new RedisArchiveStore(await connect(), { prefix }),
    destroy: () => undefined,
  });

  describeDuplicateRace('redis', {
    create: async () => new RedisDedupeStore(await connect(), { prefix }),
    destroy: () => undefined,
  });

  describeVersionContract('redis', {
    create: async () => new RedisVersionStore(await connect(), { prefix }),
    destroy: () => undefined,
  });

  describe('redis store specifics', () => {
    it('sets a ttl on the dedupe key so a crash cannot pin an event forever', async () => {
      const redis = await connect();
      const store = new RedisDedupeStore(redis, { prefix });
      await store.claim('ttl-check', 5_000);
      const ttl = await redis.pttl(`${prefix}dedupe:ttl-check`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(5_000);
    });

    it('expires archived events and sweeps their index entries on the next list', async () => {
      const redis = await connect();
      const store = new RedisArchiveStore(redis, { prefix, ttlMs: 60 });
      const provider = `ttl-${randomUUID()}`;
      await store.put({
        provider,
        id: 'e1',
        type: undefined,
        timestamp: undefined,
        receivedAt: Date.now(),
        headers: {},
        body: Buffer.from('x'),
      });
      expect(await store.list({ provider })).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 90));
      expect(await store.list({ provider })).toHaveLength(0);
      expect(await redis.zcard(`${prefix}archive:index:${provider}`)).toBe(0);
    });

    it('surfaces connection failures instead of guessing', async () => {
      const dead = new Redis('redis://127.0.0.1:1', {
        lazyConnect: true,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
        retryStrategy: () => null,
      });
      dead.on('error', () => undefined);
      await dead.connect().catch(() => undefined);
      const store = new RedisDedupeStore(dead, { prefix });
      await expect(store.claim('k', 1000)).rejects.toThrow();
      dead.disconnect();
    });
  });
}
