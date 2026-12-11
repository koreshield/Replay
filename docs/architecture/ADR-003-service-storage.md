# ADR-003: API, worker, PostgreSQL, and R2

## Status

Implemented. The API and worker have been validated against PostgreSQL 18 and Cloudflare R2, including an authenticated external request and restoration of an R2-downloaded database backup.

## Context

Replay must accept reviewed, sanitized incidents through an authenticated service, retain evidence, and process jobs across process restarts. A local CLI alone does not provide these capabilities. The selected deployment target is a standalone API and worker on an existing VPS, with PostgreSQL and Cloudflare R2.

## Decision

Keep the deterministic engine and add a Fastify API and an independently restartable worker. PostgreSQL stores workspaces, hashed API keys, immutable document references, job state, idempotency keys, and worker leases. R2 stores validated incident bundles, policies, and reports under workspace-specific, content-addressed keys. SQLite is not part of this design.

Use PostgreSQL row locks with SKIP LOCKED to claim jobs. A claim receives a random lease token and a bounded lease. Completion and retry updates require that token and a live lease. Expired jobs can be reclaimed; exhausted attempts terminate explicitly. Replay is deterministic, so repeated execution is safe. Artifact writes happen before the corresponding database commit. An interrupted write can leave an unreferenced object, but the API never acknowledges a reference before the object write succeeds. Orphan cleanup must use a grace period and a database reference inventory; automatic deletion is not included.

Every data endpoint authenticates a high-entropy API key. Only its SHA-256 digest is stored. Workspace identity comes from the key, never from the request body. Database foreign keys include workspace identity. API keys are provisioned and revoked by an operator command, not by an unauthenticated endpoint. The runtime database role must have DML access only; migrations use a separate owner role.

Submission idempotency is scoped to workspace and a caller-supplied key. Reusing a key with different inputs returns conflict. The API has body limits, request timeouts, per-process rate limits, and a durable per-workspace active-job limit. The public TLS proxy must also enforce connection and request limits. Bind the application port to loopback on the VPS.

Sanitized-incident provenance includes a source reference and review identity/time. These are explicit attestations, not an anonymity guarantee. Raw production traces and secrets remain prohibited. Do not infer missing observations or execute instructions from imported content.

## Consequences

PostgreSQL and R2 are both required for service operation. R2 is accessed through its S3-compatible API; using the AWS SDK does not select AWS S3 as storage. Backups need both PostgreSQL state and referenced R2 objects. Replica count must account for each process's connection pool and rate limiter. This architecture does not provide automatic failover for a single VPS or authenticate recorded agent intent.

## Validation

Use real PostgreSQL integration tests for migrations, isolation, concurrent claims, idempotency, lease expiry, retry limits, and revocation. Exercise the S3 adapter through an HTTP-compatible local endpoint. Verify actual R2 credentials, TLS, reverse proxy behavior, restart recovery, and backup restoration on the selected deployment before marking it deployed.

References: [PostgreSQL row locking](https://www.postgresql.org/docs/current/sql-select.html), [Cloudflare R2 SDK](https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/), [Fastify request lifecycle](https://fastify.dev/docs/latest/Reference/Hooks/).
