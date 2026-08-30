import type { WebhookHeaders } from './headers.js';
import type { VerifyFailure } from '../providers/define.js';

/** A verified, parsed delivery, ready to hand off. */
export interface WebhookEvent {
  provider: string;
  id: string;
  type: string | undefined;
  /** Unix seconds from the signature header, when the scheme carries one. */
  timestamp: number | undefined;
  /** Unix milliseconds when this process accepted the delivery. */
  receivedAt: number;
  payload: unknown;
  rawBody: Buffer;
  headers: WebhookHeaders;
}

export type RejectReason =
  | VerifyFailure
  /** Signed correctly but the body is not what `parse` expects (JSON by default). */
  | 'invalid_payload'
  /** Signed correctly but the provider could not find an event id. */
  | 'missing_event_id'
  /** Dedupe or archive store failed and `onStoreError` is `reject`. */
  | 'store_unavailable'
  /** `enqueue` threw; the claim was released so the provider's retry is accepted. */
  | 'enqueue_failed'
  /** Adapter refused the body before verification. */
  | 'body_too_large'
  | 'unsupported_media_type'
  /** Adapter found an already-parsed body, so the signed bytes are gone. */
  | 'raw_body_unavailable';

export type Degradation = 'dedupe_unavailable' | 'archive_unavailable';

export type Outcome =
  | {
      status: 'accepted';
      event: WebhookEvent;
      /** Present when a store failed and `onStoreError: 'accept'` let the event through. */
      degraded?: Degradation[];
    }
  | { status: 'duplicate'; event: WebhookEvent }
  | { status: 'rejected'; reason: RejectReason; error?: unknown };

const VERIFY_FAILURES: ReadonlySet<RejectReason> = new Set<RejectReason>([
  'missing_signature',
  'malformed_signature',
  'invalid_signature',
  'timestamp_stale',
  'timestamp_future',
]);

export function isVerifyFailure(reason: RejectReason): reason is VerifyFailure {
  return VERIFY_FAILURES.has(reason);
}

/**
 * HTTP status per outcome. Every verification failure is 401 so the response
 * never tells a caller which check they got past; the reason is available
 * server-side through the outcome. 5xx means "retry later" to the provider,
 * which is exactly what an at-least-once sender should do.
 */
export function httpStatus(outcome: Outcome): number {
  if (outcome.status !== 'rejected') return 200;
  if (isVerifyFailure(outcome.reason)) return 401;
  switch (outcome.reason) {
    case 'invalid_payload':
    case 'missing_event_id':
      return 400;
    case 'body_too_large':
      return 413;
    case 'unsupported_media_type':
      return 415;
    case 'store_unavailable':
      return 503;
    case 'enqueue_failed':
    case 'raw_body_unavailable':
      return 500;
  }
}
