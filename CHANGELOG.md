# @mohadjillani/webhook-receiver-kit

## 0.1.0

### Minor Changes

- 8dfbf4c: First release. `createReceiver` runs verify → dedupe → archive → enqueue with typed `accepted`, `duplicate` and `rejected(reason)` outcomes, releases the dedupe claim when hand-off fails, and fails closed on store errors unless `onStoreError: 'accept'`. Providers: `stripe` (`Stripe-Signature` with `t=` and multiple `v1=`), generic `hmac`, and `defineProvider` for custom schemes, all with constant-time comparison over the raw bytes, timestamp tolerance and secret rotation. `./express` adapter owning the raw body, size limit and status mapping; `./redis` and `./mongo` dedupe, archive and version stores; `createOrderingGuard` for out-of-order events; `webhook-sign` and `webhook-replay` commands.
