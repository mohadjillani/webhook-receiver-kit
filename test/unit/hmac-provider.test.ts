import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hmac } from '../../src/providers/hmac.js';

const body = Buffer.from('{"id":"evt_1","type":"ping"}');
const nowMs = 1_700_000_000_000;
const nowSec = 1_700_000_000;

describe('hmac provider', () => {
  it('signs and verifies with the default header scheme', () => {
    const provider = hmac({ secrets: 'top-secret' });
    const headers = provider.sign(body, { timestamp: nowSec });
    // Independently computed: HMAC-SHA256(secret, "<ts>.<body>") as hex.
    const expected = createHmac('sha256', 'top-secret')
      .update(`${String(nowSec)}.`)
      .update(body)
      .digest('hex');
    expect(headers).toEqual({
      'X-Webhook-Signature': expected,
      'X-Webhook-Timestamp': String(nowSec),
    });
    expect(provider.verify(body, headers, nowMs)).toEqual({
      ok: true,
      timestamp: nowSec,
      secretIndex: 0,
    });
    expect(provider.eventId({}, { 'x-webhook-id': 'evt_1' })).toBe('evt_1');
  });

  it('matches a fixed vector', () => {
    const provider = hmac({ secrets: 'key' });
    const headers = {
      'x-webhook-signature': 'a438e398bfafc57e4396bb7fc2304422f0f768e965d073ca313cb52e22e6ad03',
      'x-webhook-timestamp': '1700000000',
    };
    expect(provider.verify(Buffer.from('{"a":1}'), headers, nowMs).ok).toBe(true);
  });

  it('accepts any of the rotated secrets', () => {
    const provider = hmac({ secrets: ['retiring', 'current'] });
    const old = provider.sign(body, { secret: 'retiring', timestamp: nowSec });
    const fresh = provider.sign(body, { secret: 'current', timestamp: nowSec });
    expect(provider.verify(body, old, nowMs)).toMatchObject({ ok: true, secretIndex: 0 });
    expect(provider.verify(body, fresh, nowMs)).toMatchObject({ ok: true, secretIndex: 1 });
    const gone = provider.sign(body, { secret: 'retired-last-quarter', timestamp: nowSec });
    expect(provider.verify(body, gone, nowMs)).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('reports a missing or unparsable timestamp as malformed', () => {
    const provider = hmac({ secrets: 's' });
    const headers = provider.sign(body, { timestamp: nowSec });
    const { 'X-Webhook-Timestamp': _drop, ...withoutTs } = headers;
    expect(provider.verify(body, withoutTs, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { ...headers, 'X-Webhook-Timestamp': 'soon' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { ...headers, 'X-Webhook-Timestamp': '1.5e9' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
  });

  it('supports prefixed, timestamp-less schemes such as github', () => {
    const provider = hmac({
      name: 'github',
      secrets: 'gh-secret',
      header: 'X-Hub-Signature-256',
      prefix: 'sha256=',
      timestampHeader: false,
      eventIdHeader: 'X-GitHub-Delivery',
    });
    expect(provider.tolerance).toBe(false);
    const headers = provider.sign(body);
    expect(headers).toEqual({
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'gh-secret').update(body).digest('hex')}`,
    });
    expect(provider.verify(body, headers, nowMs)).toEqual({
      ok: true,
      timestamp: undefined,
      secretIndex: 0,
    });
    expect(provider.verify(body, { 'x-hub-signature-256': 'sha1=abcd' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { 'x-hub-signature-256': 'sha256=' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.eventId({}, { 'x-github-delivery': 'd-1' })).toBe('d-1');
  });

  it('supports base64 signatures and a custom signed payload', () => {
    const provider = hmac({
      name: 'slack-like',
      secrets: 'slack',
      header: 'X-Signature',
      timestampHeader: 'X-Request-Timestamp',
      encoding: 'base64',
      prefix: 'v0=',
      algorithm: 'sha512',
      signedPayload: ({ rawBody, timestamp }) =>
        Buffer.concat([Buffer.from(`v0:${String(timestamp)}:`), rawBody]),
      eventId: (payload) => (payload as { event_id?: string }).event_id,
      eventType: (payload) => (payload as { type?: string }).type,
    });
    const headers = provider.sign(body, { timestamp: nowSec });
    const expected = createHmac('sha512', 'slack')
      .update(`v0:${String(nowSec)}:`)
      .update(body)
      .digest('base64');
    expect(headers['X-Signature']).toBe(`v0=${expected}`);
    expect(provider.verify(body, headers, nowMs).ok).toBe(true);
    expect(provider.verify(body, { ...headers, 'X-Signature': 'v0=***' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.eventId({ event_id: 'e1' }, {})).toBe('e1');
    expect(provider.eventType({ type: 'message' }, {})).toBe('message');
  });

  it('rejects odd-length or non-hex signatures as malformed, not invalid', () => {
    const provider = hmac({ secrets: 's' });
    const headers = provider.sign(body, { timestamp: nowSec });
    expect(provider.verify(body, { ...headers, 'X-Webhook-Signature': 'abc' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { ...headers, 'X-Webhook-Signature': 'xyz!' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
  });
});
