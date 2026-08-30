import express, { type Express } from 'express';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { createReceiver, stripe, type Outcome } from '@mohadjillani/webhook-receiver-kit';
import { webhookHandler } from '@mohadjillani/webhook-receiver-kit/express';
import { RedisArchiveStore, RedisDedupeStore } from '@mohadjillani/webhook-receiver-kit/redis';

export interface AppOptions {
  redis: Redis;
  queue: Queue;
  secrets: string[];
  keyPrefix: string;
  log?: (line: string) => void;
}

/** What goes on the queue: a pointer. The bytes stay in the archive. */
export interface JobData {
  provider: string;
  id: string;
}

export function createApp(options: AppOptions): Express {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const archive = new RedisArchiveStore(options.redis, { prefix: options.keyPrefix });

  const receiver = createReceiver({
    provider: stripe({ secrets: options.secrets }),
    dedupe: new RedisDedupeStore(options.redis, { prefix: options.keyPrefix }),
    archive,
    enqueue: async (event) => {
      // jobId makes the queue a second line of defence against duplicates and
      // makes a retried enqueue after a crash idempotent. BullMQ reserves ':'
      // in ids, hence the underscore.
      const data: JobData = { provider: event.provider, id: event.id };
      await options.queue.add(event.type ?? 'event', data, {
        jobId: `${event.provider}_${event.id}`,
        attempts: 5,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      });
    },
    onOutcome: (outcome: Outcome) => {
      if (outcome.status === 'rejected') {
        const detail = outcome.error instanceof Error ? `: ${outcome.error.message}` : '';
        log(`receiver rejected ${outcome.reason}${detail}`);
      } else {
        log(`receiver ${outcome.status} ${outcome.event.id} ${outcome.event.type ?? ''}`);
      }
    },
  });

  const app = express();
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  // No body parser is mounted before this; the handler owns the raw bytes.
  app.post('/webhooks/stripe', webhookHandler(receiver));
  return app;
}
