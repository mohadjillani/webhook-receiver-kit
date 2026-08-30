import { anyMatch } from '../core/timing-safe.js';
import type { WebhookHeaders } from '../core/headers.js';

/** Why verification failed. Every one of these maps to the same HTTP 401. */
export type VerifyFailure =
  | 'missing_signature'
  | 'malformed_signature'
  | 'invalid_signature'
  | 'timestamp_stale'
  | 'timestamp_future';

export type VerifyResult =
  | { ok: true; timestamp: number | undefined; secretIndex: number }
  | { ok: false; reason: VerifyFailure };

/** What a provider's signature header carries once parsed. */
export interface ParsedSignature {
  /** Unix seconds embedded in the delivery, when the scheme has one. */
  timestamp?: number;
  /** Candidate signatures as transmitted (hex, base64, ...). Several during key rotation. */
  signatures: string[];
}

export type ParseResult = ParsedSignature | 'missing' | 'malformed';

export interface ProviderDefinition {
  /** Short identifier used in dedupe keys and archive records, e.g. `stripe`. */
  name: string;
  /** One secret, or several while rotating. Any of them validates a delivery. */
  secrets: string | readonly string[];
  /** Locate and parse the signature material in the headers. */
  parse: (headers: WebhookHeaders) => ParseResult;
  /** Compute the expected signature bytes for one secret. */
  compute: (secret: string, rawBody: Buffer, timestamp: number | undefined) => Buffer;
  /** Decode a transmitted signature to bytes; `undefined` when it is not valid in the scheme's encoding. */
  decode: (signature: string) => Buffer | undefined;
  /**
   * Accepted clock skew, in seconds, in either direction. Default 300.
   * `false` disables the check for schemes that carry no timestamp.
   */
  tolerance?: number | false;
  /** Pull the event id out of the parsed body or the headers. */
  eventId: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  /** Optional event type, kept on the event and in the archive for routing. */
  eventType?: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  /**
   * Produce the headers of a valid delivery. This is the sending side of the
   * scheme; the test harness, `webhook-sign` and `webhook-replay` use it.
   */
  sign: (rawBody: Buffer, secret: string, timestamp: number) => Record<string, string>;
}

export interface Provider {
  readonly name: string;
  readonly secrets: readonly string[];
  readonly tolerance: number | false;
  /** Verify a delivery. `now` is Unix milliseconds. */
  verify: (rawBody: Buffer, headers: WebhookHeaders, now: number) => VerifyResult;
  eventId: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  eventType: (payload: unknown, headers: WebhookHeaders) => string | undefined;
  /** Sign with the first configured secret unless another is given. */
  sign: (
    rawBody: Buffer,
    options?: { secret?: string; timestamp?: number },
  ) => Record<string, string>;
}

const DEFAULT_TOLERANCE_SECONDS = 300;

/**
 * Build a provider from its signature scheme. The verification order is fixed
 * here so every provider behaves the same way:
 *
 *   1. header present, otherwise `missing_signature`
 *   2. header parses and every candidate decodes, otherwise `malformed_signature`
 *   3. some candidate equals the MAC under some configured secret (constant time),
 *      otherwise `invalid_signature`
 *   4. the embedded timestamp is within tolerance, otherwise `timestamp_stale`
 *      or `timestamp_future`
 *
 * The timestamp is checked after the signature on purpose: a stale delivery
 * that also carries a valid signature is a replay of something the provider
 * really sent, which is worth distinguishing in logs from random noise.
 */
export function defineProvider(definition: ProviderDefinition): Provider {
  const secrets = (
    typeof definition.secrets === 'string' ? [definition.secrets] : [...definition.secrets]
  ).filter((s) => s.length > 0);
  const [primarySecret] = secrets;
  if (primarySecret === undefined) {
    throw new Error(`provider "${definition.name}": at least one non-empty secret is required`);
  }
  const tolerance = definition.tolerance ?? DEFAULT_TOLERANCE_SECONDS;
  if (tolerance !== false && !(Number.isFinite(tolerance) && tolerance >= 0)) {
    throw new Error(
      `provider "${definition.name}": tolerance must be a non-negative number of seconds`,
    );
  }

  const verify = (rawBody: Buffer, headers: WebhookHeaders, now: number): VerifyResult => {
    const parsed = definition.parse(headers);
    if (parsed === 'missing') return { ok: false, reason: 'missing_signature' };
    if (parsed === 'malformed' || parsed.signatures.length === 0) {
      return { ok: false, reason: 'malformed_signature' };
    }
    if (tolerance !== false && parsed.timestamp === undefined) {
      return { ok: false, reason: 'malformed_signature' };
    }

    const provided: Buffer[] = [];
    for (const candidate of parsed.signatures) {
      const bytes = definition.decode(candidate);
      if (bytes === undefined || bytes.length === 0) {
        return { ok: false, reason: 'malformed_signature' };
      }
      provided.push(bytes);
    }

    // Compute under every secret and compare every pair, so rotation does not
    // change the amount of work done per request.
    const expected = secrets.map((secret) => definition.compute(secret, rawBody, parsed.timestamp));
    if (!anyMatch(expected, provided)) return { ok: false, reason: 'invalid_signature' };
    const secretIndex = expected.findIndex((e) => anyMatch([e], provided));

    if (tolerance !== false && parsed.timestamp !== undefined) {
      const skew = Math.floor(now / 1000) - parsed.timestamp;
      if (skew > tolerance) return { ok: false, reason: 'timestamp_stale' };
      if (-skew > tolerance) return { ok: false, reason: 'timestamp_future' };
    }

    return { ok: true, timestamp: parsed.timestamp, secretIndex };
  };

  return {
    name: definition.name,
    secrets,
    tolerance,
    verify,
    eventId: definition.eventId,
    eventType: definition.eventType ?? (() => undefined),
    sign: (rawBody, options = {}) =>
      definition.sign(
        rawBody,
        options.secret ?? primarySecret,
        options.timestamp ?? Math.floor(Date.now() / 1000),
      ),
  };
}
