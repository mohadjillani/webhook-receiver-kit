import type { PostOptions } from '../helpers/server.js';
import type { ProviderSpec } from './providers.js';
import type { Provider } from '../../src/providers/define.js';
import type { StoreErrorPolicy } from '../../src/core/receiver.js';

export const SECRETS = {
  current: 'whsec_current_k3yF0rT3st1ng',
  previous: 'whsec_previous_r0tat3d0ut',
};
export const RETIRED_SECRET = 'whsec_retired_l4stQu4rt3r';
export const BODY_LIMIT = 64 * 1024;
export const BURST_SIZE = 50;
export const NESTING_DEPTH = 20_000;

/** Everything a case can control about the receiver it attacks. */
export interface CaseSetup {
  /** Secrets the receiver is configured with. Default: current + previous (rotation in progress). */
  secrets?: string[];
  onStoreError?: StoreErrorPolicy;
  /** Make the dedupe store throw on every call. */
  storeDown?: boolean;
  /** Make `enqueue` throw the first N times. */
  enqueueFailures?: number;
}

export interface CaseContext {
  spec: ProviderSpec;
  provider: Provider;
  /** A valid, fresh event body, unique per case. */
  body: Buffer;
  /** Unix seconds "now", as the receiver's clock sees it. */
  now: number;
  /** A valid header set for `body` signed with the current secret at `now`. */
  valid: () => Record<string, string>;
  /** Sign arbitrary bytes with an arbitrary secret at an arbitrary time. */
  sign: (body: Buffer, secret?: string, timestamp?: number) => Record<string, string>;
}

/** What the suite observed for one case, in the same shape it expects. */
export interface Observation {
  /** e.g. `rejected (invalid_signature)`, `accepted`, `accepted x1, duplicate x49`. */
  outcome: string;
  /** e.g. `401`, `200`, `200 x50`, `500 then 200`. */
  http: string;
  enqueueCalls: number;
  /** Whether the body was ever handed to the JSON parser. */
  parsed: boolean;
}

export interface AttackCase {
  id: string;
  /** One line for the report table. */
  delivery: string;
  /** Which report table the case belongs to. */
  group: 'hostile' | 'failure';
  setup?: CaseSetup;
  /** Deliveries to send, in order; `parallel` sends them all at once. */
  deliveries: (ctx: CaseContext) => PostOptions[];
  parallel?: boolean;
  expected: Observation;
}

const rejected = (reason: string, http: number, parsed = false): Observation => ({
  outcome: `rejected (${reason})`,
  http: String(http),
  enqueueCalls: 0,
  parsed,
});

const accepted: Observation = { outcome: 'accepted', http: '200', enqueueCalls: 1, parsed: true };

const tamper = (body: Buffer): Buffer => {
  const copy = Buffer.from(body);
  const at = copy.indexOf('4999');
  if (at === -1) throw new Error('fixture no longer contains the amount to tamper with');
  copy.write('4998', at);
  return copy;
};

const nested = (id: string, depth: number): Buffer =>
  Buffer.from(`{"id":"${id}","type":"deep","data":${'['.repeat(depth)}${']'.repeat(depth)}}`);

const idOf = (body: Buffer): string => (JSON.parse(body.toString('utf8')) as { id: string }).id;

