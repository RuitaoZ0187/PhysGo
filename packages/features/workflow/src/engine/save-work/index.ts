// W02.2/W02.3 explicit Save Work receipts. Receipts are event entries in
// CONTEXT.md (with hidden machine markers for idempotent re-save and reopen
// history); current unresolved receipts are mirrored into state.json
// openQuestions. This module is pure and never touches the filesystem.

import { createHash } from "node:crypto";
import { WorkflowOperationError } from "../contracts/ports.ts";

export const SAVE_WORK_RECORD_KINDS = [
	"work",
	"task",
	"subagent",
	"background",
	"decision",
	"result",
	"plan",
	"discuss",
	"review",
	"file",
] as const;
export type SaveWorkRecordKind = (typeof SAVE_WORK_RECORD_KINDS)[number];

export const SAVE_WORK_RECORD_STATUSES = [
	"completed",
	"unknown",
	"withdrawn",
	"late",
	"running",
	"rejected",
	"blocked",
	"failed",
	"pending",
	"resolved",
	"adopted",
] as const;
export type SaveWorkRecordStatus = (typeof SAVE_WORK_RECORD_STATUSES)[number];

export interface SaveWorkRecordInput {
	readonly id: string;
	readonly kind: SaveWorkRecordKind;
	readonly status: SaveWorkRecordStatus;
	readonly summary: string;
	readonly version?: string | number;
	readonly refs?: readonly string[];
	readonly at?: string;
	readonly phaseId?: string;
	readonly source?: string;
}

export interface SaveWorkReceipt {
	readonly schema: "pg-save-work-1";
	readonly id: string;
	readonly kind: SaveWorkRecordKind;
	readonly status: SaveWorkRecordStatus;
	readonly summary: string;
	readonly version?: string | number;
	readonly refs: readonly string[];
	readonly at: string;
	readonly fingerprint: string;
	readonly phaseId?: string;
	readonly source?: string;
}

const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
function decisionEvent(record: SaveWorkRecordInput) {
	return (record.kind === "decision" || record.kind === "result") &&
		record.source?.startsWith("user:") &&
		record.source.length > 5
		? record.source
		: undefined;
}
const MARKER_PREFIX = "<!-- wf:save-work ";
export const SAVE_WORK_SECTION_HEADING = "## Save Work records";

function clean(text: string, max: number): string {
	const normalized = text
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/<!--|-->/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function safeRef(ref: unknown): string | undefined {
	if (typeof ref !== "string") return undefined;
	const value = ref.trim();
	if (value.length === 0 || value.length > 500 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
	return value;
}

function normalizeStringNumber(value: string | number | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "string" && value.trim().length > 0 && value.length <= 120) return value.trim();
	return undefined;
}

export function normalizeSaveWorkRecord(raw: SaveWorkRecordInput, fallbackAt: string): SaveWorkRecordInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("save-work record must be an object");
	if (typeof raw.id !== "string" || !RECORD_ID_PATTERN.test(raw.id))
		throw new Error("save-work record id must match [A-Za-z0-9][A-Za-z0-9._:-]{0,79}");
	if (!SAVE_WORK_RECORD_KINDS.includes(raw.kind)) throw new Error("invalid save-work record kind");
	if (!SAVE_WORK_RECORD_STATUSES.includes(raw.status)) throw new Error("invalid save-work record status");
	if (typeof raw.summary !== "string" || raw.summary.trim().length === 0 || raw.summary.length > 1000)
		throw new Error("save-work record summary must be 1..1000 characters");
	const refs: string[] = [];
	for (const item of raw.refs ?? []) {
		const ref = safeRef(item);
		if (!ref) throw new Error("invalid save-work record ref");
		if (!refs.includes(ref)) refs.push(ref);
		if (refs.length > 32) throw new Error("save-work record has more than 32 refs");
	}
	const version = normalizeStringNumber(raw.version);
	const at = typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) ? raw.at : fallbackAt;
	if (typeof raw.at === "string" && raw.at !== at) throw new Error("invalid save-work record timestamp");
	if (
		raw.phaseId !== undefined &&
		(typeof raw.phaseId !== "string" || !/^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?$/.test(raw.phaseId))
	)
		throw new Error("invalid save-work phaseId");
	const phaseId = raw.phaseId;
	const source =
		typeof raw.source === "string" && raw.source.trim().length > 0 && raw.source.length <= 120
			? raw.source.trim()
			: undefined;
	return {
		id: raw.id,
		kind: raw.kind,
		status: raw.status,
		summary: clean(raw.summary, 1000),
		...(version === undefined ? {} : { version }),
		...(refs.length === 0 ? {} : { refs }),
		at,
		...(phaseId === undefined ? {} : { phaseId }),
		...(source === undefined ? {} : { source }),
	};
}

