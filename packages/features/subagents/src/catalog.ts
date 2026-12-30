/**
 * Event-sourced subagent catalog (P2).
 *
 * Single source of truth:
 *   - before the parent session is materialised:
 *       <agentDir>/physgo/subagents/pending/<treeId>/journal.jsonl
 *   - once the parent session has user/assistant messages (or an injected
 *     materialized() callback says so):
 *       parent-session custom entries (`subagent-catalog` / `subagent-discuss`)
 *       appended through the injected appendEntry(customType, data) callback
 *       (or pi.appendEntry).
 *
 * The journal is replayed idempotently by eventId into the parent entries and
 * then archived + marked migrated. Inbox text/consumption and notification
 * delivery state live only in this event source; live/slot files are never
 * consulted here. Events are scoped by treeId + ownerGeneration so inherited
 * fork/branch history is never returned as an operative candidate.
 *
 * No network, no child processes, and no implicit access to real `~/.pi`.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fchmodSync,
	constants as fsConstants,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import {
	assertNoSymlinkPath,
	assertSafeSegment,
	atomicWriteJsonSecure,
	ensureSecureDir,
	isSubagentRole,
	isValidAlias,
	type LockOptions,
	resolveSubagentsPath,
	type SubagentRole,
	type TimeLike,
	TreeStateError,
	toEpochMs,
	withFileLock,
} from "./tree-state.ts";

export const CATALOG_CUSTOM_TYPE = "subagent-catalog";
export const DISCUSS_CUSTOM_TYPE = "subagent-discuss";
export const CATALOG_EVENT_VERSION = 2 as const;
export const CATALOG_EVENT_TYPES = [
	"registered",
	"started",
	"settled",
	"notification-pending",
	"notification-delivered",
	"inbox-queued",
	"inbox-accepted",
	"inbox-consumed",
] as const;
export type CatalogEventType = (typeof CATALOG_EVENT_TYPES)[number];

export const SESSION_STATES = ["registered", "unmaterialized", "materialized", "lost"] as const;
export type SessionState = (typeof SESSION_STATES)[number];

export const TASK_MODES = ["artifact", "evidence"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export class CatalogError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "CatalogError";
		this.code = code;
	}
}

export interface AgentInfo {
	alias: string;
	machineId: string;
	role: SubagentRole;
	label?: string;
	taskMode?: TaskMode;
	createdAt: string | number;
}

export interface RouteInfo {
	provider: string;
	model: string;
	thinking?: string;
	[key: string]: unknown;
}

export interface ContextInfo {
	mode?: string;
	taskHash?: string;
	dispatchPayloadTokens?: number;
	[key: string]: unknown;
}

export interface InboxPayload {
	messageId: string;
	text?: string;
	createdAt?: string;
	acceptedAt?: string;
	consumedAt?: string;
	state?: string;
	[key: string]: unknown;
}

export interface NotificationPayload {
	deliveryId: string;
	runId?: string;
	state?: string;
	createdAt?: string;
	deliveredAt?: string;
	deliveredEntryId?: string;
	summary?: string;
	[key: string]: unknown;
}

export interface CatalogEvent {
	v: 2;
	eventId: string;
	event: CatalogEventType;
	treeId: string;
	ownerGeneration: number;
	agent: AgentInfo;
	route?: RouteInfo;
	context?: ContextInfo;
	sessionState?: SessionState;
	sessionDir?: string;
	sessionFile?: string;
	title?: string;
	runId?: string;
	dispatchId?: string;
	branchAnchor?: string;
	outcome?: Record<string, unknown>;
	notification?: NotificationPayload;
	inbox?: InboxPayload;
	recordedAt?: string;
	[key: string]: unknown;
}

export interface RunRecord {
	runId: string;
	dispatchId?: string;
	status: "started" | "settled";
	eventId: string;
	startedAt?: string;
	settledAt?: string;
	branchAnchor?: string;
	sessionState?: SessionState;
	sessionDir?: string;
	sessionFile?: string;
	outcome?: Record<string, unknown>;
}

export interface AgentRecord {
	alias: string;
	machineId: string;
	role: SubagentRole;
	label?: string;
	taskMode?: TaskMode;
	createdAt: string | number;
	treeId: string;
	ownerGeneration: number;
	route?: RouteInfo;
	context?: ContextInfo;
	sessionState?: SessionState;
	sessionDir?: string;
	sessionFile?: string;
	title?: string;
	status: "registered" | "running" | "idle" | "failed";
	currentRunId?: string;
	latestRunId?: string;
	outcome?: Record<string, unknown>;
	runs: Record<string, RunRecord>;
	registeredAt?: string;
	updatedAt?: string | number;
	lastEventId: string;
	operative: boolean;
}

export interface InboxItem {
	messageId: string;
	alias: string;
	machineId: string;
	role: SubagentRole;
	text: string;
	createdAt: string;
	state: "queued" | "accepted" | "consumed";
	queuedEventId: string;
	acceptedEventId?: string;
	consumedEventId?: string;
	acceptedAt?: string;
	consumedAt?: string;
	runId?: string;
	treeId: string;
	ownerGeneration: number;
	operative: boolean;
}

export interface NotificationRecord {
	deliveryId: string;
	runId?: string;
	alias: string;
	machineId: string;
	role: SubagentRole;
	state: "pending" | "delivered";
	createdAt?: string;
	deliveredAt?: string;
	deliveredEntryId?: string;
	summary?: string;
	pendingEventId: string;
	deliveredEventId?: string;
	treeId: string;
	ownerGeneration: number;
	operative: boolean;
}

export interface CatalogWriteResult {
	ok: true;
	eventId: string;
	duplicate: boolean;
	source?: "journal" | "parent";
	customType?: string;
}

export interface MigrationResult {
	migrated: boolean;
	alreadyMigrated: boolean;
	replayed: number;
	skipped: number;
	eventCount: number;
	reason?: "not-materialized" | "no-journal";
}

export interface MigrationInfo {
	schemaVersion: 1;
	treeId: string;
	migrated: true;
	migratedAt: string;
	eventCount: number;
	replayed: number;
	skipped: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Stable JSON stringification used for idempotent event comparison. */