export const attackCases: AttackCase[] = [
  {
    id: 'valid',
    delivery: 'Correctly signed, fresh timestamp (control)',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.valid(), body: c.body }],
    expected: accepted,
  },
  {
    id: 'forged-signature',
    delivery: 'Well-formed header, random signature bytes',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.spec.forged(c.now), body: c.body }],
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'wrong-secret',
    delivery: 'Signed with a secret the receiver never had',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.sign(c.body, 'whsec_someone_elses'), body: c.body }],
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'retired-secret',
    delivery: 'Signed with a secret removed after rotation',
    group: 'hostile',
    setup: { secrets: [SECRETS.current] },
    deliveries: (c) => [{ headers: c.sign(c.body, RETIRED_SECRET), body: c.body }],
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'rotated-secret',
    delivery: 'Signed with the previous secret during rotation',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.sign(c.body, SECRETS.previous), body: c.body }],
    expected: accepted,
  },
  {
    id: 'tampered-body',
    delivery: 'Valid signature, one byte of the body changed (amount 4999 to 4998)',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.valid(), body: tamper(c.body) }],
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'swapped-timestamp',
    delivery: 'Valid signature, timestamp in the header moved by 10 seconds',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.spec.withTimestamp(c.valid(), c.now + 10), body: c.body }],
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'stale-timestamp',
    delivery: 'Correctly signed 301 seconds ago (tolerance 300)',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.sign(c.body, SECRETS.current, c.now - 301), body: c.body }],
    expected: rejected('timestamp_stale', 401),
  },
  {
    id: 'future-timestamp',
    delivery: 'Correctly signed 301 seconds in the future',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.sign(c.body, SECRETS.current, c.now + 301), body: c.body }],
    expected: rejected('timestamp_future', 401),
  },
  {
    id: 'missing-header',
    delivery: 'No signature header at all',
    group: 'hostile',
    deliveries: (c) => [{ body: c.body }],
    expected: rejected('missing_signature', 401),
  },
  {
    id: 'malformed-header',
    delivery: 'Signature header present but unparsable',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.spec.malformed(c.now), body: c.body }],
    expected: rejected('malformed_signature', 401),
  },
  {
    id: 'empty-signature',
    delivery: 'Header parses but carries no signature',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.spec.emptySignature(c.now), body: c.body }],
    expected: rejected('malformed_signature', 401),
  },
  {
    id: 'replayed-event',
    delivery: 'The same valid delivery sent twice, one after the other',
    group: 'hostile',
    deliveries: (c) => [
      { headers: c.valid(), body: c.body },
      { headers: c.valid(), body: c.body },
    ],
    expected: { outcome: 'accepted, duplicate', http: '200, 200', enqueueCalls: 1, parsed: true },
  },
  {
    id: 'concurrent-burst',
    delivery: `${String(BURST_SIZE)} identical valid deliveries at the same instant`,
    group: 'hostile',
    parallel: true,
    deliveries: (c) =>
      Array.from({ length: BURST_SIZE }, () => ({ headers: c.valid(), body: c.body })),
    expected: {
      outcome: `accepted x1, duplicate x${String(BURST_SIZE - 1)}`,
      http: `200 x${String(BURST_SIZE)}`,
      enqueueCalls: 1,
      parsed: true,
    },
  },
  {
    id: 'oversized-body',
    delivery: `Valid signature over a body one byte past the ${String(BODY_LIMIT / 1024)} KiB limit`,
    group: 'hostile',
    deliveries: (c) => {
      const padding = ' '.repeat(BODY_LIMIT + 1 - c.body.length);
      const big = Buffer.from(c.body.toString('utf8').replace(/}\s*$/, `,"pad":"${padding}"}`));
      return [{ headers: c.sign(big), body: big }];
    },
    expected: rejected('body_too_large', 413),
  },
  {
    id: 'wrong-content-type',
    delivery: 'Valid signature, Content-Type text/plain',
    group: 'hostile',
    deliveries: (c) => [{ headers: c.valid(), body: c.body, contentType: 'text/plain' }],
    expected: rejected('unsupported_media_type', 415),
  },
  {
    id: 'nested-json-unsigned',
    delivery: `JSON nested ${String(NESTING_DEPTH)} levels deep, forged signature`,
    group: 'hostile',
    deliveries: (c) => {
      const body = nested(idOf(c.body), NESTING_DEPTH);
      return [{ headers: c.spec.forged(c.now), body }];
    },
    expected: rejected('invalid_signature', 401),
  },
  {
    id: 'nested-json-signed',
    delivery: `JSON nested ${String(NESTING_DEPTH)} levels deep, correctly signed`,
    group: 'hostile',
    deliveries: (c) => {
      const body = nested(idOf(c.body), NESTING_DEPTH);
      return [{ headers: c.sign(body), body }];
    },
    expected: accepted,
  },
  {
    id: 'non-json-body',
    delivery: 'Correctly signed body that is not JSON',
    group: 'hostile',
    deliveries: (c) => {
      const body = Buffer.from('id=evt_1&type=ping');
      return [{ headers: c.sign(body), body }];
    },
    expected: rejected('invalid_payload', 400, true),
  },
  {
    id: 'missing-event-id',
    delivery: 'Correctly signed JSON without an event id',
    group: 'hostile',
    deliveries: (c) => {
      const body = Buffer.from('{"type":"ping","data":{}}');
      return [{ headers: c.sign(body), body }];
    },
    expected: rejected('missing_event_id', 400, true),
  },
  {
    id: 'dedupe-store-down',
    delivery: 'Valid delivery while the dedupe store is unreachable (default policy)',
    group: 'failure',
    setup: { storeDown: true },
    deliveries: (c) => [{ headers: c.valid(), body: c.body }],
    expected: rejected('store_unavailable', 503, true),
  },
  {
    id: 'dedupe-store-down-accept',
    delivery: "Same outage with onStoreError: 'accept'",
    group: 'failure',
    setup: { storeDown: true, onStoreError: 'accept' },
    deliveries: (c) => [{ headers: c.valid(), body: c.body }],
    expected: {
      outcome: 'accepted (dedupe_unavailable)',
      http: '200',
      enqueueCalls: 1,
      parsed: true,
    },
  },
  {
    id: 'enqueue-fails-then-retry',
    delivery: 'enqueue throws once; the provider retries the same event',
    group: 'failure',
    setup: { enqueueFailures: 1 },
    deliveries: (c) => [
      { headers: c.valid(), body: c.body },
      { headers: c.valid(), body: c.body },
    ],
    expected: {
      outcome: 'rejected (enqueue_failed), accepted',
      http: '500, 200',
      enqueueCalls: 2,
      parsed: true,
    },
  },
];
