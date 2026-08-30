# ADR 003: The dedupe TTL must exceed the replay window

**Status:** accepted · **Date:** 2026-08-30

## Context

Two mechanisms limit replay. The timestamp tolerance rejects deliveries whose signature was produced more than `tolerance` seconds ago, so a captured delivery stops verifying after that window. The dedupe store rejects an event id that has already been accepted, for as long as the claim lives.

They only compose if the claim outlives the window. If a claim expired after 60 seconds while the tolerance was 300, a delivery captured at t=0 could be replayed at t=120 with a still-valid signature and a forgotten claim, and it would be processed twice.

## Decision

`createReceiver` refuses to start when `dedupeTtlMs < 2 × tolerance × 1000`. The factor of two covers skew in both directions (a delivery signed up to `tolerance` seconds in the future is also accepted). The default is 24 hours, which is far above any sensible tolerance and matches how long providers typically retry.

For schemes without a timestamp (`tolerance: false`) there is no window to compare against and the check is skipped; the TTL is then the only replay defence and should stay long.

## Consequences

- A misconfiguration that would silently reopen replay is a startup error with an explanatory message, not a production incident.
- Claims cost memory or keys for the whole TTL. At 24 hours and typical webhook volumes this is small; a receiver taking millions of events a day can lower the TTL as long as it stays above the bound.
- The claim key is `provider:eventId`; provider retries of the same event within the TTL are answered `duplicate` (200), which is what stops them.
- Redis expires the key itself (`PX`); MongoDB checks expiry on the way in because its TTL monitor only runs once a minute. Both satisfy the same contract test.
