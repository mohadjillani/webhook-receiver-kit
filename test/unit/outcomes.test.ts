import { describe, expect, it } from 'vitest';
import { httpStatus, type Outcome, type RejectReason } from '../../src/core/outcomes.js';

const rejected = (reason: RejectReason): Outcome => ({ status: 'rejected', reason });

describe('httpStatus', () => {
  it('answers 200 for accepted and duplicate so the provider stops retrying', () => {
    const event = {} as Outcome extends { event: infer E } ? E : never;
    expect(httpStatus({ status: 'accepted', event })).toBe(200);
    expect(httpStatus({ status: 'duplicate', event })).toBe(200);
  });

  it('answers 401 for every verification failure, indistinguishably', () => {
    for (const reason of [
      'missing_signature',
      'malformed_signature',
      'invalid_signature',
      'timestamp_stale',
      'timestamp_future',
    ] as const) {
      expect(httpStatus(rejected(reason))).toBe(401);
    }
  });

  it('maps the remaining reasons to their own statuses', () => {
    expect(httpStatus(rejected('invalid_payload'))).toBe(400);
    expect(httpStatus(rejected('missing_event_id'))).toBe(400);
    expect(httpStatus(rejected('body_too_large'))).toBe(413);
    expect(httpStatus(rejected('unsupported_media_type'))).toBe(415);
    expect(httpStatus(rejected('store_unavailable'))).toBe(503);
    expect(httpStatus(rejected('enqueue_failed'))).toBe(500);
    expect(httpStatus(rejected('raw_body_unavailable'))).toBe(500);
  });
});
