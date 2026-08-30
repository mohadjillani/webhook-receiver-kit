import { randomBytes } from 'node:crypto';
import { hmac } from '../../src/providers/hmac.js';
import { stripe } from '../../src/providers/stripe.js';
import type { Provider } from '../../src/providers/define.js';

/**
 * What the suite needs to know about a scheme to attack it: how to build a
 * valid delivery (the provider's own `sign`), and how to produce the hostile
 * variants that depend on header layout.
 */
export interface ProviderSpec {
  label: string;
  make: (secrets: string[]) => Provider;
  /** Syntactically valid header(s) with random signature bytes. */
  forged: (timestamp: number) => Record<string, string>;
  /** Header(s) that do not parse at all. */
  malformed: (timestamp: number) => Record<string, string>;
  /** Well-formed header(s) carrying no signature. */
  emptySignature: (timestamp: number) => Record<string, string>;
  /** Rewrite only the timestamp of an otherwise valid header set. */
  withTimestamp: (headers: Record<string, string>, timestamp: number) => Record<string, string>;
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

export const stripeSpec: ProviderSpec = {
  label: 'stripe',
  make: (secrets) => stripe({ secrets }),
  forged: (t) => ({ 'Stripe-Signature': `t=${String(t)},v1=${hex(32)}` }),
  malformed: () => ({ 'Stripe-Signature': 'garbage' }),
  emptySignature: (t) => ({ 'Stripe-Signature': `t=${String(t)}` }),
  withTimestamp: (headers, t) => ({
    ...headers,
    'Stripe-Signature': (headers['Stripe-Signature'] ?? '').replace(/t=\d+/, `t=${String(t)}`),
  }),
};

export const hmacSpec: ProviderSpec = {
  label: 'hmac',
  make: (secrets) =>
    hmac({
      secrets,
      eventId: (payload) => (payload as { id?: string }).id,
      eventType: (payload) => (payload as { type?: string }).type,
    }),
  forged: (t) => ({ 'X-Webhook-Signature': hex(32), 'X-Webhook-Timestamp': String(t) }),
  malformed: (t) => ({ 'X-Webhook-Signature': 'garbage', 'X-Webhook-Timestamp': String(t) }),
  emptySignature: (t) => ({ 'X-Webhook-Signature': '', 'X-Webhook-Timestamp': String(t) }),
  withTimestamp: (headers, t) => ({ ...headers, 'X-Webhook-Timestamp': String(t) }),
};

export const providerSpecs: ProviderSpec[] = [stripeSpec, hmacSpec];
