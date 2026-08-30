import { randomUUID } from 'node:crypto';
import { Queue, type Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stripe } from '@mohadjillani/webhook-receiver-kit';
import { createApp, type JobData } from '../src/app.js';
import { createHandlers, type HandlerResult } from '../src/handlers.js';
import { createWorker } from '../src/worker.js';
import { fixture } from '../../../test/fixtures/index.js';
import { post, startServer, type TestServer } from '../../../test/helpers/server.js';

/**
 * End to end through a real queue: receiver accepts, worker processes from
 * the archive, duplicates never reach the worker, and an out-of-order
 * older event is skipped. Needs REDIS_URL; CI provides it.
 */
const url = process.env.REDIS_URL;

if (!url) {
  describe.skip('express-stripe example (set REDIS_URL to run)', () => {
    it('skipped: REDIS_URL is not set', () => undefined);
  });
} else {
  const secret = 'whsec_example_test';
  const provider = stripe({ secrets: secret });
  const keyPrefix = `webhook-example-test:${randomUUID()}:`;
  const queueName = `example-test-${randomUUID()}`;
  const log: string[] = [];
  let redis: Redis;
  let queue: Queue;
  let worker: Worker<JobData, HandlerResult>;
  let server: TestServer;
  const completed: HandlerResult[] = [];

  beforeAll(async () => {
    redis = new Redis(url, { maxRetriesPerRequest: null });
    queue = new Queue(queueName, { connection: redis });
    const app = createApp({ redis, queue, secrets: [secret], keyPrefix, log: (l) => log.push(l) });
    server = await startServer(app);
    worker = createWorker({
      connection: new Redis(url, { maxRetriesPerRequest: null }),
      queueName,
      keyPrefix,
      log: (l) => log.push(l),
    });
    worker.on('completed', (_job, result) => completed.push(result));
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await server.close();
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    let position = '0';
    do {
      const [next, keys] = await redis.scan(position, 'MATCH', `${keyPrefix}*`, 'COUNT', 500);
      position = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (position !== '0');
    await redis.quit();
  });

  const deliver = (body: Buffer) =>
    post(`${server.url}/webhooks/stripe`, { headers: provider.sign(body), body });

  const until = async (predicate: () => boolean, ms = 10_000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out; log so far:\n${log.join('\n')}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it('accepts, hands off, and processes each event exactly once', async () => {
    const paid = fixture('stripe/payment_intent.succeeded.json');
    const first = await deliver(paid);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ status: 'accepted' });
    await until(() => completed.length === 1);
    expect(completed[0]).toEqual({ handled: true, order: 'ord_1001', status: 'paid' });

    const again = await deliver(paid);
    expect(again.json).toEqual({ status: 'duplicate' });
    await new Promise((r) => setTimeout(r, 200));
    expect(completed).toHaveLength(1);

    const handlers = createHandlers(redis, keyPrefix);
    expect(await handlers.orderStatus('ord_1001')).toBe('paid');
  });

  it('skips an older event for the same order that arrives after a newer one', async () => {
    // charge.refunded (created 1720000200) arrives, then a stale payment_intent.succeeded
    // (created 1720000000) for the same order shows up with a new event id.
    const refunded = fixture('stripe/charge.refunded.json');
    expect((await deliver(refunded)).status).toBe(200);
    await until(() => completed.length === 2);
    expect(completed[1]).toEqual({ handled: true, order: 'ord_1001', status: 'refunded' });

    const stalePaid = Buffer.from(
      fixture('stripe/payment_intent.succeeded.json')
        .toString('utf8')
        .replace('evt_1PfxTestPaymentIntentSucceeded', 'evt_1PfxTestLateDuplicateDelivery'),
    );
    expect((await deliver(stalePaid)).json).toEqual({ status: 'accepted' });
    await until(() => completed.length === 3);
    expect(completed[2]).toEqual({ handled: false, reason: 'stale' });

    const handlers = createHandlers(redis, keyPrefix);
    expect(await handlers.orderStatus('ord_1001')).toBe('refunded');
    expect(log.filter((l) => l.startsWith('processed'))).toHaveLength(2);
  });

  it('answers 401 to a forged delivery without touching the queue', async () => {
    const before = await queue.getJobCounts();
    const res = await post(`${server.url}/webhooks/stripe`, {
      headers: {
        'Stripe-Signature': `t=${String(Math.floor(Date.now() / 1000))},v1=${'ab'.repeat(32)}`,
      },
      body: fixture('stripe/checkout.session.completed.json'),
    });
    expect(res.status).toBe(401);
    expect(await queue.getJobCounts()).toEqual(before);
  });
}
