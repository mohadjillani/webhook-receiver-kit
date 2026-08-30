import { pathToFileURL } from 'node:url';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { RedisArchiveStore } from '@mohadjillani/webhook-receiver-kit/redis';
import type { JobData } from './app.js';
import { config } from './config.js';
import { createHandlers, type HandlerResult, type StripeEvent } from './handlers.js';

export interface WorkerOptions {
  connection: Redis;
  queueName: string;
  keyPrefix: string;
  concurrency?: number;
  log?: (line: string) => void;
}

/**
 * Processing lives here, behind the queue: retries, backoff and dead-lettering
 * are BullMQ's job. The receiver has long since answered 200.
 */
export function createWorker(options: WorkerOptions): Worker<JobData, HandlerResult> {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const archive = new RedisArchiveStore(options.connection, { prefix: options.keyPrefix });
  const handlers = createHandlers(options.connection, options.keyPrefix);

  const worker = new Worker<JobData, HandlerResult>(
    options.queueName,
    async (job) => {
      const archived = await archive.get(job.data.provider, job.data.id);
      if (archived === undefined) throw new Error(`event ${job.data.id} is not in the archive`);
      const event = JSON.parse(archived.body.toString('utf8')) as StripeEvent;
      const result = await handlers.handle(event);
      log(
        result.handled
          ? `processed ${event.id} ${event.type}: order ${result.order} -> ${result.status}`
          : `skipped ${event.id} ${event.type}: ${result.reason}`,
      );
      return result;
    },
    { connection: options.connection, concurrency: options.concurrency ?? 4 },
  );
  worker.on('failed', (job, error) => {
    log(
      `failed ${job?.data.id ?? '?'} attempt ${String(job?.attemptsMade ?? 0)}: ${error.message}`,
    );
  });
  return worker;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  const worker = createWorker({
    connection,
    queueName: config.queueName,
    keyPrefix: config.keyPrefix,
  });
  process.stdout.write(`worker consuming ${config.queueName}\n`);
  const shutdown = async () => {
    await worker.close();
    await connection.quit();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
