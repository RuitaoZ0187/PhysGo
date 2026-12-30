// Phase-level DISCUSSION records (P0): thin append-only markdown index.
// Entries are never deleted/overwritten; supersede/reopen link to old IDs.
// Discussion entries are NOT evidence, approval, or acceptance.

import { WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync } from "../files.ts";

import { resolvePathInsideRoot, type StoragePaths } from "../storage/index.ts";

export const DISCUSSION_STATUSES = ["open", "decided", "deferred", "superseded", "reopened", "rejected"] as const;

export type DiscussionStatus = (typeof DISCUSSION_STATUSES)[number];

const TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

const ID_PATTERN = /^D([1-9][0-9]*)$/;

const HEADING_PATTERN = /^##\s+(D[1-9][0-9]*)\s+\|\s+([^|]+?)\s+\|\s+([^|]+?)\s+\|\s+([^|]+?)\s+\|\s+([^|]+?)\s*$/;

export interface DiscussionEntry {
	readonly id: string;
	readonly number: number;
	readonly at: string;
	readonly type: string;
	readonly status: DiscussionStatus;
	readonly actor: string;
	readonly summary: string;
	readonly refs: readonly string[];
	readonly supersedes: string | null;
	readonly reopens: string | null;
	readonly raw: string | null;
	readonly reason: string | null;
	readonly scope: string | null;
	readonly reconsiderIf: string | null;
}

export interface DiscussionAppendInput {
	readonly type: string;
	readonly status: DiscussionStatus;
	readonly summary: string;
	readonly actor?: string;
	readonly refs?: readonly string[];
	readonly supersedes?: string | null;
	readonly reopens?: string | null;
	readonly raw?: string | null;
	readonly reason?: string | null;
	readonly scope?: string | null;
	readonly reconsiderIf?: string | null;
	readonly at?: string;
}

export interface EffectiveDiscussionEntry extends DiscussionEntry {
	readonly effectiveStatus: DiscussionStatus;
	readonly supersededBy: string | null;
	readonly reopenedBy: string | null;
}

export function discussionRelativePath(phaseDirRelative: string, phaseId: string): string {
	return `${phaseDirRelative}/${phaseId}-DISCUSSION.md`;
}

export function discussionMaxChars(): number {
	return 512 * 1024;
}

export function verifyDiscussionRawPointer(paths: StoragePaths, raw: string | null): void {
	if (raw === null) return;
	if (typeof raw !== "string" || raw.length === 0 || raw.includes("\u0000") || raw.includes("\\")) {
		throw new WorkflowOperationError("INVALID_INPUT", "discussion raw pointer must be a safe relative path");
	}
	if (raw.startsWith("/") || raw.includes("://") || raw.split("/").includes("..")) {
		throw new WorkflowOperationError("PATH_DENIED", "discussion raw pointer must stay inside the project");
	}
	const resolved = resolvePathInsideRoot(paths.projectRoot, raw, { allowMissing: true });
	if (!existsSync(resolved.absolutePath)) {
		throw new WorkflowOperationError("NOT_FOUND", `discussion raw pointer target does not exist: ${raw}`);
	}
}

