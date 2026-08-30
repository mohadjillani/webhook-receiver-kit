# Stripe

```ts
import { stripe } from '@mohadjillani/webhook-receiver-kit';

const provider = stripe({ secrets: process.env.STRIPE_WEBHOOK_SECRET, tolerance: 300 });
```

## Header format

Stripe sends one header:

```
Stripe-Signature: t=1492774577,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd,v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39
```

| Element | Meaning                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------ |
| `t`     | Unix seconds when Stripe signed the delivery. Exactly one, digits only.                                |
| `v1`    | HMAC-SHA256 over the signed payload, lowercase hex, 64 characters. One or more (see rotation).         |
| `v0`    | Legacy scheme. Ignored, as are any keys this library does not know; Stripe documents both as harmless. |

The signed payload is the timestamp, a literal `.`, and the request body **exactly as received**:

```
signed_payload = `${t}.${rawBody}`
v1 = HMAC_SHA256(key = endpoint_secret, message = signed_payload) as hex
```

The endpoint secret (`whsec_...`, from the dashboard or `stripe listen`) is used verbatim as the key, prefix included.

What the provider does, in order: header present (`missing_signature`), parses with a `t` and at least one 64-hex `v1` (`malformed_signature`), some `v1` equals the HMAC under some configured secret in constant time (`invalid_signature`), `|now - t| <= tolerance` (`timestamp_stale` / `timestamp_future`). All four answer 401.

## Event id and type

`id` (`evt_...`) and `type` (`payment_intent.succeeded`) from the JSON body. The dedupe key is `stripe:<id>`; the archive record carries the type for routing.

## Secret rotation

Rolling the secret in the dashboard makes Stripe sign with both the old and the new secret for up to 24 hours, sending two `v1` elements. Configure both:

```ts
stripe({ secrets: [process.env.STRIPE_WEBHOOK_SECRET_NEW, process.env.STRIPE_WEBHOOK_SECRET_OLD] });
```

Any `v1` matching any secret is accepted; every pair is compared so the work per request does not depend on which one matched. Remove the old secret once the overlap window has passed. The attack suite covers both halves: a delivery signed with the previous secret is accepted while it is configured, and rejected once it is not.

## Tolerance and retries

Stripe's own libraries default to a 300 second tolerance; so does this provider. A valid signature with a stale timestamp is a replay of something Stripe really sent, which is why the timestamp is checked after the signature and reported separately in the outcome.

Stripe retries any non-2xx answer with backoff for up to three days in live mode. That is what the status mapping is built around: 5xx for "try again later" (store or queue trouble), 2xx as soon as the event is durably claimed.

## Raw body

The adapter reads the body with `express.raw` and verifies those bytes. Mounting `express.json()` before the webhook route re-serialises the payload and breaks every signature; the adapter detects that case and answers 500 with `raw_body_unavailable` rather than quietly rejecting everything as forged.

## Ordering

Stripe does not guarantee delivery order. Two documented approaches: fetch the latest object from the API when handling an event, or track the newest `created` you have applied per object and skip older events. The [ordering guard](../../README.md#out-of-order-deliveries) implements the second; the example worker uses it keyed by `metadata.order_id`.

## Local testing

```sh
stripe listen --forward-to localhost:3000/webhooks/stripe   # prints a whsec_ secret
stripe trigger payment_intent.succeeded
```

Without the Stripe CLI, `webhook-sign` and `webhook-replay` produce valid deliveries from the fixtures in [`test/fixtures/stripe`](../../test/fixtures/stripe):

```sh
npx webhook-sign --secret whsec_example test/fixtures/stripe/payment_intent.succeeded.json
npx webhook-replay --url http://localhost:3000/webhooks/stripe --secret whsec_example test/fixtures/stripe
```
