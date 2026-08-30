import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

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
      exclude: ['src/cli/**'],
    },
  },
});
