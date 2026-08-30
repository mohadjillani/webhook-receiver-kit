import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { webhookHandler } from '../../src/adapters/express.js';
import { createReceiver } from '../../src/core/receiver.js';
import { stripe } from '../../src/providers/stripe.js';
import { hmac } from '../../src/providers/hmac.js';
import { fixture } from '../fixtures/index.js';
import { startServer, type TestServer } from '../helpers/server.js';

/**
 * The commands are exercised as real child processes against the built
 * output in dist/ (npm test builds first), so what is tested is what ships.
 */
const run = promisify(execFile);
const bin = (name: string) => join(process.cwd(), 'dist', 'cli', `${name}.js`);
const secret = 'whsec_cli_test';
const fixturePath = join(
  process.cwd(),
  'test',
  'fixtures',
  'stripe',
  'payment_intent.succeeded.json',
);
const fixtureDir = join(process.cwd(), 'test', 'fixtures', 'stripe');

async function cli(name: string, args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [bin(name), ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

describe('webhook-sign', () => {
  it('prints headers that verify against the file bytes', async () => {
    const { code, stdout } = await cli('sign', [
      '--secret',
      secret,
      '--timestamp',
      '1720000000',
      fixturePath,
    ]);
    expect(code).toBe(0);
    const lines = stdout.trim().split('\n');
    expect(lines[1]).toBe('Content-Type: application/json');
    const [name, value] = (lines[0] ?? '').split(': ');
    const provider = stripe({ secrets: secret });
    expect(name).toBe('Stripe-Signature');
    expect(
      provider.verify(
        fixture('stripe/payment_intent.succeeded.json'),
        { 'stripe-signature': value ?? '' },
        1720000000 * 1000,
      ).ok,
    ).toBe(true);
  });

  it('supports the hmac provider, curl output, secret rotation index, and env secrets', async () => {
    const provider = hmac({ secrets: ['s1', 's2'], header: 'X-Sig', prefix: 'sha256=' });
    const { code, stdout } = await cli('sign', [
      '--provider',
      'hmac',
      '--secret',
      's1',
      '--secret',
      's2',
      '--secret-index',
      '1',
      '--header',
      'X-Sig',
      '--prefix',
      'sha256=',
      '--timestamp',
      '2024-07-03T09:46:40Z',
      '--format',
      'curl',
      fixturePath,
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("curl -X POST -H 'X-Sig: sha256=");
    const match = /X-Sig: (sha256=[0-9a-f]+)/.exec(stdout);
    expect(
      provider.verify(
        fixture('stripe/payment_intent.succeeded.json'),
        { 'x-sig': match?.[1] ?? '', 'x-webhook-timestamp': '1720000000' },
        1720000000 * 1000,
      ),
    ).toMatchObject({ ok: true, secretIndex: 1 });

    const env = await cli('sign', ['--timestamp', 'now', fixturePath], {
      WEBHOOK_SECRET: 'from-env',
    });
    expect(env.code).toBe(0);
    expect(env.stdout).toMatch(/^Stripe-Signature: t=\d+,v1=[0-9a-f]{64}\n/);
  });

  it('exits 2 with a message on usage errors', async () => {
    const missing = await cli('sign', [fixturePath], { WEBHOOK_SECRET: '' });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('a secret is required');
    const unknown = await cli('sign', ['--secret', 's', '--provider', 'nope', fixturePath]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown --provider');
    const noFile = await cli('sign', ['--secret', 's', '/does/not/exist.json']);
    expect(noFile.code).toBe(2);
    const help = await cli('sign', ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage:');
  });
});

describe('webhook-replay', () => {
  let server: TestServer;
  const enqueue = vi.fn();

  beforeAll(async () => {
    const receiver = createReceiver({ provider: stripe({ secrets: secret }), enqueue });
    const app = express();
    app.post('/webhooks/stripe', webhookHandler(receiver));
    server = await startServer(app);
  });
  afterAll(() => server.close());

  it('re-delivers a directory of fixtures and reports duplicates on the second pass', async () => {
    const url = `${server.url}/webhooks/stripe`;
    const first = await cli('replay', ['--url', url, '--secret', secret, fixtureDir]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('3 sent: 3 accepted, 0 duplicate, 0 rejected, 0 failed');
    expect(enqueue).toHaveBeenCalledTimes(3);

    const second = await cli('replay', [
      '--url',
      url,
      '--secret',
      secret,
      '--concurrency',
      '3',
      fixtureDir,
    ]);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('3 sent: 0 accepted, 3 duplicate, 0 rejected, 0 failed');
    expect(enqueue).toHaveBeenCalledTimes(3);

    const fresh = await cli('replay', [
      '--url',
      url,
      '--secret',
      secret,
      '--fresh-ids',
      fixturePath,
    ]);
    expect(fresh.code).toBe(0);
    expect(fresh.stdout).toContain('1 sent: 1 accepted');
    expect(enqueue).toHaveBeenCalledTimes(4);
  });

  it('exits 1 when a delivery is rejected and 2 on usage errors', async () => {
    const url = `${server.url}/webhooks/stripe`;
    const wrong = await cli('replay', ['--url', url, '--secret', 'whsec_wrong', fixturePath]);
    expect(wrong.code).toBe(1);
    expect(wrong.stdout).toContain('401 rejected');

    const dir = mkdtempSync(join(tmpdir(), 'webhook-replay-'));
    writeFileSync(join(dir, 'a.json'), '{"id":"evt_a","type":"ping"}');
    const unreachable = await cli('replay', [
      '--url',
      'http://127.0.0.1:1/x',
      '--secret',
      secret,
      dir,
    ]);
    expect(unreachable.code).toBe(1);
    expect(unreachable.stdout).toContain('failed');

    const noUrl = await cli('replay', ['--secret', secret, fixturePath]);
    expect(noUrl.code).toBe(2);
    expect(noUrl.stderr).toContain('--url is required');
    const both = await cli('replay', [
      '--url',
      url,
      '--secret',
      secret,
      '--redis',
      'redis://x',
      fixturePath,
    ]);
    expect(both.code).toBe(2);
    const nothing = await cli('replay', ['--url', url, '--secret', secret]);
    expect(nothing.code).toBe(2);
  });
});