export function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	const t = typeof value;
	if (t === "number" || t === "boolean" || t === "string") return JSON.stringify(value);
	if (t === "undefined") return "null";
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (t === "object") {
		const obj = value as Record<string, unknown>;
		const keys = Object.keys(obj)
			.filter((key) => obj[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const AGENT_INFO_KEYS = new Set(["alias", "machineId", "role", "label", "taskMode", "createdAt"]);
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ROUTE_KEYS = new Set(["provider", "model", "thinking"]);
const CONTEXT_KEYS = new Set([
	"mode",
	"taskHash",
	"dispatchPayloadTokens",
	"sessionId",
	"fallbackReason",
	"frozenForkText",
	"snapshotTokens",
	"turnsSelected",
	"contextSent",
	"contextConsumedAt",
]);
const INBOX_KEYS = new Set(["messageId", "text", "createdAt", "acceptedAt", "consumedAt", "state"]);
const NOTIFICATION_KEYS = new Set([
	"deliveryId",
	"runId",
	"state",
	"createdAt",
	"deliveredAt",
	"deliveredEntryId",
	"summary",
]);
const OUTCOME_KEYS = new Set([
	"hostStatus",
	"verdict",
	"error",
	"acceptance",
	"summary",
	"excerpt",
	"runUsageDelta",
	"contextUsage",
	"settledAt",
	"runId",
	"dispatchId",
	"aborted",
	"failed",
	"usage",
	"suspendedAt",
	"suspendReason",
]);
function assertAllowedKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
	for (const key of Object.keys(raw)) {
		if (RESERVED_OBJECT_KEYS.has(key) || !allowed.has(key)) {
			throw new CatalogError("invalid-event", `${where}.${key}: unknown field`);
		}
	}
}
const CATALOG_EVENT_KEYS = new Set([
	"v",
	"eventId",
	"event",
	"treeId",
	"ownerGeneration",
	"agent",
	"route",
	"context",
	"sessionState",
	"sessionDir",
	"sessionFile",
	"title",
	"runId",
	"dispatchId",
	"branchAnchor",
	"recordedAt",
	"outcome",
	"notification",
	"inbox",
]);

function validateAgentInfo(raw: unknown, where: string): AgentInfo {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.agent: object required`);
	for (const key of Object.keys(raw)) {
		if (!AGENT_INFO_KEYS.has(key)) {
			throw new CatalogError("invalid-event", `${where}.agent.${key}: unknown field`);
		}
	}
	if (!isNonEmptyString(raw.alias)) throw new CatalogError("invalid-event", `${where}.agent.alias: required`);
	if (!isSubagentRole(raw.role)) {
		throw new CatalogError("invalid-event", `${where}.agent.role: invalid role "${String(raw.role)}"`);
	}
	if (!isValidAlias(raw.alias) || !raw.alias.startsWith(`${raw.role}-`)) {
		throw new CatalogError("invalid-event", `${where}.agent.alias: must be ${raw.role}-N`);
	}
	let machineId: string;
	try {
		machineId = assertSafeSegment(raw.machineId, `${where}.agent.machineId`);
	} catch (error) {
		throw new CatalogError("invalid-event", error instanceof Error ? error.message : String(error));
	}
	if (raw.label !== undefined && typeof raw.label !== "string") {
		throw new CatalogError("invalid-event", `${where}.agent.label: string required`);
	}
	if (raw.taskMode !== undefined) {
		if (typeof raw.taskMode !== "string" || !(TASK_MODES as readonly string[]).includes(raw.taskMode)) {
			throw new CatalogError("invalid-event", `${where}.agent.taskMode: must be artifact|evidence`);
		}
	}
	const createdAt = raw.createdAt;
	if (
		!(
			(typeof createdAt === "string" && createdAt.trim().length > 0) ||
			(typeof createdAt === "number" && Number.isFinite(createdAt))
		)
	) {
		throw new CatalogError("invalid-event", `${where}.agent.createdAt: non-empty string or number required`);
	}
	const agent: AgentInfo = {
		alias: raw.alias,
		machineId,
		role: raw.role,
		createdAt,
	};
	if (raw.label !== undefined) agent.label = raw.label;
	if (raw.taskMode !== undefined) agent.taskMode = raw.taskMode as TaskMode;
	return agent;
}

function validateRoute(raw: unknown, where: string): RouteInfo {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.route: object required`);
	assertAllowedKeys(raw, ROUTE_KEYS, `${where}.route`);
	if (!isNonEmptyString(raw.provider)) throw new CatalogError("invalid-event", `${where}.route.provider: required`);
	if (!isNonEmptyString(raw.model)) throw new CatalogError("invalid-event", `${where}.route.model: required`);
	if (raw.thinking !== undefined && typeof raw.thinking !== "string") {
		throw new CatalogError("invalid-event", `${where}.route.thinking: string required`);
	}
	const route: RouteInfo = { provider: raw.provider, model: raw.model };
	if (raw.thinking !== undefined) route.thinking = raw.thinking;
	return route;
}

function validateContext(raw: unknown, where: string): void {
	if (raw === null || raw === undefined) return;
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.context: object required`);
	assertAllowedKeys(raw, CONTEXT_KEYS, `${where}.context`);
}

function validateOutcome(raw: unknown, where: string): void {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.outcome: object required`);
	assertAllowedKeys(raw, OUTCOME_KEYS, `${where}.outcome`);
}

function validateInbox(raw: unknown, where: string): InboxPayload {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.inbox: object required`);
	assertAllowedKeys(raw, INBOX_KEYS, `${where}.inbox`);
	if (!isNonEmptyString(raw.messageId)) throw new CatalogError("invalid-event", `${where}.inbox.messageId: required`);
	if (raw.text !== undefined && typeof raw.text !== "string") {
		throw new CatalogError("invalid-event", `${where}.inbox.text: string required`);
	}
	for (const key of ["createdAt", "acceptedAt", "consumedAt", "state"] as const) {
		if (raw[key] !== undefined && typeof raw[key] !== "string") {
			throw new CatalogError("invalid-event", `${where}.inbox.${key}: string required`);
		}
	}
	if (raw.state !== undefined && !["queued", "accepted", "consumed"].includes(raw.state as string)) {
		throw new CatalogError("invalid-event", `${where}.inbox.state: queued|accepted|consumed required`);
	}
	return { ...(raw as Record<string, unknown>) } as InboxPayload;
}

function validateNotification(raw: unknown, where: string): NotificationPayload {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}.notification: object required`);
	assertAllowedKeys(raw, NOTIFICATION_KEYS, `${where}.notification`);
	if (!isNonEmptyString(raw.deliveryId)) {
		throw new CatalogError("invalid-event", `${where}.notification.deliveryId: required`);
	}
	for (const key of ["runId", "state", "createdAt", "deliveredAt", "deliveredEntryId", "summary"] as const) {
		if (raw[key] !== undefined && typeof raw[key] !== "string") {
			throw new CatalogError("invalid-event", `${where}.notification.${key}: string required`);
		}
	}
	return { ...(raw as Record<string, unknown>) } as NotificationPayload;
}

