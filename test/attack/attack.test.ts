import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { webhookHandler } from '../../src/adapters/express.js';
import type { Outcome } from '../../src/core/outcomes.js';
import { createReceiver, type ReceiverOptions } from '../../src/core/receiver.js';
import { MemoryDedupeStore } from '../../src/stores/memory.js';
import { fixture } from '../fixtures/index.js';
import { post, startServer, type PostResult, type TestServer } from '../helpers/server.js';
import {
  attackCases,
  BODY_LIMIT,
  SECRETS,
  type AttackCase,
  type CaseContext,
  type Observation,
} from './cases.js';
import { providerSpecs, type ProviderSpec } from './providers.js';

/**
 * The headline suite. Every case builds a fresh receiver behind a real HTTP
 * server, sends the hostile delivery, and checks three things: the typed
 * outcome, the HTTP status, and — the one that matters — how many times the
 * hand-off ran. Results are written to ATTACK_RESULTS_FILE (when set) for
 * scripts/attack-report.ts, which renders docs/attack-report.md.
 */

interface CaseResult {
  id: string;
  delivery: string;
  group: AttackCase['group'];
  provider: string;
  expected: Observation;
  observed: Observation;
}

const results: CaseResult[] = [];
const template = fixture('stripe/payment_intent.succeeded.json');
let servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

afterAll(() => {
  const file = process.env.ATTACK_RESULTS_FILE;
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ bodyLimit: BODY_LIMIT, results }, null, 2));
});

function uniqueBody(caseId: string, label: string): Buffer {
  const id = `evt_attack_${label}_${caseId.replace(/-/g, '_')}`;
  return Buffer.from(template.toString('utf8').replace(/"id": "evt_[^"]+"/, `"id": "${id}"`));
}

async function runCase(spec: ProviderSpec, attack: AttackCase): Promise<Observation> {
  const setup = attack.setup ?? {};
  const secrets = setup.secrets ?? [SECRETS.current, SECRETS.previous];
  const provider = spec.make(secrets);
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);

  let failuresLeft = setup.enqueueFailures ?? 0;
  const enqueue = vi.fn(() => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error('queue unavailable');
    }
  });
  let parsed = false;
  const outcomes: Outcome[] = [];
  const memory = new MemoryDedupeStore();
  const dedupe: ReceiverOptions['dedupe'] = setup.storeDown
    ? { claim: () => Promise.reject(new Error('store down')), release: () => Promise.resolve() }
    : memory;

  const receiver = createReceiver({
    provider,
    enqueue,
    dedupe,
    ...(setup.onStoreError ? { onStoreError: setup.onStoreError } : {}),
    parse: (raw) => {
      parsed = true;
      return JSON.parse(raw.toString('utf8')) as unknown;
    },
    clock: () => nowMs,
    onOutcome: (o) => outcomes.push(o),
  });

  const app = express();
  app.post('/webhook', webhookHandler(receiver, { limit: BODY_LIMIT }));
  const server = await startServer(app);
  servers.push(server);

  const body = uniqueBody(attack.id, spec.label);
  const ctx: CaseContext = {
    spec,
    provider,
    body,
    now,
    valid: () => provider.sign(body, { secret: SECRETS.current, timestamp: now }),
    sign: (bytes, secret = SECRETS.current, timestamp = now) =>
      provider.sign(bytes, { secret, timestamp }),
  };

  const deliveries = attack.deliveries(ctx);
  const url = `${server.url}/webhook`;
  let responses: PostResult[];
  if (attack.parallel) {
    responses = await Promise.all(deliveries.map((d) => post(url, d)));
  } else {
    responses = [];
    for (const d of deliveries) responses.push(await post(url, d));
  }

  expect(outcomes).toHaveLength(deliveries.length);
  return {
    outcome: summarise(outcomes.map(describeOutcome), attack.parallel === true),
    http: summarise(
      responses.map((r) => String(r.status)),
      attack.parallel === true,
    ),
    enqueueCalls: enqueue.mock.calls.length,
    parsed,
  };
}

function describeOutcome(outcome: Outcome): string {
  if (outcome.status === 'rejected') return `rejected (${outcome.reason})`;
  if (outcome.status === 'accepted' && outcome.degraded) {
    return `accepted (${outcome.degraded.join(', ')})`;
  }
  return outcome.status;
}

/** Sequential deliveries read left to right; a burst is counted, not listed (its order is arbitrary). */
function summarise(values: string[], counted: boolean): string {
  if (!counted) return values.join(', ');
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([v, n]) => `${v} x${String(n)}`)
    .join(', ');
}

for (const spec of providerSpecs) {
  describe(`attack suite: ${spec.label}`, () => {
    for (const attack of attackCases) {
      it(`${attack.id}: ${attack.delivery}`, async () => {
        const observed = await runCase(spec, attack);
        results.push({
          id: attack.id,
          delivery: attack.delivery,
          group: attack.group,
          provider: spec.label,
          expected: attack.expected,
          observed,
        });
        expect(observed).toEqual(attack.expected);
      });
    }
  });
}
