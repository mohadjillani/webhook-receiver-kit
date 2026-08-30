import type { Redis } from 'ioredis';
import { createOrderingGuard, type OrderingGuard } from '@mohadjillani/webhook-receiver-kit';
import { RedisVersionStore } from '@mohadjillani/webhook-receiver-kit/redis';

/** The subset of a Stripe event the handlers read. */
export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: { id: string; metadata?: Record<string, string> } };
}

export type HandlerResult =
  | { handled: true; order: string; status: string }
  | { handled: false; reason: 'stale' | 'ignored' };

/**
 * Order status derived from payment events. `created` is the version: an
 * older event for the same order that arrives later is skipped, so a refund
 * followed by a late "payment succeeded" leaves the order refunded.
 */
export function createHandlers(redis: Redis, keyPrefix: string) {
  const guard: OrderingGuard = createOrderingGuard(
    new RedisVersionStore(redis, { prefix: keyPrefix }),
  );
  const orderKey = (order: string) => `${keyPrefix}orders:${order}`;

  const statusFor: Record<string, string | undefined> = {
    'payment_intent.succeeded': 'paid',
    'checkout.session.completed': 'paid',
    'charge.refunded': 'refunded',
  };

  return {
    handle: async (event: StripeEvent): Promise<HandlerResult> => {
      const status = statusFor[event.type];
      const order = event.data.object.metadata?.order_id;
      if (status === undefined || order === undefined) return { handled: false, reason: 'ignored' };

      const result = await guard.apply(`order:${order}`, event.created, async () => {
        await redis.hset(orderKey(order), {
          status,
          updatedBy: event.id,
          at: String(event.created),
        });
        return status;
      });
      return result.applied
        ? { handled: true, order, status: result.result }
        : { handled: false, reason: 'stale' };
    },
    orderStatus: (order: string) => redis.hget(orderKey(order), 'status'),
  };
}
