# webhook-receiver-kit

[![ci](https://github.com/mohadjillani/webhook-receiver-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/mohadjillani/webhook-receiver-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@mohadjillani/webhook-receiver-kit)](https://www.npmjs.com/package/@mohadjillani/webhook-receiver-kit)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Webhooks are at-least-once. This receiver assumes it.** Verify the signature over the raw bytes in constant time, enforce the replay window, claim the event id atomically, archive the delivery, hand it to a queue, answer 2xx — and let every hostile or duplicated delivery fail closed, with a test table to prove it.

```sh
npm install @mohadjillani/webhook-receiver-kit
```

Providers: Stripe and generic HMAC (GitHub, Slack-style, and anything `defineProvider` can describe). Adapter: Express 5. Stores: memory, Redis, MongoDB. Zero runtime dependencies; `express`, `ioredis` and `mongodb` are optional peers behind subpath exports.

## What the attack suite says

The headline test is [`test/attack/`](test/attack): every hostile delivery below is sent through the Express adapter to a real HTTP server, for both providers, and the table is generated from that run by `npm run attack:report`. CI fails if it is stale.

<!-- attack-report:start -->

Every case runs against each provider (`stripe`, `hmac`) through the Express adapter on a real HTTP server, with a 64 KiB body limit, a 300 s timestamp tolerance, and two configured secrets (rotation in progress). **Handoffs** is how many times `enqueue` ran; **Parsed** is whether the body ever reached `JSON.parse`.

### Hostile deliveries

| #   | Delivery                                                            | Outcome                             | HTTP     | Handoffs | Parsed |
| --- | ------------------------------------------------------------------- | ----------------------------------- | -------- | -------- | ------ |
| 1   | Correctly signed, fresh timestamp (control)                         | `accepted`                          | 200      | 1        | yes    |
| 2   | Well-formed header, random signature bytes                          | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 3   | Signed with a secret the receiver never had                         | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 4   | Signed with a secret removed after rotation                         | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 5   | Signed with the previous secret during rotation                     | `accepted`                          | 200      | 1        | yes    |
| 6   | Valid signature, one byte of the body changed (amount 4999 to 4998) | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 7   | Valid signature, timestamp in the header moved by 10 seconds        | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 8   | Correctly signed 301 seconds ago (tolerance 300)                    | `rejected (timestamp_stale)`        | 401      | 0        | no     |
| 9   | Correctly signed 301 seconds in the future                          | `rejected (timestamp_future)`       | 401      | 0        | no     |
| 10  | No signature header at all                                          | `rejected (missing_signature)`      | 401      | 0        | no     |
| 11  | Signature header present but unparsable                             | `rejected (malformed_signature)`    | 401      | 0        | no     |
| 12  | Header parses but carries no signature                              | `rejected (malformed_signature)`    | 401      | 0        | no     |
| 13  | The same valid delivery sent twice, one after the other             | `accepted, duplicate`               | 200, 200 | 1        | yes    |
| 14  | 50 identical valid deliveries at the same instant                   | `accepted x1, duplicate x49`        | 200 x50  | 1        | yes    |
| 15  | Valid signature over a body one byte past the 64 KiB limit          | `rejected (body_too_large)`         | 413      | 0        | no     |
| 16  | Valid signature, Content-Type text/plain                            | `rejected (unsupported_media_type)` | 415      | 0        | no     |
| 17  | JSON nested 20000 levels deep, forged signature                     | `rejected (invalid_signature)`      | 401      | 0        | no     |
| 18  | JSON nested 20000 levels deep, correctly signed                     | `accepted`                          | 200      | 1        | yes    |
| 19  | Correctly signed body that is not JSON                              | `rejected (invalid_payload)`        | 400      | 0        | yes    |
| 20  | Correctly signed JSON without an event id                           | `rejected (missing_event_id)`       | 400      | 0        | yes    |

### Failure injection

| #   | Scenario                                                              | Outcome                               | HTTP     | Handoffs | Parsed |
| --- | --------------------------------------------------------------------- | ------------------------------------- | -------- | -------- | ------ |
| 1   | Valid delivery while the dedupe store is unreachable (default policy) | `rejected (store_unavailable)`        | 503      | 0        | yes    |
| 2   | Same outage with onStoreError: 'accept'                               | `accepted (dedupe_unavailable)`       | 200      | 1        | yes    |
| 3   | enqueue throws once; the provider retries the same event              | `rejected (enqueue_failed), accepted` | 500, 200 | 2        | yes    |

Both providers produced identical results: 23 cases × 2 providers = 46 assertions, all matching their expectation.

<!-- attack-report:end -->

The full report with the generation notes is in [`docs/attack-report.md`](docs/attack-report.md).

## Quick start

```ts
import express from 'express';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createReceiver, stripe } from '@mohadjillani/webhook-receiver-kit';
import { webhookHandler } from '@mohadjillani/webhook-receiver-kit/express';
import { RedisArchiveStore, RedisDedupeStore } from '@mohadjillani/webhook-receiver-kit/redis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
  maxRetriesPerRequest: null,
});
const queue = new Queue('stripe-events', { connection: redis });

const receiver = createReceiver({
  provider: stripe({ secrets: [process.env.STRIPE_WEBHOOK_SECRET ?? ''] }),
  dedupe: new RedisDedupeStore(redis),
  archive: new RedisArchiveStore(redis),
  enqueue: async (event) => {
    await queue.add(event.type ?? 'event', { provider: event.provider, id: event.id });
  },
  onOutcome: (outcome) =>
    console.log(outcome.status, outcome.status === 'rejected' ? outcome.reason : outcome.event.id),
});

const app = express();
// Mount before any express.json(): the handler owns the raw body.
app.post('/webhooks/stripe', webhookHandler(receiver));
app.listen(3000);
```

The queue is whatever you process with — BullMQ here; the [example](examples/express-stripe) adds the worker that loads the archived bytes by id. Without a `dedupe` option the receiver uses an in-process store, which is correct for exactly one instance.

## How it works

```mermaid
sequenceDiagram
    participant P as Provider
    participant A as Express adapter
    participant R as Receiver
    participant D as Dedupe store
    participant S as Archive
    participant Q as enqueue

    P->>A: POST raw bytes + signature header
    alt wrong media type / body over limit
        A-->>P: 415 / 413 (body never verified)
    end
    A->>R: handle({ rawBody, headers })
    R->>R: signature in constant time, then timestamp window
    alt missing, malformed, invalid, stale, future
        R-->>P: 401 (same body for all five)
    end
    R->>R: JSON.parse, extract event id
    alt not JSON / no id
        R-->>P: 400
    end
    R->>D: claim provider:id (SET NX PX ttl)
    alt already claimed
        R-->>P: 200 duplicate
    else store unreachable
        R-->>P: 503 + Retry-After (or accept, degraded)
    end
    R->>S: put raw event
    R->>Q: enqueue(event)
    alt enqueue throws
        R->>D: release claim
        R-->>P: 500 (provider retries; archive already written)
    end
    R-->>P: 200 accepted
    Note over Q: processing, retries and dead-lettering happen here, later
```

Every step yields a typed outcome:

| Outcome                | HTTP      | Meaning                                                                                                                                                         |
| ---------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted`             | 200       | Claimed, archived, handed off. `degraded` lists any store that was skipped under `onStoreError: 'accept'`.                                                      |
| `duplicate`            | 200       | Event id already claimed within the dedupe TTL. The provider must stop retrying, hence 200.                                                                     |
| `rejected` (5 reasons) | 401       | `missing_signature`, `malformed_signature`, `invalid_signature`, `timestamp_stale`, `timestamp_future`. Indistinguishable on the wire, distinct in `onOutcome`. |
| `rejected`             | 400       | `invalid_payload`, `missing_event_id`: verified, but unusable.                                                                                                  |
| `rejected`             | 413 / 415 | `body_too_large`, `unsupported_media_type`: refused by the adapter before verification.                                                                         |
| `rejected`             | 503       | `store_unavailable`: dedupe or archive failed and the policy is `reject`. `Retry-After` is set.                                                                 |
| `rejected`             | 500       | `enqueue_failed` (claim released so the retry is accepted) or `raw_body_unavailable` (a JSON parser ran first).                                                 |

`httpStatus(outcome)` is the mapping; `webhookHandler`'s `respond` option replaces the rendering if the defaults do not fit.

## Providers

```ts
stripe({ secrets: ['whsec_new', 'whsec_old'], tolerance: 300 });
hmac({
  secrets,
  header: 'X-Hub-Signature-256',
  prefix: 'sha256=',
  timestampHeader: false,
  eventIdHeader: 'X-GitHub-Delivery',
});
defineProvider({ name, secrets, parse, compute, decode, eventId, sign });
```

Any listed secret validates a delivery, so rotation is "add the new one, remove the old one later". The exact header formats, the signed payload for each scheme, and recipes for GitHub- and Slack-style signatures are in [`docs/providers/stripe.md`](docs/providers/stripe.md) and [`docs/providers/generic-hmac.md`](docs/providers/generic-hmac.md). Every provider also has a `sign()` — the sending side of its scheme — which is what the attack suite and the CLI use to build valid deliveries.

## Stores

| Store   | Dedupe                                                | Archive                                                  | Version (ordering)   | Import                                     |
| ------- | ----------------------------------------------------- | -------------------------------------------------------- | -------------------- | ------------------------------------------ |
| Memory  | `Map` with expiry; one process only                   | insertion-ordered `Map`, optional `max`                  | `MemoryVersionStore` | `@mohadjillani/webhook-receiver-kit`       |
| Redis   | `SET key 1 PX ttl NX`                                 | JSON per event + sorted-set indexes by receipt time      | Lua compare-and-set  | `@mohadjillani/webhook-receiver-kit/redis` |
| MongoDB | conditional upsert on `_id`, TTL index on `expiresAt` | one document per event, `receivedAt` index, optional TTL | conditional upsert   | `@mohadjillani/webhook-receiver-kit/mongo` |

All three pass the same contract suites ([`test/stores/contract.ts`](test/stores/contract.ts)), including a 50-way concurrent claim that must grant exactly once. The stores take an existing `ioredis` client or `mongodb` collection and never own the connection.

The dedupe TTL (`dedupeTtlMs`, default 24 h) must be at least twice the provider's tolerance; `createReceiver` throws otherwise. Archive stores accept a `ttlMs` for retention.

## Configuration

`createReceiver(options)`:

| Option         | Default             | Purpose                                                                                                  |
| -------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `provider`     | —                   | `stripe(...)`, `hmac(...)` or `defineProvider(...)`.                                                     |
| `enqueue`      | —                   | `(event) => Promise<void>`; hand-off only. Throwing answers 500 and releases the claim.                  |
| `dedupe`       | `MemoryDedupeStore` | Any `DedupeStore`.                                                                                       |
| `archive`      | none                | Any `ArchiveStore`; written before hand-off.                                                             |
| `dedupeTtlMs`  | `86_400_000`        | Claim lifetime. Must be ≥ 2 × tolerance.                                                                 |
| `onStoreError` | `'reject'`          | `'reject'` → 503; `'accept'` → skip the failed store, hand off, mark `degraded`.                         |
| `onOutcome`    | none                | `(outcome, delivery) => void` for every outcome, including adapter-level rejections. Log and count here. |
| `parse`        | `JSON.parse`        | Raw body to payload; only runs after verification.                                                       |
| `clock`        | `Date.now`          | Injected in tests.                                                                                       |

`webhookHandler(receiver, options)`:

| Option              | Default              | Purpose                                                          |
| ------------------- | -------------------- | ---------------------------------------------------------------- |
| `limit`             | `'1mb'`              | Body size; 413 past it, before verification.                     |
| `contentType`       | `'application/json'` | Accepted media type(s) via `req.is()`; `false` accepts anything. |
| `retryAfterSeconds` | `30`                 | `Retry-After` on 503.                                            |
| `respond`           | JSON bodies          | `(outcome, req, res) => void` to render responses yourself.      |

`WebhookEvent` (what `enqueue` receives): `provider`, `id`, `type`, `timestamp` (from the signature), `receivedAt`, `payload`, `rawBody`, `headers`.

## Out-of-order deliveries

Providers do not promise ordering. Where an aggregate has a monotonic version (Stripe's `created`, an `updated_at`, a sequence number), the guard applies only newer events:

```ts
import { createOrderingGuard } from '@mohadjillani/webhook-receiver-kit';
import { RedisVersionStore } from '@mohadjillani/webhook-receiver-kit/redis';

const guard = createOrderingGuard(new RedisVersionStore(redis));

const result = await guard.apply(`order:${orderId}`, event.created, () =>
  applyStatus(orderId, status),
);
// { applied: true, result } or { applied: false, reason: 'stale', current }
```

A handler that throws rolls the version back so the queue's retry gets another chance. The guard serialises nothing: two workers handling different events for the same aggregate at the same time still need the version check inside their own transaction, or a per-aggregate concurrency limit. The example worker uses it keyed by `metadata.order_id`.

## CLI

Both commands ship as bin entries and sign with the same provider code the receiver verifies with.

```sh
# Headers for a fixture, or send it straight away
npx webhook-sign --secret whsec_example test/fixtures/stripe/payment_intent.succeeded.json
npx webhook-sign --secret whsec_example --url http://localhost:3000/webhooks/stripe test/fixtures/stripe/charge.refunded.json

# Re-deliver fixtures, a directory, or a Redis archive with fresh signatures
npx webhook-replay --url http://localhost:3000/webhooks/stripe --secret whsec_example test/fixtures/stripe
npx webhook-replay --url http://localhost:3000/webhooks/stripe --secret whsec_example --redis redis://127.0.0.1:6379 --since 1720000000000
```

Replay tallies `accepted`, `duplicate` and `rejected` and exits non-zero if anything was rejected. `--fresh-ids` rewrites event ids for load testing; `--provider hmac` with `--header`, `--prefix`, `--timestamp-header` covers the generic scheme.

## Example: Express + BullMQ

[`examples/express-stripe`](examples/express-stripe) is a receiver with Redis stores, a BullMQ worker that reads the archived bytes and derives an order status through the ordering guard, a Dockerfile and a compose stack. With Redis running:

```sh
npm ci && npm run build
export REDIS_URL=redis://127.0.0.1:6379 STRIPE_WEBHOOK_SECRET=whsec_example
npm run example:receiver &
npm run example:worker &
node dist/cli/replay.js --url http://localhost:3000/webhooks/stripe --secret whsec_example test/fixtures/stripe
```

First run: three `200 accepted`, and one line per event from the worker — `processed` for the checkout and the refund, `skipped ... stale` for the payment that reached the worker after the refund of the same order (`ord_1001` ends `refunded` either way). Second run: three `200 duplicate`, nothing from the worker. CI brings the compose stack up and checks exactly that, including the final order statuses in Redis.

## Testing

```sh
npm test                                            # unit, attack, contract (memory), adapter, CLI; Redis/Mongo/example skip without URLs
REDIS_URL=redis://127.0.0.1:6379 npm test           # + Redis stores, race, example flow over a real queue
MONGODB_URL=mongodb://127.0.0.1:27017 npm test      # + MongoDB stores (locally, mongodb-memory-server runs without the URL)
npm run attack:report                               # regenerate the table above
```

The suites most worth reading:

- [`test/attack/cases.ts`](test/attack/cases.ts) — the hostile deliveries as data; [`attack.test.ts`](test/attack/attack.test.ts) runs each against both providers and records outcome, status, hand-off count and whether the body was parsed.
- [`test/stores/contract.ts`](test/stores/contract.ts) — what every dedupe, archive and version store must do, including exactly-one-of-50 under concurrency and the receiver-level duplicate race.
- [`test/unit/receiver.test.ts`](test/unit/receiver.test.ts) — claim release on archive and enqueue failure, fail-closed and `accept` policies, TTL validation.
- [`test/integration/express.test.ts`](test/integration/express.test.ts) — status mapping on the wire, 413 before verification, the JSON-parser-mounted-first detection.
- [`examples/express-stripe/test/flow.test.ts`](examples/express-stripe/test/flow.test.ts) — accepted once, processed once, duplicate never reaches the worker, older event skipped after a newer one.

Coverage thresholds (95% lines) are enforced in `vitest.config.ts`. What coverage cannot tell you is whether the outcomes are the right ones for a given delivery; that is what the attack table is for.

## Design decisions

Each is recorded in [`docs/decisions/`](docs/decisions):

1. [Acknowledge before processing](docs/decisions/001-acknowledge-before-processing.md) — verify, claim, archive, enqueue, 2xx; processing is the queue's job. The order of the four steps and the claim release on failure are the whole story.
2. [Fail closed when the dedupe store is unavailable](docs/decisions/002-fail-closed-when-the-dedupe-store-is-unavailable.md) — 503 and a provider retry beat a double refund; `'accept'` exists for cheap events and marks the outcome `degraded`.
3. [The dedupe TTL must exceed the replay window](docs/decisions/003-dedupe-ttl-must-exceed-the-replay-window.md) — otherwise a captured delivery can be replayed with a valid signature after the claim expires; enforced at startup.
4. [401 for every verification failure](docs/decisions/004-401-for-every-verification-failure.md) — distinguishing reasons on the wire helps refine a forgery; the reason goes to `onOutcome` instead.

Two smaller ones live in the code: signatures are compared over the raw bytes because re-serialised JSON changes them (`src/adapters/express.ts` owns the body for that reason), and the timestamp is checked after the signature so a stale-but-valid delivery is logged as the replay it is rather than as noise (`src/providers/define.ts`).

## Tradeoffs

- **Archive before enqueue** costs a write per accepted event and makes the archive the recovery path for a lost hand-off. Skip the archive and that path is the provider's retry alone.
- **`SET NX` dedupe** is a first-writer-wins claim, not a lock. A delivery that failed after claiming releases the claim; a concurrent duplicate answered in that window is told `duplicate` and its retry never comes, but the original is answered 500 and is retried, so the event still lands once.
- **One provider per receiver.** A route per provider is simpler than a dispatcher that guesses the scheme from headers, and it keeps dedupe keys namespaced.
- **The Express adapter is thin** by design: raw body, limit, media type, status mapping. Fastify, Hono or a Lambda handler can call `receiver.handle({ rawBody, headers })` directly.

## Limits

- Retries, backoff and dead-lettering of processing are not provided; the receiver hands off and stops. See [`background-jobs-node`](https://github.com/mohadjillani/background-jobs-node).
- Handler idempotency beyond the dedupe TTL is the consumer's job; [`idempotency-kit`](https://github.com/mohadjillani/idempotency-kit) covers the same at-least-once reasoning on the request side.
- The memory stores are single-process. Any deployment with more than one replica needs Redis or MongoDB.
- The ordering guard needs a monotonic version per aggregate. Events without one (most `*.created` events) cannot be ordered and should be applied idempotently instead.
- Stripe's live API is not exercised; fixtures and the Stripe CLI are.

## Future improvements

- A `fastify` adapter alongside `./express`.
- A PostgreSQL store (`INSERT ... ON CONFLICT DO NOTHING`) for teams without Redis.
- `webhook-replay` reading from the MongoDB archive, not only Redis.
- [`stripe-flows-reference`](https://github.com/mohadjillani/stripe-flows-reference) consuming this package end to end, and [`webhook-signer`](https://github.com/mohadjillani/webhook-signer) as the sending-side counterpart sharing `defineProvider` schemes.

## License

MIT © Mohad Jillani
