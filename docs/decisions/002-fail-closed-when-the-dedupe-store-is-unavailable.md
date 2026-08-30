# ADR 002: Fail closed when the dedupe store is unavailable

**Status:** accepted · **Date:** 2026-08-30

## Context

The dedupe store is a network dependency. When Redis is unreachable the receiver has a choice for a valid, freshly signed delivery: accept it without checking for duplicates, or refuse it and let the provider retry once the store is back.

Accepting risks double processing exactly when the system is already degraded. For a payment event that can mean a double refund or a double fulfilment. Refusing costs latency: the event is delayed until the store recovers, which for at-least-once providers is a safe outcome by definition — they will retry.

## Decision

Store errors reject the delivery with `store_unavailable`, which the Express adapter maps to **503 with `Retry-After`**. The same applies to a failed archive write, because the archive is what makes a lost hand-off recoverable.

The policy is explicit and per receiver: `onStoreError: 'accept'` skips the failed step, hands the event off, and marks the outcome `degraded` so it can be counted. It exists for event types where a duplicate is cheap and a delay is not — presence updates, analytics pings — and it is never the default.

## Consequences

- An outage of the dedupe store shows up as a spike of 503s and provider retries, not as duplicate side effects discovered days later.
- Providers with short retry windows can drop events during a very long outage. That is the accepted trade: the archive is not written in that case either, so the event is genuinely unknown, and provider dashboards list failed deliveries for manual replay.
- `degraded` outcomes are visible to `onOutcome`, so a receiver running with `'accept'` can alert on how often it ran without protection.
- The store contract requires stores to throw on backend errors rather than return `false`, otherwise this policy could not tell "duplicate" from "unknown".
