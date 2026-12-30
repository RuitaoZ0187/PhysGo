/**
 * Branch-only subset of the T6 save-work preflight. Scan the host's sanitized
 * entries in append order, never the projected transcript. Only return counts
 * and fixed diagnostic codes: paths, numbers and message text stay private.
 * No dispositions, file reads, or post-save readback are authorized here.
 */
import type { SessionBranchContent, SessionBranchEntry, SessionBranchMessage } from "@physgo/contracts";

const MAX_ENTRIES = 5000;
const MAX_CANDIDATES = 2000;
const MAX_NUMBERS = 40;
const DERIVED = new Set(["session_recall", "compaction_card", "context_card", "working_checkpoint", "workflow_read"]);
const DERIVED_CUSTOM = /(checkpoint|summary|card|compaction|derived|recall)/i;
const DELIVERY_CUSTOM = /(deliver|artifact|result|subagent|agent|worker|job|background|handoff|save)/i;
const NUMBER = /(?<![A-Za-z0-9_./-])\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][+-]?\d+)?%?(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g;
const INDIRECT =
	/^(?:bash|sh|shell|exec|run_command|terminal|cmd|subagent.*|agent.*|send_message|list_agents|spawn_agent|task_agent)$|(?:^|[._-])job|background/i;
const WRITE =
	/(?:^|[._-])(?:delete|remove|rm|move|rename|mv|edit|patch|replace|str_replace|write|create|overwrite|save)(?:[._-]|$)|archive/i;
const PATH_KEYS = new Set([
	"path",
	"file_path",
	"filePath",
	"file",
	"filename",
	"target",
	"target_path",
	"targetPath",
	"source",
	"source_path",
	"sourcePath",
	"from",
	"from_path",
	"src",
	"destination",
	"dest",
	"destination_path",
	"to",
	"destPath",
]);

function collectPaths(args: Readonly<Record<string, unknown>>, paths: Set<string>, depth = 0): boolean {
	let found = false;
	function add(value: unknown) {
		if (typeof value !== "string") return;
		const path = value.trim();
		if (!path || path.length > 1024 || /[\r\n\0]|…\[truncated\]|\[redacted\]/.test(path)) return;
		paths.add(path);
		found = true;
	}
	for (const [key, value] of Object.entries(args)) {
		if (PATH_KEYS.has(key)) add(value);
		if (key === "files" || key === "paths")
			for (const item of Array.isArray(value) ? value.slice(0, 50) : [value]) add(item);
		if (key === "edits" && Array.isArray(value) && depth < 4) {
			for (const edit of value.slice(0, 50))
				if (edit && typeof edit === "object" && !Array.isArray(edit) && collectPaths(edit, paths, depth + 1))
					found = true;
		}
	}
	return found;
}

interface Call {
	name: string;
	args: Readonly<Record<string, unknown>>;
	seq: number;
}
interface Result {
	message: SessionBranchMessage;
	seq: number;
}
export function formatSaveWorkPreflight(branch: readonly SessionBranchEntry[]): string {
	return scanBranch(branch).text;
}
export function saveWorkSummary(branch: readonly SessionBranchEntry[]) {
	return scanBranch(branch).summary;
}
function scanBranch(branch: readonly SessionBranchEntry[]) {
	const entries = branch.slice(0, MAX_ENTRIES);
	const calls = new Map<string, Call>(),
		results = new Map<string, Result>();
	const duplicates = new Set<string>(),
		paths = new Set<string>(),
		gaps = new Set<string>();
	const ids = new Map<string, number>();
	let truncated = branch.length > entries.length;
	let hadCompaction = false,
		hadContextEdit = false,
		shadowedIntervals = 0,
		derivedExcluded = 0;
	let total = 0,
		writeEvents = 0,
		keyNumbers = 0,
		userMessages = 0,
		deliveries = 0,
		indirect = 0,
		success = 0,
		failed = 0,
		unconfirmed = 0;
	function candidate() {
		if (total >= MAX_CANDIDATES) {
			truncated = true;
			gaps.add("candidates-truncated");
			return false;
		}
		total++;
		return true;
	}
	function textOf(content: SessionBranchContent | undefined) {
		if (typeof content === "string") return content;
		const text: string[] = [];
		for (const block of content ?? []) {
			if (block.type === "text") text.push(block.text);
			else if (block.type === "redacted") gaps.add("redacted-content");
		}
		return text.join("\n");
	}
	function numbers(text: string) {
		if (text.includes("…[truncated]")) {
			truncated = true;
			gaps.add("content-truncated");
		}
		let count = 0;
		for (const _match of text.matchAll(NUMBER)) {
			if (count >= MAX_NUMBERS) {
				truncated = true;
				gaps.add("numbers-truncated");
				break;
			}
			if (!candidate()) break;
			count++;
			keyNumbers++;
		}
	}
	for (const [seq, entry] of entries.entries()) {
		if (ids.has(entry.id)) gaps.add("duplicate-entry");
		if (entry.parentId !== (entries[seq - 1]?.id ?? null)) gaps.add("branch-gap");
		ids.set(entry.id, seq);
		if (entry.type === "compaction") {
			hadCompaction = true;
			derivedExcluded++;
			const first = entry.firstKeptEntryId ? ids.get(entry.firstKeptEntryId) : seq;
			if (first === undefined) gaps.add("missing-first-kept");
			if ((first ?? seq) > 0) shadowedIntervals++;
			continue;
		}
		if (entry.type === "context_edit") {
			hadContextEdit = true;
			derivedExcluded++;
			shadowedIntervals++;
			if (!entry.targetId || !ids.has(entry.targetId)) gaps.add("missing-edit-target");
			continue;
		}
		if (entry.type === "branch_summary" || DERIVED_CUSTOM.test(entry.customType ?? "")) {
			derivedExcluded++;
			continue;
		}
		if (entry.type === "custom" && DELIVERY_CUSTOM.test(entry.customType ?? "")) {
			if (candidate()) deliveries++;
			if (/subagent|worker|job|background/i.test(entry.customType ?? "")) indirect++;
			continue;
		}
		const m = entry.message;
		if (entry.type === "custom_message" || m?.role === "custom") {
			gaps.add("unavailable-custom-content");
			continue;
		}
		if (entry.type !== "message") continue;
		if (!m) {
			gaps.add("missing-message");
			continue;
		}
		if (m.role === "user") {
			const text = textOf(m.content);
			if (text.trim() && candidate()) {
				userMessages++;
				numbers(text);
			}
		} else if (m.role === "bashExecution") {
			if (candidate()) {
				indirect++;
				numbers(m.output ?? "");
			}
		} else if (m.role === "assistant" && typeof m.content !== "string") {
			for (const block of m.content ?? []) {
				if (block.type !== "toolCall") continue;
				if (!block.id) {
					gaps.add("missing-tool-call-id");
					continue;
				}
				if (calls.has(block.id)) {
					duplicates.add(block.id);
					gaps.add("duplicate-tool-call-id");
					continue;
				}
				if (calls.size >= MAX_CANDIDATES) {
					truncated = true;
					gaps.add("candidates-truncated");
					break;
				}
				calls.set(block.id, { name: block.name, args: block.arguments, seq });
				if (DERIVED.has(block.name)) derivedExcluded++;
			}
		} else if (m.role === "toolResult") {
			const id = m.toolCallId;
			if (!id) {
				gaps.add("missing-result-id");
				continue;
			}
			if (results.has(id)) {
				duplicates.add(id);
				gaps.add("duplicate-tool-result");
				continue;
			}
			results.set(id, { message: m, seq });
		}
	}
	for (const [id, call] of calls) {
		const result = results.get(id);
		const message = result?.message;
		results.delete(id);
		if (DERIVED.has(call.name)) {
			if (result) derivedExcluded++;
			continue;
		}
		if (!candidate()) break;
		const matched = result && result.seq > call.seq && !duplicates.has(id) && message?.toolName === call.name;
		if (!matched) {
			unconfirmed++;
			gaps.add(result ? "ambiguous-tool-result" : "missing-tool-result");
		} else {
			if (message?.isError) failed++;
			else success++;
			numbers(textOf(message?.content));
		}
		if (INDIRECT.test(call.name)) indirect++;
		else if (/deliver|present|artifact|register.*deliv/i.test(call.name)) deliveries++;
		else if (WRITE.test(call.name) || call.name === "workflow_apply") {
			writeEvents++;
			if (call.name === "workflow_apply" || !collectPaths(call.args, paths)) gaps.add("unverified-write-path");
		}
	}
	for (const { message } of results.values()) {
		if (DERIVED.has(message.toolName ?? "")) {
			derivedExcluded++;
			continue;
		}
		if (!candidate()) break;
		unconfirmed++;
		gaps.add("orphan-tool-result");
	}
	if (indirect) gaps.add("indirect-writes-unknown");
	if (truncated) gaps.add("scan-truncated");
	if (total) gaps.add("unresolved-candidates");
	if (writeEvents) gaps.add("file-verification-unavailable");
	const allDisposed = total === 0 && gaps.size === 0;
	gaps.add("readback-not-performed");
	const summary = {
		provided: true,
		ok: true,
		complete: false,
		closureAllowed: false,
		readback: { performed: false, ok: false },
		candidateCounts: { total, deliveries, writeEvents, uniqueWritePaths: paths.size, keyNumbers, userMessages },
		dispositions: { allDisposed, unresolvedCount: total },
		blockers: [...gaps].map((code) => ({ code })),
		scan: { entries: entries.length, truncated, hadCompaction, hadContextEdit },
	};
	const text = [
		"Workflow save-work preflight · read-only session branch · derived summaries, cards and recall excluded",
		`scan · entries=${entries.length} origin=explicit-start truncated=${truncated}`,
		`compaction · hadCompaction=${hadCompaction} hadContextEdit=${hadContextEdit} shadowedIntervals=${shadowedIntervals} derivedExcluded=${derivedExcluded}`,
		`candidates · total=${total} writeEvents=${writeEvents} uniqueWritePaths=${paths.size} keyNumbers=${keyNumbers} userMessages=${userMessages} deliveries=${deliveries}`,
		`tool calls · success=${success} failed=${failed} unconfirmed=${unconfirmed} indirect=${indirect}`,
		`dispositions · allDisposed=${allDisposed} unresolved=${total} complete=false`,
		"Project files and post-save state were not inspected. Review unresolved items before saving.",
		...Array.from(gaps, (code) => `blocker · ${code}`),
	].join("\n");
	return { summary, text };
}
