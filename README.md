# webhook-receiver-kit

Consume third-party webhooks safely: timing-safe signature verification over raw bytes, replay-window enforcement, event deduplication, raw-event archiving, and acknowledge-before-process handoff.

Work in progress.

## Attack suite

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