export function saveWorkFingerprint(record: SaveWorkRecordInput): string {
	const normalized = normalizeSaveWorkRecord(
		{ ...record, at: "1970-01-01T00:00:00.000Z" },
		"1970-01-01T00:00:00.000Z",
	);
	const canonical = JSON.stringify({
		id: normalized.id,
		kind: normalized.kind,
		status: normalized.status,
		summary: normalized.summary,
		version: normalized.version ?? null,
		refs: normalized.refs ?? [],
		phaseId: normalized.phaseId ?? null,
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export function toSaveWorkReceipt(record: SaveWorkRecordInput): SaveWorkReceipt {
	const normalized = normalizeSaveWorkRecord(record, record.at ?? new Date().toISOString());
	return {
		schema: "pg-save-work-1",
		id: normalized.id,
		kind: normalized.kind,
		status: normalized.status,
		summary: normalized.summary,
		...(normalized.version === undefined ? {} : { version: normalized.version }),
		refs: normalized.refs ?? [],
		at: normalized.at!,
		fingerprint: saveWorkFingerprint(normalized),
		...(normalized.phaseId === undefined ? {} : { phaseId: normalized.phaseId }),
		...(normalized.source === undefined ? {} : { source: normalized.source }),
	};
}

export function encodeSaveWorkMarker(receipt: SaveWorkReceipt): string {
	// HTML comments terminate at "-->" and opening markers can appear in user data;
	// escape angle brackets inside JSON without changing parsed values or fingerprints.
	return JSON.stringify(receipt).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

// Formal D/R numbers restart in every phase. Keep legacy standalone ids readable.
function receiptKey(record: SaveWorkRecordInput): string {
	return record.phaseId && (record.kind === "decision" || record.kind === "result")
		? record.phaseId + "/" + record.id
		: record.id;
}

function versionNumber(v: string | number | undefined) {
	const match = /^v?(\d+)$/i.exec(String(v));
	return match ? BigInt(match[1]) : undefined;
}

export function parseSaveWorkReceipts(context: string): {
	receipts: SaveWorkReceipt[];
	latest: Record<string, SaveWorkReceipt>;
	history: Record<string, SaveWorkReceipt[]>;
	errors: string[];
} {
	const receipts: SaveWorkReceipt[] = [];
	const latest: Record<string, SaveWorkReceipt> = Object.create(null);
	const history: Record<string, SaveWorkReceipt[]> = Object.create(null);
	const errors: string[] = [];
	const lines = context.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		const start = line.indexOf(MARKER_PREFIX);
		if (start < 0) continue;
		const end = line.indexOf("-->", start + MARKER_PREFIX.length);
		if (end < 0) {
			errors.push(`line ${index + 1}: unterminated save-work marker`);
			continue;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(line.slice(start + MARKER_PREFIX.length, end));
		} catch {
			errors.push(`line ${index + 1}: invalid save-work marker JSON`);
			continue;
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			errors.push(`line ${index + 1}: save-work marker must be an object`);
			continue;
		}
		const item = raw as Partial<SaveWorkReceipt>;
		if (item.schema !== "pg-save-work-1" || typeof item.id !== "string" || typeof item.fingerprint !== "string") {
			errors.push(`line ${index + 1}: invalid save-work marker schema`);
			continue;
		}
		try {
			const normalized = normalizeSaveWorkRecord(
				{
					id: item.id,
					kind: item.kind as SaveWorkRecordKind,
					status: item.status as SaveWorkRecordStatus,
					summary: String(item.summary ?? ""),
					...(item.version === undefined ? {} : { version: item.version }),
					...(Array.isArray(item.refs) ? { refs: item.refs.map(String) } : {}),
					at: String(item.at ?? ""),
					...(typeof item.phaseId === "string" ? { phaseId: item.phaseId } : {}),
					...(typeof item.source === "string" ? { source: item.source } : {}),
				},
				String(item.at ?? ""),
			);
			const receipt: SaveWorkReceipt = {
				schema: "pg-save-work-1",
				id: normalized.id,
				kind: normalized.kind,
				status: normalized.status,
				summary: normalized.summary,
				...(normalized.version === undefined ? {} : { version: normalized.version }),
				refs: normalized.refs ?? [],
				at: normalized.at!,
				fingerprint: item.fingerprint,
				...(normalized.phaseId === undefined ? {} : { phaseId: normalized.phaseId }),
				...(normalized.source === undefined ? {} : { source: normalized.source }),
			};
			if (receipt.fingerprint !== saveWorkFingerprint(normalized)) {
				errors.push(`line ${index + 1}: save-work fingerprint mismatch for ${receipt.id}`);
				continue;
			}
			receipts.push(receipt);
			const key = receiptKey(receipt);
			latest[key] = receipt;
			const rows = history[key] ?? [];
			rows.push(receipt);
			history[key] = rows;
		} catch (error) {
			errors.push(`line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { receipts, latest, history, errors };
}

function receiptRow(receipt: SaveWorkReceipt): string {
	const origin = receipt.source ? " · " + clean(receipt.source, 120) : "";
	const refs = receipt.refs.length > 0 ? ` (refs: ${receipt.refs.join(", ")})` : "";
	return `- ${receipt.at} · ${receipt.kind} \`${receipt.id}\` [${receipt.status}] ${receipt.summary}${origin}${refs} ${MARKER_PREFIX}${encodeSaveWorkMarker(receipt)} -->`;
}

export function mergeSaveWorkContext(
	existingContext: string,
	rawRecords: readonly SaveWorkRecordInput[],
	now: string,
): {
	content: string;
	appended: SaveWorkRecordInput[];
	changed: Array<{ previous: SaveWorkReceipt; record: SaveWorkRecordInput; receipt: SaveWorkReceipt }>;
	skipped: SaveWorkRecordInput[];
	receipts: SaveWorkReceipt[];
	latest: Record<string, SaveWorkReceipt>;
	errors: string[];
} {
	const parsed = parseSaveWorkReceipts(existingContext);
	const records = rawRecords.map((record) => normalizeSaveWorkRecord(record, now));
	const appended: SaveWorkRecordInput[] = [];
	const changed: Array<{ previous: SaveWorkReceipt; record: SaveWorkRecordInput; receipt: SaveWorkReceipt }> = [];
	const skipped: SaveWorkRecordInput[] = [];
	const lines: string[] = [];
	const latestNow = new Map(Object.entries(parsed.latest));
	const seen = new Map<string, SaveWorkRecordInput[]>();
	const events = new Map<string, SaveWorkReceipt[]>();
	let phase: string | undefined;
	for (const record of records) {
		const fingerprint = saveWorkFingerprint(record);
		const key = receiptKey(record);
		const previous = latestNow.get(key);
		if (previous && previous.kind !== record.kind)
			throw new WorkflowOperationError("CONFLICT", "Save Work record kind changed for " + key);
		if (previous && previous.fingerprint === fingerprint && decisionEvent(record) === decisionEvent(previous)) {
			skipped.push(record);
			continue;
		}
		const history = events.get(key) ?? [...(parsed.history[key] ?? [])];
		const event = decisionEvent(record);
		const prior = seen.get(key) ?? [];
		if (event) {
			const found = history.find((item) => decisionEvent(item) === event);
			if (found) {
				const same = saveWorkFingerprint({ ...record, version: found.version }) === found.fingerprint;
				const suffix = records.filter((item) => receiptKey(item) === key);
				const last = suffix.at(-1);
				if (
					same &&
					(previous === found ||
						(last &&
							decisionEvent(last) === previous?.source &&
							suffix.every(
								(item, i) => decisionEvent(item) === history[history.length - suffix.length + i]?.source,
							)))
				) {
					skipped.push(record);
					continue;
				}
				throw new WorkflowOperationError("CONFLICT", "Superseded or changed user event for " + key);
			}
		}
		if (prior.length && (!event || !prior.every(decisionEvent)))
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"conflicting duplicate save-work record id in one call: " + record.id,
			);
		seen.set(key, [...prior, record]);
		const was = versionNumber(previous?.version);
		const next = versionNumber(record.version);
		const reactivating =
			["withdrawn", "rejected"].includes(history.findLast(isDefinitive)?.status ?? "") &&
			["completed", "resolved", "adopted"].includes(record.status);
		if (
			previous &&
			((was !== undefined && (next === undefined ? !event : next < was)) ||
				(!event &&
					(history.some((item) => item.fingerprint === fingerprint) ||
						(reactivating &&
							(next === undefined || (previous.version !== undefined && (was === undefined || next <= was)))))))
		)
			throw new WorkflowOperationError(
				"CONFLICT",
				"Stale or conflicting version for " +
					key +
					". Review the current receipt and identify the new user instruction.",
			);
		const receipt = toSaveWorkReceipt({
			...record,
			...(event && next === undefined ? { version: String((was ?? 0n) + 1n) } : {}),
			at: record.at ?? now,
		});
		history.push(receipt);
		events.set(key, history);
		if (record.phaseId && record.phaseId !== phase) lines.push("### Phase " + record.phaseId);
		phase = record.phaseId;
		lines.push(receiptRow(receipt));
		latestNow.set(key, receipt);
		if (previous) changed.push({ previous, record, receipt });
		else appended.push(record);
	}
	if (lines.length === 0) {
		return {
			content: existingContext,
			appended,
			changed,
			skipped,
			receipts: parsed.receipts,
			latest: parsed.latest,
			errors: parsed.errors,
		};
	}
	const base = existingContext.replace(/\s+$/, "");
	const heading = existingContext.split(/\r?\n/).some((line) => line.trim() === SAVE_WORK_SECTION_HEADING);
	const insertion = heading ? lines.join("\n") : `${SAVE_WORK_SECTION_HEADING}\n\n${lines.join("\n")}`;
	const content = base.length === 0 ? `${insertion}\n` : `${base}\n\n${insertion}\n`;
	const reparsed = parseSaveWorkReceipts(content);
	return {
		content,
		appended,
		changed,
		skipped,
		receipts: reparsed.receipts,
		latest: reparsed.latest,
		errors: [...parsed.errors, ...reparsed.errors],
	};
}

export const SAVE_WORK_OPEN_STATUSES: ReadonlySet<SaveWorkRecordStatus> = new Set([
	"unknown",
	"running",
	"pending",
	"late",
	"rejected",
	"blocked",
	"failed",
]);

function isDefinitive(record: SaveWorkReceipt) {
	return ["withdrawn", "rejected", "completed", "resolved", "adopted"].includes(record.status);
}

export function latestWithdrawnDecisionIds(context: string, phaseId: string): ReadonlySet<string> {
	const parsed = parseSaveWorkReceipts(context);
	const withdrawn = new Set<string>();
	for (const [key, history] of Object.entries(parsed.history)) {
		const receipt = history.findLast(isDefinitive);
		if (receipt?.kind !== "decision" || (receipt.phaseId && receipt.phaseId !== phaseId)) continue;
		// A later explicit decision for this phase supersedes an old, unscoped receipt.
		if (!receipt.phaseId && parsed.history[phaseId + "/" + key]?.some(isDefinitive)) continue;
		if (receipt.status === "withdrawn" || receipt.status === "rejected") withdrawn.add(receipt.id);
	}
	return withdrawn;
}
