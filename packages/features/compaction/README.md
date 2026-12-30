# Compaction feature (`@physgo/compaction`)

Host-neutral migration of the completed PhysGo compaction modules from legacy
`plugins/compaction` (config, read-only recall and context views, advisory,
state anchor, transaction gate, card plans/apply, working checkpoint and the
bounded compaction adapter helpers).

## Modules

- `src/config.ts`, `src/transaction-gate.ts`, `src/state-anchor.ts`: strict
  config (`compaction.json`), explicit-path/owner-checked lock gate and
  deterministic non-authoritative state anchors. `agentDir`/lock paths are
  explicit; missing/invalid paths fail closed; no implicit real-home fallback.
- `src/recall.ts`, `src/service.ts`, `src/context-views.ts`,
  `src/advisory.ts`: read-only session recall, three-view context statistics
  and dynamic B/P advisory. Pi estimate/system-message semantics are provided
  by local pure helpers (`estimateMessageTokens`, `getCurrentSystemMessage`).
- `src/card-plan.ts`, `src/card-apply.ts`, `src/working-checkpoint.ts`:
  dry-run tool-result card planning, confirm/fingerprint/reprojection-checked
  apply through the injected session manager, and working-checkpoint pure
  schema/prompt/planner/net-gain validation.
- `src/compaction-adapter.ts`: single/segmented compaction adapter core with
  injected model/session callbacks; no Pi extension hook registration here.

## Boundaries

Staged migration: these modules do not register Pi extension hooks or take
over Pi compaction lifecycle. Pi remains the session/commit/projection owner
until host runtime compaction ports and explicit product wiring land; Pi
native compaction fallback must not be disabled by importing this package.
No Pi/UI/legacy-plugin imports, no network, no implicit real-home access, no
second writer/WAL, and all mutations require explicit injected paths/inputs.
Config mode writes and lock clearing use optimistic revalidate-before-rename/
unlink guards with documented tiny windows (not kernel CAS); callers needing a
hard guarantee must provide external serialization/versioned commit design.
