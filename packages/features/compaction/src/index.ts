/**
 * Host-neutral compaction feature (migrated from legacy plugins/compaction).
 *
 * Pure config/recall/context views/advisory/state anchor/card/checkpoint
 * modules and the bounded compaction adapter helpers. No Pi imports, no UI,
 * no extension hook registration, and no implicit real-home access. Pi remains
 * the session/commit/projection owner until the host runtime wires explicit
 * compaction lifecycle ports.
 */

export * from "./advisory.ts";
export * from "./card-apply.ts";
export * from "./card-plan.ts";
export * from "./compaction-adapter.ts";
export * from "./config.ts";
export * from "./context-views.ts";
export * from "./feature.ts";
export * from "./recall.ts";
export * from "./service.ts";
export * from "./state-anchor.ts";
export * from "./transaction-gate.ts";
export { saveWorkSummary } from "./workflow-preflight.ts";
export * from "./working-checkpoint.ts";
