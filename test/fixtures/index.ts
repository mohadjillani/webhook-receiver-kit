import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

/** Raw bytes of a fixture, exactly as committed. Signatures are computed over these. */
export function fixture(name: string): Buffer {
  return readFileSync(join(root, name));
}

export function stripeFixtures(): { name: string; body: Buffer }[] {
  return readdirSync(join(root, 'stripe'))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ name: f, body: fixture(join('stripe', f)) }));
}
