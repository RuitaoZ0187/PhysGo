// Full v2 project-state governance + maintenance ops (maintain apply op):
// manage_ignore, phase_remove/phase_restore/phase_mark_stale, state_repair,
// state_derive, set_conventions, set_contract, record_deficiency and
// reminder_create/ack/resolve. Single authority remains state/state.json;
// governance/ledger data live in lightweight content files under state/ or
// records/. Every write is confirmed (previewDigest + baseStateHash), locked,
// backed up, atomic and read back; previews are zero-write.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import type { PgStateV1, WorkflowEdge, WorkflowNode } from "../contracts/state.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from "../files.ts";

import { applyStateRepair, previewStateRepair } from "../maintenance/repair.ts";

import { findNode, findPhaseDirectory, listPhases, validatePhaseId } from "../phase/index.ts";

import { failFromError, failResult, okCommitted, okRead } from "../result.ts";

import {
	appendRecentActivity,
	commitStateUnderLock,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import {
	canonicalJson,
	ensurePrivateDir,
	formatJson,
	resolveStoragePaths,
	type StoragePaths,
	sha256Hex,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

import {
	asRecord,
	assertNoSymlinkSegments,
	assertSafeRoot,
	currentStateHash,
	digest,
	formatJsonText,
	isPlainRecord,
	optionalString,
	parseJsonContent,
	requireString,
	requireUserOrOwner,
	resolveSafeProjectPath,
	shaRef,
	stringList,
	writeManagedTextFiles,
} from "./io.ts";

export const MAINTAIN_ACTIONS = [
	"manage_ignore",
	"phase_remove",
	"phase_restore",
	"phase_mark_stale",
	"state_repair",
	"state_derive",
	"set_conventions",
	"set_contract",
	"record_deficiency",
	"reminder_create",
	"reminder_ack",
	"reminder_resolve",
] as const;

export type MaintainAction = (typeof MAINTAIN_ACTIONS)[number];

export const MANAGED_IGNORE_PATH = ".gitignore";

export const MANAGED_IGNORE_START = "# >>> workflow-next managed block (do not edit) >>>";

export const MANAGED_IGNORE_END = "# <<< workflow-next managed block <<<";

export const MANAGED_IGNORE_LINES = [
	MANAGED_IGNORE_START,
	"state/.workflow/",
	"state/backups/",
	MANAGED_IGNORE_END,
] as const;

export const CONVENTIONS_PATH = "state/conventions.json";

export const CONTRACT_PATH = "state/contract.json";

export const DEFICIENCIES_PATH = "records/deficiencies.json";

export const REMINDERS_PATH = "state/reminders.json";

export const PHASE_TRASH_ROOT = "state/.workflow/trash/phases";

export const CONVENTIONS_SCHEMA_VERSION = "pg-conventions-1";

export const CONTRACT_SCHEMA_VERSION = "pg-contract-1";

export const DEFICIENCY_LEDGER_SCHEMA_VERSION = "pg-deficiency-ledger-1";

export const REMINDER_LEDGER_SCHEMA_VERSION = "pg-reminders-1";

const MAX_JSON_FILE_BYTES = 256 * 1024;

const ENTRY_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface MaintainPreview {
	readonly action: MaintainAction;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings?: readonly string[];
	readonly data: Record<string, unknown>;
}

interface PlannedAction {
	readonly action: MaintainAction;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly previewData: Record<string, unknown>;
	readonly perform: (ctx: {
		readonly paths: StoragePaths;
		readonly clock: ClockPort;
		readonly actor: WorkflowActor;
		readonly confirm: ConfirmBinding;
	}) => Promise<WorkflowResult<unknown>>;
}

function actionOf(raw: string): MaintainAction {
	if (!(MAINTAIN_ACTIONS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `maintain.action must be one of ${MAINTAIN_ACTIONS.join("|")}`);
	}
	return raw as MaintainAction;
}

function validateConfirm(raw: unknown): ConfirmBinding {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	if (typeof raw.previewDigest !== "string" || raw.previewDigest.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation previewDigest is required");
	}
	if (!Object.hasOwn(raw, "baseStateHash")) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation baseStateHash is required");
	}
	const base = raw.baseStateHash;
	if (base !== null && typeof base !== "string") {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation baseStateHash must be string or null");
	}
	return { previewDigest: raw.previewDigest, baseStateHash: base as string | null };
}

function nowIso(clock: ClockPort): string {
	const value = clock.now();
	if (typeof value !== "string" || value.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid timestamp");
	}
	return value;
}

function safeStamp(clock: ClockPort): string {
	return nowIso(clock).replace(/[:.]/g, "-");
}

// ---------------------------------------------------------------------------
// .gitignore managed block
// ---------------------------------------------------------------------------

interface IgnoreAnalysis {
	readonly changed: boolean;
	readonly nextContent: string;
	readonly warnings: readonly string[];
}

function analyzeIgnore(content: string | null): IgnoreAnalysis {
	if (content === null || content.length === 0) {
		return {
			changed: true,
			nextContent: `${MANAGED_IGNORE_LINES.join("\n")}\n`,
			warnings: [".gitignore does not exist; apply will create it"],
		};
	}
	const lines = content.split("\n");
	const starts: number[] = [];
	const ends: number[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const bare = lines[index].endsWith("\r") ? lines[index].slice(0, -1) : lines[index];
		if (bare === MANAGED_IGNORE_START) starts.push(index);
		if (bare === MANAGED_IGNORE_END) ends.push(index);
	}
	if (starts.length === 0 && ends.length === 0) {
		const next = content.endsWith("\n")
			? `${content}${MANAGED_IGNORE_LINES.join("\n")}\n`
			: `${content}\n${MANAGED_IGNORE_LINES.join("\n")}\n`;
		return {
			changed: true,
			nextContent: next,
			warnings: ["managed block appended; existing user lines preserved"],
		};
	}
	if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"malformed managed .gitignore block (start/end markers must appear exactly once as a pair)",
		);
	}
	const start = starts[0];
	const end = ends[0];
	const inside = lines.slice(start + 1, end);
	const canonicalInside = MANAGED_IGNORE_LINES.slice(1, -1);
	if (
		inside.length === canonicalInside.length &&
		inside.every((line, index) => {
			const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
			return bare === canonicalInside[index];
		})
	) {
		return { changed: false, nextContent: content, warnings: [] };
	}
	const next = [...lines.slice(0, start), ...MANAGED_IGNORE_LINES, ...lines.slice(end + 1)].join("\n");
	return {
		changed: true,
		nextContent: next,
		warnings: ["managed block content differed and was canonicalized; user lines preserved"],
	};
}

function computeManageIgnore(_payload: Record<string, unknown>, paths: StoragePaths, _clock: ClockPort): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const current = readManagedTextIfExists(paths, MANAGED_IGNORE_PATH);
	const analysis = analyzeIgnore(current);
	const previewDigest = digest({
		action: "maintain.manage_ignore",
		baseStateHash,
		currentHash: current === null ? null : sha256Hex(current),
		nextHash: sha256Hex(analysis.nextContent),
		changed: analysis.changed,
	});
	const previewData = {
		action: "manage_ignore",
		path: MANAGED_IGNORE_PATH,
		changed: analysis.changed,
		currentHash: current === null ? null : shaRef(current),
		nextHash: shaRef(analysis.nextContent),
		stateHash: baseStateHash,
	};
	return {
		action: "manage_ignore",
		previewDigest,
		baseStateHash,
		summary: analysis.changed
			? `update managed .gitignore block (${MANAGED_IGNORE_LINES.length} lines, user lines preserved)`
			: ".gitignore managed block already canonical (no change)",
		changed: analysis.changed,
		warnings: analysis.warnings,
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			if (!analysis.changed) return okRead({ ...previewData, changed: false });
			const result = writeManagedTextFiles(
				p,
				[{ relativePath: MANAGED_IGNORE_PATH, content: analysis.nextContent }],
				c,
			);
			return okCommitted(
				{
					action: "manage_ignore",
					path: MANAGED_IGNORE_PATH,
					stateHash: baseStateHash,
					changed: true,
					...(result.backupRef !== undefined ? { backupRef: result.backupRef } : {}),
				},
				analysis.warnings,
			);
		},
	};
}

