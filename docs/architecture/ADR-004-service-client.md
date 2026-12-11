# ADR-004: Server-side integration client

## Status

Implemented. The client is separate from any consuming application's incident workflow.

## Context

An incident system needs to submit reviewed evidence without coupling its request handling to worker execution. A lost HTTP response must not create another run, and a successful worker job does not establish that its regression assertions passed.

## Decision

Expose a Node.js TypeScript `ReplayClient` from the library. The caller supplies a fixed HTTPS origin, a workspace-scoped secret key, reviewed bundle and policies, and a stable idempotency key. Numeric loopback HTTP addresses require an explicit development option. Credentials remain server-side. Redirects are rejected.

Validate all input documents before the first upload. Upload normalized content and verify response hashes. Submit only content references. Validate run responses and match their references to the submission. Report retrieval requires the retained input documents and checks the returned report against deterministic local playback, including missing evidence. Consumers must pin compatible client and service versions; report differences fail closed.

Each request has a deadline covering response consumption and a 1 MiB response limit. Retry transport failures and HTTP 429, 502, 503, and 504 up to three attempts by default. Retry delays are bounded, with Retry-After honored up to 30 seconds. Callers may cancel both requests and retry waits. Errors expose a local code and optional HTTP status, never remote response bodies or credentials.

The incident system owns tenant authorization, redaction review, durable submission intent, retry scheduling beyond the bounded request attempts, incident-to-run mapping, credential rotation, and presentation. Preserve the exact reviewed documents and idempotency key across retries. Changes to content require a new submission identity. An ambiguous transport failure may already have committed a run.

## Consequences

The client does not sanitize incidents or authenticate provenance assertions. Schema validity is not evidence that a human approved an export. It does not provide a background scheduler or poll indefinitely. A failed job, incomplete evidence, and a failed assertion remain different outcomes. Durable outbox processing belongs to the consuming application.

Partial uploads can leave unreferenced artifacts. Existing retention constraints apply. A content mismatch stops processing rather than submitting inconsistent references. This client adds no model execution or package distribution authorization.

## Validation

Transport tests cover validation before upload, authentication headers, idempotency forwarding, hash mismatches, redirects, bounded bodies, duplicate JSON keys, stalled responses, cancellation, retry behavior, and report mismatch detection. The PostgreSQL integration suite exercises submission, repeated idempotency keys, worker completion, report verification, and cross-workspace denial through the real HTTP API.