export function parseDiscussionEntries(content: string | null): readonly DiscussionEntry[] {
	if (content === null || content.trim().length === 0) return [];
	if (content.includes("\u0000")) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "DISCUSSION file contains NUL");
	}
	const lines = content.split(/\r?\n/);
	const entries: DiscussionEntry[] = [];
	const seen = new Set<string>();
	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		const heading = HEADING_PATTERN.exec(line);
		if (!/^##\s+/.test(line)) {
			index += 1;
			continue;
		}
		if (!heading) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`malformed DISCUSSION entry heading: ${line.slice(0, 100)}`,
			);
		}
		const id = heading[1];
		const idMatch = ID_PATTERN.exec(id);
		if (!idMatch) throw new WorkflowOperationError("SCHEMA_INVALID", `invalid discussion id: ${id}`);
		if (seen.has(id)) throw new WorkflowOperationError("SCHEMA_INVALID", `duplicate discussion id: ${id}`);
		seen.add(id);
		const at = heading[2].trim();
		const type = heading[3].trim();
		const rawStatus = heading[4].trim();
		const actor = heading[5].trim();
		if (!TYPE_PATTERN.test(type))
			throw new WorkflowOperationError("SCHEMA_INVALID", `invalid discussion type: ${type}`);
		if (!(DISCUSSION_STATUSES as readonly string[]).includes(rawStatus)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `invalid discussion status: ${rawStatus}`);
		}
		if (!/^[a-zA-Z0-9_-]{1,32}$/.test(actor)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `invalid discussion actor: ${actor}`);
		}
		index += 1;
		const bodyLines: string[] = [];
		while (index < lines.length && !/^##\s+/.test(lines[index])) {
			bodyLines.push(lines[index]);
			index += 1;
		}
		const refs: string[] = [];
		let supersedes: string | null = null;
		let reopens: string | null = null;
		let raw: string | null = null;
		let reason: string | null = null;
		let scope: string | null = null;
		let reconsiderIf: string | null = null;
		let summary = "";
		for (const bodyLine of bodyLines) {
			const trimmed = bodyLine.trim();
			if (trimmed.length === 0) continue;
			const summaryMatch = /^Summary:\s*(.*)$/i.exec(trimmed);
			if (summaryMatch) {
				summary = summaryMatch[1].trim();
				continue;
			}
			const meta = /^-\s+([a-z][a-z0-9_-]*):\s*(.*)$/i.exec(trimmed);
			if (meta) {
				const key = meta[1].toLowerCase();
				const value = meta[2].trim();
				if (key === "refs") {
					refs.push(
						...value
							.split(",")
							.map((item) => item.trim())
							.filter((item) => item.length > 0),
					);
				} else if (key === "supersedes" && value.length > 0) {
					supersedes = value;
				} else if (key === "reopens" && value.length > 0) {
					reopens = value;
				} else if (key === "raw" && value.length > 0) {
					raw = value;
				} else if (key === "reason" && value.length > 0) {
					reason = value;
				} else if (key === "scope" && value.length > 0) {
					scope = value;
				} else if ((key === "reconsider_if" || key === "reconsider-if") && value.length > 0) {
					reconsiderIf = value;
				}
				continue;
			}
			if (summary.length === 0) summary = trimmed;
		}
		if (summary.length === 0) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `discussion entry ${id} has empty summary`);
		}
		entries.push({
			id,
			number: Number(idMatch[1]),
			at,
			type,
			status: rawStatus as DiscussionStatus,
			actor,
			summary,
			refs,
			supersedes,
			reopens,
			raw,
			reason,
			scope,
			reconsiderIf,
		});
	}
	return entries;
}

export function nextDiscussionId(entries: readonly DiscussionEntry[]): string {
	const max = entries.reduce((acc, entry) => Math.max(acc, entry.number), 0);
	return `D${max + 1}`;
}

export function renderDiscussionEntry(entry: DiscussionEntry): string {
	const lines: string[] = [
		`## ${entry.id} | ${entry.at} | ${entry.type} | ${entry.status} | ${entry.actor}`,
		`Summary: ${entry.summary.replace(/\s+/g, " ").trim()}`,
	];
	if (entry.refs.length > 0) lines.push(`- refs: ${entry.refs.join(", ")}`);
	if (entry.supersedes) lines.push(`- supersedes: ${entry.supersedes}`);
	if (entry.reopens) lines.push(`- reopens: ${entry.reopens}`);
	if (entry.raw) lines.push(`- raw: ${entry.raw}`);
	if (entry.reason) lines.push(`- reason: ${entry.reason.replace(/\s+/g, " ").trim()}`);
	if (entry.scope) lines.push(`- scope: ${entry.scope.replace(/\s+/g, " ").trim()}`);
	if (entry.reconsiderIf) lines.push(`- reconsider_if: ${entry.reconsiderIf.replace(/\s+/g, " ").trim()}`);
	return lines.join("\n");
}