function readManagedTextIfExists(paths: StoragePaths, relativePath: string): string | null {
	const resolved = resolveSafeProjectPath(paths, relativePath);
	if (!resolved.exists) return null;
	const stat = lstatSync(resolved.absolutePath);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `${relativePath} must be a regular file`);
	}
	const bytes = readFileSync(resolved.absolutePath);
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} is not valid UTF-8`);
	}
}

// ---------------------------------------------------------------------------
// conventions / contract content files
// ---------------------------------------------------------------------------

function parseJsonObjectInput(raw: unknown, label: string): Record<string, unknown> {
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch (error) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`${label} string is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const record = asRecord(value, label);
	if (Object.keys(record).length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a non-empty object`);
	}
	if (record.schemaVersion !== undefined && typeof record.schemaVersion !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label}.schemaVersion must be a string`);
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(record);
	} catch {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} is not JSON-serializable`);
	}
	if (serialized.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} contains NUL`);
	}
	if (serialized.length > MAX_JSON_FILE_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${MAX_JSON_FILE_BYTES} bytes`);
	}
	return record;
}

function normalizeGovernanceObject(
	payload: Record<string, unknown>,
	field: "conventions" | "contract",
	schemaVersion: string,
): Record<string, unknown> {
	let raw: unknown = payload[field];
	if (raw === undefined && payload.content !== undefined) raw = payload.content;
	if (raw === undefined && field === "conventions") {
		if (payload.terms !== undefined || payload.headings !== undefined) {
			raw = {
				...(payload.terms !== undefined ? { terms: payload.terms } : {}),
				...(payload.headings !== undefined ? { requiredHeadings: payload.headings } : {}),
			};
		}
	}
	if (raw === undefined && field === "contract") {
		if (payload.deliverables !== undefined) {
			raw = { deliverables: payload.deliverables };
		}
	}
	if (raw === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`maintain ${field === "conventions" ? "set_conventions" : "set_contract"} requires ${field} object`,
		);
	}
	const record = parseJsonObjectInput(raw, field);
	const normalized: Record<string, unknown> = { ...record };
	if (normalized.schemaVersion === undefined) normalized.schemaVersion = schemaVersion;
	if (field === "conventions") {
		// Lightweight validation only: keep structured arrays safe and bounded.
		if (normalized.terms !== undefined && !Array.isArray(normalized.terms)) {
			throw new WorkflowOperationError("INVALID_INPUT", "conventions.terms must be an array");
		}
		if (normalized.requiredHeadings !== undefined && !Array.isArray(normalized.requiredHeadings)) {
			throw new WorkflowOperationError("INVALID_INPUT", "conventions.requiredHeadings must be an array");
		}
		if (Array.isArray(normalized.requiredHeadings)) {
			stringList(normalized.requiredHeadings, "conventions.requiredHeadings", { maxItems: 128, maxLength: 300 });
		}
	} else if (normalized.deliverables !== undefined && !Array.isArray(normalized.deliverables)) {
		throw new WorkflowOperationError("INVALID_INPUT", "contract.deliverables must be an array");
	}
	return normalized;
}

function readExistingGovernance(paths: StoragePaths, relativePath: string): unknown | null {
	const raw = readManagedTextIfExists(paths, relativePath);
	if (raw === null) return null;
	const parsed = parseJsonContent<unknown>(raw, relativePath, "STATE_CORRUPT");
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} must contain a JSON object`);
	}
	return parsed;
}

function computeSetGovernance(
	field: "conventions" | "contract",
	payload: Record<string, unknown>,
	paths: StoragePaths,
	_clock: ClockPort,
): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const targetPath = field === "conventions" ? CONVENTIONS_PATH : CONTRACT_PATH;
	const schemaVersion = field === "conventions" ? CONVENTIONS_SCHEMA_VERSION : CONTRACT_SCHEMA_VERSION;
	const normalized = normalizeGovernanceObject(payload, field, schemaVersion);
	const existing = readExistingGovernance(paths, targetPath);
	const existingRaw = readManagedTextIfExists(paths, targetPath);
	const changed = existing === null || canonicalJson(existing) !== canonicalJson(normalized);
	const nextContent = formatJson(normalized);
	const previewDigest = digest({
		action: `maintain.set_${field}`,
		baseStateHash,
		path: targetPath,
		existingHash: existingRaw === null ? null : sha256Hex(existingRaw),
		nextHash: sha256Hex(nextContent),
		changed,
	});
	const action = field === "conventions" ? "set_conventions" : "set_contract";
	const previewData = {
		action,
		path: targetPath,
		exists: existingRaw !== null,
		changed,
		stateHash: baseStateHash,
		[field]: normalized,
	};
	return {
		action,
		previewDigest,
		baseStateHash,
		summary: changed
			? `${existingRaw === null ? "create" : "update"} ${targetPath} (${nextContent.length} chars)`
			: `${targetPath} content is unchanged`,
		changed,
		warnings: existingRaw === null ? [`${targetPath} does not exist; apply will create it`] : [],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			if (!changed) return okRead({ ...previewData, changed: false });
			const result = writeManagedTextFiles(p, [{ relativePath: targetPath, content: nextContent }], c);
			return okCommitted({
				action,
				path: targetPath,
				stateHash: baseStateHash,
				changed: true,
				...(result.backupRef !== undefined ? { backupRef: result.backupRef } : {}),
				[field]: normalized,
			});
		},
	};
}

// ---------------------------------------------------------------------------
// deficiency ledger
// ---------------------------------------------------------------------------

interface DeficiencyEntryShape {
	readonly id: string;
	readonly type: string;
	readonly severity: string;
	readonly summary: string;
	readonly notes?: string;
	readonly phaseId?: string;
	readonly links?: readonly string[];
	readonly createdAt: string;
	readonly [key: string]: unknown;
}

function readLedger<T>(
	paths: StoragePaths,
	relativePath: string,
	schemaVersion: string,
): { readonly exists: boolean; readonly rawHash: string | null; readonly entries: readonly T[] } {
	const raw = readManagedTextIfExists(paths, relativePath);
	if (raw === null) return { exists: false, rawHash: null, entries: [] };
	const parsed = parseJsonContent<unknown>(raw, relativePath, "STATE_CORRUPT");
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} must contain an object`);
	}
	if (parsed.schemaVersion !== schemaVersion) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} schemaVersion must be "${schemaVersion}"`);
	}
	if (!Array.isArray(parsed.entries)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath}.entries must be an array`);
	}
	for (const entry of parsed.entries) {
		if (!isPlainRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} contains an invalid entry`);
		}
	}
	return { exists: true, rawHash: sha256Hex(raw), entries: parsed.entries as T[] };
}

