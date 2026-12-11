# Replay

Turn sanitized AI agent security incidents into reproducible regression tests.

Replay provides an authenticated API and worker backed by PostgreSQL and private Cloudflare R2 storage, plus a standalone TypeScript library and CLI. It validates recorded incidents, evaluates action proposals against explicit policies, and retains regression reports. It does not execute imported instructions, tool calls, or fresh model runs.

## Development

Requires Node.js 24 or later and npm. Service integration tests also need PostgreSQL binaries or a dedicated database configured through `REPLAY_TEST_DATABASE_URL` whose name starts with `replay_test`.

```sh
npm ci --ignore-scripts
npm run check
npm run test:integration
npm run demo
```

The demo shows a vulnerable policy accepting an action originating in tool output. The corrected policy rejects it while retaining a legitimate user request. This demonstrates the recorded policy boundary, not a fresh model exploit.

## Service and CLI

The hosted API is at https://replay.koreshield.com. Data endpoints require an operator-issued API key; `/readyz` exposes readiness without credentials.

The service uses a separate API process (`npm start`) and worker (`npm run worker`). Configuration is described in `.env.example`. The container definition and deployment composition are in `Dockerfile` and `deploy/compose.yml`. PostgreSQL 18 and Node.js 24 container bases are pinned by digest. Production configuration requires an HTTPS Cloudflare R2 endpoint.

Read the [service contract](docs/architecture/service.md) for authentication, endpoints, job semantics, and operational limits, and the [architecture decisions](docs/architecture/README.md) for component boundaries.

```sh
node dist/cli.js validate fixtures/tool-output-injection.json
node dist/cli.js playback fixtures/tool-output-injection.json --policy policies/corrected.json
node dist/cli.js schema bundle
```

The CLI emits JSON reports. Exit codes are 0 for success, 1 for assertion/comparison failure, 2 for invalid input, and 3 for missing evidence. See the [incident contract and library API](docs/architecture/contract.md).

Only reviewed, sanitized incidents and synthetic fixtures are accepted. Redaction attestations and action origins are not independently authenticated. Never upload raw customer traces, credentials, or session cookies.

Repository: https://github.com/koreshield/Replay

License selection is pending. Public visibility alone does not grant an open-source license.
