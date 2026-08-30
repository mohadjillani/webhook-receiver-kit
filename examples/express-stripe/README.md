# express-stripe example

A Stripe webhook receiver on Express 5 with Redis for dedupe and archive, handing events to a BullMQ worker that derives an order status from them.

```
Stripe ──POST──▶ receiver (verify → dedupe → archive → queue.add → 200)
                                                  │
                                            BullMQ queue
                                                  │
                                       worker (archive.get → handler)
```

The queue carries only `{ provider, id }`; the worker loads the archived bytes and parses them itself. Handlers go through the ordering guard keyed by `metadata.order_id` with the event's `created` as the version, so a late-arriving older event is skipped.

## Run it locally

```sh
npm ci && npm run build                      # from the repository root (installs the example deps too)
export REDIS_URL=redis://127.0.0.1:6379 STRIPE_WEBHOOK_SECRET=whsec_example
npm run example:receiver                     # terminal 1
npm run example:worker                       # terminal 2
node dist/cli/replay.js --url http://localhost:3000/webhooks/stripe \
  --secret whsec_example test/fixtures/stripe
```

The replay prints one line per event (`200 accepted`) and the worker one outcome per event: `processed ... order ord_1002 -> paid`, `processed ... order ord_1001 -> refunded`, and `skipped ... stale` for `payment_intent.succeeded`, which is older than the refund of the same order and is replayed after it. Run the replay again and every line reads `200 duplicate`; the worker stays quiet.

Point a real Stripe endpoint at it with `stripe listen --forward-to localhost:3000/webhooks/stripe` and the signing secret it prints.

## Docker

```sh
docker compose -f examples/express-stripe/docker-compose.yml up --build
```

CI builds this image and runs the compose stack with a replay against it.

## Test

`examples/express-stripe/test/flow.test.ts` runs the receiver and worker in-process against `REDIS_URL` and checks: accepted once and processed once, the duplicate never reaches the worker, an older event for the same order is skipped after a newer one, and a forged delivery never touches the queue.
