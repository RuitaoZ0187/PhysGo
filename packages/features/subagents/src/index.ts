/**
 * Host-neutral subagent core (migrated from legacy plugins/subagents).
 *
 * Pure config/roles/models/acceptance/gate/discuss/context/tree-state/catalog
 * contracts; no Pi extension host, no legacy bundle spawning and no UI imports.
 * Child-process host/runtime ports and the manual-gate dialog remain
 * host-owned follow-up wiring.
 */

export * from "./acceptance.ts";
export * from "./activity.ts";
export type {
	AgentInfo,
	AgentRecord,
	AppendEventResult,
	CatalogEvent,
	CatalogEventType,
	CatalogOptions,
	CatalogScopeOptions,
	CatalogWriteResult,
	ContextInfo,
	GetInboxOptions,
	InboxItem,
	InboxPayload,
	ListAgentsOptions,
	MigrationInfo,
	MigrationResult,
	NotificationPayload,
	NotificationRecord,
	ReadParentCatalogOptions,
	RouteInfo,
	RunRecord,
	SessionState,
	TaskMode as CatalogTaskMode,
} from "./catalog.ts";
export {
	CATALOG_CUSTOM_TYPE,
	CATALOG_EVENT_TYPES,
	CATALOG_EVENT_VERSION,
	CatalogError,
	canonicalJson as catalogCanonicalJson,
	catalogJournalPathFor,
	customTypeForEvent,
	DISCUSS_CUSTOM_TYPE,
	extractCatalogEventsFromEntries,
	filterOperativeEvents,
	isCatalogCustomType,
	isSessionFileMaterialized,
	openSubagentCatalog,
	readSessionEntries,
	SESSION_STATES,
	SubagentCatalog,
	TASK_MODES,
	validateCatalogEvent,
} from "./catalog.ts";
export type {
	AgentPanelStartResult,
	AgentsPanel,
	InteractiveSubagents,
	PanelStartRole,
} from "./commands.ts";
export { PANEL_START_ROLES } from "./commands.ts";
export * from "./config.ts";
export * from "./context.ts";
export * from "./discuss.ts";
export * from "./dispatch.ts";
export * from "./feature.ts";
export * from "./gate.ts";
export * from "./models.ts";
export { savedChatMessages } from "./panel-history.ts";
export * from "./roles.ts";
export * from "./settings.ts";
export * from "./tree-state.ts";
