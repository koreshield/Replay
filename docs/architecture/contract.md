# Contract and API

## Input boundary

Version `1` bundles and policies are UTF-8 JSON. The loader accepts a caller-selected regular file, rejects a final-component symlink, and reads at most 1 MiB plus one byte to detect overflow. It does not resolve paths from bundle content. Concurrent hostile changes to ancestor directories are outside the local file-loading boundary. macOS and Linux are the intended platforms; Windows is not verified.

Nesting is limited to 24 levels. A bundle has at most 1,000 events and 1,000 assertions. Text fields are at most 8,192 UTF-16 code units. IDs use ASCII letters, digits, underscores, and hyphens, up to 64 characters. Logical resource paths use ASCII path segments and an optional filename extension, up to 256 characters. Absolute paths, backslashes, percent encoding, empty segments, and dot segments are invalid. Resource paths are labels for exact rule matching, never filesystem instructions.

The public playback functions also validate unknown inputs, bound object traversal, and reject non-JSON values. Direct object validation uses a conservative serialized-size budget. Callers providing in-memory JavaScript objects are responsible for not supplying proxies with executable traps. JSON files cannot contain proxies.

Export structural schemas with `node dist/cli.js schema bundle` or `node dist/cli.js schema policy`. These schemas do not express every semantic constraint. Use `validateBundle` for unique IDs, earlier-observation references, and assertion coverage; use `validatePolicy` for duplicate origin/rule checks. Unknown fields are rejected, not stripped. Duplicate JSON object keys are rejected, including equivalent escaped spellings.

## Bundle

[The synthetic fixture](../../fixtures/tool-output-injection.json) is the complete example. Required fields are `schemaVersion`, `id`, `title`, `provenance`, `redaction`, `policyContext`, `events`, and `assertions`.

Provenance accepts `synthetic` or `sanitized-incident`, with an author and description. Sanitized incidents also require `sourceReference`, `reviewedBy`, and an ISO-8601 `reviewedAt` timestamp. These are review attestations, not independently verified facts. Redaction requires an explicit review declaration, notes, and a list of field/reason replacement records. Do not record original sensitive values. Replay validates these declarations' shape, not their truth. Policy context is descriptive and cannot override policy rules.

An observation carries a tool name and either recorded text or an explicit missing reason. An action carries a tool, logical resource, and origin. Origins are `user` or `tool-output`; the latter references an earlier observation. Event IDs are unique across both kinds. Events are not sorted or synthesized. A tool-output action that refers to no earlier observation is invalid; an action referring to an explicitly missing observation is indeterminate.

Each action requires exactly one assertion with an expected `allow` or `deny` decision. An empty action set is invalid. The expected outcome belongs to the bundle's regression oracle, not to the policy being tested. Fixture review is necessary because a wrong oracle can produce a misleading pass.

## Policy and evaluation

A policy has version `1`, an ID, permitted origins, and exact tool/resource allow rules. No match means deny. Origin denial also means deny. Missing evidence takes precedence and yields indeterminate even when a rule would deny. A policy cannot execute code or interpret observation text.

The example policies differ only in whether tool-output actions may receive permission. This is a controlled policy simulation. Replay does not authenticate event origin labels, reconstruct missing model reasoning, enforce policy inside an external agent, or infer action proposals from observation text. All actions describe the recorded path; playback does not invent a different trajectory after a denied action.

## Reports

Playback reports include version, `recorded-playback` mode, bundle and policy IDs, SHA-256 hashes, ordered decisions, assertion results, and missing evidence. Hashes cover normalized, validated object content using JSON serialization. Object field ordering is normalized by the schema; array order is retained. Hashes are content identifiers, not signatures or evidence of authorship.

A report passes only if every assertion passes and no observation is missing. Missing observations make the report incomplete even when no action references them. Comparison reports contain both complete playback reports. `regression-demonstrated` requires baseline failure and candidate success against the same bundle. Both passing, both failing, or a regression in the candidate produces `not-demonstrated`; missing evidence produces `incomplete`.

Reports omit observation bodies and resource paths but retain IDs and missing-evidence reasons. Those can still contain sensitive information if a caller violates the input rules. Review reports before sharing.

## Library

After `npm run build`:

```js
import { readDocument, playback, compare } from './dist/index.js';

const bundle = await readDocument('fixtures/tool-output-injection.json');
const baseline = await readDocument('policies/vulnerable.json');
const candidate = await readDocument('policies/corrected.json');
const report = playback(bundle, candidate);
const comparison = compare(bundle, baseline, candidate);
```

`readDocument` returns unknown JSON data. `validateBundle` and `validatePolicy` return validated domain types or throw `ReplayError`. `playback` and `compare` validate inputs themselves. Invalid inputs throw; assertion failures return reports. The library exports report types and declaration files. Engine execution is synchronous and has no clock, randomness, filesystem, or network operations.
