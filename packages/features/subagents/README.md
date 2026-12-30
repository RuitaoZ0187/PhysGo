# Subagents feature (`@physgo/subagents`)

Host-neutral migration of the completed PhysGo subagent core from legacy
`plugins/subagents`: role/config/model/context selection, dispatch schemas,
codex approval gate, acceptance/catalog/tree-state and pure discuss helpers.

## Modules

- `src/config.ts`, `src/roles.ts`, `src/models.ts`: strict `subagents.json`
  schema/atomic save, leaf-only role tool matrix/prompts and read-only model
  catalogue helpers.
- `src/context.ts`: clean/brief/fork context selection, filtered text-pack
  formatting and dispatch payload token accounting.
- `src/gate.ts`: codex manual-gate descriptor/hash/preview, one-time
  descriptor-bound approval tokens and TTL cleanup.
- `src/acceptance.ts`: return envelope parsing and artifact/evidence
  acceptance checks against explicit readable paths. Artifact readability is
  checked with a bounded 1-byte read; file size is not capped (documented
  explicitly so acceptance is not mistaken for content/size validation).
- `src/catalog.ts`, `src/tree-state.ts`: event-sourced catalog/journal read
  and projection, protected tree state/atomic writes/file locks/slot leases.
  Unknown event/agent fields fail closed; symlinked protected paths are
  rejected before writes/directory creation.
- `src/discuss.ts`: pure `/chat` command parsing and creation notice text.

## Boundaries

Staged migration: this package does not spawn legacy `pi-clean` bundles, load
Pi extension hooks, or bind UI here. Child-process host/bridge, runtime
resource/event ports, manual-gate dialog and feature UI remain host-owned
follow-up wiring; no second writer/state store is introduced. Role prompts and
tool matrices stay leaves (no nested dispatch). No Pi/UI/legacy-plugin imports
and no implicit real-home access. Explicit `agentDir`/base paths are trusted
host-supplied canonical roots; symlink checks protect descendants, while
same-UID concurrent path replacement races remain a documented residual (hard
guarantees need dirfd/openat or an isolated trust boundary).
