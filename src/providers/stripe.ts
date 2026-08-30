import { createHmac } from 'node:crypto';
import { getHeader, type WebhookHeaders } from '../core/headers.js';
import { defineProvider, type Provider } from './define.js';

export interface StripeProviderOptions {
  /** Endpoint signing secret(s) from the Stripe dashboard (`whsec_...`). Several while rotating. */
  secrets: string | readonly string[];
  /** Accepted clock skew in seconds. Stripe's own libraries default to 300. */
  tolerance?: number;
}

const HEADER = 'Stripe-Signature';
const HEX = /^[0-9a-f]+$/;

/** The bytes Stripe signs: `<timestamp>.<raw body>`. */
const signedPayload = (rawBody: Buffer, timestamp: number): Buffer =>
  Buffer.concat([Buffer.from(`${String(timestamp)}.`), rawBody]);

const digest = (secret: string, rawBody: Buffer, timestamp: number): Buffer =>
  createHmac('sha256', secret).update(signedPayload(rawBody, timestamp)).digest();

/**
 * Parse `t=<unix seconds>,v1=<hex>[,v1=<hex>...][,v0=<hex>]`. Only `v1`
 * entries are candidates; `v0` is Stripe's legacy scheme and is ignored,
 * unknown keys are ignored too, as Stripe documents.
 */
export function parseStripeSignature(
  value: string,
): { timestamp: number; signatures: string[] } | undefined {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const element of value.split(',')) {
    const eq = element.indexOf('=');
    if (eq === -1) return undefined;
    const key = element.slice(0, eq).trim();
    const val = element.slice(eq + 1).trim();
    if (key === 't') {
      if (timestamp !== undefined || !/^\d{1,16}$/.test(val)) return undefined;
      timestamp = Number(val);
    } else if (key === 'v1') {
      if (val.length === 0) return undefined;
      signatures.push(val);
    }
  }
  if (timestamp === undefined) return undefined;
  return { timestamp, signatures };
}

/**
 * Stripe webhook signatures: HMAC-SHA256 over `t.body` with the endpoint
 * secret, carried in `Stripe-Signature` as `t=...,v1=...`. Event id is the
 * body's `id` (`evt_...`), event type its `type`.
 */
export function stripe(options: StripeProviderOptions): Provider {
  return defineProvider({
    name: 'stripe',
    secrets: options.secrets,
    tolerance: options.tolerance ?? 300,
    parse: (headers: WebhookHeaders) => {
      const raw = getHeader(headers, HEADER);
      if (raw === undefined) return 'missing';
      return parseStripeSignature(raw) ?? 'malformed';
    },
    compute: (secret, rawBody, timestamp) => digest(secret, rawBody, timestamp ?? 0),
    decode: (signature) =>
      HEX.test(signature) && signature.length === 64 ? Buffer.from(signature, 'hex') : undefined,
    eventId: (payload) => stringField(payload, 'id'),
    eventType: (payload) => stringField(payload, 'type'),
    sign: (rawBody, secret, timestamp) => ({
      [HEADER]: `t=${String(timestamp)},v1=${digest(secret, rawBody, timestamp).toString('hex')}`,
    }),
  });
}

function stringField(payload: unknown, field: string): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
