// Smoke-test the built package the way consumers load it: ESM import and CJS
// require through the package.json "exports" map, not the source aliases the
// tests use. Run after `npm run build`.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const expected = {
  '@mohadjillani/webhook-receiver-kit': [
    'createReceiver',
    'defineProvider',
    'stripe',
    'hmac',
    'MemoryDedupeStore',
    'MemoryArchiveStore',
    'createOrderingGuard',
    'httpStatus',
  ],
  '@mohadjillani/webhook-receiver-kit/express': ['webhookHandler'],
  '@mohadjillani/webhook-receiver-kit/redis': [
    'RedisDedupeStore',
    'RedisArchiveStore',
    'RedisVersionStore',
  ],
  '@mohadjillani/webhook-receiver-kit/mongo': [
    'MongoDedupeStore',
    'MongoArchiveStore',
    'MongoVersionStore',
  ],
};

let failures = 0;
for (const [specifier, names] of Object.entries(expected)) {
  const esm = await import(specifier);
  const cjs = require(specifier);
  for (const name of names) {
    for (const [kind, mod] of [
      ['esm', esm],
      ['cjs', cjs],
    ]) {
      if (typeof mod[name] === 'undefined') {
        console.error(`${specifier} (${kind}) does not export ${name}`);
        failures += 1;
      }
    }
  }
}
if (failures > 0) process.exit(1);
console.log('exports ok');
