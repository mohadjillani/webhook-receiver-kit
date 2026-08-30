# Security

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability) rather than a public issue. Reports are acknowledged within a few days.

## What the receiver guarantees

- **Verification over the exact bytes.** The Express adapter reads the body with `express.raw` and the signature is computed over those bytes; nothing is re-serialised. A JSON parser mounted ahead of the handler is detected and answered 500 instead of silently failing every delivery.
- **Constant-time comparison.** Signatures are compared with `crypto.timingSafeEqual` on equal-length buffers. Every configured secret is compared against every candidate signature, so rotation does not change the work done per request.
- **Verify before parse.** `JSON.parse` never sees an unverified body. The attack suite asserts this for each hostile case (the "Parsed" column in [`docs/attack-report.md`](docs/attack-report.md)).
- **Replay window.** Deliveries signed more than `tolerance` seconds ago, or in the future, are refused. The dedupe TTL is required to exceed twice the tolerance ([ADR 003](docs/decisions/003-dedupe-ttl-must-exceed-the-replay-window.md)).
- **Deduplication under concurrency.** The dedupe claim is a single atomic operation (`SET NX PX`, unique-index upsert), verified by a 50-way concurrent test on every store.
- **No reason leak.** Every verification failure is 401 with the same body ([ADR 004](docs/decisions/004-401-for-every-verification-failure.md)). Reasons go to `onOutcome`.
- **Bounded input.** Bodies past the configured limit (default 1 MiB) are refused with 413 before verification; the wrong media type is refused with 415 before the body is read.
- **Fail closed.** When the dedupe or archive store is unreachable the delivery is refused with 503 unless `onStoreError: 'accept'` is set ([ADR 002](docs/decisions/002-fail-closed-when-the-dedupe-store-is-unavailable.md)).

## What it does not do

- It does not store or rotate secrets. Load them from your secret manager; pass several during rotation and remove the old one afterwards.
- It does not rate-limit or authenticate the endpoint URL beyond the signature. Put it behind TLS and, if the provider publishes source IP ranges, an allow-list.
- It does not make processing idempotent. Duplicates are stopped at the receiver for the dedupe TTL; the handler behind the queue should still be safe to run twice (see [`idempotency-kit`](https://github.com/mohadjillani/idempotency-kit)).
- It does not validate the payload's meaning. A validly signed event from a compromised provider account is accepted; that is the provider's trust boundary, not the signature's.
- A scheme without a timestamp (`timestampHeader: false`) has no replay window; deduplication is then the only replay defence.
- The archive holds raw request bodies and headers. Treat it with the same care as the provider's own data: restrict access, set a TTL where retention rules require it, and note that signature headers are stored alongside the body.

## Supply chain

Releases are published from GitHub Actions with npm provenance, so the package page shows the exact commit and workflow that produced each version. The package has no runtime dependencies; `express`, `ioredis` and `mongodb` are optional peers used only by the subpath you import.
