# Headless feature migration attribution (2026-12-25)

These packages are source migrations of project-owned legacy `plugins/*`
implementations into PhysGoAgent's headless feature layer. They contain no
third-party runtime dependencies.

## goal (`packages/features/goal`)

- Source: local `plugins/goal/src/goal.ts` (state machine, validation, prompt
  text) and the pure parts of `plugins/goal/src/plugin.ts` (tool authority/CAS
  messages and branch persistence behavior). Re-homed to `SessionPort`
  (`getBranch` / `appendCustomEntry`) instead of the Pi extension API.
- Semantic upstream attribution: DSH goal/todo semantics, package
  `@deepseek-ai/dsh@0.3.0-rc.1` (`dsh-tool-goal` / `dsh-goal`), MIT,
  Copyright (c) 2026 DeepSeek. MIT text: `licenses/dsh-goal-todo-MIT.txt`.

## web-research (`packages/features/web-research`)

- Source: local `plugins/web-research/src/{web,research-tools,config}.ts`.
  These are project-owned code derived from the repo's former
  `src/host/web.ts` + `src/builtin/research-tools.ts` (see parent
  `docs/provenance.md`, 2026-12-20), with no third-party source copied.
- Changes: explicit `agentDir` config validation (no implicit real-home
  `getAgentDir()`), contracts-compatible feature registration, approval
  provider seam and injectable nested bash executor for PDF extraction. Default
  mode remains `off`.

## ask-user (`packages/features/ask-user`)

- Source: local `plugins/ask-user/src/{types,format,validate,question-model}.ts`
  plus the minimal pure text helpers (`codePointLength`, `flattenPaste`,
  `escapeDisplay`, control-character sanitization) extracted from project-owned
  `plugins/choice-ui/src/tui-utils.ts` into `src/text.ts`.
- Tool schema/description copied from `plugins/ask-user/src/tool.ts`.
- No third-party code copied; behavior reference noted in the legacy
  `probes/physgo-plugins/ATTRIBUTION-ASK-USER.md` (not copied).

## background (`packages/features/background`)

- Source: local `plugins/background/src/manager.ts` and the schema/validation
  and tool-result strings of `plugins/background/src/tool.ts`.
- Project-owned implementation; interaction pattern only was inspired by
  `pi-background@0.4.19` (MIT, Thomas van Dongen); no upstream source copied.
- Shell execution is injected through `runCommand`.

## todo

Already recorded in `licenses/todo-ATTRIBUTION.md`; unchanged by this slice.

## compaction (`packages/features/compaction`)

- Source: local project-owned `plugins/compaction/src/{config,recall,service,context-views,advisory,state-anchor,transaction-gate,card-plan,card-apply,working-checkpoint,compaction-adapter}.ts` (and pure test assertions from `tests/plugins/compaction/`).
- Changes: host-neutral migration with Pi imports removed (explicit `agentDir`/path inputs; local `estimateMessageTokens`/`getCurrentSystemMessage` parity implementations; no extension hook registration or Pi compaction lifecycle takeover yet). No third-party code copied; no new runtime dependencies.

## subagents (`packages/features/subagents`)

- Source: local project-owned `plugins/subagents/src/{config,roles,models,acceptance,gate,discuss,context,tree-state,catalog}.ts` (and pure test assertions from `tests/plugins/subagents/`).
- Changes: host-neutral pure core migration; no Pi extension host imports, no legacy `pi-clean` child bundle spawn, no UI imports. Added strict unknown-event-field rejection and symlink-ancestor rejection for protected writes during review-hardening. Child-process host/runtime ports and manual-gate UI remain follow-up wiring. No third-party code copied; no new runtime dependencies.

## physgo-ui (`plugins/physgo-ui` — legacy first-party UI oracle)

- Source: local project-owned `plugins/physgo-ui/src/*.ts` (24 modules:
  tokens/themes/status/text/i18n/style/format/config/config-store/
  dialog-contract/dialog-broker/dialog-view/overlay/picker/footer/activity/
  sidebar/transcript/transcript-view/transcript-overlay/diff/shell/
  shell-components/pi-transcript-adapter), authored for PhysGo and frozen as a
  migration oracle. `plugins/physgo-ui/package.json` carries no `license` field
  and the directory has no separate LICENSE file; this record is the
  authoritative first-party provenance note for reconciliation.
- No third-party source is copied into PhysGoAgent from this directory; any
  external interaction patterns are recorded separately in existing attribution
  files. Keep the old directory untouched until Phase 4 retirement.
