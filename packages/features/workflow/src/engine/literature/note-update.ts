// W04 literature action `note_update`: append a section note into an existing
// reference's references/<key>/notes.md (five-column reading notes) with
// preview/confirm/apply, idempotence and optional expectedExistingHash guard.
//
// Boundaries:
// - Offline local files only; notes are never evidence.
// - Missing reference / bad section => INVALID_INPUT zero writes.
// - expectedExistingHash mismatch => CONFLICT zero writes.
// - Existing handwritten bytes are preserved; repeated identical update is a
//   no-op (changed=false, zero writes).

import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import { finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import { lookupReference } from "../references/index.ts";
import {
	defaultReferenceNotesContent,
	mergeReferenceNotes,
	normalizeReferenceNoteContent,
	normalizeReferenceNoteSection,
	parseReferenceNotes,
} from "../references/notes.ts";

import { fail, failFromError, okCommitted, okRead } from "../result.ts";

import { appendRecentActivity, computeDigest, loadStateOrThrow, withUpdatedAt } from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";

import type { StoragePaths } from "../storage/index.ts";

type PlainRecord = Record<string, unknown>;

export const NOTE_UPDATE_SCHEMA_VERSION = "pg-reference-note-update-1" as const;

export interface PreparedNoteUpdate {
	readonly action: "note_update";
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly apply: (confirm: ConfirmBinding, actor: WorkflowActor) => Promise<WorkflowResult<unknown>>;
}

interface NoteUpdateBaseline {
	readonly key: string;
	readonly targetPath: string;
	readonly content: string;
	readonly changed: boolean;
	readonly existingHash: string | null;
	readonly contentHash: string;
	readonly notesState: ReturnType<typeof parseReferenceNotes>;
	readonly fileWrites: readonly { readonly relativePath: string; readonly content: string }[];
	readonly upcomingState: import("../contracts/state.ts").PgStateV1;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
}

function parseKey(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "note_update requires a non-empty key", { field: "key" });
	}
	const key = value.trim();
	if (/[\u0000-\u001f\u007f]/.test(key)) {
		throw new WorkflowOperationError("INVALID_INPUT", "key must not contain control characters", { field: "key" });
	}
	return key;
}

function parseExpectedHash(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length === 0 || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "expectedExistingHash must be a bounded non-empty string", {
			field: "expectedExistingHash",
		});
	}
	return value;
}

function computeBaseline(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): NoteUpdateBaseline {
	const key = parseKey(input.payload.key);
	const section = normalizeReferenceNoteSection(input.payload.section, "section");
	const content = normalizeReferenceNoteContent(input.payload.content, "content");
	const expectedExistingHash = parseExpectedHash(input.payload.expectedExistingHash);
	const loaded = loadStateOrThrow(input.paths);
	const lookup = lookupReference(input.paths, { key }, { includeContents: true });
	if (!lookup.ok) {
		throw new WorkflowOperationError(lookup.error.code, lookup.error.message, lookup.error.details);
	}
	if (!lookup.data.found || lookup.data.bibEntry === null || lookup.data.entry === null) {
		throw new WorkflowOperationError("INVALID_INPUT", `reference not found: ${key}`, { key });
	}
	const entry = lookup.data.entry;
	const existingNotes = lookup.data.entry.notes ?? null;
	const merged = mergeReferenceNotes({
		existing: existingNotes,
		updates: [
			{
				section,
				content,
				...(expectedExistingHash !== undefined ? { expectedExistingHash } : {}),
			},
		],
		defaultContent: defaultReferenceNotesContent(entry),
		acceptedExistingHashes: [entry.existingHash],
	});
	const targetPath = `references/${key}/notes.md`;
	const now = input.clock.now();
	let upcomingState = loaded.state;
	if (merged.changed) {
		const summary = `reference notes updated: ${key} (${section})`.slice(0, 300);
		upcomingState = withUpdatedAt(
			appendRecentActivity(
				loaded.state,
				{
					kind: "note",
					summary,
					ref: targetPath,
				},
				now,
			),
			now,
		);
		const validation = validatePgStateV1(upcomingState);
		if (!validation.ok) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				"reference notes update candidate state failed validation",
				{
					errors: validation.errors,
				},
			);
		}
	}
	const previewDigest = computeDigest({
		op: "literature.note_update.preview-v1",
		baseStateHash: loaded.stateHash,
		key,
		section,
		content,
		expectedExistingHash: expectedExistingHash ?? null,
		existingHash: merged.existingHash,
		contentHash: merged.contentHash,
		changed: merged.changed,
	});
	const summary = merged.changed
		? `${existingNotes === null ? "create" : "update"} reference notes ${targetPath} (${section})`
		: `reference notes ${targetPath} unchanged (idempotent, section ${section})`;
	return {
		key,
		targetPath,
		content: merged.content,
		changed: merged.changed,
		existingHash: merged.existingHash,
		contentHash: merged.contentHash,
		notesState: parseReferenceNotes(merged.content),
		fileWrites: merged.changed ? [{ relativePath: targetPath, content: merged.content }] : [],
		upcomingState,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary,
	};
}

export function prepareNoteUpdate(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): PreparedNoteUpdate {
	const baseline = computeBaseline(input);
	return {
		action: "note_update",
		previewDigest: baseline.previewDigest,
		baseStateHash: baseline.baseStateHash,
		summary: baseline.summary,
		apply: async (confirm, actor) => {
			try {
				const fresh = computeBaseline(input);
				if (confirm.baseStateHash !== fresh.baseStateHash) {
					return fail("CONFLICT", "confirmation baseStateHash does not match current state", {
						currentStateHash: fresh.baseStateHash,
					});
				}
				if (confirm.previewDigest !== fresh.previewDigest) {
					return fail("CONFLICT", "confirmation previewDigest does not match current reference notes preview", {
						currentPreviewDigest: fresh.previewDigest,
					});
				}
				if (!fresh.changed) {
					return okRead(
						{
							action: "note_update",
							key: fresh.key,
							notesPath: fresh.targetPath,
							changed: false,
							existingHash: fresh.existingHash,
							contentHash: fresh.contentHash,
							notesState: fresh.notesState,
							notesAreNotEvidence: true,
							acceptance: false,
							warnings: ["reference notes content is unchanged"],
						},
						["reference notes content is unchanged"],
					);
				}
				const preview: PreviewBase = {
					previewDigest: fresh.previewDigest,
					baseStateHash: fresh.baseStateHash,
					summary: fresh.summary,
					upcomingState: fresh.upcomingState,
					fileWrites: fresh.fileWrites,
				};
				const write = await finishApplyWithState({
					paths: input.paths,
					clock: input.clock,
					preview,
					actor,
					op: "literature.note_update",
					baseStateHash: fresh.baseStateHash,
					recheckPreview: () => {
						const latest = computeBaseline(input);
						return { previewDigest: latest.previewDigest, baseStateHash: latest.baseStateHash };
					},
				});
				if (!write.ok) return write;
				return okCommitted(
					{
						action: "note_update",
						key: fresh.key,
						notesPath: fresh.targetPath,
						changed: true,
						existingHash: fresh.existingHash,
						contentHash: fresh.contentHash,
						notesState: fresh.notesState,
						readBackOk: true,
						notesAreNotEvidence: true,
						acceptance: false,
						...(write.data.backupRef !== undefined ? { backupRef: write.data.backupRef } : {}),
					},
					write.warnings,
				);
			} catch (error) {
				return failFromError(error);
			}
		},
	};
}
