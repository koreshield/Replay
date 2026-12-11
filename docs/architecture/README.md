# Replay architecture

A versioned incident bundle containing sanitized inputs, tool observations, policy context, expected outcomes, and provenance. A local runner replays recorded observations without contacting the original systems.

## Design constraints

- Bundles contain sanitized inputs and explicit redaction records. Redaction does not guarantee anonymity.
- Reports distinguish recorded playback from new model execution.
- Imported bundles are untrusted data. Playback does not execute their contents.
- Validation rejects unsafe paths and bounds resource use.
- Playback preserves event order and reports missing observations.

## Decisions

- [ADR-001: Initial scope](ADR-001-initial-scope.md).
