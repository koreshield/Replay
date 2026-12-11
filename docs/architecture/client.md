# Server-side client

`ReplayClient` requires Node.js 24 or later. Keep its API key in server secret configuration. Do not put it in browser code, URLs, logs, or incident documents. Package distribution remains pending; the example describes the library export from this checkout.

```ts
import { ReplayClient } from '@koreshield/replay';

const client = new ReplayClient({ baseUrl: configuredOrigin, token: workspaceSecret });
const run = await client.submit({
  bundle: reviewedBundle,
  candidate: candidatePolicy,
  baseline: baselinePolicy,
  idempotencyKey: persistedSubmissionKey,
}, abortSignal);
```

Persist the review decision, exact documents, submission key, and pending submission intent before network activity. Persist the returned run ID and hashes. After an ambiguous failure, retry the same documents with the same key. HTTP 409 requires investigation of the existing key's content; do not silently generate another key. Partial upload failure can be retried safely with the same inputs.

`getRun(id, signal?)` returns queued, running, succeeded, or failed. Schedule bounded polling in the application's durable worker. `getReport(id, { bundle, candidate, baseline? }, signal?)` checks the run's content references and the retrieved report against local deterministic evaluation. It rejects jobs that have not succeeded. For playback, report status is pass, fail, or incomplete. For comparison it is regression-demonstrated, not-demonstrated, or incomplete. Job success alone says nothing about assertion success.

Options are `timeoutMs` (1 to 60,000, default 15,000) per HTTP attempt and `maxAttempts` (1 to 5, default 3). A submission makes several requests; use a caller AbortSignal to enforce an overall deadline. `allowLoopbackHttp: true` permits numeric loopback HTTP only for local testing. Base URLs must be origins without credentials, paths, queries, or fragments.

`ReplayClientError` provides `code`, `retryable`, and optional `status`. HTTP errors have code `http_error`; distinguish 401 credential revocation, 404 inaccessible resources, 409 conflicts, and 429 rate limits by status. Only retryable HTTP statuses and transport errors receive bounded automatic retries. Validation errors use the library's existing `ReplayError`. Do not discard pending submissions after temporary failures. Record sanitized error codes and internal submission IDs, not credentials or raw evidence.

See [ADR-004](ADR-004-service-client.md) for boundaries and [the service contract](service.md) for server behavior.