/** Validate an event and return a normalized copy, or `{ok:false,error}`. */
export function validateCatalogEvent(
	raw: unknown,
	where = "event",
): { ok: true; event: CatalogEvent } | { ok: false; error: string } {
	try {
		return { ok: true, event: validateEventStrict(raw, where) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function validateEventStrict(raw: unknown, where: string): CatalogEvent {
	if (!isPlainObject(raw)) throw new CatalogError("invalid-event", `${where}: must be an object`);
	for (const key of Object.keys(raw)) {
		if (!CATALOG_EVENT_KEYS.has(key)) {
			throw new CatalogError("invalid-event", `${where}.${key}: unknown field`);
		}
	}
	if (raw.v !== CATALOG_EVENT_VERSION) {
		throw new CatalogError("invalid-event", `${where}.v: must be ${CATALOG_EVENT_VERSION}`);
	}
	if (!isNonEmptyString(raw.eventId)) throw new CatalogError("invalid-event", `${where}.eventId: required`);
	if (raw.eventId.length > 300) throw new CatalogError("invalid-event", `${where}.eventId: too long`);
	if (typeof raw.event !== "string" || !(CATALOG_EVENT_TYPES as readonly string[]).includes(raw.event)) {
		throw new CatalogError("invalid-event", `${where}.event: invalid event type "${String(raw.event)}"`);
	}
	if (typeof raw.treeId !== "string" || raw.treeId.trim().length === 0 || /[/\\\0]/.test(raw.treeId)) {
		throw new CatalogError("invalid-event", `${where}.treeId: invalid treeId`);
	}
	if (!isPositiveInt(raw.ownerGeneration)) {
		throw new CatalogError("invalid-event", `${where}.ownerGeneration: positive integer required`);
	}
	validateAgentInfo(raw.agent, where);
	if (raw.route !== undefined && raw.route !== null) validateRoute(raw.route, where);
	validateContext(raw.context, where);
	if (raw.sessionState !== undefined) {
		if (typeof raw.sessionState !== "string" || !(SESSION_STATES as readonly string[]).includes(raw.sessionState)) {
			throw new CatalogError("invalid-event", `${where}.sessionState: invalid state`);
		}
	}
	for (const key of [
		"sessionDir",
		"sessionFile",
		"title",
		"runId",
		"dispatchId",
		"branchAnchor",
		"recordedAt",
	] as const) {
		if (raw[key] !== undefined && typeof raw[key] !== "string") {
			throw new CatalogError("invalid-event", `${where}.${key}: string required`);
		}
	}
	if (raw.outcome !== undefined) validateOutcome(raw.outcome, where);
	if (raw.notification !== undefined) validateNotification(raw.notification, where);
	if (raw.inbox !== undefined) validateInbox(raw.inbox, where);
	if (typeof raw.runId === "string" && RESERVED_OBJECT_KEYS.has(raw.runId)) {
		throw new CatalogError("invalid-event", `${where}.runId: reserved object key rejected`);
	}

	const eventType = raw.event as CatalogEventType;
	if (eventType === "started" || eventType === "settled") {
		if (!isNonEmptyString(raw.runId)) {
			throw new CatalogError("invalid-event", `${where}.runId: required for ${eventType}`);
		}
	}
	if (eventType === "settled" && !isPlainObject(raw.outcome)) {
		throw new CatalogError("invalid-event", `${where}.outcome: object required for settled`);
	}
	if (eventType === "notification-pending" || eventType === "notification-delivered") {
		const n = raw.notification as NotificationPayload | undefined;
		if (!n) throw new CatalogError("invalid-event", `${where}.notification: required for ${eventType}`);
		const expectedState = eventType === "notification-pending" ? "pending" : "delivered";
		if (n.state !== undefined && n.state !== expectedState) {
			throw new CatalogError("invalid-event", `${where}.notification.state: must be ${expectedState}`);
		}
	}
	if (eventType === "inbox-queued") {
		const inbox = raw.inbox as InboxPayload | undefined;
		if (!inbox) throw new CatalogError("invalid-event", `${where}.inbox: required for inbox-queued`);
		if (typeof inbox.text !== "string") {
			throw new CatalogError("invalid-event", `${where}.inbox.text: required for inbox-queued`);
		}
		if (inbox.state !== undefined && inbox.state !== "queued") {
			throw new CatalogError("invalid-event", `${where}.inbox.state: must be queued`);
		}
	}
	if (eventType === "inbox-accepted" || eventType === "inbox-consumed") {
		const inbox = raw.inbox as InboxPayload | undefined;
		if (!inbox) throw new CatalogError("invalid-event", `${where}.inbox: required for ${eventType}`);
		if (eventType === "inbox-accepted" && inbox.state !== undefined && inbox.state !== "accepted") {
			throw new CatalogError("invalid-event", `${where}.inbox.state: must be accepted`);
		}
		if (eventType === "inbox-consumed" && inbox.state !== undefined && inbox.state !== "consumed") {
			throw new CatalogError("invalid-event", `${where}.inbox.state: must be consumed`);
		}
	}
	// Normalized defensively copied event; all key sets above are closed.
	return cloneJson(raw) as CatalogEvent;
}

export function customTypeForEvent(event: Pick<CatalogEvent, "agent">): string {
	return event.agent.role === "discuss" ? DISCUSS_CUSTOM_TYPE : CATALOG_CUSTOM_TYPE;
}

export function isCatalogCustomType(customType: unknown): boolean {
	return customType === CATALOG_CUSTOM_TYPE || customType === DISCUSS_CUSTOM_TYPE;
}

export function filterOperativeEvents(
	events: readonly CatalogEvent[],
	scope: { treeId: string; ownerGeneration: number },
): CatalogEvent[] {
	return events.filter((event) => event.treeId === scope.treeId && event.ownerGeneration === scope.ownerGeneration);
}

// ---------------------------------------------------------------------------
// Parent session helpers
// ---------------------------------------------------------------------------

/** Parse raw session JSONL entries. Missing file → []. Corrupt JSON fails closed. */
export function readSessionEntries(sessionFile: string): unknown[] {
	let text: string;
	try {
		text = readFileSync(sessionFile, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return [];
		throw new CatalogError(
			"corrupt-session",
			`cannot read session file ${sessionFile}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const entries: unknown[] = [];
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index]!;
		if (line.trim().length === 0) continue;
		try {
			entries.push(JSON.parse(line));
		} catch (error) {
			throw new CatalogError(
				"corrupt-session",
				`${sessionFile}:${index + 1}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return entries;
}

/**
 * Default materialisation check: session file exists and contains at least one
 * user or assistant message entry. Header-only/custom-only files are not
 * materialised; Pi does not persist conversation files before first dialogue.
 */
export function isSessionFileMaterialized(sessionFile: string): boolean {
	const entries = readSessionEntries(sessionFile);
	for (const entry of entries) {
		if (!isPlainObject(entry)) continue;
		if (entry.type !== "message") continue;
		if (!isPlainObject(entry.message)) continue;
		const role = entry.message.role;
		if (role === "user" || role === "assistant") return true;
	}
	return false;
}

export function extractCatalogEventsFromEntries(entries: unknown[]): CatalogEvent[] {
	if (!Array.isArray(entries)) {
		throw new CatalogError("invalid-parent-entries", "parent catalog entries must be an array");
	}
	const events: CatalogEvent[] = [];
	entries.forEach((entry, index) => {
		if (!isPlainObject(entry)) {
			throw new CatalogError("invalid-parent-entry", `parent entry ${index}: object required`);
		}
		if (!isCatalogCustomType(entry.customType)) return;
		const where = `parent entry ${index}`;
		const data = entry.data;
		events.push(validateEventStrict(data, where));
	});
	return events;
}

function dedupeEvents(lists: CatalogEvent[][]): CatalogEvent[] {
	const seen = new Map<string, { canonical: string; event: CatalogEvent }>();
	const out: CatalogEvent[] = [];
	for (const list of lists) {
		for (const event of list) {
			const canonical = canonicalJson(event);
			const existing = seen.get(event.eventId);
			if (existing) {
				if (existing.canonical !== canonical) {
					throw new CatalogError(
						"duplicate-event-conflict",
						`eventId ${event.eventId} appears with conflicting content`,
					);
				}
				continue;
			}
			seen.set(event.eventId, { canonical, event });
			out.push(event);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

interface ProjectionResult {
	agents: AgentRecord[];
	inbox: InboxItem[];
	notifications: NotificationRecord[];
}

function projectEvents(
	events: readonly CatalogEvent[],
	currentScope: { treeId: string; ownerGeneration: number },
): ProjectionResult {
	const agentsByKey = new Map<string, AgentRecord>();
	const aliasByScope = new Map<string, string>();
	const machineAliasByScope = new Map<string, string>();
	const inboxByKey = new Map<string, InboxItem>();
	const notificationsByKey = new Map<string, NotificationRecord>();

	for (const event of events) {
		const scopeKey = `${event.treeId}\u0000${event.ownerGeneration}`;
		const operative = event.treeId === currentScope.treeId && event.ownerGeneration === currentScope.ownerGeneration;
		const agentKey = `${scopeKey}\u0000${event.agent.machineId}`;
		let agent = agentsByKey.get(agentKey);
		if (!agent) {
			agent = {
				alias: event.agent.alias,
				machineId: event.agent.machineId,
				role: event.agent.role,
				createdAt: event.agent.createdAt,
				treeId: event.treeId,
				ownerGeneration: event.ownerGeneration,
				status: "registered",
				runs: {},
				lastEventId: event.eventId,
				operative,
			};
		} else {
			if (agent.role !== event.agent.role) {
				throw new CatalogError(
					"corrupt-agent",
					`machine ${event.agent.machineId} changed role in tree ${event.treeId}`,
				);
			}
			if (agent.alias !== event.agent.alias) {
				throw new CatalogError(
					"alias-conflict",
					`machine ${event.agent.machineId} changed alias from ${agent.alias} to ${event.agent.alias}`,
				);
			}
		}
		agent.operative = operative;

		const aliasKey = `${scopeKey}\u0000${event.agent.alias}`;
		const knownMachine = aliasByScope.get(aliasKey);
		if (knownMachine !== undefined && knownMachine !== event.agent.machineId) {
			throw new CatalogError(
				"alias-conflict",
				`alias ${event.agent.alias} maps to multiple machines in tree ${event.treeId}`,
			);
		}
		aliasByScope.set(aliasKey, event.agent.machineId);
		const machineKey = `${scopeKey}\u0000${event.agent.machineId}`;
		const knownAlias = machineAliasByScope.get(machineKey);
		if (knownAlias !== undefined && knownAlias !== event.agent.alias) {
			throw new CatalogError(
				"alias-conflict",
				`machine ${event.agent.machineId} has conflicting aliases in tree ${event.treeId}`,
			);
		}
		machineAliasByScope.set(machineKey, event.agent.alias);

		if (event.agent.label !== undefined) agent.label = event.agent.label;
		if (event.agent.taskMode !== undefined) agent.taskMode = event.agent.taskMode;
		if (event.agent.createdAt !== undefined) agent.createdAt = event.agent.createdAt;
		if (event.route !== undefined) agent.route = cloneJson(event.route);
		if (event.context !== undefined) agent.context = cloneJson(event.context);
		if (event.sessionState !== undefined) agent.sessionState = event.sessionState;
		if (event.sessionDir !== undefined) agent.sessionDir = event.sessionDir;
		if (event.sessionFile !== undefined) agent.sessionFile = event.sessionFile;
		if (event.title !== undefined) agent.title = event.title;
		agent.updatedAt = event.recordedAt ?? event.agent.createdAt;
		agent.lastEventId = event.eventId;

		switch (event.event) {
			case "registered": {
				agent.status = "registered";
				agent.registeredAt = event.recordedAt ?? String(event.agent.createdAt);
				break;
			}
			case "started": {
				const runId = event.runId!;
				let run = Object.hasOwn(agent.runs, runId) ? agent.runs[runId] : undefined;
				if (!run) {
					run = { runId, status: "started", eventId: event.eventId };
					agent.runs[runId] = run;
				}
				run.status = "started";
				run.eventId = event.eventId;
				if (event.dispatchId !== undefined) run.dispatchId = event.dispatchId;
				if (event.recordedAt !== undefined) run.startedAt = event.recordedAt;
				if (event.branchAnchor !== undefined) run.branchAnchor = event.branchAnchor;
				if (event.sessionState !== undefined) run.sessionState = event.sessionState;
				if (event.sessionDir !== undefined) run.sessionDir = event.sessionDir;
				if (event.sessionFile !== undefined) run.sessionFile = event.sessionFile;
				agent.currentRunId = runId;
				agent.latestRunId = runId;
				agent.status = "running";
				break;
			}
			case "settled": {
				const runId = event.runId!;
				let run = Object.hasOwn(agent.runs, runId) ? agent.runs[runId] : undefined;
				if (!run) {
					run = { runId, status: "settled", eventId: event.eventId };
					agent.runs[runId] = run;
				}
				run.status = "settled";
				run.eventId = event.eventId;
				if (event.recordedAt !== undefined) run.settledAt = event.recordedAt;
				if (event.outcome !== undefined) run.outcome = cloneJson(event.outcome);
				if (event.sessionState !== undefined) run.sessionState = event.sessionState;
				if (event.sessionDir !== undefined) run.sessionDir = event.sessionDir;
				if (event.sessionFile !== undefined) run.sessionFile = event.sessionFile;
				if (event.outcome !== undefined) agent.outcome = cloneJson(event.outcome);
				agent.latestRunId = runId;
				const hostStatus =
					event.outcome && typeof event.outcome.hostStatus === "string"
						? event.outcome.hostStatus.toLowerCase()
						: "";
				const failed = event.sessionState === "lost" || /fail|error|abort/.test(hostStatus);
				agent.status = failed ? "failed" : "idle";
				break;
			}
			case "notification-pending": {
				const n = event.notification!;
				const key = `${scopeKey}\u0000${n.deliveryId}`;
				let record = notificationsByKey.get(key);
				if (!record) {
					record = {
						deliveryId: n.deliveryId,
						alias: event.agent.alias,
						machineId: event.agent.machineId,
						role: event.agent.role,
						state: "pending",
						pendingEventId: event.eventId,
						treeId: event.treeId,
						ownerGeneration: event.ownerGeneration,
						operative,
					};
					const runId = n.runId ?? event.runId;
					if (runId !== undefined) record.runId = runId;
					const createdAt = n.createdAt ?? event.recordedAt;
					if (createdAt !== undefined) record.createdAt = createdAt;
					if (n.summary !== undefined) record.summary = n.summary;
					notificationsByKey.set(key, record);
				} else if (record.state === "pending" && record.pendingEventId !== event.eventId) {
					// Duplicate pending notification for the same deliveryId: keep the
					// first ledger entry if it agrees; conflicting payloads fail closed.
					const runId = n.runId ?? event.runId;
					if (runId !== undefined && record.runId !== undefined && record.runId !== runId) {
						throw new CatalogError(
							"duplicate-delivery",
							`notification ${n.deliveryId} pending with conflicting runId`,
						);
					}
				}
				break;
			}
			case "notification-delivered": {
				const n = event.notification!;
				const key = `${scopeKey}\u0000${n.deliveryId}`;
				const existing = notificationsByKey.get(key);
				const record: NotificationRecord =
					existing ??
					({
						deliveryId: n.deliveryId,
						alias: event.agent.alias,
						machineId: event.agent.machineId,
						role: event.agent.role,
						state: "pending",
						pendingEventId: event.eventId,
						treeId: event.treeId,
						ownerGeneration: event.ownerGeneration,
						operative,
					} as NotificationRecord);
				const runId = n.runId ?? event.runId;
				if (runId !== undefined && record.runId === undefined) record.runId = runId;
				record.state = "delivered";
				record.deliveredEventId = event.eventId;
				const deliveredAt = n.deliveredAt ?? event.recordedAt;
				if (deliveredAt !== undefined) record.deliveredAt = deliveredAt;
				if (n.deliveredEntryId !== undefined) record.deliveredEntryId = n.deliveredEntryId;
				if (n.summary !== undefined && record.summary === undefined) record.summary = n.summary;
				record.operative = operative;
				notificationsByKey.set(key, record);
				break;
			}
			case "inbox-queued": {
				const inbox = event.inbox!;
				const key = `${scopeKey}\u0000${inbox.messageId}`;
				const existing = inboxByKey.get(key);
				if (existing) {
					if (existing.queuedEventId !== event.eventId) {
						if (existing.text !== inbox.text || existing.alias !== event.agent.alias) {
							throw new CatalogError(
								"duplicate-message-id",
								`inbox message ${inbox.messageId} queued with conflicting content`,
							);
						}
					}
					break;
				}
				const item: InboxItem = {
					messageId: inbox.messageId,
					alias: event.agent.alias,
					machineId: event.agent.machineId,
					role: event.agent.role,
					text: inbox.text ?? "",
					createdAt: inbox.createdAt ?? event.recordedAt ?? String(event.agent.createdAt),
					state: "queued",
					queuedEventId: event.eventId,
					treeId: event.treeId,
					ownerGeneration: event.ownerGeneration,
					operative,
				};
				if (event.runId !== undefined) item.runId = event.runId;
				inboxByKey.set(key, item);
				break;
			}
			case "inbox-accepted": {
				const inbox = event.inbox!;
				const key = `${scopeKey}\u0000${inbox.messageId}`;
				const item = inboxByKey.get(key);
				if (!item) {
					throw new CatalogError("corrupt-inbox", `inbox-accepted for unknown message ${inbox.messageId}`);
				}
				if (item.state !== "consumed") {
					item.state = "accepted";
					item.acceptedEventId = event.eventId;
					const acceptedAt = inbox.acceptedAt ?? event.recordedAt;
					if (acceptedAt !== undefined) item.acceptedAt = acceptedAt;
				}
				item.operative = operative;
				break;
			}
			case "inbox-consumed": {
				const inbox = event.inbox!;
				const key = `${scopeKey}\u0000${inbox.messageId}`;
				const item = inboxByKey.get(key);
				if (!item) {
					throw new CatalogError("corrupt-inbox", `inbox-consumed for unknown message ${inbox.messageId}`);
				}
				item.state = "consumed";
				if (item.consumedEventId === undefined) item.consumedEventId = event.eventId;
				if (item.consumedAt === undefined) {
					const consumedAt = inbox.consumedAt ?? event.recordedAt;
					if (consumedAt !== undefined) item.consumedAt = consumedAt;
				}
				if (inbox.acceptedAt !== undefined && item.acceptedAt === undefined) {
					item.acceptedAt = inbox.acceptedAt;
				}
				item.operative = operative;
				break;
			}
			default:
				break;
		}
		agentsByKey.set(agentKey, agent);
	}

	return {
		agents: Array.from(agentsByKey.values()),
		inbox: Array.from(inboxByKey.values()),
		notifications: Array.from(notificationsByKey.values()),
	};
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface ReadParentCatalogOptions {
	/** Inject parent branch custom entries (or raw JSONL entries). */
	readParentCatalogEntries?: () => unknown[];
	/** Inject whether the parent session has been materialised. */
	materialized?: () => boolean;
	/** Inject appendEntry(customType, data), or pass `pi` below. */
	appendEntry?: (customType: string, data: unknown) => void;
	/** Pi extension API compatibility (`pi.appendEntry(customType, data)`). */
	pi?: { appendEntry?: (customType: string, data: unknown) => void };
}

export interface CatalogOptions extends ReadParentCatalogOptions {
	agentDir: string;
	treeId: string;
	ownerGeneration: number;
	sessionFile?: string;
	now?: () => number;
	lock?: LockOptions;
}

export interface CatalogScopeOptions {
	includeHistory?: boolean;
}

export interface ListAgentsOptions extends CatalogScopeOptions {
	role?: SubagentRole;
	status?: string;
}

export interface GetInboxOptions extends CatalogScopeOptions {
	includeConsumed?: boolean;
}

export interface AppendEventResult extends CatalogWriteResult {
	source: "journal" | "parent";
}

export class SubagentCatalog {
	readonly agentDir: string;
	readonly treeId: string;
	readonly ownerGeneration: number;
	readonly sessionFile?: string;
	readonly pendingDir: string;
	readonly journalPath: string;
	readonly journalArchivePath: string;
	readonly migrationMarkerPath: string;
	readonly lockPath: string;

	private readonly appendEntryFn?: (customType: string, data: unknown) => void;
	private readonly readParentEntriesFn?: () => unknown[];
	private readonly materializedFn?: () => boolean;
	private readonly nowFn: () => number;
	private readonly lockOptions: LockOptions;

	constructor(options: CatalogOptions) {
		if (!isPlainObject(options)) throw new CatalogError("invalid-options", "options object required");
		if (!isNonEmptyString(options.agentDir)) {
			throw new CatalogError("invalid-path", "agentDir: non-empty string required");
		}
		this.agentDir = path.resolve(options.agentDir);
		let treeId: string;
		try {
			treeId = assertSafeSegment(options.treeId, "treeId");
		} catch (error) {
			throw new CatalogError("invalid-path", error instanceof Error ? error.message : String(error));
		}
		this.treeId = treeId;
		if (!isPositiveInt(options.ownerGeneration)) {
			throw new CatalogError("invalid-options", "ownerGeneration: positive integer required");
		}
		this.ownerGeneration = options.ownerGeneration;
		if (options.sessionFile !== undefined && !isNonEmptyString(options.sessionFile)) {
			throw new CatalogError("invalid-options", "sessionFile: non-empty string required");
		}
		this.sessionFile = options.sessionFile;
		if (options.appendEntry !== undefined && typeof options.appendEntry !== "function") {
			throw new CatalogError("invalid-options", "appendEntry must be a function");
		}
		if (options.readParentCatalogEntries !== undefined && typeof options.readParentCatalogEntries !== "function") {
			throw new CatalogError("invalid-options", "readParentCatalogEntries must be a function");
		}
		if (options.materialized !== undefined && typeof options.materialized !== "function") {
			throw new CatalogError("invalid-options", "materialized must be a function");
		}
		if (options.now !== undefined && typeof options.now !== "function") {
			throw new CatalogError("invalid-options", "now must be a function");
		}
		if (options.pi !== undefined) {
			if (!isPlainObject(options.pi) || typeof options.pi.appendEntry !== "function") {
				throw new CatalogError("invalid-options", "pi.appendEntry must be a function");
			}
		}
		if (options.appendEntry) this.appendEntryFn = options.appendEntry;
		else if (options.pi && typeof options.pi.appendEntry === "function") {
			this.appendEntryFn = (options.pi.appendEntry as (customType: string, data: unknown) => void).bind(options.pi);
		}
		this.readParentEntriesFn = options.readParentCatalogEntries;
		this.materializedFn = options.materialized;
		this.nowFn = options.now ?? (() => Date.now());
		this.lockOptions = { ...(options.lock ?? {}) };

		this.pendingDir = resolveSubagentsPath(this.agentDir, "pending", this.treeId);
		this.journalPath = resolveSubagentsPath(this.agentDir, "pending", this.treeId, "journal.jsonl");
		this.journalArchivePath = resolveSubagentsPath(this.agentDir, "pending", this.treeId, "journal.migrated.jsonl");
		this.migrationMarkerPath = resolveSubagentsPath(this.agentDir, "pending", this.treeId, "migration.json");
		this.lockPath = resolveSubagentsPath(this.agentDir, "pending", this.treeId, "journal.lock");
		for (const protectedPath of [
			this.pendingDir,
			this.journalPath,
			this.journalArchivePath,
			this.migrationMarkerPath,
			this.lockPath,
		]) {
			assertNoSymlinkPath(this.agentDir, protectedPath);
		}
		ensureSecureDir(this.pendingDir, this.agentDir);
	}

	private _nowMs(): number {
		const value = this.nowFn();
		if (!Number.isFinite(value)) throw new CatalogError("invalid-time", "now() returned invalid time");
		return value;
	}

	private _nowIso(): string {
		return new Date(this._nowMs()).toISOString();
	}

	private _withLock<T>(fn: () => T): T {
		return withFileLock(this.lockPath, fn, { ...this.lockOptions, rootDir: this.agentDir });
	}

	// ---- source detection / reading ---------------------------------------

	isMaterialized(): boolean {
		if (this.materializedFn) return Boolean(this.materializedFn());
		if (this.sessionFile) return isSessionFileMaterialized(this.sessionFile);
		return false;
	}

	private _resolveParentEntries(): unknown[] {
		if (this.readParentEntriesFn) {
			const entries = this.readParentEntriesFn();
			if (!Array.isArray(entries)) {
				throw new CatalogError("invalid-parent-entries", "readParentCatalogEntries() must return an array");
			}
			return entries;
		}
		if (this.sessionFile) return readSessionEntries(this.sessionFile);
		return [];
	}

	private _readJournalEvents(): CatalogEvent[] {
		assertNoSymlinkPath(this.agentDir, this.journalPath);
		let text: string;
		try {
			text = readFileSync(this.journalPath, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return [];
			throw new CatalogError(
				"corrupt-journal",
				`cannot read journal ${this.journalPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const events: CatalogEvent[] = [];
		const lines = text.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const line = lines[index]!;
			if (line.trim().length === 0) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				throw new CatalogError(
					"corrupt-journal",
					`${this.journalPath}:${index + 1}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			let event: CatalogEvent;
			try {
				event = validateEventStrict(parsed, `${this.journalPath}:${index + 1}`);
			} catch (error) {
				throw new CatalogError(
					"corrupt-journal",
					`${this.journalPath}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (event.treeId !== this.treeId) {
				throw new CatalogError(
					"corrupt-journal",
					`${this.journalPath}:${index + 1}: treeId ${event.treeId} does not match ${this.treeId}`,
				);
			}
			events.push(event);
		}
		return events;
	}

	private _readParentEvents(): CatalogEvent[] {
		return extractCatalogEventsFromEntries(this._resolveParentEntries());
	}

	private _loadEvents(): CatalogEvent[] {
		const journal = this._readJournalEvents();
		const parent = this._readParentEvents();
		// If migration already happened, parent entries are newer than the journal
		// (which normally no longer exists). Otherwise journal events precede any
		// parent entries that may already exist.
		return this.isMigrated() ? dedupeEvents([parent, journal]) : dedupeEvents([journal, parent]);
	}

	readEvents(options: { operativeOnly?: boolean } = {}): CatalogEvent[] {
		const events = this._loadEvents();
		if (options.operativeOnly) {
			return filterOperativeEvents(events, { treeId: this.treeId, ownerGeneration: this.ownerGeneration });
		}
		return events;
	}

	getEvents(options: { operativeOnly?: boolean } = {}): CatalogEvent[] {
		return this.readEvents(options);
	}

	private _project(options: CatalogScopeOptions = {}): ProjectionResult {
		const events = this._loadEvents();
		const projected = projectEvents(events, {
			treeId: this.treeId,
			ownerGeneration: this.ownerGeneration,
		});
		if (options.includeHistory) return projected;
		return {
			agents: projected.agents.filter((agent) => agent.operative),
			inbox: projected.inbox.filter((item) => item.operative),
			notifications: projected.notifications.filter((item) => item.operative),
		};
	}

	listAgents(options: ListAgentsOptions = {}): AgentRecord[] {
		if (options.role !== undefined && !isSubagentRole(options.role)) {
			throw new CatalogError("invalid-role", `invalid role: ${String(options.role)}`);
		}
		if (options.status !== undefined && typeof options.status !== "string") {
			throw new CatalogError("invalid-options", "status must be a string");
		}
		let agents = this._project({ includeHistory: options.includeHistory }).agents;
		if (options.role !== undefined) agents = agents.filter((agent) => agent.role === options.role);
		if (options.status !== undefined) agents = agents.filter((agent) => agent.status === options.status);
		return agents;
	}

	getAgent(alias: string, options: CatalogScopeOptions = {}): AgentRecord | null {
		if (!isNonEmptyString(alias)) throw new CatalogError("invalid-alias", "alias: non-empty string required");
		const projected = this._project({ includeHistory: options.includeHistory }).agents;
		const matches = projected.filter((agent) => agent.alias === alias);
		const operative = matches.find((agent) => agent.operative);
		if (operative) return operative;
		if (options.includeHistory && matches.length > 0) return matches[matches.length - 1] ?? null;
		return null;
	}

	getAgentByMachineId(machineId: string, options: CatalogScopeOptions = {}): AgentRecord | null {
		let safe: string;
		try {
			safe = assertSafeSegment(machineId, "machineId");
		} catch (error) {
			throw new CatalogError("invalid-path", error instanceof Error ? error.message : String(error));
		}
		const projected = this._project({ includeHistory: options.includeHistory }).agents;
		const matches = projected.filter((agent) => agent.machineId === safe);
		const operative = matches.find((agent) => agent.operative);
		if (operative) return operative;
		if (options.includeHistory && matches.length > 0) return matches[matches.length - 1] ?? null;
		return null;
	}

	getInbox(alias: string, options: GetInboxOptions = {}): InboxItem[] {
		if (!isNonEmptyString(alias)) throw new CatalogError("invalid-alias", "alias: non-empty string required");
		let items = this._project({ includeHistory: options.includeHistory }).inbox.filter(
			(item) => item.alias === alias,
		);
		if (options.includeConsumed === false) {
			items = items.filter((item) => item.state !== "consumed");
		}
		return items;
	}

	getPendingInbox(alias: string): InboxItem[] {
		return this.getInbox(alias, { includeConsumed: false });
	}

	getNotifications(options: CatalogScopeOptions & { state?: "pending" | "delivered" } = {}): NotificationRecord[] {
		let records = this._project({ includeHistory: options.includeHistory }).notifications;
		if (options.state !== undefined) records = records.filter((record) => record.state === options.state);
		return records;
	}

	getPendingNotifications(): NotificationRecord[] {
		return this.getNotifications({ state: "pending" });
	}

	// ---- migration ---------------------------------------------------------

	isMigrated(): boolean {
		return this.getMigrationInfo() !== null;
	}

	getMigrationInfo(): MigrationInfo | null {
		assertNoSymlinkPath(this.agentDir, this.migrationMarkerPath);
		if (!existsSync(this.migrationMarkerPath)) return null;
		let text: string;
		try {
			text = readFileSync(this.migrationMarkerPath, "utf8");
		} catch (error) {
			throw new CatalogError(
				"corrupt-migration",
				`cannot read migration marker: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new CatalogError(
				"corrupt-migration",
				`invalid JSON in migration marker: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!isPlainObject(parsed)) throw new CatalogError("corrupt-migration", "migration marker must be an object");
		if (parsed.schemaVersion !== 1 || parsed.treeId !== this.treeId || parsed.migrated !== true) {
			throw new CatalogError("corrupt-migration", "migration marker has invalid fields");
		}
		if (!isNonEmptyString(parsed.migratedAt)) {
			throw new CatalogError("corrupt-migration", "migration marker migratedAt required");
		}
		if (
			typeof parsed.eventCount !== "number" ||
			typeof parsed.replayed !== "number" ||
			typeof parsed.skipped !== "number"
		) {
			throw new CatalogError("corrupt-migration", "migration marker counts required");
		}
		return {
			schemaVersion: 1,
			treeId: this.treeId,
			migrated: true,
			migratedAt: parsed.migratedAt,
			eventCount: parsed.eventCount,
			replayed: parsed.replayed,
			skipped: parsed.skipped,
		};
	}

	private _writeJournalLine(event: CatalogEvent): void {
		assertNoSymlinkPath(this.agentDir, this.journalPath);
		ensureSecureDir(this.pendingDir, this.agentDir);
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_APPEND |
			(typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
		let fd: number;
		try {
			fd = openSync(this.journalPath, flags, 0o600);
		} catch (error) {
			throw new CatalogError(
				"write-failed",
				`cannot open journal ${this.journalPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			fchmodSync(fd, 0o600);
			const buf = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
			let offset = 0;
			while (offset < buf.length) {
				const written = writeSync(fd, buf, offset, buf.length - offset, null);
				if (written <= 0) throw new CatalogError("write-failed", "short write to journal");
				offset += written;
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}

	private _migrateLocked(): MigrationResult {
		if (!existsSync(this.journalPath)) {
			if (this.isMigrated()) {
				return {
					migrated: true,
					alreadyMigrated: true,
					replayed: 0,
					skipped: 0,
					eventCount: 0,
				};
			}
			return {
				migrated: false,
				alreadyMigrated: false,
				replayed: 0,
				skipped: 0,
				eventCount: 0,
				reason: "no-journal",
			};
		}
		if (!this.appendEntryFn) {
			throw new CatalogError("append-unavailable", "parent session is materialized but appendEntry is unavailable");
		}
		const journalEvents = dedupeEvents([this._readJournalEvents()]);
		const parentEvents = this._readParentEvents();
		const existing = new Map<string, string>();
		for (const event of parentEvents) {
			const canonical = canonicalJson(event);
			const previous = existing.get(event.eventId);
			if (previous !== undefined && previous !== canonical) {
				throw new CatalogError(
					"duplicate-event-conflict",
					`eventId ${event.eventId} appears with conflicting content in parent entries`,
				);
			}
			existing.set(event.eventId, canonical);
		}
		let replayed = 0;
		let skipped = 0;
		for (const event of journalEvents) {
			const canonical = canonicalJson(event);
			const previous = existing.get(event.eventId);
			if (previous !== undefined) {
				if (previous !== canonical) {
					throw new CatalogError(
						"duplicate-event-conflict",
						`eventId ${event.eventId} conflicts between journal and parent entries`,
					);
				}
				skipped += 1;
				continue;
			}
			this.appendEntryFn(customTypeForEvent(event), event);
			existing.set(event.eventId, canonical);
			replayed += 1;
		}
		try {
			assertNoSymlinkPath(this.agentDir, this.journalPath);
			assertNoSymlinkPath(this.agentDir, this.journalArchivePath);
			rmSync(this.journalArchivePath, { force: true });
			renameSync(this.journalPath, this.journalArchivePath);
		} catch (error) {
			throw new CatalogError(
				"migration-failed",
				`cannot archive journal: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const info: MigrationInfo = {
			schemaVersion: 1,
			treeId: this.treeId,
			migrated: true,
			migratedAt: this._nowIso(),
			eventCount: journalEvents.length,
			replayed,
			skipped,
		};
		atomicWriteJsonSecure(this.agentDir, ["pending", this.treeId, "migration.json"], info);
		return {
			migrated: true,
			alreadyMigrated: false,
			replayed,
			skipped,
			eventCount: journalEvents.length,
		};
	}

	migrateIfNeeded(): MigrationResult {
		return this._withLock(() => {
			if (!this.isMaterialized()) {
				return {
					migrated: false,
					alreadyMigrated: this.isMigrated(),
					replayed: 0,
					skipped: 0,
					eventCount: 0,
					reason: "not-materialized",
				};
			}
			return this._migrateLocked();
		});
	}

	// ---- event append ------------------------------------------------------

	private _appendEventLocked(event: CatalogEvent): AppendEventResult {
		const loaded = this._loadEvents();
		const canonical = canonicalJson(event);
		const sameId = loaded.find((candidate) => candidate.eventId === event.eventId);
		if (sameId) {
			if (canonicalJson(sameId) !== canonical) {
				throw new CatalogError(
					"duplicate-event-conflict",
					`eventId ${event.eventId} already exists with different content`,
				);
			}
			return { ok: true, eventId: event.eventId, duplicate: true, source: "parent" };
		}

		// Semantic messageId dedupe for inbox events.
		if (event.event === "inbox-queued") {
			const messageId = event.inbox!.messageId;
			const existing = loaded.find(
				(candidate) =>
					candidate.event === "inbox-queued" &&
					candidate.treeId === event.treeId &&
					candidate.inbox?.messageId === messageId,
			);
			if (existing) {
				if (existing.agent.machineId !== event.agent.machineId || existing.inbox?.text !== event.inbox?.text) {
					throw new CatalogError(
						"duplicate-message-id",
						`messageId ${messageId} already queued with different content`,
					);
				}
				return { ok: true, eventId: existing.eventId, duplicate: true, source: "parent" };
			}
		}
		if (event.event === "inbox-accepted" || event.event === "inbox-consumed") {
			const messageId = event.inbox!.messageId;
			const queued = loaded.find(
				(candidate) =>
					candidate.event === "inbox-queued" &&
					candidate.treeId === event.treeId &&
					candidate.inbox?.messageId === messageId,
			);
			if (!queued) {
				throw new CatalogError("not-found", `inbox message ${messageId} is not queued`);
			}
			if (event.event === "inbox-consumed") {
				const consumed = loaded.find(
					(candidate) =>
						candidate.event === "inbox-consumed" &&
						candidate.treeId === event.treeId &&
						candidate.inbox?.messageId === messageId,
				);
				if (consumed) {
					return { ok: true, eventId: consumed.eventId, duplicate: true, source: "parent" };
				}
			}
			if (event.event === "inbox-accepted") {
				const accepted = loaded.find(
					(candidate) =>
						candidate.event === "inbox-accepted" &&
						candidate.treeId === event.treeId &&
						candidate.inbox?.messageId === messageId,
				);
				if (accepted) {
					return { ok: true, eventId: accepted.eventId, duplicate: true, source: "parent" };
				}
				const consumed = loaded.find(
					(candidate) =>
						candidate.event === "inbox-consumed" &&
						candidate.treeId === event.treeId &&
						candidate.inbox?.messageId === messageId,
				);
				if (consumed) {
					return { ok: true, eventId: consumed.eventId, duplicate: true, source: "parent" };
				}
			}
		}
		if (event.event === "notification-pending") {
			const deliveryId = event.notification!.deliveryId;
			const existing = loaded.find(
				(candidate) =>
					(candidate.event === "notification-pending" || candidate.event === "notification-delivered") &&
					candidate.treeId === event.treeId &&
					candidate.notification?.deliveryId === deliveryId,
			);
			if (existing) {
				if (existing.event === "notification-pending") {
					const runA = existing.notification?.runId ?? existing.runId;
					const runB = event.notification?.runId ?? event.runId;
					if (runA !== undefined && runB !== undefined && runA !== runB) {
						throw new CatalogError(
							"duplicate-delivery",
							`deliveryId ${deliveryId} already pending for a different runId`,
						);
					}
				}
				return { ok: true, eventId: existing.eventId, duplicate: true, source: "parent" };
			}
		}
		if (event.event === "notification-delivered") {
			const deliveryId = event.notification!.deliveryId;
			const pending = loaded.find(
				(candidate) =>
					candidate.event === "notification-pending" &&
					candidate.treeId === event.treeId &&
					candidate.notification?.deliveryId === deliveryId,
			);
			const delivered = loaded.find(
				(candidate) =>
					candidate.event === "notification-delivered" &&
					candidate.treeId === event.treeId &&
					candidate.notification?.deliveryId === deliveryId,
			);
			if (delivered) {
				return { ok: true, eventId: delivered.eventId, duplicate: true, source: "parent" };
			}
			if (!pending) {
				throw new CatalogError("not-found", `notification ${deliveryId} is not pending`);
			}
		}

		if (this.isMaterialized()) {
			if (!this.appendEntryFn) {
				throw new CatalogError(
					"append-unavailable",
					"parent session is materialized but appendEntry is unavailable",
				);
			}
			const migration = this._migrateLocked();
			void migration;
			const customType = customTypeForEvent(event);
			this.appendEntryFn(customType, event);
			return {
				ok: true,
				eventId: event.eventId,
				duplicate: false,
				source: "parent",
				customType,
			};
		}

		this._writeJournalLine(event);
		return { ok: true, eventId: event.eventId, duplicate: false, source: "journal" };
	}

	/** Low-level validated event append (idempotent by eventId/messageId/deliveryId). */
	appendEvent(rawEvent: unknown): AppendEventResult {
		const event = validateEventStrict(rawEvent, "appendEvent");
		if (event.treeId !== this.treeId) {
			throw new CatalogError(
				"tree-mismatch",
				`event treeId ${event.treeId} does not match catalog treeId ${this.treeId}`,
			);
		}
		if (event.ownerGeneration !== this.ownerGeneration) {
			throw new CatalogError(
				"owner-mismatch",
				`event ownerGeneration ${event.ownerGeneration} does not match catalog ${this.ownerGeneration}`,
			);
		}
		return this._withLock(() => this._appendEventLocked(event));
	}

	// ---- agent lifecycle helpers ------------------------------------------

	private _resolveOperativeAgent(input: { alias?: string; machineId?: string }): AgentRecord {
		const agents = this._project().agents;
		let found: AgentRecord | undefined;
		if (input.alias !== undefined && input.machineId !== undefined) {
			found = agents.find((agent) => agent.alias === input.alias && agent.machineId === input.machineId);
		} else if (input.alias !== undefined) {
			found = agents.find((agent) => agent.alias === input.alias);
		} else if (input.machineId !== undefined) {
			found = agents.find((agent) => agent.machineId === input.machineId);
		} else {
			throw new CatalogError("invalid-options", "alias or machineId required");
		}
		if (!found) {
			const target = input.alias ?? input.machineId;
			throw new CatalogError("not-found", `unknown operative agent ${String(target)}`);
		}
		return found;
	}

	private _eventIdFrom(_agent: AgentRecord): string {
		return `evt-${this._nowMs()}-${randomUUID()}`;
	}

	private _agentInfoFrom(agent: AgentRecord): AgentInfo {
		const info: AgentInfo = {
			alias: agent.alias,
			machineId: agent.machineId,
			role: agent.role,
			createdAt: agent.createdAt,
		};
		if (agent.label !== undefined) info.label = agent.label;
		if (agent.taskMode !== undefined) info.taskMode = agent.taskMode;
		return info;
	}

	private _baseEventFromAgent(
		agent: AgentRecord,
		event: CatalogEventType,
		options: { eventId?: string; recordedAt?: string } = {},
	): CatalogEvent {
		const base: CatalogEvent = {
			v: CATALOG_EVENT_VERSION,
			eventId: options.eventId ?? this._eventIdFrom(agent),
			event,
			treeId: this.treeId,
			ownerGeneration: this.ownerGeneration,
			agent: this._agentInfoFrom(agent),
			recordedAt: options.recordedAt ?? this._nowIso(),
		};
		if (agent.route !== undefined) base.route = cloneJson(agent.route);
		if (agent.context !== undefined) base.context = cloneJson(agent.context);
		if (agent.sessionState !== undefined) base.sessionState = agent.sessionState;
		if (agent.sessionDir !== undefined) base.sessionDir = agent.sessionDir;
		if (agent.sessionFile !== undefined) base.sessionFile = agent.sessionFile;
		if (agent.title !== undefined) base.title = agent.title;
		return base;
	}

	registerAgent(input: {
		alias: string;
		machineId: string;
		role: SubagentRole;
		route: RouteInfo;
		label?: string;
		taskMode?: TaskMode;
		context?: ContextInfo;
		sessionState?: SessionState;
		sessionDir?: string;
		sessionFile?: string;
		title?: string;
		branchAnchor?: string;
		createdAt?: string | number;
		eventId?: string;
	}): AppendEventResult {
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "registerAgent input object required");
		const agentInfo = validateAgentInfo(
			{
				alias: input.alias,
				machineId: input.machineId,
				role: input.role,
				label: input.label,
				taskMode: input.taskMode,
				createdAt: input.createdAt ?? this._nowIso(),
			},
			"registerAgent",
		);
		const route = validateRoute(input.route, "registerAgent");
		const event: CatalogEvent = {
			v: CATALOG_EVENT_VERSION,
			eventId: input.eventId ?? `evt-${this._nowMs()}-${randomUUID()}`,
			event: "registered",
			treeId: this.treeId,
			ownerGeneration: this.ownerGeneration,
			agent: agentInfo,
			route,
			context: input.context ? cloneJson(input.context) : {},
			sessionState: input.sessionState ?? "registered",
			recordedAt: this._nowIso(),
		};
		if (input.sessionDir !== undefined) event.sessionDir = input.sessionDir;
		if (input.sessionFile !== undefined) event.sessionFile = input.sessionFile;
		if (input.title !== undefined) event.title = input.title;
		if (input.branchAnchor !== undefined) event.branchAnchor = input.branchAnchor;
		return this.appendEvent(event);
	}

	recordStarted(input: {
		alias?: string;
		machineId?: string;
		runId: string;
		dispatchId?: string;
		route?: RouteInfo;
		context?: ContextInfo;
		sessionState?: SessionState;
		sessionDir?: string;
		sessionFile?: string;
		branchAnchor?: string;
		eventId?: string;
	}): AppendEventResult {
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "recordStarted input object required");
		if (!isNonEmptyString(input.runId)) throw new CatalogError("invalid-event", "runId: required");
		const agent = this._resolveOperativeAgent(input);
		const event = this._baseEventFromAgent(agent, "started", { eventId: input.eventId });
		event.runId = input.runId;
		if (input.dispatchId !== undefined) event.dispatchId = input.dispatchId;
		if (input.route !== undefined) event.route = validateRoute(input.route, "recordStarted");
		if (input.context !== undefined) event.context = cloneJson(input.context);
		if (input.sessionState !== undefined) event.sessionState = input.sessionState;
		if (input.sessionDir !== undefined) event.sessionDir = input.sessionDir;
		if (input.sessionFile !== undefined) event.sessionFile = input.sessionFile;
		if (input.branchAnchor !== undefined) event.branchAnchor = input.branchAnchor;
		return this.appendEvent(event);
	}

	recordSettled(input: {
		alias?: string;
		machineId?: string;
		runId: string;
		outcome: Record<string, unknown>;
		sessionState?: SessionState;
		sessionDir?: string;
		sessionFile?: string;
		branchAnchor?: string;
		eventId?: string;
	}): AppendEventResult {
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "recordSettled input object required");
		if (!isNonEmptyString(input.runId)) throw new CatalogError("invalid-event", "runId: required");
		if (!isPlainObject(input.outcome)) throw new CatalogError("invalid-event", "outcome: object required");
		const agent = this._resolveOperativeAgent(input);
		const event = this._baseEventFromAgent(agent, "settled", { eventId: input.eventId });
		event.runId = input.runId;
		event.outcome = cloneJson(input.outcome);
		if (input.sessionState !== undefined) event.sessionState = input.sessionState;
		if (input.sessionDir !== undefined) event.sessionDir = input.sessionDir;
		if (input.sessionFile !== undefined) event.sessionFile = input.sessionFile;
		if (input.branchAnchor !== undefined) event.branchAnchor = input.branchAnchor;
		return this.appendEvent(event);
	}

	// ---- inbox -------------------------------------------------------------

	queueInbox(input: {
		alias: string;
		text: string;
		messageId?: string;
		createdAt?: string;
		runId?: string;
		eventId?: string;
	}): AppendEventResult & { messageId: string } {
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "queueInbox input object required");
		if (!isNonEmptyString(input.alias)) throw new CatalogError("invalid-alias", "alias: required");
		if (typeof input.text !== "string") throw new CatalogError("invalid-event", "text: string required");
		const messageId = input.messageId ?? `msg-${randomUUID()}`;
		if (!isNonEmptyString(messageId) || messageId.length > 300) {
			throw new CatalogError("invalid-event", "messageId: non-empty string required");
		}
		const agent = this._resolveOperativeAgent({ alias: input.alias });
		const event = this._baseEventFromAgent(agent, "inbox-queued", { eventId: input.eventId });
		event.inbox = {
			messageId,
			text: input.text,
			createdAt: input.createdAt ?? event.recordedAt!,
			state: "queued",
		};
		if (input.runId !== undefined) event.runId = input.runId;
		const result = this.appendEvent(event);
		return { ...result, messageId };
	}

	markInboxAccepted(
		messageId: string,
		options: { acceptedAt?: string; eventId?: string } = {},
	): AppendEventResult & { messageId: string; state: string } {
		const item = this._findOperativeInbox(messageId);
		if (item.state === "consumed") {
			return {
				ok: true,
				eventId: item.consumedEventId ?? item.queuedEventId,
				duplicate: true,
				source: "parent",
				messageId,
				state: "consumed",
			};
		}
		if (item.state === "accepted") {
			return {
				ok: true,
				eventId: item.acceptedEventId ?? item.queuedEventId,
				duplicate: true,
				source: "parent",
				messageId,
				state: "accepted",
			};
		}
		const agent = this._resolveOperativeAgent({ alias: item.alias });
		const event = this._baseEventFromAgent(agent, "inbox-accepted", { eventId: options.eventId });
		event.inbox = {
			messageId,
			state: "accepted",
			acceptedAt: options.acceptedAt ?? event.recordedAt!,
		};
		if (item.runId !== undefined) event.runId = item.runId;
		const result = this.appendEvent(event);
		return { ...result, messageId, state: "accepted" };
	}

	markInboxConsumed(
		messageId: string,
		options: { consumedAt?: string; eventId?: string } = {},
	): AppendEventResult & { messageId: string; state: string } {
		const item = this._findOperativeInbox(messageId);
		if (item.state === "consumed") {
			return {
				ok: true,
				eventId: item.consumedEventId ?? item.queuedEventId,
				duplicate: true,
				source: "parent",
				messageId,
				state: "consumed",
			};
		}
		const agent = this._resolveOperativeAgent({ alias: item.alias });
		const event = this._baseEventFromAgent(agent, "inbox-consumed", { eventId: options.eventId });
		event.inbox = {
			messageId,
			state: "consumed",
			consumedAt: options.consumedAt ?? event.recordedAt!,
		};
		if (item.runId !== undefined) event.runId = item.runId;
		const result = this.appendEvent(event);
		return { ...result, messageId, state: "consumed" };
	}

	private _findOperativeInbox(messageId: string): InboxItem {
		if (!isNonEmptyString(messageId)) throw new CatalogError("invalid-event", "messageId: required");
		const item = this._project().inbox.find((candidate) => candidate.messageId === messageId);
		if (!item) throw new CatalogError("not-found", `unknown inbox message ${messageId}`);
		return item;
	}

	// ---- notification ledger ----------------------------------------------

	markNotificationPending(input: {
		alias?: string;
		machineId?: string;
		runId?: string;
		deliveryId?: string;
		summary?: string;
		eventId?: string;
	}): AppendEventResult & { deliveryId: string } {
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "input object required");
		const deliveryId = input.deliveryId ?? input.runId;
		if (!isNonEmptyString(deliveryId)) {
			throw new CatalogError("invalid-event", "deliveryId or runId required");
		}
		const agent = this._resolveOperativeAgent(input);
		const existing = this.getNotifications().find((record) => record.deliveryId === deliveryId);
		if (existing) {
			const eventId = existing.deliveredEventId ?? existing.pendingEventId;
			return { ok: true, eventId, duplicate: true, source: "parent", deliveryId };
		}
		const event = this._baseEventFromAgent(agent, "notification-pending", { eventId: input.eventId });
		event.notification = {
			deliveryId,
			state: "pending",
			createdAt: event.recordedAt!,
		};
		if (input.runId !== undefined) {
			event.runId = input.runId;
			event.notification.runId = input.runId;
		}
		if (input.summary !== undefined) event.notification.summary = input.summary;
		const result = this.appendEvent(event);
		return { ...result, deliveryId };
	}

	markNotificationDelivered(
		deliveryIdOrInput:
			| string
			| {
					deliveryId?: string;
					runId?: string;
					deliveredEntryId?: string;
					deliveredAt?: string;
					eventId?: string;
			  },
		options: { deliveredEntryId?: string; deliveredAt?: string; eventId?: string } = {},
	): AppendEventResult & { deliveryId: string; state: string } {
		const input =
			typeof deliveryIdOrInput === "string"
				? { deliveryId: deliveryIdOrInput, ...options }
				: { ...deliveryIdOrInput, ...options };
		if (!isPlainObject(input)) throw new CatalogError("invalid-event", "input object required");
		const notifications = this.getNotifications();
		let record: NotificationRecord | undefined;
		if (input.deliveryId !== undefined) {
			record = notifications.find((candidate) => candidate.deliveryId === input.deliveryId);
		} else if (input.runId !== undefined) {
			record = notifications.find((candidate) => candidate.runId === input.runId);
		} else {
			throw new CatalogError("invalid-event", "deliveryId or runId required");
		}
		if (!record) {
			throw new CatalogError("not-found", `unknown notification ${input.deliveryId ?? input.runId}`);
		}
		if (record.state === "delivered") {
			return {
				ok: true,
				eventId: record.deliveredEventId ?? record.pendingEventId,
				duplicate: true,
				source: "parent",
				deliveryId: record.deliveryId,
				state: "delivered",
			};
		}
		const agent = this._resolveOperativeAgent({ alias: record.alias });
		const event = this._baseEventFromAgent(agent, "notification-delivered", {
			eventId: input.eventId,
		});
		event.notification = {
			deliveryId: record.deliveryId,
			state: "delivered",
			deliveredAt: input.deliveredAt ?? event.recordedAt!,
		};
		if (record.runId !== undefined) {
			event.runId = record.runId;
			event.notification.runId = record.runId;
		}
		if (input.deliveredEntryId !== undefined) {
			event.notification.deliveredEntryId = input.deliveredEntryId;
		}
		const result = this.appendEvent(event);
		return { ...result, deliveryId: record.deliveryId, state: "delivered" };
	}
}

export function openSubagentCatalog(options: CatalogOptions): SubagentCatalog {
	return new SubagentCatalog(options);
}

/** Paths for callers/tests without duplicating layout. */
export function catalogJournalPathFor(agentDir: string, treeId: string): string {
	assertSafeSegment(treeId, "treeId");
	return resolveSubagentsPath(agentDir, "pending", treeId, "journal.jsonl");
}

// Re-exported for callers that want to type-check time helpers with the catalog.
export type { TimeLike };
export { toEpochMs, TreeStateError };
