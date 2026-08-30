import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defineProvider, type ProviderDefinition } from '../../src/providers/define.js';

/** A minimal scheme: `X-Sig: <ts>:<hex hmac of "<ts>.<body>">`. */
const scheme = (overrides: Partial<ProviderDefinition> = {}): ProviderDefinition => ({
  name: 'test',
  secrets: ['s1'],
  parse: (headers) => {
    const raw = headers['x-sig'];
    if (typeof raw !== 'string') return 'missing';
    const [ts, ...sigs] = raw.split(':');
    const timestamp = Number(ts);
    if (!Number.isInteger(timestamp)) return 'malformed';
    return { timestamp, signatures: sigs };
  },
  compute: (secret, body, ts) =>
    createHmac('sha256', secret)
      .update(`${String(ts)}.`)
      .update(body)
      .digest(),
  decode: (sig) =>
    /^[0-9a-f]+$/i.test(sig) && sig.length % 2 === 0 ? Buffer.from(sig, 'hex') : undefined,
  eventId: (payload) => (payload as { id?: string }).id,
  sign: (body, secret, ts) => ({
    'x-sig': `${String(ts)}:${createHmac('sha256', secret)
      .update(`${String(ts)}.`)
      .update(body)
      .digest('hex')}`,
  }),
  ...overrides,
});

const body = Buffer.from('{"id":"evt_1"}');
const nowMs = 1_700_000_000_000;
const nowSec = nowMs / 1000;

describe('defineProvider', () => {
  it('rejects construction without a usable secret', () => {
    expect(() => defineProvider(scheme({ secrets: [] }))).toThrow(/non-empty secret/);
    expect(() => defineProvider(scheme({ secrets: '' }))).toThrow(/non-empty secret/);
    expect(() => defineProvider(scheme({ tolerance: -1 }))).toThrow(/tolerance/);
  });

  it('accepts a correctly signed delivery and reports which secret matched', () => {
    const provider = defineProvider(scheme({ secrets: ['old', 'new'] }));
    const headers = provider.sign(body, { secret: 'new', timestamp: nowSec });
    expect(provider.verify(body, headers, nowMs)).toEqual({
      ok: true,
      timestamp: nowSec,
      secretIndex: 1,
    });
  });

  it('reports missing, malformed, and invalid signatures in that order', () => {
    const provider = defineProvider(scheme());
    expect(provider.verify(body, {}, nowMs)).toEqual({ ok: false, reason: 'missing_signature' });
    expect(provider.verify(body, { 'x-sig': 'nonsense' }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { 'x-sig': `${String(nowSec)}:` }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(provider.verify(body, { 'x-sig': `${String(nowSec)}:zz` }, nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    const forged = provider.sign(body, { secret: 'other', timestamp: nowSec });
    expect(provider.verify(body, forged, nowMs)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('checks the timestamp only after the signature is valid', () => {
    const provider = defineProvider(scheme({ tolerance: 60 }));
    const stale = provider.sign(body, { timestamp: nowSec - 61 });
    expect(provider.verify(body, stale, nowMs)).toEqual({ ok: false, reason: 'timestamp_stale' });
    const edge = provider.sign(body, { timestamp: nowSec - 60 });
    expect(provider.verify(body, edge, nowMs).ok).toBe(true);
    const future = provider.sign(body, { timestamp: nowSec + 61 });
    expect(provider.verify(body, future, nowMs)).toEqual({ ok: false, reason: 'timestamp_future' });
    const staleAndForged = { 'x-sig': `${String(nowSec - 999)}:${'ab'.repeat(32)}` };
    expect(provider.verify(body, staleAndForged, nowMs)).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('requires a timestamp unless tolerance is disabled', () => {
    const noTs = scheme({
      parse: (headers) =>
        typeof headers['x-sig'] === 'string' ? { signatures: [headers['x-sig']] } : 'missing',
      compute: (secret, b) => createHmac('sha256', secret).update(b).digest(),
      sign: (b, secret) => ({ 'x-sig': createHmac('sha256', secret).update(b).digest('hex') }),
    });
    const strict = defineProvider(noTs);
    expect(strict.verify(body, strict.sign(body), nowMs)).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    const relaxed = defineProvider({ ...noTs, tolerance: false });
    expect(relaxed.verify(body, relaxed.sign(body), nowMs)).toEqual({
      ok: true,
      timestamp: undefined,
      secretIndex: 0,
    });
  });

  it('signs with the first secret and the current time by default', () => {
    const provider = defineProvider(scheme({ secrets: ['first', 'second'] }));
    const headers = provider.sign(body);
    const result = provider.verify(body, headers, Date.now());
    expect(result.ok && result.secretIndex).toBe(0);
  });
});
