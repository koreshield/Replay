# ADR-002: Local engine and incident contract

## Status

Accepted for the deterministic engine. ADR-003 adds the production service boundary. Provider execution remains out of scope.

## Context

The first milestone needs inspectable data, deterministic policy decisions, and regression evidence. There is no existing runtime or integration to preserve.

## Decision

Use TypeScript with strict compiler checks, Node.js 24 or later, ESM, and Zod 4 runtime validation. Use Node's test runner. Python would fit evaluation notebooks; Rust would fit binary distribution. TypeScript keeps the library and CLI contracts together and fits future agent integrations without introducing those integrations now.

Version 1 bundles are bounded UTF-8 JSON documents with inline observations, action proposals, expected decisions, provenance, explicit redaction records, and policy context. No archives, executable plugins, attachment resolution, provider calls, or imported scripts are supported. Logical resource paths are relative slash-separated paths with no traversal, escapes, or absolute paths. They are never opened by playback.

Policies are separate, explicitly selected JSON documents. Each uses exact tool/resource allow rules and permitted action origins. A default deny applies. Observation text is inert data. Action origins are recorded annotations, not authenticated model intent. The synthetic vulnerable policy permits tool-output origins; the corrected policy permits only user origins. Replay tests this policy boundary, not whether a model would generate the recorded action.

Events retain array order. IDs are unique. Tool-output actions refer to earlier observations. An observation can explicitly be missing, in which case a dependent decision is indeterminate. Every action must have exactly one expected decision. Any missing observation makes the whole report incomplete, even if no action references it. Empty action sets cannot pass validation.

Reports identify recorded playback, policy content hashes, the normalized bundle content hash, ordered decisions, assertion results, and missing evidence. Hashes establish content identity, not authenticity. A comparison succeeds only when complete baseline playback fails at least one assertion and complete candidate playback passes every assertion.

## Consequences

The engine is small and offline by construction. It cannot validate provenance claims, guarantee anonymization, reproduce model reasoning, or evaluate arbitrary policy code. Imported instructions cannot become executable behavior. File reads are byte bounded and restricted to regular files; the CLI deliberately reads paths supplied by its caller. Filesystem directories controlled concurrently by an adversary are outside this local CLI's security boundary.

## Validation

Test invalid contracts, ordering, missing observations, path traversal, size and nesting limits, exact rule matching, policy changes, deterministic reports, CLI errors, and network-free playback. Service behavior is covered separately by PostgreSQL and object-store integration tests.

Upstream interfaces: [Zod JSON Schema](https://zod.dev/json-schema), [Node filesystem API](https://nodejs.org/api/fs.html), [Node test runner](https://nodejs.org/api/test.html).
