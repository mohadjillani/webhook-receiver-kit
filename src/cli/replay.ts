import { parseArgs } from 'node:util';
import type { ArchivedEvent } from '../stores/types.js';
import {
  fail,
  PROVIDER_HELP,
  providerFlags,
  providerFromFlags,
  readEventFiles,
  send,
  UsageError,
} from './common.js';

const HELP = `webhook-replay - re-deliver archived or fixture events with fresh signatures

Usage:
  webhook-replay --url <http://...> [flags] <event.json | dir>...
  webhook-replay --url <http://...> --redis <redis://...> [--since <ms>] [--limit <n>]

Each event is signed with the current time and the first configured secret,
so a receiver with the same secret accepts it. Events the receiver has
already seen come back as duplicates, which is the expected answer.

Flags:
  --url <http://...>         Receiver endpoint (required)
  --redis <redis://...>      Read events from a Redis archive instead of files
  --redis-prefix <prefix>    Archive key prefix (default webhook:)
  --since <unix ms>          Only archived events received after this instant
  --limit <n>                Maximum archived events (default 100)
  --fresh-ids                Give every event a new id so nothing is a duplicate
  --content-type <type>      Default application/json
  --concurrency <n>          Parallel deliveries (default 1)
  -h, --help
${PROVIDER_HELP}`;

interface Item {
  name: string;
  body: Buffer;
}

async function fromRedis(
  url: string,
  prefix: string,
  since: number | undefined,
  limit: number,
  providerName: string,
): Promise<Item[]> {
  const ioredis = await import('ioredis').catch(() => undefined);
  if (ioredis === undefined) throw new UsageError('--redis needs the ioredis package installed');
  const { RedisArchiveStore } = await import('../stores/redis.js');
  const redis = new ioredis.Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    const store = new RedisArchiveStore(redis, { prefix });
    const events: ArchivedEvent[] = await store.list({
      provider: providerName,
      limit,
      ...(since === undefined ? {} : { after: since }),
    });
    return events.map((e) => ({ name: `${e.provider}:${e.id}`, body: e.body }));
  } finally {
    await redis.quit().catch(() => undefined);
  }
}

function freshen(item: Item, n: number): Item {
  const payload = JSON.parse(item.body.toString('utf8')) as Record<string, unknown>;
  const id = typeof payload.id === 'string' ? payload.id : 'evt';
  payload.id = `${id}_replay_${String(Date.now())}_${String(n)}`;
  return { name: item.name, body: Buffer.from(JSON.stringify(payload)) };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      ...providerFlags,
      url: { type: 'string' },
      redis: { type: 'string' },
      'redis-prefix': { type: 'string', default: 'webhook:' },
      since: { type: 'string' },
      limit: { type: 'string', default: '100' },
      'fresh-ids': { type: 'boolean', default: false },
      'content-type': { type: 'string', default: 'application/json' },
      concurrency: { type: 'string', default: '1' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.url === undefined) throw new UsageError('--url is required');
  const provider = providerFromFlags(values);
  const concurrency = Number(values.concurrency);
  if (!(Number.isInteger(concurrency) && concurrency > 0)) {
    throw new UsageError('--concurrency must be a positive integer');
  }

  let items: Item[];
  if (values.redis !== undefined) {
    if (positionals.length > 0) throw new UsageError('give either --redis or files, not both');
    items = await fromRedis(
      values.redis,
      values['redis-prefix'],
      values.since === undefined ? undefined : Number(values.since),
      Number(values.limit),
      provider.name,
    );
  } else {
    if (positionals.length === 0)
      throw new UsageError('at least one event file or directory is required');
    items = readEventFiles(positionals);
  }
  if (values['fresh-ids']) items = items.map(freshen);
  if (items.length === 0) {
    process.stdout.write('nothing to replay\n');
    return;
  }

  const url = values.url;
  const contentType = values['content-type'];
  const counts = { accepted: 0, duplicate: 0, rejected: 0, failed: 0 };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++];
      if (item === undefined) return;
      const headers = provider.sign(item.body);
      try {
        const result = await send(url, headers, item.body, contentType);
        const status = classify(result.status, result.body);
        counts[status] += 1;
        process.stdout.write(`${String(result.status)} ${status.padEnd(9)} ${item.name}\n`);
      } catch (error) {
        counts.failed += 1;
        process.stdout.write(
          `--- failed    ${item.name}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));

  process.stdout.write(
    `${String(items.length)} sent: ${String(counts.accepted)} accepted, ${String(counts.duplicate)} duplicate, ` +
      `${String(counts.rejected)} rejected, ${String(counts.failed)} failed\n`,
  );
  if (counts.rejected + counts.failed > 0) process.exitCode = 1;
}

function classify(status: number, body: string): 'accepted' | 'duplicate' | 'rejected' {
  if (status < 200 || status >= 300) return 'rejected';
  return body.includes('"duplicate"') ? 'duplicate' : 'accepted';
}

main().catch(fail);
