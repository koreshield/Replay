# Service contract

## Components

The API authenticates callers, validates input, writes immutable artifacts to R2, and creates durable PostgreSQL jobs. The worker claims jobs, reads and verifies artifacts, runs the deterministic engine, writes the report to R2, and commits completion. The CLI remains usable without the service.

PostgreSQL is the only service database. SQLite is not used. Deployment separates schema-owner credentials from the runtime role. Runtime access excludes schema creation, credential mutation, and migration-history access. API and worker containers run as an unprivileged user with a read-only root filesystem. The database has no published host port; the API binds to host loopback behind TLS ingress.

## Authentication and isolation

Send `Authorization: Bearer <token>` on every `/v1/` request. Operator-issued tokens contain 256 random bits; only a digest is stored. Revocation applies to subsequent authentication checks. Already-authenticated requests may finish. Workspace identity is derived from the token. Foreign document hashes and run IDs return 404. Database references include workspace identity. This is application-enforced workspace isolation, not a claim that a compromised database administrator is isolated from tenant data.

Each key has full Replay API access within its workspace. There are no browser sessions, cookie authentication, self-service signup, billing roles, or provider credentials. Keys must stay out of URLs, logs, source control, and browser code.

## Endpoints

| Method and path | Behavior |
| --- | --- |
| `GET /healthz` | Process liveness; unauthenticated. |
| `GET /readyz` | Database worker heartbeat and R2 access; unauthenticated, success cached for five seconds. |
| `POST /v1/bundles` | Validate a bundle and return `{kind, hash}` with 201. |
| `POST /v1/policies` | Validate a policy and return `{kind, hash}` with 201. |
| `POST /v1/runs` | Submit `{bundleHash, candidateHash, baselineHash?}` with an `Idempotency-Key` header; return 202 and a run. |
| `GET /v1/runs` | List up to 50 runs, newest first, with an opaque `nextCursor`; pass it as `before`. |
| `GET /v1/runs/:id` | Return job state, attempt count, input hashes, timestamps, and error code. |
| `GET /v1/runs/:id/report` | Return the verified report, or 409 until completion. |

The idempotency key contains 8–128 ASCII letters, digits, underscores, or hyphens. A repeated key with identical input returns the existing run. Reusing it for different input returns 409. The JSON contract rejects unknown fields and duplicate keys. Requests and artifacts are bounded to 1 MiB. There can be at most 100 active jobs per workspace. The API has a per-process, per-peer rate limit of 300 requests per minute. Behind a proxy, this is an aggregate limit unless the deployment adds an authenticated client-IP contract; the service does not trust arbitrary forwarded headers.

A comparison requires `baselineHash`. Without it the job runs one policy. `succeeded` means the worker produced a complete report object, not that all security assertions passed. Read the report's separate pass/fail/incomplete status.

## Durable processing

Claims use PostgreSQL `FOR UPDATE SKIP LOCKED`. Leases last 90 seconds and carry random tokens. Expired claims can be recovered. A stale worker cannot update completion or retry state. Execution is at least once, not exactly once. Artifacts are content-addressed, so repeat writes have identical content. Inputs are hashed after validation; reads verify hashes before use.

Workers attempt a job at most three times. Transient failures queue a retry after five seconds multiplied by the attempt count. Invalid artifact content or integrity mismatches are terminal. Expired third attempts are marked failed by the next claim cycle. Workers publish a heartbeat every five seconds; readiness requires one within 30 seconds. Storage calls have bounded timeouts. Shutdown finishes the active iteration before closing connections.

Object writes precede database references. A database failure can leave an orphaned object; it cannot create an acknowledged reference to an upload that failed. There is no automatic garbage collector or retention deletion. Review orphan inventory and retention requirements before removing artifacts. Backups must retain every object referenced by a restored database.

## Operational limits

The deployment is a single VPS service, without automatic database failover. Schema migration is an explicit, locked transaction with checksum verification. Destructive rollback is not automatic. The supplied backup command creates a PostgreSQL custom-format dump and uploads it to private R2, with a SHA-256 metadata checksum and a 1 GiB limit. Larger databases require a revised backup mechanism. A backup upload is not proof of restorability; restore into an isolated database and verify the expected records.

The service does not execute models or tool actions, authenticate recorded agent intent, or guarantee sanitized content is anonymous. Live infrastructure validation and database restoration must be evidenced for the deployment that receives traffic.
