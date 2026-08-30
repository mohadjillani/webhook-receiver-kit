import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseStripeSignature, stripe } from '../../src/providers/stripe.js';
import { fixture, stripeFixtures } from '../fixtures/index.js';

const secret = 'whsec_test_5nLqzJ3uQ0w8KfR2sT9xB4vC7dE1gH6m';
const nowSec = 1_720_000_000;
const nowMs = nowSec * 1000;

describe('parseStripeSignature', () => {
  it('extracts the timestamp and every v1 candidate, ignoring v0 and unknown keys', () => {
    expect(parseStripeSignature('t=1,v1=aa,v0=bb,v1=cc,x=y')).toEqual({
      timestamp: 1,
      signatures: ['aa', 'cc'],
    });
  });

  it('rejects shapes it cannot trust', () => {
    expect(parseStripeSignature('')).toBeUndefined();
    expect(parseStripeSignature('garbage')).toBeUndefined();
    expect(parseStripeSignature('v1=aa')).toBeUndefined();
    expect(parseStripeSignature('t=abc,v1=aa')).toBeUndefined();
    expect(parseStripeSignature('t=1,t=2,v1=aa')).toBeUndefined();
    expect(parseStripeSignature('t=1,v1=')).toBeUndefined();
    expect(parseStripeSignature('t=1')).toEqual({ timestamp: 1, signatures: [] });
  });
});

describe('stripe provider', () => {
  const provider = stripe({ secrets: secret });

  it('matches a signature computed by hand from the documented formula', () => {
    const body = fixture('stripe/payment_intent.succeeded.json');
    const v1 = createHmac('sha256', secret)
      .update(`${String(nowSec)}.`)
      .update(body)
      .digest('hex');
    const headers = { 'stripe-signature': `t=${String(nowSec)},v1=${v1}` };
    expect(provider.verify(body, headers, nowMs)).toEqual({
      ok: true,
      timestamp: nowSec,
      secretIndex: 0,
    });
    expect(provider.sign(body, { timestamp: nowSec })).toEqual({
      'Stripe-Signature': headers['stripe-signature'],
    });
  });

  it('verifies every committed fixture and extracts id and type', () => {
    for (const { body } of stripeFixtures()) {
      const headers = provider.sign(body, { timestamp: nowSec });
      expect(provider.verify(body, headers, nowMs).ok).toBe(true);
      const payload: unknown = JSON.parse(body.toString('utf8'));
      expect(provider.eventId(payload, {})).toMatch(/^evt_/);
      expect(provider.eventType(payload, {})).toMatch(/^[a-z_]+(\.[a-z_]+)+$/);
    }
  });

  it('accepts a header carrying signatures from two secrets during rotation', () => {
    const rotating = stripe({ secrets: ['whsec_old', 'whsec_new'] });
    const body = fixture('stripe/charge.refunded.json');
    const oldSig = createHmac('sha256', 'whsec_old')
      .update(`${String(nowSec)}.`)
      .update(body)
      .digest('hex');
    const newSig = createHmac('sha256', 'whsec_new')
      .update(`${String(nowSec)}.`)
      .update(body)
      .digest('hex');
    const both = { 'stripe-signature': `t=${String(nowSec)},v1=${oldSig},v1=${newSig}` };
    expect(rotating.verify(body, both, nowMs).ok).toBe(true);
    const onlyOld = { 'stripe-signature': `t=${String(nowSec)},v1=${oldSig}` };
    expect(rotating.verify(body, onlyOld, nowMs)).toMatchObject({ ok: true, secretIndex: 0 });
    const onlyNew = { 'stripe-signature': `t=${String(nowSec)},v1=${newSig}` };
    expect(rotating.verify(body, onlyNew, nowMs)).toMatchObject({ ok: true, secretIndex: 1 });
  });

  it('applies the 300 second default tolerance', () => {
    const body = fixture('stripe/checkout.session.completed.json');
    expect(provider.tolerance).toBe(300);
    const stale = provider.sign(body, { timestamp: nowSec - 301 });
    expect(provider.verify(body, stale, nowMs)).toEqual({ ok: false, reason: 'timestamp_stale' });
    const future = provider.sign(body, { timestamp: nowSec + 301 });
    expect(provider.verify(body, future, nowMs)).toEqual({ ok: false, reason: 'timestamp_future' });
  });

  it('treats non-hex or wrong-length v1 values as malformed', () => {
    const body = fixture('stripe/checkout.session.completed.json');
    expect(
      provider.verify(body, { 'stripe-signature': `t=${String(nowSec)},v1=zz` }, nowMs),
    ).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(
      provider.verify(
        body,
        { 'stripe-signature': `t=${String(nowSec)},v1=${'ab'.repeat(16)}` },
        nowMs,
      ),
    ).toEqual({ ok: false, reason: 'malformed_signature' });
    expect(provider.verify(body, { 'stripe-signature': 'nope' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, {}, nowMs)).toEqual({ ok: false, reason: 'missing_signature' });
  });

  it('returns undefined ids for payloads without a usable id', () => {
    expect(provider.eventId(null, {})).toBeUndefined();
    expect(provider.eventId({ id: 42 }, {})).toBeUndefined();
    expect(provider.eventId({ id: '' }, {})).toBeUndefined();
    expect(provider.eventType('str', {})).toBeUndefined();
  });
});
