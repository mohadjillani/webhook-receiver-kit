import type { Redis } from 'ioredis';
import type { VersionStore } from '../ordering.js';
import {
  archiveKey,
  DEFAULT_LIST_LIMIT,
  type ArchivedEvent,
  type ArchiveListOptions,
  type ArchiveStore,
  type DedupeStore,
} from './types.js';

export interface RedisStoreOptions {
  /** Key prefix. Default `webhook:`. */
  prefix?: string;
}

const DEFAULT_PREFIX = 'webhook:';

/**
 * Dedupe on `SET NX PX`: one round trip, atomic by construction, and the key
 * expires on its own. The connection is owned by the caller; this class
 * never closes it.
 */
export class RedisDedupeStore implements DedupeStore {
  private readonly prefix: string;

  constructor(
    private readonly redis: Redis,
    options: RedisStoreOptions = {},
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}dedupe:`;
  }

  async claim(key: string, ttlMs: number): Promise<boolean> {
    const result = await this.redis.set(
      this.prefix + key,
      '1',
      'PX',
      Math.max(1, Math.ceil(ttlMs)),
      'NX',
    );
    return result === 'OK';
  }

  async release(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}

export interface RedisArchiveOptions extends RedisStoreOptions {
  /** Expire archived events after this long. Default: keep forever. */
  ttlMs?: number;
}

interface StoredEvent {
  provider: string;
  id: string;
  type?: string;
  timestamp?: number;
  receivedAt: number;
  headers: Record<string, string>;
  /** Raw body, base64. */
  body: string;
}

/**
 * Archive as one JSON string per event plus sorted-set indexes (global and
 * per provider) scored by `receivedAt`, so `list` is a range query. The
 * event key is written with `NX`, which is what makes `put` idempotent.
 */
export class RedisArchiveStore implements ArchiveStore {
  private readonly prefix: string;
  private readonly ttlMs: number | undefined;

  constructor(
    private readonly redis: Redis,
    options: RedisArchiveOptions = {},
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}archive:`;
    this.ttlMs = options.ttlMs;
  }

  async put(event: ArchivedEvent): Promise<void> {
    const key = this.eventKey(event.provider, event.id);
    const stored: StoredEvent = {
      provider: event.provider,
      id: event.id,
      ...(event.type === undefined ? {} : { type: event.type }),
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
      receivedAt: event.receivedAt,
      headers: event.headers,
      body: event.body.toString('base64'),
    };
    const value = JSON.stringify(stored);
    const written =
      this.ttlMs === undefined
        ? await this.redis.set(key, value, 'NX')
        : await this.redis.set(key, value, 'PX', Math.max(1, Math.ceil(this.ttlMs)), 'NX');
    if (written !== 'OK') return;
    const member = archiveKey(event.provider, event.id);
    await this.redis
      .multi()
      .zadd(this.indexKey(), event.receivedAt, member)
      .zadd(this.indexKey(event.provider), event.receivedAt, member)
      .exec();
  }

  async get(provider: string, id: string): Promise<ArchivedEvent | undefined> {
    const raw = await this.redis.get(this.eventKey(provider, id));
    return raw === null ? undefined : revive(JSON.parse(raw) as StoredEvent);
  }

  async list(options: ArchiveListOptions = {}): Promise<ArchivedEvent[]> {
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    const index = this.indexKey(options.provider);
    const min = options.after === undefined ? '-inf' : `(${String(options.after)}`;
    const members = await this.redis.zrangebyscore(index, min, '+inf', 'LIMIT', 0, limit);
    if (members.length === 0) return [];
    const raws = await this.redis.mget(members.map((m) => `${this.prefix}${m}`));
    const out: ArchivedEvent[] = [];
    const expired: string[] = [];
    raws.forEach((raw, i) => {
      const member = members[i];
      if (member === undefined) return;
      if (raw === null) expired.push(member);
      else out.push(revive(JSON.parse(raw) as StoredEvent));
    });
    if (expired.length > 0) {
      // Records with a ttl vanish on their own; their index entries are swept here.
      await this.redis
        .multi()
        .zrem(this.indexKey(), ...expired)
        .zrem(index, ...expired)
        .exec();
    }
    return out;
  }

  private eventKey(provider: string, id: string): string {
    return `${this.prefix}${archiveKey(provider, id)}`;
  }

  private indexKey(provider?: string): string {
    return provider === undefined ? `${this.prefix}index` : `${this.prefix}index:${provider}`;
  }
}

function revive(stored: StoredEvent): ArchivedEvent {
  return {
    provider: stored.provider,
    id: stored.id,
    type: stored.type,
    timestamp: stored.timestamp,
    receivedAt: stored.receivedAt,
    headers: stored.headers,
    body: Buffer.from(stored.body, 'base64'),
  };
}

const ADVANCE_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current and tonumber(current) >= tonumber(ARGV[1]) then
  return {0, current}
end
if ARGV[2] ~= '' then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
else
  redis.call('SET', KEYS[1], ARGV[1])
end
return {1, current or false}
`;

const ROLLBACK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2])
end
return 1
`;

export interface RedisVersionOptions extends RedisStoreOptions {
  /** Forget an aggregate's version after this long without updates. Default: keep forever. */
  ttlMs?: number;
}

/** Per-aggregate version in a plain key, advanced by a compare-and-set script. */
export class RedisVersionStore implements VersionStore {
  private readonly prefix: string;
  private readonly ttl: string;

  constructor(
    private readonly redis: Redis,
    options: RedisVersionOptions = {},
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}version:`;
    this.ttl = options.ttlMs === undefined ? '' : String(Math.max(1, Math.ceil(options.ttlMs)));
  }

  async advance(
    aggregate: string,
    version: number,
  ): Promise<{ applied: boolean; previous: number | undefined }> {
    const [applied, previous] = (await this.redis.eval(
      ADVANCE_SCRIPT,
      1,
      this.prefix + aggregate,
      String(version),
      this.ttl,
    )) as [number, string | null];
    return { applied: applied === 1, previous: previous === null ? undefined : Number(previous) };
  }

  async rollback(aggregate: string, version: number, previous: number | undefined): Promise<void> {
    await this.redis.eval(
      ROLLBACK_SCRIPT,
      1,
      this.prefix + aggregate,
      String(version),
      previous === undefined ? '' : String(previous),
    );
  }

  async get(aggregate: string): Promise<number | undefined> {
    const value = await this.redis.get(this.prefix + aggregate);
    return value === null ? undefined : Number(value);
  }
}
