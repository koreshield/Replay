# ADR-001: Initial scope

## Status

Accepted. The deterministic engine milestone is implemented and tested. ADR-003 adds service deployment. Fresh model execution remains separate.

## Context

An incident transcript alone is difficult to use as a regression test. Tool observations may be missing, event order may be unclear, and rerunning against the original service can change data. A regression test needs a recorded sequence and explicit expected outcomes.

## Decision

Define a versioned incident bundle containing sanitized inputs, tool observations, policy context, expected outcomes, and provenance. Replay the recorded observations locally without contacting the original systems. Use a synthetic incident to compare the decisions of a vulnerable policy and a corrected policy.

## Consequences

Recorded playback can test policy changes against a fixed sequence. It does not reproduce a fresh model execution. Missing observations limit what a regression result can establish.

## Validation

- A valid synthetic bundle reproduces its expected failure.
- The corrected policy passes the same regression assertion.
- Malformed bundles and unsafe paths are rejected.
- The default replay makes no external network calls and handles missing observations explicitly.
