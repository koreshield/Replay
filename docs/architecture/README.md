# Replay architecture

Replay has a deterministic engine, CLI, authenticated API, and background worker. The service stores durable job state in PostgreSQL and validated artifacts in private Cloudflare R2 storage. The engine itself performs no network or filesystem operations.

- [ADR-001: Initial scope](ADR-001-initial-scope.md).
- [ADR-002: Engine and incident contract](ADR-002-local-engine.md).
- [ADR-003: Production service storage](ADR-003-service-storage.md).
- [Incident contract and library API](contract.md).
- [Service contract](service.md).
- [Server-side client](client.md).
- [ADR-004: Server-side integration client](ADR-004-service-client.md).

No raw customer data, credentials, session cookies, or production traces belong in fixtures or uploads. Redaction is explicit and reviewable. Bundles are untrusted data. Preserve their event order and declare missing evidence. Recorded playback must never be labeled as a new model execution.
