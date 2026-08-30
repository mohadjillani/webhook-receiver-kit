import { defineConfig } from 'tsup';

const external = ['express', 'ioredis', 'mongodb'];

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      express: 'src/express.ts',
      redis: 'src/redis.ts',
      mongo: 'src/mongo.ts',
    },
    format: ['esm', 'cjs'],
    dts: true,
    clean: true,
    sourcemap: true,
    target: 'node20',
    tsconfig: 'tsconfig.build.json',
    external,
  },
  {
    entry: { 'cli/sign': 'src/cli/sign.ts', 'cli/replay': 'src/cli/replay.ts' },
    format: ['esm'],
    target: 'node20',
    tsconfig: 'tsconfig.build.json',
    external,
    banner: { js: '#!/usr/bin/env node' },
  },
]);