function nextSequentialId(entries: readonly { readonly id: string }[], prefix: string, width = 3): string {
	let max = 0;
	const pattern = new RegExp(`^${prefix}-([0-9]+)$`);
	for (const entry of entries) {
		const match = pattern.exec(entry.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `${prefix}-${String(max + 1).padStart(width, "0")}`;
}

function computeRecordDeficiency(
	payload: Record<string, unknown>,
	paths: StoragePaths,
	_clock: ClockPort,
): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const source = isPlainRecord(payload.deficiency)
		? payload.deficiency
		: typeof payload.deficiency === "string"
			? { summary: payload.deficiency, ...payload }
			: payload;
	const summary = requireString(
		source.summary ?? source.text ?? source.description ?? source.title,
		"deficiency.summary",
		{ max: 1000 },
	);
	const typeRaw = optionalString(source.type, "deficiency.type", { max: 32 }) ?? "general";
	if (!/^[a-z][a-z0-9_-]{0,31}$/.test(typeRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "deficiency.type must be a safe lowercase identifier");
	}
	const severity = optionalString(source.severity, "deficiency.severity", { max: 32 }) ?? "medium";
	const notes = optionalString(source.notes ?? source.detail ?? source.rationale, "deficiency.notes", { max: 2000 });
	const phaseId = optionalString(source.phaseId ?? payload.phaseId, "deficiency.phaseId", { max: 32 }) ?? undefined;
	if (phaseId !== undefined) validatePhaseId(phaseId);
	const linksRaw = source.links ?? payload.links;
	const links =
		linksRaw === undefined ? undefined : stringList(linksRaw, "deficiency.links", { maxItems: 32, maxLength: 300 });
	const ledger = readLedger<DeficiencyEntryShape>(paths, DEFICIENCIES_PATH, DEFICIENCY_LEDGER_SCHEMA_VERSION);
	const providedId = optionalString(source.id ?? payload.id, "deficiency.id", { max: 64 });
	const id = providedId ?? nextSequentialId(ledger.entries, "DEF");
	if (!ENTRY_ID_SAFE.test(id)) {
		throw new WorkflowOperationError("INVALID_INPUT", "deficiency.id has invalid format");
	}
	if (ledger.entries.some((entry) => entry.id === id)) {
		throw new WorkflowOperationError("CONFLICT", `deficiency id already exists: ${id}`, { id });
	}
	const logicalEntry = {
		id,
		type: typeRaw,
		severity,
		summary,
		...(notes !== undefined ? { notes } : {}),
		...(phaseId !== undefined ? { phaseId } : {}),
		...(links !== undefined ? { links } : {}),
	};
	const previewDigest = digest({
		action: "maintain.record_deficiency",
		baseStateHash,
		path: DEFICIENCIES_PATH,
		existingHash: ledger.rawHash,
		entry: logicalEntry,
	});
	const previewData = {
		action: "record_deficiency",
		path: DEFICIENCIES_PATH,
		changed: true,
		entry: logicalEntry,
		total: ledger.entries.length + 1,
		stateHash: baseStateHash,
	};
	return {
		action: "record_deficiency",
		previewDigest,
		baseStateHash,
		summary: `append deficiency ${id} (${typeRaw}/${severity}) to ${DEFICIENCIES_PATH}`,
		changed: true,
		warnings: ["Deficiency ledger is a retrospective note; it is not evidence or acceptance."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const performedAt = nowIso(c);
			const entry: DeficiencyEntryShape = { ...logicalEntry, createdAt: performedAt };
			const current = readLedger<DeficiencyEntryShape>(p, DEFICIENCIES_PATH, DEFICIENCY_LEDGER_SCHEMA_VERSION);
			if (current.entries.some((item) => item.id === entry.id)) {
				throw new WorkflowOperationError("CONFLICT", `deficiency id already exists: ${entry.id}`);
			}
			const nextContent = formatJson({
				schemaVersion: DEFICIENCY_LEDGER_SCHEMA_VERSION,
				entries: [...current.entries, entry],
			});
			const write = writeManagedTextFiles(p, [{ relativePath: DEFICIENCIES_PATH, content: nextContent }], c);
			return okCommitted(
				{
					action: "record_deficiency",
					path: DEFICIENCIES_PATH,
					stateHash: baseStateHash,
					changed: true,
					entry,
					total: current.entries.length + 1,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Deficiency ledger is a retrospective note; it is not evidence or acceptance."],
			);
		},
	};
}

// ---------------------------------------------------------------------------
// reminders ledger (AI ack vs human resolve separation)
// ---------------------------------------------------------------------------

interface ReminderEntryShape {
	readonly id: string;
	readonly text: string;
	readonly status: "open" | "acknowledged" | "resolved";
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly phaseId?: string;
	readonly links?: readonly string[];
	readonly response?: string;
	readonly ackAt?: string;
	readonly resolvedAt?: string;
	readonly resolvedBy?: string;
	readonly [key: string]: unknown;
}

function validateReminderEntries(entries: readonly ReminderEntryShape[], relativePath: string): void {
	for (const entry of entries) {
		if (
			typeof entry.id !== "string" ||
			typeof entry.text !== "string" ||
			typeof entry.status !== "string" ||
			!["open", "acknowledged", "resolved"].includes(entry.status)
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} contains an invalid reminder entry`);
		}
	}
}

function readReminderLedger(paths: StoragePaths): {
	readonly exists: boolean;
	readonly rawHash: string | null;
	readonly entries: readonly ReminderEntryShape[];
} {
	const ledger = readLedger<ReminderEntryShape>(paths, REMINDERS_PATH, REMINDER_LEDGER_SCHEMA_VERSION);
	validateReminderEntries(ledger.entries, REMINDERS_PATH);
	return ledger;
}

function writeReminderLedgerContent(entries: readonly ReminderEntryShape[]): string {
	return formatJson({ schemaVersion: REMINDER_LEDGER_SCHEMA_VERSION, entries });
}

function computeReminderCreate(
	payload: Record<string, unknown>,
	paths: StoragePaths,
	_clock: ClockPort,
): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const source = isPlainRecord(payload.reminder) ? payload.reminder : payload;
	const text = requireString(source.text ?? source.summary ?? source.message, "reminder.text", { max: 1000 });
	const phaseId = optionalString(source.phaseId ?? payload.phaseId, "reminder.phaseId", { max: 32 });
	if (phaseId !== undefined) validatePhaseId(phaseId);
	const linksRaw = source.links ?? payload.links;
	const links =
		linksRaw === undefined ? undefined : stringList(linksRaw, "reminder.links", { maxItems: 32, maxLength: 300 });
	const ledger = readReminderLedger(paths);
	const providedId = optionalString(source.id ?? payload.id, "reminder.id", { max: 64 });
	const id = providedId ?? nextSequentialId(ledger.entries, "REM");
	if (!ENTRY_ID_SAFE.test(id)) {
		throw new WorkflowOperationError("INVALID_INPUT", "reminder.id has invalid format");
	}
	if (ledger.entries.some((item) => item.id === id)) {
		throw new WorkflowOperationError("CONFLICT", `reminder id already exists: ${id}`, { id });
	}
	const previewDigest = digest({
		action: "maintain.reminder_create",
		baseStateHash,
		path: REMINDERS_PATH,
		existingHash: ledger.rawHash,
		id,
		text,
		phaseId: phaseId ?? null,
		links: links ?? null,
	});
	const previewData = {
		action: "reminder_create",
		path: REMINDERS_PATH,
		changed: true,
		reminder: {
			id,
			text,
			status: "open",
			...(phaseId !== undefined ? { phaseId } : {}),
			...(links !== undefined ? { links } : {}),
		},
		total: ledger.entries.length + 1,
		stateHash: baseStateHash,
	};
	return {
		action: "reminder_create",
		previewDigest,
		baseStateHash,
		summary: `create human reminder ${id}`,
		changed: true,
		warnings: ["Reminders are never auto-resolved; resolution requires explicit human confirmation."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const performedAt = nowIso(c);
			const entry: ReminderEntryShape = {
				id,
				text,
				status: "open",
				createdAt: performedAt,
				updatedAt: performedAt,
				...(phaseId !== undefined ? { phaseId } : {}),
				...(links !== undefined ? { links } : {}),
			};
			const current = readReminderLedger(p);
			if (current.entries.some((item) => item.id === entry.id)) {
				throw new WorkflowOperationError("CONFLICT", `reminder id already exists: ${entry.id}`);
			}
			const write = writeManagedTextFiles(
				p,
				[
					{
						relativePath: REMINDERS_PATH,
						content: writeReminderLedgerContent([...current.entries, entry]),
					},
				],
				c,
			);
			return okCommitted(
				{
					action: "reminder_create",
					path: REMINDERS_PATH,
					stateHash: baseStateHash,
					changed: true,
					reminder: entry,
					total: current.entries.length + 1,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Reminders are never auto-resolved; resolution requires explicit human confirmation."],
			);
		},
	};
}

function computeReminderAck(payload: Record<string, unknown>, paths: StoragePaths, _clock: ClockPort): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const id = requireString(payload.reminderId ?? payload.id, "reminderId", { max: 64 });
	const responseRaw = payload.response ?? payload.summary ?? payload.notes ?? payload.text;
	const response = optionalString(responseRaw, "reminder.response", { max: 1000 });
	const ledger = readReminderLedger(paths);
	const existing = ledger.entries.find((entry) => entry.id === id);
	if (!existing) {
		throw new WorkflowOperationError("NOT_FOUND", `reminder not found: ${id}`, { reminderId: id });
	}
	if (existing.status === "resolved") {
		throw new WorkflowOperationError("CONFLICT", `reminder is already resolved: ${id}`, { reminderId: id });
	}
	const nextResponse = response ?? existing.response;
	const nextStatus = "acknowledged" as const;
	const changed = existing.status !== nextStatus || existing.response !== nextResponse;
	const previewDigest = digest({
		action: "maintain.reminder_ack",
		baseStateHash,
		path: REMINDERS_PATH,
		existingHash: ledger.rawHash,
		id,
		response: nextResponse ?? null,
		changed,
	});
	const updatedPreview: ReminderEntryShape = {
		...existing,
		status: nextStatus,
		...(nextResponse !== undefined ? { response: nextResponse } : {}),
	};
	const previewData = {
		action: "reminder_ack",
		path: REMINDERS_PATH,
		changed,
		reminder: updatedPreview,
		stateHash: baseStateHash,
	};
	return {
		action: "reminder_ack",
		previewDigest,
		baseStateHash,
		summary: changed ? `acknowledge reminder ${id} (AI ack, not resolution)` : `reminder ${id} already acknowledged`,
		changed,
		warnings: ["Acknowledgement does not resolve the reminder; human resolution remains separate."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			if (!changed) return okRead({ ...previewData, changed: false });
			const performedAt = nowIso(c);
			const current = readReminderLedger(p);
			const currentEntry = current.entries.find((entry) => entry.id === id);
			if (!currentEntry) {
				throw new WorkflowOperationError("NOT_FOUND", `reminder not found: ${id}`);
			}
			if (currentEntry.status === "resolved") {
				throw new WorkflowOperationError("CONFLICT", `reminder is already resolved: ${id}`);
			}
			const updated: ReminderEntryShape = {
				...currentEntry,
				status: "acknowledged",
				...(nextResponse !== undefined ? { response: nextResponse } : {}),
				ackAt: currentEntry.ackAt ?? performedAt,
				updatedAt: performedAt,
			};
			const entries = current.entries.map((entry) => (entry.id === id ? updated : entry));
			const write = writeManagedTextFiles(
				p,
				[{ relativePath: REMINDERS_PATH, content: writeReminderLedgerContent(entries) }],
				c,
			);
			return okCommitted(
				{
					action: "reminder_ack",
					path: REMINDERS_PATH,
					stateHash: baseStateHash,
					changed: true,
					reminder: updated,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Acknowledgement does not resolve the reminder; human resolution remains separate."],
			);
		},
	};
}

function computeReminderResolve(
	payload: Record<string, unknown>,
	paths: StoragePaths,
	_clock: ClockPort,
): PlannedAction {
	const baseStateHash = currentStateHash(paths);
	const id = requireString(payload.reminderId ?? payload.id, "reminderId", { max: 64 });
	const response = optionalString(payload.response ?? payload.summary ?? payload.notes, "reminder.response", {
		max: 1000,
	});
	const ledger = readReminderLedger(paths);
	const existing = ledger.entries.find((entry) => entry.id === id);
	if (!existing) {
		throw new WorkflowOperationError("NOT_FOUND", `reminder not found: ${id}`, { reminderId: id });
	}
	const changed = existing.status !== "resolved";
	const previewDigest = digest({
		action: "maintain.reminder_resolve",
		baseStateHash,
		path: REMINDERS_PATH,
		existingHash: ledger.rawHash,
		id,
		changed,
	});
	const resolvedPreview: ReminderEntryShape = {
		...existing,
		status: "resolved",
		...(response !== undefined ? { response } : {}),
	};
	const previewData = {
		action: "reminder_resolve",
		path: REMINDERS_PATH,
		changed,
		reminder: resolvedPreview,
		stateHash: baseStateHash,
	};
	return {
		action: "reminder_resolve",
		previewDigest,
		baseStateHash,
		summary: changed ? `resolve reminder ${id} (human confirmation required)` : `reminder ${id} already resolved`,
		changed,
		warnings: [],
		previewData,
		perform: async ({ paths: p, clock: c, actor }) => {
			requireUserOrOwner(actor, "reminder_resolve");
			if (!changed) return okRead({ ...previewData, changed: false });
			const performedAt = nowIso(c);
			const current = readReminderLedger(p);
			const currentEntry = current.entries.find((entry) => entry.id === id);
			if (!currentEntry) {
				throw new WorkflowOperationError("NOT_FOUND", `reminder not found: ${id}`);
			}
			if (currentEntry.status === "resolved") {
				return okRead({ ...previewData, reminder: currentEntry, changed: false });
			}
			const updated: ReminderEntryShape = {
				...currentEntry,
				status: "resolved",
				resolvedAt: performedAt,
				resolvedBy: actor.kind,
				updatedAt: performedAt,
				...(response !== undefined ? { response } : {}),
			};
			const entries = current.entries.map((entry) => (entry.id === id ? updated : entry));
			const write = writeManagedTextFiles(
				p,
				[{ relativePath: REMINDERS_PATH, content: writeReminderLedgerContent(entries) }],
				c,
			);
			return okCommitted({
				action: "reminder_resolve",
				path: REMINDERS_PATH,
				stateHash: baseStateHash,
				changed: true,
				reminder: updated,
				...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
			});
		},
	};
}

// ---------------------------------------------------------------------------
// phase remove / restore / mark stale
// ---------------------------------------------------------------------------

interface TrashEntryDocument {
	readonly schemaVersion: "pg-phase-trash-1";
	readonly entryId: string;
	readonly phaseId: string;
	readonly phaseDirName: string;
	readonly node: WorkflowNode;
	readonly edges: readonly WorkflowEdge[];
	readonly trashedAt: string;
	readonly reason?: string;
}

interface TrashEntryInfo {
	readonly entryId: string;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly document: TrashEntryDocument;
	readonly rawHash: string;
}

function listTrashEntries(paths: StoragePaths): {
	readonly entries: readonly TrashEntryInfo[];
	readonly warnings: readonly string[];
} {
	const root = join(paths.projectRoot, ...PHASE_TRASH_ROOT.split("/"));
	if (!existsSync(root)) return { entries: [], warnings: [] };
	assertSafeRoot(paths.projectRoot);
	assertNoSymlinkSegments(paths.projectRoot, PHASE_TRASH_ROOT);
	const stat = lstatSync(root);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", `${PHASE_TRASH_ROOT} must be a real directory`);
	}
	const entries: TrashEntryInfo[] = [];
	const warnings: string[] = [];
	const names = readdirSync(root).sort().reverse();
	for (const name of names) {
		const entryAbs = join(root, name);
		let entryStat: ReturnType<typeof lstatSync>;
		try {
			entryStat = lstatSync(entryAbs);
		} catch {
			continue;
		}
		if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
			warnings.push(`skipped invalid trash entry: ${name}`);
			continue;
		}
		const docPath = join(entryAbs, "entry.json");
		if (!existsSync(docPath)) {
			warnings.push(`skipped trash entry without entry.json: ${name}`);
			continue;
		}
		const docStat = lstatSync(docPath);
		if (docStat.isSymbolicLink() || !docStat.isFile()) {
			warnings.push(`skipped trash entry with invalid entry.json: ${name}`);
			continue;
		}
		const raw = readFileSync(docPath, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			warnings.push(`skipped trash entry with corrupt entry.json: ${name}`);
			continue;
		}
		if (!isPlainRecord(parsed) || parsed.schemaVersion !== "pg-phase-trash-1") {
			warnings.push(`skipped trash entry with unsupported schema: ${name}`);
			continue;
		}
		const relativePath = `${PHASE_TRASH_ROOT}/${name}`;
		entries.push({
			entryId: typeof parsed.entryId === "string" ? parsed.entryId : name,
			relativePath,
			absolutePath: entryAbs,
			document: parsed as unknown as TrashEntryDocument,
			rawHash: sha256Hex(raw),
		});
	}
	return { entries, warnings };
}

function stripPhaseReferences(state: PgStateV1, phaseId: string): PgStateV1 {
	const refPrefix = `${phaseId}:`;
	const withoutNodeId = <T>(item: T): T => {
		const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) };
		if (copy.nodeId === phaseId) delete copy.nodeId;
		if (typeof copy.ref === "string" && (copy.ref as string).startsWith(refPrefix)) delete copy.ref;
		if (typeof copy.targetRef === "string" && (copy.targetRef as string).startsWith(refPrefix)) delete copy.targetRef;
		if (Array.isArray(copy.refs)) {
			copy.refs = (copy.refs as unknown[]).filter((ref) => typeof ref !== "string" || !ref.startsWith(refPrefix));
		}
		if (isPlainRecord(copy.aiResponse) && Array.isArray((copy.aiResponse as Record<string, unknown>).refs)) {
			const ai = copy.aiResponse as Record<string, unknown>;
			copy.aiResponse = {
				...ai,
				refs: (ai.refs as unknown[]).filter((ref) => typeof ref !== "string" || !ref.startsWith(refPrefix)),
			};
		}
		return copy as T;
	};
	const stripSection = (section: { readonly summary: string; readonly refs: readonly string[] }) => ({
		...section,
		refs: section.refs.filter((ref) => !ref.startsWith(refPrefix)),
	});
	const synthesis = state.currentSynthesis;
	return {
		...state,
		focus: state.focus && state.focus.nodeId === phaseId ? null : state.focus,
		workflow: {
			...state.workflow,
			nodes: state.workflow.nodes
				.filter((node) => node.id !== phaseId)
				.map((node) => ({
					...node,
					evidenceRefs: node.evidenceRefs.filter((item) => !item.ref.startsWith(refPrefix)),
					results: node.results.map((result) => ({
						...result,
						refs: result.refs.filter((ref) => !ref.startsWith(refPrefix)),
					})),
				})),
			edges: state.workflow.edges.filter((edge) => edge.from !== phaseId && edge.to !== phaseId),
		},
		todos: state.todos.map((item) => withoutNodeId(item as unknown as Record<string, unknown>)) as never,
		openQuestions: state.openQuestions.map((item) =>
			withoutNodeId(item as unknown as Record<string, unknown>),
		) as never,
		humanReminders: state.humanReminders.map((item) =>
			withoutNodeId(item as unknown as Record<string, unknown>),
		) as never,
		currentSynthesis: {
			method: stripSection(synthesis.method),
			code: stripSection(synthesis.code),
			data: stripSection(synthesis.data),
			selectedResults: synthesis.selectedResults.filter((item) => item.nodeId !== phaseId),
			activeDecisions: synthesis.activeDecisions.map((item) =>
				withoutNodeId(item as unknown as Record<string, unknown>),
			) as never,
			limitsAndOpen: synthesis.limitsAndOpen.map((item) =>
				withoutNodeId(item as unknown as Record<string, unknown>),
			) as never,
			negativeResults: synthesis.negativeResults.map((item) =>
				withoutNodeId(item as unknown as Record<string, unknown>),
			) as never,
		},
		recentActivity: state.recentActivity.map((entry) => {
			const copy = { ...entry } as Record<string, unknown>;
			if (copy.nodeId === phaseId) delete copy.nodeId;
			if (typeof copy.ref === "string" && (copy.ref as string).startsWith(refPrefix)) delete copy.ref;
			return copy as unknown as (typeof state.recentActivity)[number];
		}),
	};
}

function buildRemovedState(
	state: PgStateV1,
	phaseId: string,
	now: string,
	trashRef: string,
): { readonly candidate: PgStateV1; readonly node: WorkflowNode; readonly edges: readonly WorkflowEdge[] } {
	const node = findNode(state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const removedEdges = state.workflow.edges.filter((edge) => edge.from === phaseId || edge.to === phaseId);
	const cleaned = stripPhaseReferences(state, phaseId);
	const next: PgStateV1 = withUpdatedAt(
		appendRecentActivity(
			cleaned,
			{ kind: "note", summary: `Phase ${phaseId} removed to recoverable trash`, ref: trashRef },
			now,
		),
		now,
	);
	const validation = validatePgStateV1(next);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "phase removal candidate state failed validation", {
			errors: validation.errors,
		});
	}
	return { candidate: next, node, edges: removedEdges };
}

function computePhaseRemove(payload: Record<string, unknown>, paths: StoragePaths, clock: ClockPort): PlannedAction {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const phaseId = requireString(payload.phaseId ?? payload.id, "phaseId", { max: 32 });
	validatePhaseId(phaseId);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const reason = optionalString(payload.reason, "reason", { max: 300 });
	const { edges } = buildRemovedState(
		loaded.state,
		phaseId,
		nowIso(clock),
		`${PHASE_TRASH_ROOT}/<pending>/entry.json`,
	);
	const previewDigest = digest({
		action: "maintain.phase_remove",
		baseStateHash,
		phaseId,
		phaseDir: phaseDir.relativePath,
		nodeHash: sha256Hex(canonicalJson(node)),
		edgesHash: sha256Hex(canonicalJson(edges)),
		reason: reason ?? null,
	});
	const previewData = {
		action: "phase_remove",
		phaseId,
		phaseDir: phaseDir.relativePath,
		trashRoot: PHASE_TRASH_ROOT,
		recoverable: true,
		removedEdges: edges.length,
		stateHash: baseStateHash,
	};
	return {
		action: "phase_remove",
		previewDigest,
		baseStateHash,
		summary: `remove phase ${phaseId} to recoverable trash (${phaseDir.relativePath})`,
		changed: true,
		warnings: ["Phase remove is recoverable via phase_restore; no purge/force is performed."],
		previewData,
		perform: async ({ paths: p, clock: c, actor, confirm }) => {
			const entryId = `phase-${safeStamp(c)}-${randomBytes(4).toString("hex")}`;
			if (!ENTRY_ID_SAFE.test(entryId)) {
				throw new WorkflowOperationError("INVALID_INPUT", "generated trash entry id is unsafe");
			}
			const entryRelDir = `${PHASE_TRASH_ROOT}/${entryId}`;
			ensurePrivateDir(join(p.projectRoot, ...PHASE_TRASH_ROOT.split("/")));
			const entryDir = resolveSafeProjectPath(p, entryRelDir, { forWrite: true }).absolutePath;
			ensurePrivateDir(entryDir);
			const movedDir = join(entryDir, "phase");
			let moved = false;
			try {
				renameSync(phaseDir.absolutePath, movedDir);
				moved = true;
				const now = nowIso(c);
				const trashRef = `${entryRelDir}/entry.json`;
				const rebuilt = buildRemovedState(loaded.state, phaseId, now, trashRef);
				const document: TrashEntryDocument = {
					schemaVersion: "pg-phase-trash-1",
					entryId,
					phaseId,
					phaseDirName: phaseDir.relativePath.split("/").pop() as string,
					node: rebuilt.node,
					edges: rebuilt.edges,
					trashedAt: now,
					...(reason !== undefined ? { reason } : {}),
				};
				writeFileAtomic(join(entryDir, "entry.json"), formatJsonText(document), { mode: 0o600 });
				const validation = validatePgStateV1(rebuilt.candidate);
				if (!validation.ok) {
					throw new WorkflowOperationError("SCHEMA_INVALID", "phase removal candidate state failed validation", {
						errors: validation.errors,
					});
				}
				const commit = await commitStateUnderLock({
					paths: p,
					candidate: rebuilt.candidate,
					baseStateHash,
					confirm,
					requireConfirm: true,
					expectedPreviewDigest: previewDigest,
					actor,
					clock: c,
					op: "maintain.phase_remove",
				});
				if (!commit.ok) {
					renameSync(movedDir, phaseDir.absolutePath);
					moved = false;
					rmSync(entryDir, { recursive: true, force: true });
					return commit;
				}
				return okCommitted(
					{
						action: "phase_remove",
						phaseId,
						phaseDir: phaseDir.relativePath,
						entryId,
						packageId: entryId,
						trashPath: entryRelDir,
						recoverable: true,
						stateHash: commit.data.stateHash,
						changed: true,
						...(commit.data.backupRef !== undefined ? { backupRef: commit.data.backupRef } : {}),
					},
					["Phase remove is recoverable via phase_restore; no purge/force is performed."],
				);
			} catch (error) {
				if (moved) {
					try {
						renameSync(movedDir, phaseDir.absolutePath);
					} catch {
						return failResult(
							{
								code: "IO_FAILED",
								message: `phase remove failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
							},
							"unknown",
						);
					}
				}
				try {
					if (existsSync(entryDir)) rmSync(entryDir, { recursive: true, force: true });
				} catch {
					// best effort
				}
				throw error;
			}
		},
	};
}

