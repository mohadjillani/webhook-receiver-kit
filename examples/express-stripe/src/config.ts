/** Small enough to read by hand; a larger service would validate this with a schema. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  /** Comma-separated to allow rotation: `whsec_new,whsec_old`. */
  secrets: (process.env.STRIPE_WEBHOOK_SECRET ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  queueName: process.env.QUEUE_NAME ?? 'stripe-events',
  keyPrefix: process.env.KEY_PREFIX ?? 'webhook:',
};
