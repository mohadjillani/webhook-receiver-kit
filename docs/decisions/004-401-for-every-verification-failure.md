# ADR 004: 401 for every verification failure

**Status:** accepted · **Date:** 2026-08-30

## Context

Verification can fail for five distinct reasons: the signature header is missing, it is malformed, the MAC does not match, the timestamp is too old, or it is in the future. Each is useful to know about. The question is who gets to know.

A response that distinguishes them tells whoever is sending the request how far they got. "Malformed" versus "invalid" confirms the header layout; "stale" versus "invalid" confirms that a captured signature was otherwise right. None of that helps the legitimate provider, which does not read error bodies, and all of it helps someone probing the endpoint.

The same reasoning applies to timing: comparing signatures with `===` leaks how many leading bytes matched. Every comparison goes through `crypto.timingSafeEqual` on equal-length buffers, and every configured secret is compared against every candidate signature so the amount of work does not depend on which one matched.

## Decision

Every verification failure is **401 with the same body** (`{"error":"unauthorized"}`). The specific reason is available server-side in the typed outcome (`rejected` with `reason`) and through `onOutcome`, which is where logging and metrics belong.

400 is reserved for a delivery that verified but cannot be used: not JSON, or no event id. Those come from a legitimate sender or a misconfiguration, and telling them apart from forgery is worth it operationally.

## Consequences

- The response is useless for refining a forgery. Logs are not, and they are yours.
- `httpStatus(outcome)` is a pure function with a unit test listing every reason and its status; the attack suite checks the status on the wire for each hostile delivery.
- Someone debugging a genuine integration problem sees 401 and has to look at the receiver's logs. That is the intended cost; the `onOutcome` hook and the CLI's `webhook-sign` exist to make that quick.
