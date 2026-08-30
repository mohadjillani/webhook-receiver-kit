# ADR 001: Acknowledge before processing

**Status:** accepted · **Date:** 2026-08-30

## Context

A webhook provider waits a few seconds for a 2xx and retries on anything else, with backoff, for hours or days. A handler that does its real work inside the request — charge a card, update an order, call another API — turns every slow dependency into a timeout, every timeout into a retry, and every retry into a second execution of that work. The classic "duplicate storm" is not caused by the provider; it is caused by processing inside the request.

## Decision

The receiver's request path does exactly four things: verify, claim the event id in the dedupe store, write the raw event to the archive, and hand the event to `enqueue`. Then it answers 2xx. Processing happens elsewhere, later, off a queue, with that queue's retry and dead-letter semantics. `enqueue` is a hook precisely so the library does not pick the queue.

The order inside the request matters:

1. **Verify first**, before the body is parsed. Nothing unauthenticated reaches `JSON.parse`.
2. **Claim before archive and enqueue**, so concurrent duplicates lose the race here and never write or enqueue.
3. **Archive before enqueue**, so once the event is on the queue its bytes are already durable.
4. **Release the claim if archive or enqueue fails**, so the provider's retry of the same event is accepted rather than dropped as a duplicate; the response is 5xx to ask for that retry.

## Consequences

- The request path is fast and its latency does not depend on business logic, which keeps the provider's timeout irrelevant.
- The durable boundary is "claimed and archived and enqueued". A crash after 2xx cannot lose the event; a crash before it makes the provider retry.
- Processing failures are the queue's problem: retries, backoff, dead-letter queues, idempotent handlers. This is where [`idempotency-kit`](https://github.com/mohadjillani/idempotency-kit) and [`background-jobs-node`](https://github.com/mohadjillani/background-jobs-node) pick up.
- There is a window between a failed `enqueue` and the claim release where a concurrent duplicate is answered `duplicate`. That duplicate's provider will not retry it, but the original delivery is answered 500 and will be retried, so the event is still delivered once. If the release itself fails, the archive still holds the event for manual replay.
- The archive is a write per accepted event. It is optional, but the compensation story above is weaker without it.
