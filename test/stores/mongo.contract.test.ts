import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MongoArchiveStore,
  MongoDedupeStore,
  MongoVersionStore,
  type ArchiveDocument,
  type DedupeDocument,
  type VersionDocument,
} from '../../src/stores/mongo.js';
import {
  describeArchiveContract,
  describeDedupeContract,
  describeDuplicateRace,
  describeVersionContract,
} from './contract.js';

/**
 * MONGODB_URL points at a real server (CI uses a mongo:7 service). Without
 * it, a local run starts mongodb-memory-server, which downloads a mongod
 * binary on first use; CI without the URL skips instead of downloading.
 */
const url = process.env.MONGODB_URL;
const useMemoryServer = !url && !process.env.CI;

if (!url && !useMemoryServer) {
  describe.skip('mongodb stores (set MONGODB_URL to run against a live server)', () => {
    it('skipped: MONGODB_URL is not set and CI is set', () => undefined);
  });
} else {
  let client: MongoClient;
  let stop: () => Promise<void> = () => Promise.resolve();
  const dbName = `webhook_test_${String(process.pid)}`;

  beforeAll(async () => {
    let uri = url;
    if (!uri) {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      const server = await MongoMemoryServer.create();
      uri = server.getUri();
      stop = () => server.stop().then(() => undefined);
    }
    client = await MongoClient.connect(uri);
  }, 180_000);

  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await client.close();
    await stop();
  });

  const dedupe = (name: string) => client.db(dbName).collection<DedupeDocument>(name);
  const archive = (name: string) => client.db(dbName).collection<ArchiveDocument>(name);

  describeDedupeContract('mongodb', {
    create: () => new MongoDedupeStore(dedupe('dedupe_contract')),
    destroy: () => undefined,
    expiresPromptly: false,
  });

  describeArchiveContract('mongodb', {
    create: () => new MongoArchiveStore(archive('archive_contract')),
    destroy: () => undefined,
  });

  describeDuplicateRace('mongodb', {
    create: () => new MongoDedupeStore(dedupe('dedupe_race')),
    destroy: () => undefined,
  });

  describeVersionContract('mongodb', {
    create: () => new MongoVersionStore(client.db(dbName).collection<VersionDocument>('versions')),
    destroy: () => undefined,
  });

  describe('mongodb store specifics', () => {
    it('creates the ttl index on the dedupe collection', async () => {
      const store = new MongoDedupeStore(dedupe('dedupe_indexes'));
      await store.claim('k', 5_000);
      const indexes = await dedupe('dedupe_indexes').indexes();
      const ttl = indexes.find((i) => i.name === 'webhook_dedupe_expiry');
      expect(ttl?.expireAfterSeconds).toBe(0);
      expect(ttl?.key).toEqual({ expiresAt: 1 });
    });

    it('stores dates so the ttl index applies, and bytes as binary', async () => {
      const store = new MongoArchiveStore(archive('archive_types'), { ttlMs: 90_000 });
      const body = Buffer.from([0x7b, 0xff, 0x00, 0x7d]);
      await store.put({
        provider: 'p',
        id: 'e1',
        type: 't',
        timestamp: 1,
        receivedAt: 1_700_000_000_000,
        headers: { a: 'b' },
        body,
      });
      const doc = await archive('archive_types').findOne({ _id: 'p:e1' });
      expect(doc?.receivedAt).toBeInstanceOf(Date);
      expect(Buffer.isBuffer(doc?.body)).toBe(false);
      expect((await store.get('p', 'e1'))?.body.equals(body)).toBe(true);
      const indexes = await archive('archive_types').indexes();
      const ttl = indexes.find((i) => i.name === 'webhook_archive_received');
      expect(ttl?.expireAfterSeconds).toBe(90);
    });
  });
}
