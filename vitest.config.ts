import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

// The Redis and MongoDB suites skip without a backend, so their stores only
// count towards coverage when one is configured (locally MongoDB falls back
// to mongodb-memory-server unless CI is set).
const withoutRedis = !process.env.REDIS_URL;
const withoutMongo = !process.env.MONGODB_URL && Boolean(process.env.CI);

export default defineConfig({
  resolve: {
    // Tests and the example import the package by name but run against the
    // sources, so no build is needed to iterate; the CLI tests use dist/.
    alias: [
      { find: /^@mohadjillani\/webhook-receiver-kit$/, replacement: src('index.ts') },
      { find: /^@mohadjillani\/webhook-receiver-kit\/express$/, replacement: src('express.ts') },
      { find: /^@mohadjillani\/webhook-receiver-kit\/redis$/, replacement: src('redis.ts') },
      { find: /^@mohadjillani\/webhook-receiver-kit\/mongo$/, replacement: src('mongo.ts') },
    ],
  },
  test: {
    include: ['test/**/*.test.ts', 'examples/*/test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        // Exercised as child processes in test/cli, which v8 coverage does not see.
        'src/cli/**',
        ...(withoutRedis ? ['src/stores/redis.ts', 'src/redis.ts'] : []),
        ...(withoutMongo ? ['src/stores/mongo.ts', 'src/mongo.ts'] : []),
      ],
      thresholds: { lines: 95, functions: 95, branches: 85, statements: 95 },
    },
  },
});
