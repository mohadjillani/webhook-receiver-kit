# Generic HMAC

Most providers that are not Stripe sign with an HMAC over the body, optionally mixed with a timestamp, and put the result in a header. `hmac()` covers that family through options; `defineProvider()` covers everything else.

## Default scheme

```ts
import { hmac } from '@mohadjillani/webhook-receiver-kit';

const provider = hmac({ secrets: process.env.WEBHOOK_SECRET });
```

```
X-Webhook-Signature: 3f1c...e2a9          HMAC-SHA256, lowercase hex
X-Webhook-Timestamp: 1700000000           Unix seconds
X-Webhook-Id: evt_123                     event id for deduplication
```

```
signed_payload = `${timestamp}.${rawBody}`
signature      = HMAC_SHA256(secret, signed_payload) as hex
```

This is also what `provider.sign()` produces, so the two ends of a scheme you control can share one definition ([`webhook-signer`](https://github.com/mohadjillani/webhook-signer), the sending-side counterpart, will build on it).

## Options

| Option            | Default               | Purpose                                                                                               |
| ----------------- | --------------------- | ----------------------------------------------------------------------------------------------------- |
| `secrets`         | —                     | One secret or several during rotation.                                                                |
| `name`            | `hmac`                | Prefix of dedupe keys and archive records. Give each provider its own.                                |
| `header`          | `X-Webhook-Signature` | Header carrying the signature.                                                                        |
| `timestampHeader` | `X-Webhook-Timestamp` | Header carrying Unix seconds. `false` when the scheme has no timestamp.                               |
| `eventIdHeader`   | `X-Webhook-Id`        | Header carrying the event id. Ignored when `eventId` is given.                                        |
| `eventId`         | header lookup         | `(payload, headers) => id` for ids in the body.                                                       |
| `eventType`       | none                  | `(payload, headers) => type`, kept on the event and in the archive.                                   |
| `algorithm`       | `sha256`              | `sha256`, `sha512` or `sha1`.                                                                         |
| `encoding`        | `hex`                 | `hex` or `base64`. Anything that does not decode is `malformed_signature`, never `invalid_signature`. |
| `prefix`          | none                  | Literal before the signature, e.g. `sha256=`.                                                         |
| `signedPayload`   | `${ts}.${body}`       | `({ rawBody, timestamp }) => Buffer` for schemes that frame the payload differently.                  |
| `tolerance`       | `300`                 | Seconds of accepted clock skew. Forced to `false` when `timestampHeader` is `false`.                  |

## Recipes

GitHub — `X-Hub-Signature-256: sha256=<hex>` over the body alone, delivery id in a header, no timestamp:

```ts
hmac({
  name: 'github',
  secrets: process.env.GITHUB_WEBHOOK_SECRET,
  header: 'X-Hub-Signature-256',
  prefix: 'sha256=',
  timestampHeader: false,
  eventIdHeader: 'X-GitHub-Delivery',
  eventType: (_payload, headers) => headers['x-github-event'] as string | undefined,
});
```

Slack-style framing — `v0=<hex>` over `v0:<timestamp>:<body>`:

```ts
hmac({
  name: 'slack',
  secrets: process.env.SLACK_SIGNING_SECRET,
  header: 'X-Slack-Signature',
  timestampHeader: 'X-Slack-Request-Timestamp',
  prefix: 'v0=',
  signedPayload: ({ rawBody, timestamp }) =>
    Buffer.concat([Buffer.from(`v0:${String(timestamp)}:`), rawBody]),
  eventId: (payload) => (payload as { event_id?: string }).event_id,
});
```

Base64 SHA-512 with the id in the body:

```ts
hmac({
  secrets,
  algorithm: 'sha512',
  encoding: 'base64',
  eventId: (payload) => (payload as { id?: string }).id,
});
```

## Schemes without a timestamp

With `timestampHeader: false` there is no replay window: a captured delivery verifies forever. Deduplication is then the only replay defence, so keep the dedupe TTL long (the default is 24 hours) and treat the archive as the audit trail. If the provider offers a timestamp, use it.

## Anything else: `defineProvider`

`hmac()` and `stripe()` are both built on `defineProvider`, which fixes the verification order and the constant-time comparison and asks the scheme for five things:

```ts
import { defineProvider, getHeader } from '@mohadjillani/webhook-receiver-kit';

const custom = defineProvider({
  name: 'vendor',
  secrets,
  parse: (headers) => {
    const raw = getHeader(headers, 'X-Vendor-Signature');
    if (raw === undefined) return 'missing';
    const [ts, sig] = raw.split(':');
    if (!/^\d+$/.test(ts ?? '') || !sig) return 'malformed';
    return { timestamp: Number(ts), signatures: [sig] };
  },
  compute: (secret, rawBody, timestamp) => /* Buffer of the expected MAC */,
  decode: (signature) => /* Buffer, or undefined when not valid in the encoding */,
  eventId: (payload, headers) => /* string | undefined */,
  sign: (rawBody, secret, timestamp) => ({ 'X-Vendor-Signature': `${timestamp}:${...}` }),
});
```

`parse` returns `'missing'` or `'malformed'` for the two shape failures and `{ timestamp?, signatures[] }` otherwise; several candidates in `signatures` and several `secrets` are all compared pairwise. `sign` is the sending side and is what makes the attack suite, `webhook-sign` and `webhook-replay` work for the new scheme for free.
