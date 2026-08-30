import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webhookHandler, type ExpressWebhookOptions } from '../../src/adapters/express.js';
import type { Outcome } from '../../src/core/outcomes.js';
import { createReceiver, type ReceiverOptions } from '../../src/core/receiver.js';
import { stripe } from '../../src/providers/stripe.js';
import { fixture } from '../fixtures/index.js';
import { post, startServer, type TestServer } from '../helpers/server.js';

const secret = 'whsec_express_test';
const provider = stripe({ secrets: secret });
const body = fixture('stripe/payment_intent.succeeded.json');
const signed = (raw: Buffer = body, timestamp?: number) =>
  provider.sign(raw, timestamp === undefined ? {} : { timestamp });

let servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

async function build(
  overrides: Partial<ReceiverOptions> = {},
  handlerOptions: ExpressWebhookOptions = {},
  mount: (app: express.Express) => void = () => undefined,
) {
  const enqueue = vi.fn();
  const outcomes: Outcome[] = [];
  const receiver = createReceiver({
    provider,
    enqueue,
    onOutcome: (o) => outcomes.push(o),
    ...overrides,
  });
  const app = express();
  mount(app);
  app.post('/webhooks/stripe', webhookHandler(receiver, handlerOptions));
  app.use(
    (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: 'unhandled', message: err.message });
    },
  );
  const server = await startServer(app);
  servers.push(server);
  const url = `${server.url}/webhooks/stripe`;
  return { url, enqueue, outcomes };
}

describe('webhookHandler', () => {
  it('accepts a valid delivery and answers the duplicate with 200 too', async () => {
    const t = await build();
    const first = await post(t.url, {
      headers: signed(),
      body,
      contentType: 'application/json; charset=utf-8',
    });
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ status: 'accepted' });
    const second = await post(t.url, { headers: signed(), body });
    expect(second.status).toBe(200);
    expect(second.json).toEqual({ status: 'duplicate' });
    expect(t.enqueue).toHaveBeenCalledTimes(1);
    expect(t.outcomes.map((o) => o.status)).toEqual(['accepted', 'duplicate']);
  });

  it('answers 401 with the same body for every verification failure', async () => {
    const t = await build();
    const cases = [
      {},
      { 'Stripe-Signature': 'garbage' },
      { 'Stripe-Signature': `t=${String(Math.floor(Date.now() / 1000))},v1=${'00'.repeat(32)}` },
      signed(body, Math.floor(Date.now() / 1000) - 1000),
    ];
    for (const headers of cases) {
      const res = await post(t.url, { headers, body });
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ error: 'unauthorized' });
    }
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it('refuses an oversized body with 413 before verifying anything', async () => {
    const t = await build({}, { limit: body.length - 1 });
    const res = await post(t.url, { headers: signed(), body });
    expect(res.status).toBe(413);
    expect(res.json).toEqual({ error: 'payload_too_large' });
    expect(t.outcomes).toEqual([{ status: 'rejected', reason: 'body_too_large' }]);
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it('refuses the wrong media type with 415 before reading the body', async () => {
    const t = await build();
    const res = await post(t.url, { headers: signed(), body, contentType: 'text/plain' });
    expect(res.status).toBe(415);
    expect(res.json).toEqual({ error: 'unsupported_media_type' });
    expect(t.outcomes).toEqual([{ status: 'rejected', reason: 'unsupported_media_type' }]);

    const any = await build({}, { contentType: false });
    const ok = await post(any.url, { headers: signed(), body, contentType: 'text/plain' });
    expect(ok.status).toBe(200);

    const list = await build(
      {},
      { contentType: ['application/json', 'application/vnd.custom+json'] },
    );
    const custom = await post(list.url, {
      headers: signed(),
      body,
      contentType: 'application/vnd.custom+json',
    });
    expect(custom.status).toBe(200);
  });

  it('answers 503 with Retry-After when the store is down', async () => {
    const t = await build(
      {
        dedupe: {
          claim: () => Promise.reject(new Error('down')),
          release: () => Promise.resolve(),
        },
      },
      { retryAfterSeconds: 7 },
    );
    const res = await post(t.url, { headers: signed(), body });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('7');
    expect(res.json).toEqual({ error: 'service_unavailable' });
  });

  it('answers 500 when enqueue throws so the provider retries', async () => {
    const t = await build({ enqueue: () => Promise.reject(new Error('queue down')) });
    const res = await post(t.url, { headers: signed(), body });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'internal_error' });
    expect(t.outcomes[0]).toMatchObject({ status: 'rejected', reason: 'enqueue_failed' });
  });

  it('detects a JSON parser mounted ahead of it instead of verifying nothing', async () => {
    const t = await build({}, {}, (app) => app.use(express.json()));
    const res = await post(t.url, { headers: signed(), body });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'internal_error' });
    expect(t.outcomes).toEqual([{ status: 'rejected', reason: 'raw_body_unavailable' }]);
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it('treats an empty body as empty bytes rather than a misconfiguration', async () => {
    const t = await build();
    const res = await post(t.url);
    expect(res.status).toBe(401);
    expect(t.outcomes).toEqual([{ status: 'rejected', reason: 'missing_signature' }]);
  });

  it('lets a custom respond function shape the response', async () => {
    const t = await build(
      {},
      {
        respond: (outcome, _req, res) => {
          res.status(outcome.status === 'rejected' ? 418 : 202).send(outcome.status);
        },
      },
    );
    const ok = await post(t.url, { headers: signed(), body });
    expect(ok.status).toBe(202);
    expect(ok.text).toBe('accepted');
    const bad = await post(t.url, { body });
    expect(bad.status).toBe(418);
  });

  it('forwards unexpected errors to the app error handler', async () => {
    const broken = {
      ...provider,
      verify: () => {
        throw new Error('boom');
      },
    };
    const t = await build({ provider: broken });
    const res = await post(t.url, { headers: signed(), body });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'unhandled', message: 'boom' });
  });
});