export function appendDiscussionContent(
	content: string | null,
	input: DiscussionAppendInput,
	options: { readonly id?: string; readonly at?: string } = {},
): { readonly content: string; readonly entry: DiscussionEntry } {
	const existing = content ?? "";
	const entries = parseDiscussionEntries(content);
	const id = options.id ?? nextDiscussionId(entries);
	const at = input.at ?? options.at ?? new Date().toISOString();
	if (!TYPE_PATTERN.test(input.type)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid discussion type: ${input.type}`);
	}
	if (!(DISCUSSION_STATUSES as readonly string[]).includes(input.status)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid discussion status: ${input.status}`);
	}
	if (typeof input.summary !== "string" || input.summary.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "discussion summary must be non-empty");
	}
	if (input.summary.length > 2000)
		throw new WorkflowOperationError("INVALID_INPUT", "discussion summary exceeds 2000 chars");
	const actor = input.actor ?? "user";
	if (!/^[a-zA-Z0-9_-]{1,32}$/.test(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", "invalid discussion actor");
	}
	const refs = [...new Set((input.refs ?? []).map((item) => String(item).trim()).filter((item) => item.length > 0))];
	for (const ref of refs) {
		if (ref.includes("\u0000") || ref.includes("\n") || ref.length > 500) {
			throw new WorkflowOperationError("INVALID_INPUT", "invalid discussion ref");
		}
	}
	for (const linked of [input.supersedes ?? null, input.reopens ?? null]) {
		if (linked !== null && !ID_PATTERN.test(linked)) {
			throw new WorkflowOperationError("INVALID_INPUT", `invalid discussion link: ${linked}`);
		}
		if (linked !== null && !entries.some((entry) => entry.id === linked)) {
			throw new WorkflowOperationError("NOT_FOUND", `discussion link target not found: ${linked}`);
		}
	}
	const entry: DiscussionEntry = {
		id,
		number: Number(ID_PATTERN.exec(id)?.[1] ?? 0),
		at,
		type: input.type,
		status: input.status,
		actor,
		summary: input.summary.trim(),
		refs,
		supersedes: input.supersedes ?? null,
		reopens: input.reopens ?? null,
		raw: input.raw ?? null,
		reason: input.reason?.trim() || null,
		scope: input.scope?.trim() || null,
		reconsiderIf: input.reconsiderIf?.trim() || null,
	};
	const block = renderDiscussionEntry(entry);
	const base =
		existing.length === 0
			? `# DISCUSSION\n\n> Discussion entries are not evidence, acceptance, or approval.\n`
			: existing;
	const separator = base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
	const next = `${base}${separator}${block}\n`;
	if (next.length > discussionMaxChars()) {
		throw new WorkflowOperationError("INVALID_INPUT", "DISCUSSION file exceeds size limit");
	}
	return { content: next, entry };
}

export function effectiveDiscussionEntries(entries: readonly DiscussionEntry[]): readonly EffectiveDiscussionEntry[] {
	const supersededBy = new Map<string, string>();
	const reopenedBy = new Map<string, string>();
	for (const entry of entries) {
		if (entry.supersedes) supersededBy.set(entry.supersedes, entry.id);
		if (entry.reopens) reopenedBy.set(entry.reopens, entry.id);
	}
	return entries.map((entry) => {
		let effective: DiscussionStatus = entry.status;
		const superseded = supersededBy.get(entry.id) ?? null;
		const reopened = reopenedBy.get(entry.id) ?? null;
		// Priority: explicit supersedes > reopens > original status.
		if (superseded) effective = "superseded";
		else if (entry.status === "reopened" || reopened) effective = "reopened";
		return { ...entry, effectiveStatus: effective, supersededBy: superseded, reopenedBy: reopened };
	});
}

/**
 * Read a DISCUSSION file into read-only semantic columns (shared by resume,
 * records view, inspect and health; never writes):
 * - entries: every entry with derived effectiveStatus/supersededBy/reopenedBy;
 * - current: only currently effective decided entries (`effectiveStatus === "decided"`);
 * - pending: reopened entries awaiting adjudication (the entry that reopens or has raw
 *   status reopened, still effective `reopened`; NOT approval to execute). The reopened
 *   target of a rejection stays in history/rejectedRoutes rather than pending;
 * - history: all entries (traceable chain, including superseded/rejected/reopened).
 */
export function queryDiscussionContent(
	content: string | null,
	_options: { readonly includeHistory?: boolean } = {},
): {
	readonly entries: readonly EffectiveDiscussionEntry[];
	readonly current: readonly EffectiveDiscussionEntry[];
	readonly pending: readonly EffectiveDiscussionEntry[];
	readonly history: readonly EffectiveDiscussionEntry[];
} {
	const entries = effectiveDiscussionEntries(parseDiscussionEntries(content));
	const current = entries.filter((entry) => entry.effectiveStatus === "decided");
	const pending = entries.filter(
		(entry) => entry.effectiveStatus === "reopened" && (entry.status === "reopened" || entry.reopens !== null),
	);
	return { entries, current, pending, history: entries };
}
