# Contributing

## Setup

```sh
git clone https://github.com/mohadjillani/webhook-receiver-kit
cd webhook-receiver-kit
npm ci
npm test
```

Node 20 or newer (`.nvmrc` pins the version CI uses for publishing). `npm test` builds first because the CLI tests run the built commands as child processes.

## Backends

Unit, attack, and memory-store suites need nothing. The Redis, MongoDB and example suites read `REDIS_URL` and `MONGODB_URL` and skip with a visible reason when unset. Without `MONGODB_URL`, a local run starts `mongodb-memory-server` (downloads `mongod` on first use); set `CI=1` to skip that instead.

```sh
docker compose up -d
REDIS_URL=redis://127.0.0.1:6379 MONGODB_URL=mongodb://127.0.0.1:27017 npm test
```

## Scripts

| Script                     | What it does                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `npm test`                 | Builds, then runs every suite with coverage (thresholds enforced)                   |
| `npm run lint`             | ESLint with type-aware rules                                                        |
| `npm run typecheck`        | `tsc --noEmit` over sources, tests, scripts and the example                         |
| `npm run format:check`     | Prettier                                                                            |
| `npm run build`            | tsup: ESM + CJS + types for `.`, `./express`, `./redis`, `./mongo`, plus the CLIs   |
| `npm run check:exports`    | Loads the built package through its `exports` map from ESM and CJS                  |
| `npm run attack:report`    | Re-runs the attack suite and rewrites `docs/attack-report.md` and the README block  |
| `npm run attack:check`     | Fails if those are stale (runs in CI)                                               |
| `npm run example:receiver` | Starts the example receiver with `tsx` (needs `REDIS_URL`, `STRIPE_WEBHOOK_SECRET`) |
| `npm run example:worker`   | Starts the example worker                                                           |

## Making a change

1. Branch from `main`.
2. Add or adjust tests alongside the change. A new hostile case goes in `test/attack/cases.ts`; a new store must pass the shared contract suites in `test/stores/contract.ts`.
3. If an attack case or an outcome changed, run `npm run attack:report` and commit the regenerated files.
4. Run `npx changeset` and describe the change from a user's point of view: `patch` for fixes, `minor` for new options, providers or stores, `major` for anything that changes an existing outcome or status.
5. Open a pull request. CI runs on Node 20, 22 and 24, with Redis and MongoDB services, and builds and exercises the example's compose stack.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`, `refactor:`.

## Releasing

Merging a pull request with a changeset makes the release workflow open (or update) a "Version Packages" pull request. Merging that publishes to npm with provenance and creates the GitHub release.