function buildRestoredState(
	state: PgStateV1,
	document: TrashEntryDocument,
	now: string,
	phaseDirRelative: string,
): PgStateV1 {
	if (findNode(state, document.phaseId)) {
		throw new WorkflowOperationError("CONFLICT", `phase already exists in state: ${document.phaseId}`);
	}
	const existingEdgeKeys = new Set(state.workflow.edges.map((edge) => `${edge.from}:${edge.to}:${edge.kind}`));
	const restoredEdges = [
		...state.workflow.edges,
		...document.edges.filter((edge) => !existingEdgeKeys.has(`${edge.from}:${edge.to}:${edge.kind}`)),
	];
	const next = withUpdatedAt(
		appendRecentActivity(
			{
				...state,
				workflow: {
					nodes: [...state.workflow.nodes, document.node],
					edges: restoredEdges,
				},
			},
			{
				kind: "note",
				summary: `Phase ${document.phaseId} restored from trash`,
				ref: `${phaseDirRelative}/STALE.json`.replace("/STALE.json", ""),
			},
			now,
		),
		now,
	);
	const validation = validatePgStateV1(next);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "phase restore candidate state failed validation", {
			errors: validation.errors,
		});
	}
	return next;
}

function computePhaseRestore(payload: Record<string, unknown>, paths: StoragePaths, clock: ClockPort): PlannedAction {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const exactId = optionalString(payload.packageId ?? payload.id, "packageId", { max: 128 });
	const phaseIdInput = optionalString(payload.phaseId, "phaseId", { max: 32 });
	if (exactId === undefined && phaseIdInput === undefined) {
		throw new WorkflowOperationError("INVALID_INPUT", "phase_restore requires packageId or phaseId");
	}
	if (phaseIdInput !== undefined) validatePhaseId(phaseIdInput);
	const listed = listTrashEntries(paths);
	let selected: TrashEntryInfo | undefined;
	if (exactId !== undefined) {
		selected = listed.entries.find(
			(entry) =>
				entry.entryId === exactId || entry.relativePath === exactId || entry.relativePath.endsWith(`/${exactId}`),
		);
		if (!selected) {
			selected = listed.entries.find(
				(entry) =>
					entry.document.phaseId === exactId &&
					typeof entry.document.phaseDirName === "string" &&
					ENTRY_ID_SAFE.test(entry.document.phaseDirName),
			);
		}
		if (!selected) {
			throw new WorkflowOperationError("NOT_FOUND", `phase trash entry not found: ${exactId}`, {
				packageId: exactId,
			});
		}
	} else {
		selected = listed.entries.find(
			(entry) =>
				entry.document.phaseId === phaseIdInput &&
				typeof entry.document.phaseDirName === "string" &&
				ENTRY_ID_SAFE.test(entry.document.phaseDirName),
		);
		if (!selected) {
			throw new WorkflowOperationError("NOT_FOUND", `no trashed phase found for phase ${phaseIdInput}`);
		}
	}
	const doc = selected.document;
	if (
		typeof doc.phaseId !== "string" ||
		typeof doc.phaseDirName !== "string" ||
		!ENTRY_ID_SAFE.test(doc.phaseDirName) ||
		doc.phaseDirName.includes("..") ||
		!isPlainRecord(doc.node)
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", "phase trash entry document is malformed");
	}
	validatePhaseId(doc.phaseId);
	const phaseDirRelative = `phases/${doc.phaseDirName}`;
	if (existsSync(join(paths.projectRoot, ...phaseDirRelative.split("/")))) {
		throw new WorkflowOperationError("CONFLICT", `phase directory already exists: ${phaseDirRelative}`);
	}
	if (findNode(loaded.state, doc.phaseId)) {
		throw new WorkflowOperationError("CONFLICT", `phase already exists in state: ${doc.phaseId}`);
	}
	buildRestoredState(loaded.state, doc, nowIso(clock), phaseDirRelative);
	const previewDigest = digest({
		action: "maintain.phase_restore",
		baseStateHash,
		entryId: selected.entryId,
		entryHash: selected.rawHash,
	});
	const previewData = {
		action: "phase_restore",
		phaseId: doc.phaseId,
		entryId: selected.entryId,
		phaseDir: phaseDirRelative,
		trashPath: selected.relativePath,
		stateHash: loaded.stateHash,
	};
	return {
		action: "phase_restore",
		previewDigest,
		baseStateHash,
		summary: `restore phase ${doc.phaseId} from trash entry ${selected.entryId}`,
		changed: true,
		warnings: [...listed.warnings],
		previewData,
		perform: async ({ paths: p, clock: c, actor, confirm }) => {
			// Re-resolve the exact selected entry inside the lock.
			const entryAbs = selected.absolutePath;
			const movedDir = join(entryAbs, "phase");
			if (!existsSync(movedDir)) {
				throw new WorkflowOperationError("STATE_CORRUPT", "phase trash entry is missing its phase directory");
			}
			const targetDir = join(p.projectRoot, ...phaseDirRelative.split("/"));
			if (existsSync(targetDir)) {
				throw new WorkflowOperationError("CONFLICT", `phase directory already exists: ${phaseDirRelative}`);
			}
			ensurePrivateDir(join(p.projectRoot, "phases"));
			renameSync(movedDir, targetDir);
			let moved = true;
			try {
				const now = nowIso(c);
				const candidate = buildRestoredState(loaded.state, doc, now, phaseDirRelative);
				const commit = await commitStateUnderLock({
					paths: p,
					candidate,
					baseStateHash,
					confirm,
					requireConfirm: true,
					expectedPreviewDigest: previewDigest,
					actor,
					clock: c,
					op: "maintain.phase_restore",
				});
				if (!commit.ok) {
					if (existsSync(targetDir)) renameSync(targetDir, movedDir);
					moved = false;
					return commit;
				}
				moved = false;
				try {
					rmSync(entryAbs, { recursive: true, force: true });
				} catch {
					// best-effort trash cleanup after successful restore
				}
				return okCommitted(
					{
						action: "phase_restore",
						phaseId: doc.phaseId,
						entryId: selected.entryId,
						phaseDir: phaseDirRelative,
						stateHash: commit.data.stateHash,
						changed: true,
						...(commit.data.backupRef !== undefined ? { backupRef: commit.data.backupRef } : {}),
					},
					[],
				);
			} catch (error) {
				if (moved && existsSync(targetDir)) {
					try {
						renameSync(targetDir, movedDir);
					} catch {
						return failResult(
							{
								code: "IO_FAILED",
								message: `phase restore failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
							},
							"unknown",
						);
					}
				}
				throw error;
			}
		},
	};
}

function computePhaseMarkStale(payload: Record<string, unknown>, paths: StoragePaths, clock: ClockPort): PlannedAction {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const phaseId = requireString(payload.phaseId ?? payload.id, "phaseId", { max: 32 });
	validatePhaseId(phaseId);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const reason = optionalString(payload.reason, "reason", { max: 500 }) ?? "marked stale";
	const markerRel = `${phaseDir.relativePath}/STALE.json`;
	const existingRaw = readManagedTextIfExists(paths, markerRel);
	let existing: Record<string, unknown> | null = null;
	if (existingRaw !== null) {
		const parsed = parseJsonContent<unknown>(existingRaw, markerRel, "STATE_CORRUPT");
		if (!isPlainRecord(parsed)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${markerRel} must contain an object`);
		}
		existing = parsed;
	}
	const logicalMarker = {
		schemaVersion: "pg-stale-1",
		phaseId,
		reason,
		stateHash: baseStateHash,
	};
	const changed =
		existing === null ||
		existing.schemaVersion !== logicalMarker.schemaVersion ||
		existing.phaseId !== logicalMarker.phaseId ||
		existing.reason !== logicalMarker.reason ||
		existing.stateHash !== logicalMarker.stateHash;
	const _marker = { ...logicalMarker, markedAt: nowIso(clock) };
	const previewDigest = digest({
		action: "maintain.phase_mark_stale",
		baseStateHash,
		phaseId,
		markerPath: markerRel,
		existingHash: existingRaw === null ? null : sha256Hex(existingRaw),
		reason,
		changed,
	});
	const previewData = {
		action: "phase_mark_stale",
		phaseId,
		markerPath: markerRel,
		changed,
		marker: logicalMarker,
		stateHash: baseStateHash,
	};
	return {
		action: "phase_mark_stale",
		previewDigest,
		baseStateHash,
		summary: changed
			? `mark phase ${phaseId} stale (${markerRel})`
			: `phase ${phaseId} already marked stale with same reason`,
		changed,
		warnings: ["Stale marker is advisory metadata; it does not change planState or acceptance."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			if (!changed) return okRead({ ...previewData, changed: false });
			const actualMarker = { ...logicalMarker, markedAt: nowIso(c) };
			const write = writeManagedTextFiles(p, [{ relativePath: markerRel, content: formatJson(actualMarker) }], c);
			return okCommitted(
				{
					action: "phase_mark_stale",
					phaseId,
					markerPath: markerRel,
					stateHash: baseStateHash,
					changed: true,
					marker: actualMarker,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Stale marker is advisory metadata; it does not change planState or acceptance."],
			);
		},
	};
}

// ---------------------------------------------------------------------------
// state repair / derive
// ---------------------------------------------------------------------------

function computeStateRepair(paths: StoragePaths, clock: ClockPort): PlannedAction {
	const result = previewStateRepair(paths, { clock });
	if (!result.ok) {
		throw new WorkflowOperationError(result.error.code, result.error.message, result.error.details);
	}
	const preview = result.data;
	const baseStateHash = preview.baseStateHash;
	const syntheticDigest = digest({
		action: "maintain.state_repair",
		baseStateHash,
		needsRepair: preview.needsRepair,
		sourceBackupRef: preview.sourceBackupRef,
		candidateStateHash: preview.candidateStateHash,
	});
	const previewDigest =
		preview.needsRepair && preview.previewDigest !== null ? preview.previewDigest : syntheticDigest;
	const previewData = {
		action: "state_repair",
		path: preview.statePath,
		needsRepair: preview.needsRepair,
		alreadyValid: preview.alreadyValid,
		sourceBackupRef: preview.sourceBackupRef,
		candidateStateHash: preview.candidateStateHash,
		issues: preview.issues,
		backups: preview.backups,
		stateHash: baseStateHash,
	};
	return {
		action: "state_repair",
		previewDigest,
		baseStateHash,
		summary: preview.summary,
		changed: preview.needsRepair,
		warnings: preview.warnings,
		previewData,
		perform: async ({ paths: p, clock: c, actor }) => {
			if (!preview.needsRepair) {
				return okRead(
					{
						...previewData,
						changed: false,
						repaired: false,
					},
					preview.warnings,
				);
			}
			const applied = await applyStateRepair(p, {
				confirm: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					sourceBackupRef: preview.sourceBackupRef,
				},
				actor,
				clock: c,
			});
			if (!applied.ok) return applied;
			return okCommitted(
				{
					action: "state_repair",
					path: preview.statePath,
					repaired: applied.data.repaired,
					changed: applied.data.repaired,
					sourceBackupRef: applied.data.sourceBackupRef,
					stateHash: applied.data.stateHash,
					...(applied.data.backupRef !== undefined ? { backupRef: applied.data.backupRef } : {}),
					needsRepair: preview.needsRepair,
				},
				applied.data.warnings,
			);
		},
	};
}

function buildDerivedView(paths: StoragePaths): Record<string, unknown> {
	const loaded = loadStateOrThrow(paths);
	const state = loaded.state;
	const summaries = listPhases(paths, state);
	if (!summaries.ok) {
		throw new WorkflowOperationError(summaries.error.code, summaries.error.message);
	}
	const reminderCounts = { open: 0, acknowledged: 0, resolved: 0 };
	const reminders = readReminderLedger(paths);
	for (const entry of reminders.entries) reminderCounts[entry.status] += 1;
	const deficiencies = readLedger<DeficiencyEntryShape>(paths, DEFICIENCIES_PATH, DEFICIENCY_LEDGER_SCHEMA_VERSION);
	let conventionsExists = false;
	let contractExists = false;
	try {
		conventionsExists = readManagedTextIfExists(paths, CONVENTIONS_PATH) !== null;
		contractExists = readManagedTextIfExists(paths, CONTRACT_PATH) !== null;
	} catch {
		conventionsExists = false;
		contractExists = false;
	}
	return {
		action: "state_derive",
		schemaVersion: "pg-state-derived-1",
		readOnly: true,
		stateHash: loaded.stateHash,
		project: state.project,
		focus: state.focus,
		phases: summaries.data,
		counts: {
			phases: state.workflow.nodes.length,
			todos: state.todos.length,
			openQuestions: state.openQuestions.length,
			reminders: reminders.entries.length,
			deficiencies: deficiencies.entries.length,
		},
		reminderCounts,
		governance: {
			conventions: { path: CONVENTIONS_PATH, exists: conventionsExists },
			contract: { path: CONTRACT_PATH, exists: contractExists },
			deficiencies: { path: DEFICIENCIES_PATH, exists: deficiencies.exists },
			reminders: { path: REMINDERS_PATH, exists: reminders.exists },
		},
	};
}

function computeStateDerive(paths: StoragePaths): PlannedAction {
	const derived = buildDerivedView(paths);
	const baseStateHash = String(derived.stateHash);
	const previewDigest = digest({ action: "maintain.state_derive", baseStateHash, derived });
	return {
		action: "state_derive",
		previewDigest,
		baseStateHash,
		summary: `derive read-only state view (${(derived.phases as unknown[]).length} phases)`,
		changed: false,
		warnings: ["state_derive is a read-only derived view; it never writes a second state or mirror."],
		previewData: derived,
		perform: async () =>
			okRead(derived, ["state_derive is a read-only derived view; it never writes a second state or mirror."]),
	};
}

// ---------------------------------------------------------------------------
// plan computation dispatch + public preview/apply/inspect
// ---------------------------------------------------------------------------

function computeMaintainPlan(
	action: MaintainAction,
	payload: Record<string, unknown>,
	paths: StoragePaths,
	clock: ClockPort,
): PlannedAction {
	switch (action) {
		case "manage_ignore":
			return computeManageIgnore(payload, paths, clock);
		case "set_conventions":
			return computeSetGovernance("conventions", payload, paths, clock);
		case "set_contract":
			return computeSetGovernance("contract", payload, paths, clock);
		case "record_deficiency":
			return computeRecordDeficiency(payload, paths, clock);
		case "reminder_create":
			return computeReminderCreate(payload, paths, clock);
		case "reminder_ack":
			return computeReminderAck(payload, paths, clock);
		case "reminder_resolve":
			return computeReminderResolve(payload, paths, clock);
		case "phase_remove":
			return computePhaseRemove(payload, paths, clock);
		case "phase_restore":
			return computePhaseRestore(payload, paths, clock);
		case "phase_mark_stale":
			return computePhaseMarkStale(payload, paths, clock);
		case "state_repair":
			return computeStateRepair(paths, clock);
		case "state_derive":
			return computeStateDerive(paths);
	}
}

export function previewMaintain(input: {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly clock?: ClockPort;
}): WorkflowResult<MaintainPreview> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = actionOf(input.action);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const planned = computeMaintainPlan(action, input.payload, paths, clock);
		const data: MaintainPreview = {
			action: planned.action,
			previewDigest: planned.previewDigest,
			baseStateHash: planned.baseStateHash,
			summary: planned.summary,
			changed: planned.changed,
			...(planned.warnings.length > 0 ? { warnings: planned.warnings } : {}),
			data: planned.previewData,
		};
		return okRead(data, planned.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

function requiresLock(action: MaintainAction, planned: PlannedAction): boolean {
	if (action === "state_derive") return false;
	if (!planned.changed) return false;
	return true;
}

export async function applyMaintain(input: {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
}): Promise<WorkflowResult<unknown>> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = actionOf(input.action);
		const clock = input.clock ?? createDefaultClock();
		const confirm = validateConfirm(input.confirm);
		const actor =
			action === "reminder_ack"
				? requireUserOrOwner(input.actor, action, { allowAi: true })
				: requireUserOrOwner(input.actor, action);
		const paths = resolveStoragePaths(input.projectRoot);
		const planned = computeMaintainPlan(action, input.payload, paths, clock);
		if (confirm.baseStateHash !== planned.baseStateHash) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"confirmation baseStateHash does not match current state/repair baseline",
				{
					expected: planned.baseStateHash,
					actual: confirm.baseStateHash,
				},
			);
		}
		if (confirm.previewDigest !== planned.previewDigest) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"confirmation previewDigest does not match current maintain preview",
				{
					expected: planned.previewDigest,
					actual: confirm.previewDigest,
				},
			);
		}
		if (!requiresLock(action, planned) || action === "state_repair") {
			return planned.perform({ paths, clock, actor, confirm });
		}
		return await withProjectLock(
			paths,
			`maintain.${action}`,
			async () => {
				const fresh = computeMaintainPlan(action, input.payload, paths, clock);
				if (fresh.baseStateHash !== confirm.baseStateHash) {
					throw new WorkflowOperationError("CONFLICT", "state changed after confirmation; baseStateHash mismatch");
				}
				if (fresh.previewDigest !== confirm.previewDigest) {
					throw new WorkflowOperationError(
						"CONFLICT",
						"state/files changed after confirmation; previewDigest mismatch",
					);
				}
				if (!fresh.changed) {
					return okRead(fresh.previewData, fresh.warnings);
				}
				return await fresh.perform({ paths, clock, actor, confirm });
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// read-only inspect targets: conventions / deficiencies / reminders
// ---------------------------------------------------------------------------

export function inspectMaintain(input: {
	readonly projectRoot: string;
	readonly target: string;
	readonly payload: Record<string, unknown>;
}): WorkflowResult<unknown> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const payload = input.payload;
		const filterId = optionalString(payload.id ?? payload.reminderId, "id", { max: 128 });
		const filterPhase = optionalString(payload.phaseId, "phaseId", { max: 32 });
		if (input.target === "conventions") {
			const conventionsRaw = readManagedTextIfExists(paths, CONVENTIONS_PATH);
			const contractRaw = readManagedTextIfExists(paths, CONTRACT_PATH);
			const conventions =
				conventionsRaw === null
					? null
					: parseJsonContent<unknown>(conventionsRaw, CONVENTIONS_PATH, "STATE_CORRUPT");
			const contract =
				contractRaw === null ? null : parseJsonContent<unknown>(contractRaw, CONTRACT_PATH, "STATE_CORRUPT");
			return okRead({
				target: "conventions",
				path: CONVENTIONS_PATH,
				exists: conventionsRaw !== null,
				content: conventions,
				conventions,
				validation: { ok: conventions !== null, errors: conventions === null ? ["not configured"] : [] },
				contract: {
					path: CONTRACT_PATH,
					exists: contractRaw !== null,
					content: contract,
				},
			});
		}
		if (input.target === "deficiencies") {
			const ledger = readLedger<DeficiencyEntryShape>(paths, DEFICIENCIES_PATH, DEFICIENCY_LEDGER_SCHEMA_VERSION);
			let entries = [...ledger.entries];
			if (filterId !== undefined) entries = entries.filter((entry) => entry.id === filterId);
			if (filterPhase !== undefined) entries = entries.filter((entry) => entry.phaseId === filterPhase);
			const query = optionalString(payload.query, "query", { max: 200 });
			if (query !== undefined) {
				const needle = query.toLowerCase();
				entries = entries.filter((entry) => JSON.stringify(entry).toLowerCase().includes(needle));
			}
			return okRead({
				target: "deficiencies",
				path: DEFICIENCIES_PATH,
				exists: ledger.exists,
				schemaVersion: DEFICIENCY_LEDGER_SCHEMA_VERSION,
				entries,
				total: entries.length,
				warnings: ["Deficiency ledger is a retrospective note; it is not evidence or acceptance."],
			});
		}
		if (input.target === "reminders") {
			const ledger = readReminderLedger(paths);
			let entries = [...ledger.entries];
			if (filterId !== undefined) entries = entries.filter((entry) => entry.id === filterId);
			if (filterPhase !== undefined) entries = entries.filter((entry) => entry.phaseId === filterPhase);
			const status = optionalString(payload.status, "status", { max: 32 });
			if (status !== undefined) entries = entries.filter((entry) => entry.status === status);
			return okRead({
				target: "reminders",
				path: REMINDERS_PATH,
				exists: ledger.exists,
				schemaVersion: REMINDER_LEDGER_SCHEMA_VERSION,
				entries,
				total: entries.length,
				warnings: ["Reminders are human-controlled; acknowledgement never auto-resolves."],
			});
		}
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported maintain inspect target: ${input.target}`);
	} catch (error) {
		return failFromError(error);
	}
}
