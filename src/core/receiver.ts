import { MemoryDedupeStore } from '../stores/memory.js';
import type { ArchiveStore, DedupeStore } from '../stores/types.js';
import type { Provider } from '../providers/define.js';
import type { WebhookHeaders } from './headers.js';
import type { Degradation, Outcome, WebhookEvent } from './outcomes.js';

/** A delivery as it arrived: the exact bytes and the headers. Nothing parsed. */
export interface Delivery {
  rawBody: Buffer;
  headers: WebhookHeaders;
}

export type StoreErrorPolicy = 'reject' | 'accept';

export interface ReceiverOptions {
  provider: Provider;
  /**
   * Hand the event to whatever processes it: a queue, a job table, a channel.
   * Must not do the work itself. Throwing makes the delivery fail with 500 so
   * the provider retries; the dedupe claim is released first.
   */
  enqueue: (event: WebhookEvent) => Promise<void> | void;
  /** Default: an in-process store, which is only correct for a single instance. */
  dedupe?: DedupeStore;
  /** Optional raw-event archive written before hand-off. */
  archive?: ArchiveStore;
  /**
   * How long an event id stays claimed. Must be at least twice the provider's
   * timestamp tolerance so a replay inside the signature window is always a
   * duplicate. Default 24 hours.
   */
  dedupeTtlMs?: number;
  /**
   * What to do when a store throws. `reject` (default) answers 503 so the
   * provider retries once the store is back; `accept` skips the failed step
   * and hands the event off anyway, at the cost of possible double processing.
   */
  onStoreError?: StoreErrorPolicy;
  /** Called with every outcome, including rejections. The place to log and count. */
  onOutcome?: (outcome: Outcome, delivery: Delivery) => void;
  /** Turn the raw body into the payload. Default `JSON.parse`. */
  parse?: (rawBody: Buffer) => unknown;
  /** Time source in Unix milliseconds. */
  clock?: () => number;
}

export interface Receiver {
  readonly provider: Provider;
  readonly dedupeTtlMs: number;
  /** Run the pipeline on one delivery. Never throws for a delivery problem; only for a bug. */
  handle: (delivery: Delivery) => Promise<Outcome>;
  /** Record an outcome the adapter decided before the pipeline ran (413, 415, ...). */
  report: (outcome: Outcome, delivery: Delivery) => void;
}

const DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

export function createReceiver(options: ReceiverOptions): Receiver {
  const { provider } = options;
  const dedupe = options.dedupe ?? new MemoryDedupeStore();
  const archive = options.archive;
  const policy = options.onStoreError ?? 'reject';
  const parse = options.parse ?? ((raw: Buffer) => JSON.parse(raw.toString('utf8')) as unknown);
  const clock = options.clock ?? Date.now;
  const dedupeTtlMs = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
  const onOutcome = options.onOutcome ?? (() => undefined);

  if (!(Number.isFinite(dedupeTtlMs) && dedupeTtlMs > 0)) {
    throw new Error('dedupeTtlMs must be a positive number of milliseconds');
  }
  if (provider.tolerance !== false && dedupeTtlMs < 2 * provider.tolerance * 1000) {
    throw new Error(
      `dedupeTtlMs (${String(dedupeTtlMs)}) must be at least twice the provider tolerance ` +
        `(${String(provider.tolerance)}s): a replay inside the signature window would otherwise be accepted`,
    );
  }

  const releaseQuietly = async (key: string): Promise<void> => {
    try {
      await dedupe.release(key);
    } catch {
      // The primary failure is already in the outcome. If the release also
      // fails the event is still in the archive (when one is configured).
    }
  };

  const run = async (delivery: Delivery): Promise<Outcome> => {
    const now = clock();
    const verified = provider.verify(delivery.rawBody, delivery.headers, now);
    if (!verified.ok) return { status: 'rejected', reason: verified.reason };

    let payload: unknown;
    try {
      payload = parse(delivery.rawBody);
    } catch (error) {
      return { status: 'rejected', reason: 'invalid_payload', error };
    }

    const id = provider.eventId(payload, delivery.headers);
    if (id === undefined) return { status: 'rejected', reason: 'missing_event_id' };

    const event: WebhookEvent = {
      provider: provider.name,
      id,
      type: provider.eventType(payload, delivery.headers),
      timestamp: verified.timestamp,
      receivedAt: now,
      payload,
      rawBody: delivery.rawBody,
      headers: delivery.headers,
    };
    const key = `${provider.name}:${id}`;
    const degraded: Degradation[] = [];

    let claimed: boolean;
    try {
      claimed = await dedupe.claim(key, dedupeTtlMs);
    } catch (error) {
      if (policy === 'reject') return { status: 'rejected', reason: 'store_unavailable', error };
      degraded.push('dedupe_unavailable');
      claimed = true;
    }
    if (!claimed) return { status: 'duplicate', event };

    if (archive) {
      try {
        await archive.put({
          provider: event.provider,
          id: event.id,
          type: event.type,
          timestamp: event.timestamp,
          receivedAt: event.receivedAt,
          headers: flattenHeaders(delivery.headers),
          body: delivery.rawBody,
        });
      } catch (error) {
        if (policy === 'reject') {
          await releaseQuietly(key);
          return { status: 'rejected', reason: 'store_unavailable', error };
        }
        degraded.push('archive_unavailable');
      }
    }

    try {
      await options.enqueue(event);
    } catch (error) {
      await releaseQuietly(key);
      return { status: 'rejected', reason: 'enqueue_failed', error };
    }

    return degraded.length > 0
      ? { status: 'accepted', event, degraded }
      : { status: 'accepted', event };
  };

  return {
    provider,
    dedupeTtlMs,
    handle: async (delivery) => {
      const outcome = await run(delivery);
      onOutcome(outcome, delivery);
      return outcome;
    },
    report: (outcome, delivery) => {
      onOutcome(outcome, delivery);
    },
  };
}

function flattenHeaders(headers: WebhookHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}
