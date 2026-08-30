import { describe, expect, it, vi } from 'vitest';
import { createReceiver } from '../../src/core/receiver.js';
import type { Outcome, WebhookEvent } from '../../src/core/outcomes.js';
import { hmac } from '../../src/providers/hmac.js';
import { MemoryArchiveStore, MemoryDedupeStore } from '../../src/stores/memory.js';
import type { ArchiveStore, DedupeStore } from '../../src/stores/types.js';

const secret = 'unit-secret';
const nowMs = 1_700_000_000_000;
const provider = hmac({ secrets: secret });
const body = (id: string, extra = ''): Buffer => Buffer.from(`{"id":"${id}"${extra}}`);

function deliver(raw: Buffer, id: string, at = nowMs) {
  return {
    rawBody: raw,
    headers: { ...provider.sign(raw, { timestamp: Math.floor(at / 1000) }), 'X-Webhook-Id': id },
  };
}

const failing = (message: string): DedupeStore & ArchiveStore => ({
  claim: () => Promise.reject(new Error(message)),
  release: () => Promise.resolve(),
  put: () => Promise.reject(new Error(message)),
  get: () => Promise.resolve(undefined),
  list: () => Promise.resolve([]),
});

describe('createReceiver', () => {
  it('refuses a dedupe ttl shorter than twice the tolerance window', () => {
    expect(() =>
      createReceiver({ provider, enqueue: () => undefined, dedupeTtlMs: 599_999 }),
    ).toThrow(/twice the provider tolerance/);
    expect(() =>
      createReceiver({ provider, enqueue: () => undefined, dedupeTtlMs: 600_000 }),
    ).not.toThrow();
    expect(() => createReceiver({ provider, enqueue: () => undefined, dedupeTtlMs: 0 })).toThrow(
      /positive/,
    );
    const noTs = hmac({ secrets: secret, timestampHeader: false });
    expect(() =>
      createReceiver({ provider: noTs, enqueue: () => undefined, dedupeTtlMs: 1 }),
    ).not.toThrow();
  });

  it('accepts, archives, and hands off a valid delivery once', async () => {
    const enqueue = vi.fn<(event: WebhookEvent) => void>();
    const archive = new MemoryArchiveStore();
    const outcomes: Outcome[] = [];
    const receiver = createReceiver({
      provider,
      enqueue,
      archive,
      clock: () => nowMs,
      onOutcome: (o) => outcomes.push(o),
    });
    const raw = body('evt_1', ',"type":"ping"');
    const first = await receiver.handle(deliver(raw, 'evt_1'));
    expect(first.status).toBe('accepted');
    expect(enqueue).toHaveBeenCalledTimes(1);
    const event = enqueue.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      provider: 'hmac',
      id: 'evt_1',
      type: undefined,
      timestamp: nowMs / 1000,
      receivedAt: nowMs,
      payload: { id: 'evt_1', type: 'ping' },
    });
    expect(event?.rawBody.equals(raw)).toBe(true);

    const archived = await archive.get('hmac', 'evt_1');
    expect(archived?.body.equals(raw)).toBe(true);
    expect(archived?.headers['x-webhook-id']).toBe('evt_1');

    const second = await receiver.handle(deliver(raw, 'evt_1'));
    expect(second.status).toBe('duplicate');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(outcomes.map((o) => o.status)).toEqual(['accepted', 'duplicate']);
  });

  it('rejects before parsing when the signature fails', async () => {
    const parse = vi.fn(() => ({}));
    const enqueue = vi.fn();
    const receiver = createReceiver({ provider, enqueue, parse, clock: () => nowMs });
    const raw = body('evt_2');
    const outcome = await receiver.handle({
      rawBody: raw,
      headers: { ...deliver(raw, 'evt_2').headers, 'X-Webhook-Signature': 'ab'.repeat(32) },
    });
    expect(outcome).toEqual({ status: 'rejected', reason: 'invalid_signature' });
    expect(parse).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects an unparsable or id-less body that is otherwise valid', async () => {
    const enqueue = vi.fn();
    const receiver = createReceiver({ provider, enqueue, clock: () => nowMs });
    const notJson = Buffer.from('id=evt_3');
    const invalid = await receiver.handle(deliver(notJson, 'evt_3'));
    expect(invalid).toMatchObject({ status: 'rejected', reason: 'invalid_payload' });
    expect(invalid.status === 'rejected' && invalid.error).toBeInstanceOf(SyntaxError);

    const raw = body('evt_4');
    const { 'X-Webhook-Id': _drop, ...headers } = deliver(raw, 'evt_4').headers;
    expect(await receiver.handle({ rawBody: raw, headers })).toEqual({
      status: 'rejected',
      reason: 'missing_event_id',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('fails closed with 503 semantics when the dedupe store is down', async () => {
    const enqueue = vi.fn();
    const receiver = createReceiver({
      provider,
      enqueue,
      dedupe: failing('redis down'),
      clock: () => nowMs,
    });
    const raw = body('evt_5');
    const outcome = await receiver.handle(deliver(raw, 'evt_5'));
    expect(outcome).toMatchObject({ status: 'rejected', reason: 'store_unavailable' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('can be told to accept without dedupe or archive, and says so', async () => {
    const enqueue = vi.fn();
    const receiver = createReceiver({
      provider,
      enqueue,
      dedupe: failing('redis down'),
      archive: failing('mongo down'),
      onStoreError: 'accept',
      clock: () => nowMs,
    });
    const raw = body('evt_6');
    const outcome = await receiver.handle(deliver(raw, 'evt_6'));
    expect(outcome).toMatchObject({
      status: 'accepted',
      degraded: ['dedupe_unavailable', 'archive_unavailable'],
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when the archive fails so the retry is accepted', async () => {
    const dedupe = new MemoryDedupeStore();
    let archiveDown = true;
    const archive = new MemoryArchiveStore();
    const flaky: ArchiveStore = {
      put: (e) => (archiveDown ? Promise.reject(new Error('mongo down')) : archive.put(e)),
      get: (p, i) => archive.get(p, i),
      list: (o) => archive.list(o),
    };
    const enqueue = vi.fn();
    const receiver = createReceiver({
      provider,
      enqueue,
      dedupe,
      archive: flaky,
      clock: () => nowMs,
    });
    const raw = body('evt_7');
    expect(await receiver.handle(deliver(raw, 'evt_7'))).toMatchObject({
      status: 'rejected',
      reason: 'store_unavailable',
    });
    expect(dedupe.size).toBe(0);
    archiveDown = false;
    expect((await receiver.handle(deliver(raw, 'evt_7'))).status).toBe('accepted');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when enqueue throws so the retry is accepted', async () => {
    const dedupe = new MemoryDedupeStore();
    const archive = new MemoryArchiveStore();
    const enqueue = vi
      .fn<(event: WebhookEvent) => Promise<void>>()
      .mockRejectedValueOnce(new Error('queue down'))
      .mockResolvedValue(undefined);
    const receiver = createReceiver({ provider, enqueue, dedupe, archive, clock: () => nowMs });
    const raw = body('evt_8');
    const failed = await receiver.handle(deliver(raw, 'evt_8'));
    expect(failed).toMatchObject({ status: 'rejected', reason: 'enqueue_failed' });
    expect(failed.status === 'rejected' && (failed.error as Error).message).toBe('queue down');
    expect(dedupe.size).toBe(0);
    // The archive already holds the event, so even a lost retry is recoverable.
    expect(await archive.get('hmac', 'evt_8')).toBeDefined();

    const retried = await receiver.handle(deliver(raw, 'evt_8'));
    expect(retried.status).toBe('accepted');
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('still reports the primary failure when the release itself fails', async () => {
    const dedupe: DedupeStore = {
      claim: () => Promise.resolve(true),
      release: () => Promise.reject(new Error('also down')),
    };
    const receiver = createReceiver({
      provider,
      enqueue: () => Promise.reject(new Error('queue down')),
      dedupe,
      clock: () => nowMs,
    });
    const raw = body('evt_9');
    expect(await receiver.handle(deliver(raw, 'evt_9'))).toMatchObject({
      status: 'rejected',
      reason: 'enqueue_failed',
    });
  });

  it('lets a replay through again once the dedupe ttl has passed', async () => {
    let now = nowMs;
    const dedupe = new MemoryDedupeStore({ clock: () => now });
    const enqueue = vi.fn();
    const receiver = createReceiver({
      provider,
      enqueue,
      dedupe,
      dedupeTtlMs: 600_000,
      clock: () => now,
    });
    const raw = body('evt_10');
    expect((await receiver.handle(deliver(raw, 'evt_10', now))).status).toBe('accepted');
    now += 599_000;
    expect((await receiver.handle(deliver(raw, 'evt_10', now))).status).toBe('duplicate');
    now += 2_000;
    expect((await receiver.handle(deliver(raw, 'evt_10', now))).status).toBe('accepted');
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('forwards adapter-decided outcomes to onOutcome through report()', () => {
    const onOutcome = vi.fn();
    const receiver = createReceiver({ provider, enqueue: () => undefined, onOutcome });
    const delivery = { rawBody: Buffer.alloc(0), headers: {} };
    receiver.report({ status: 'rejected', reason: 'body_too_large' }, delivery);
    expect(onOutcome).toHaveBeenCalledWith(
      { status: 'rejected', reason: 'body_too_large' },
      delivery,
    );
  });
});
