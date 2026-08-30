import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createApp } from './app.js';
import { config } from './config.js';

if (config.secrets.length === 0) {
  process.stderr.write('STRIPE_WEBHOOK_SECRET is required\n');
  process.exit(1);
}

const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue(config.queueName, { connection: redis });
const app = createApp({ redis, queue, secrets: config.secrets, keyPrefix: config.keyPrefix });

const server = app.listen(config.port, () => {
  process.stdout.write(`receiver listening on :${String(config.port)}\n`);
});

const shutdown = async () => {
  server.close();
  await queue.close();
  await redis.quit();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
