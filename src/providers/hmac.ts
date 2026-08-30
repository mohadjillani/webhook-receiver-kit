import { createHmac } from 'node:crypto';
import { getHeader, type WebhookHeaders } from '../core/headers.js';
import { defineProvider, type Provider } from './define.js';

export interface HmacProviderOptions {
  /** One secret, or several while rotating. */
  secrets: string | readonly string[];
  /** Name used in dedupe keys and archive records. Default `hmac`. */
  name?: string;
  /** Header carrying the signature. Default `X-Webhook-Signature`. */
  header?: string;
  /**
   * Header carrying the Unix-seconds timestamp that is mixed into the signed
   * payload. `false` for schemes that do not sign a timestamp (GitHub, for
   * example); replay protection then rests on deduplication alone.
   * Default `X-Webhook-Timestamp`.
   */
  timestampHeader?: string | false;
  /** Header carrying the event id. Default `X-Webhook-Id`. Ignored when `eventId` is given. */
  eventIdHeader?: string;
  /** Custom event id extraction, e.g. from the body. */
  eventId?: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  /** Custom event type extraction. */
  eventType?: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  /** Hash algorithm. Default `sha256`. */
  algorithm?: 'sha256' | 'sha512' | 'sha1';
  /** Encoding of the transmitted signature. Default `hex`. */
  encoding?: 'hex' | 'base64';
  /** Literal prefix before the signature, e.g. `sha256=`. Default none. */
  prefix?: string;
  /**
   * Bytes that are signed. Default `${timestamp}.${body}` when a timestamp
   * header is configured, the body alone otherwise.
   */
  signedPayload?: (input: { rawBody: Buffer; timestamp: number | undefined }) => Buffer;
  /** Accepted clock skew in seconds. Default 300. Forced to `false` when `timestampHeader` is `false`. */
  tolerance?: number | false;
}

const HEX = /^[0-9a-f]+$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Generic HMAC provider covering the common `X-Signature` / `X-Timestamp`
 * header pair and, through its options, most vendor-specific variations.
 */
export function hmac(options: HmacProviderOptions): Provider {
  const name = options.name ?? 'hmac';
  const header = options.header ?? 'X-Webhook-Signature';
  const timestampHeader = options.timestampHeader ?? 'X-Webhook-Timestamp';
  const eventIdHeader = options.eventIdHeader ?? 'X-Webhook-Id';
  const algorithm = options.algorithm ?? 'sha256';
  const encoding = options.encoding ?? 'hex';
  const prefix = options.prefix ?? '';
  const signedPayload =
    options.signedPayload ??
    (({ rawBody, timestamp }) =>
      timestamp === undefined
        ? rawBody
        : Buffer.concat([Buffer.from(`${String(timestamp)}.`), rawBody]));

  const digest = (secret: string, rawBody: Buffer, timestamp: number | undefined): Buffer =>
    createHmac(algorithm, secret).update(signedPayload({ rawBody, timestamp })).digest();

  return defineProvider({
    name,
    secrets: options.secrets,
    tolerance: timestampHeader === false ? false : (options.tolerance ?? 300),
    parse: (headers) => {
      const raw = getHeader(headers, header);
      if (raw === undefined) return 'missing';
      const signature = raw.trim();
      if (prefix !== '' && !signature.startsWith(prefix)) return 'malformed';
      const value = signature.slice(prefix.length);
      if (value.length === 0) return 'malformed';
      if (timestampHeader === false) return { signatures: [value] };
      const ts = getHeader(headers, timestampHeader);
      if (ts === undefined || !/^\d{1,16}$/.test(ts.trim())) return 'malformed';
      return { timestamp: Number(ts.trim()), signatures: [value] };
    },
    compute: digest,
    decode: (signature) => {
      if (encoding === 'hex') {
        return HEX.test(signature) && signature.length % 2 === 0
          ? Buffer.from(signature, 'hex')
          : undefined;
      }
      return BASE64.test(signature) ? Buffer.from(signature, 'base64') : undefined;
    },
    eventId: options.eventId ?? ((_payload, headers) => getHeader(headers, eventIdHeader)),
    ...(options.eventType ? { eventType: options.eventType } : {}),
    sign: (rawBody, secret, timestamp) => {
      const ts = timestampHeader === false ? undefined : timestamp;
      const signature = `${prefix}${digest(secret, rawBody, ts).toString(encoding)}`;
      return timestampHeader === false
        ? { [header]: signature }
        : { [header]: signature, [timestampHeader]: String(timestamp) };
    },
  });
}
