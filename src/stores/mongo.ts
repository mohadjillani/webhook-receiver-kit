import type { Binary, Collection } from 'mongodb';
import type { VersionStore } from '../ordering.js';
import {
  archiveKey,
  DEFAULT_LIST_LIMIT,
  type ArchivedEvent,
  type ArchiveListOptions,
  type ArchiveStore,
  type DedupeStore,
} from './types.js';

export interface DedupeDocument {
  _id: string;
  expiresAt: Date;
}

const DUPLICATE_KEY = 11000;

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === DUPLICATE_KEY;

/**
 * Dedupe on the `_id` unique index. A claim is an upsert whose filter only
 * matches an expired document: no document means insert (claimed), an
 * expired one means update (claimed), a live one means the insert collides
 * on `_id` (not claimed). Expiry is checked on the way in because MongoDB's
 * TTL monitor only runs about once a minute; the TTL index is there to
 * keep the collection from growing.
 */
export class MongoDedupeStore implements DedupeStore {
  private ready: Promise<void> | undefined;

  constructor(private readonly collection: Collection<DedupeDocument>) {}

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0, name: 'webhook_dedupe_expiry' },
    );
  }

  async claim(key: string, ttlMs: number): Promise<boolean> {
    await this.init();
    const now = new Date();
    try {
      await this.collection.updateOne(
        { _id: key, expiresAt: { $lte: now } },
        { $set: { expiresAt: new Date(now.getTime() + ttlMs) } },
        { upsert: true },
      );
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  async release(key: string): Promise<void> {
    await this.init();
    await this.collection.deleteOne({ _id: key });
  }

  private init(): Promise<void> {
    this.ready ??= this.ensureIndexes();
    return this.ready;
  }
}

export interface ArchiveDocument {
  _id: string;
  provider: string;
  id: string;
  type?: string;
  timestamp?: number;
  receivedAt: Date;
  headers: Record<string, string>;
  body: Binary | Buffer;
}

export interface MongoArchiveOptions {
  /** Expire archived events after this long. Default: keep forever. */
  ttlMs?: number;
}

/** One document per event, keyed by `provider:id`, so `put` is idempotent through the unique `_id`. */
export class MongoArchiveStore implements ArchiveStore {
  private ready: Promise<void> | undefined;
  private readonly ttlMs: number | undefined;

  constructor(
    private readonly collection: Collection<ArchiveDocument>,
    options: MongoArchiveOptions = {},
  ) {
    this.ttlMs = options.ttlMs;
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex(
      { provider: 1, receivedAt: 1 },
      { name: 'webhook_archive_provider_received' },
    );
    await this.collection.createIndex(
      { receivedAt: 1 },
      this.ttlMs === undefined
        ? { name: 'webhook_archive_received' }
        : { name: 'webhook_archive_received', expireAfterSeconds: Math.ceil(this.ttlMs / 1000) },
    );
  }

  async put(event: ArchivedEvent): Promise<void> {
    await this.init();
    try {
      await this.collection.insertOne({
        _id: archiveKey(event.provider, event.id),
        provider: event.provider,
        id: event.id,
        ...(event.type === undefined ? {} : { type: event.type }),
        ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
        receivedAt: new Date(event.receivedAt),
        headers: event.headers,
        body: event.body,
      });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }

  async get(provider: string, id: string): Promise<ArchivedEvent | undefined> {
    await this.init();
    const doc = await this.collection.findOne({ _id: archiveKey(provider, id) });
    return doc === null ? undefined : revive(doc);
  }

  async list(options: ArchiveListOptions = {}): Promise<ArchivedEvent[]> {
    await this.init();
    const filter: Record<string, unknown> = {};
    if (options.provider !== undefined) filter.provider = options.provider;
    if (options.after !== undefined) filter.receivedAt = { $gt: new Date(options.after) };
    const docs = await this.collection
      .find(filter)
      .sort({ receivedAt: 1, _id: 1 })
      .limit(options.limit ?? DEFAULT_LIST_LIMIT)
      .toArray();
    return docs.map(revive);
  }

  private init(): Promise<void> {
    this.ready ??= this.ensureIndexes();
    return this.ready;
  }
}

function revive(doc: ArchiveDocument): ArchivedEvent {
  const body = Buffer.isBuffer(doc.body) ? doc.body : Buffer.from(doc.body.buffer);
  return {
    provider: doc.provider,
    id: doc.id,
    type: doc.type,
    timestamp: doc.timestamp,
    receivedAt: doc.receivedAt.getTime(),
    headers: doc.headers,
    body,
  };
}

export interface VersionDocument {
  _id: string;
  version: number;
}

/** Per-aggregate version advanced by a conditional upsert; a live newer version collides on `_id`. */
export class MongoVersionStore implements VersionStore {
  constructor(private readonly collection: Collection<VersionDocument>) {}

  async advance(
    aggregate: string,
    version: number,
  ): Promise<{ applied: boolean; previous: number | undefined }> {
    try {
      const before = await this.collection.findOneAndUpdate(
        { _id: aggregate, version: { $lt: version } },
        { $set: { version } },
        { upsert: true, returnDocument: 'before' },
      );
      return { applied: true, previous: before?.version };
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const current = await this.collection.findOne({ _id: aggregate });
      return { applied: false, previous: current?.version };
    }
  }

  async rollback(aggregate: string, version: number, previous: number | undefined): Promise<void> {
    if (previous === undefined) {
      await this.collection.deleteOne({ _id: aggregate, version });
    } else {
      await this.collection.updateOne({ _id: aggregate, version }, { $set: { version: previous } });
    }
  }

  async get(aggregate: string): Promise<number | undefined> {
    const doc = await this.collection.findOne({ _id: aggregate });
    return doc?.version;
  }
}
