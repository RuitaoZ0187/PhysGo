// Owner-side save evidence. Only opaque locators and classifications leave this module.
// No source files are opened for branch discovery. Only host-created edits can be read back.
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SessionBranchEntry, SessionBranchMessage, SessionBranchToolCallBlock } from "@physgo/contracts";
import { closeSync, lstatSync, openSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject } from "./contract.ts";
import { document } from "./repository-plan.ts";

interface Options {
	readonly forSavePlan?: boolean;
	readonly allowRoot?: (directory: string) => boolean;
	readonly ignoreToolCallId?: string;
	readonly t6?: unknown;
	readonly expected?: readonly { file: string; before: string | null; after: string }[];
}
type Candidate = { key: string; kind: string; status: string; preview: string };
const excluded = new Set(["session_recall", "context_card", "compaction_card", "working_checkpoint", "workflow_read"]);
const dispositionStatuses = new Set(["accepted", "superseded", "irrelevant-with-reason", "unresolved"]);
const attestationKeys = new Set([
	"indirect-writes-unknown",
	"indirectWritesReviewed",
	"permission-missing",
	"scan-truncated",
	"candidates-truncated",
]);
const numberPattern =
	/(?<![A-Za-z0-9_./-])\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][+-]?\d+)?%?(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g;
function line(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" && value.length <= limit && !!value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
	);
}
function closed(value: unknown, fields: string[]): value is Record<string, unknown> {
	return isPlainObject(value) && Object.keys(value).every((k) => fields.includes(k));
}
function review(value: unknown, candidates: Candidate[]) {
	const resolved = new Set<string>();
	let indirect = false;
	if (value === undefined) return { resolved, indirect };
	if (!closed(value, ["dispositions", "attestations"])) return;
	const known = new Set(candidates.map((c) => c.key));
	if (value.dispositions !== undefined) {
		const seen = new Set<string>();
		if (!Array.isArray(value.dispositions) || value.dispositions.length > 500) return;
		for (const d of value.dispositions) {
			if (
				!closed(d, ["key", "status", "reason"]) ||
				!line(d.key, 400) ||
				seen.has(d.key) ||
				!known.has(d.key) ||
				!line(d.status, 40) ||
				!dispositionStatuses.has(d.status) ||
				((d.reason !== undefined || d.status === "irrelevant-with-reason") && !line(d.reason, 600))
			)
				return;
			seen.add(d.key);
			if (d.status !== "unresolved") resolved.add(d.key);
		}
	}
	if (value.attestations !== undefined) {
		if (!isPlainObject(value.attestations)) return;
		for (const [key, reason] of Object.entries(value.attestations)) {
			if (!attestationKeys.has(key) || !line(reason, 600)) return;
			if (key === "indirect-writes-unknown" || key === "indirectWritesReviewed") indirect = true;
		}
	}
	return { resolved, indirect };
}
function classify(name: string) {
	if (/deliver|present|artifact/i.test(name)) return "delivery";
	if (
		/^(bash|sh|shell|exec|run_command|terminal|cmd|subagent.*|agent.*|send_message|list_agents|spawn_agent|task_agent)$|background|(^|[._-])job/i.test(
			name,
		)
	)
		return "indirect_event";
	if (/^(exit|exit_.*|close_plan|finish|finish_.*)$/i.test(name)) return "lifecycle_event";
	if (
		/(^|[._-])(delete|remove|rm|move|rename|mv|edit|patch|replace|write|create|overwrite|save)([._-]|$)|archive/i.test(
			name,
		)
	)
		return "write_event";
	return "result_anchor";
}
function writtenPaths(input: unknown, depth = 0): string[] {
	if (!isPlainObject(input) || depth > 4) return [];
	const paths: string[] = [];
	for (const [key, v] of Object.entries(input)) {
		if (
			/^(path|file_path|filePath|file|filename|target|target_path|targetPath|source|source_path|sourcePath|from|src|destination|to|dest|destPath)$/.test(
				key,
			)
		) {
			paths.push(typeof v === "string" ? v : "");
		} else if (key === "paths" || key === "files") {
			for (const p of Array.isArray(v) ? v : [v]) paths.push(typeof p === "string" ? p : "");
		} else if (key === "edits" && Array.isArray(v)) {
			for (const edit of v) paths.push(...writtenPaths(edit, depth + 1));
		}
	}
	return paths;
}
function inspect(workspace: string, raw: string, opts: Options) {
	if (
		!line(raw, 1024) ||
		raw.trim() !== raw ||
		raw.includes("\\") ||
		raw.includes("…[truncated]") ||
		/\[redacted\]/i.test(raw) ||
		raw.split("/").includes("..")
	)
		return false;
	const name = resolve(workspace, raw);
	const local = relative(workspace, name);
	if (
		!local ||
		isAbsolute(local) ||
		local
			.split("/")
			.some(
				(s) =>
					s.startsWith(".") ||
					/(?:password|passwd|credential|secret|token|auth|cookie|private|api[-_]?key|\.(?:key|pem|p12|pfx)$|^id_(?:rsa|ed25519))/i.test(
						s,
					),
			)
	)
		return false;
	if (!opts.allowRoot?.(workspace)) return false;
	try {
		// Never follow a link through the host's directory policy callback.
		const info = lstatSync(name);
		if (!info.isFile() || !opts.allowRoot(dirname(name))) return false;
		closeSync(openSync(name, "r"));
		return true;
	} catch {
		return false;
	}
}
const target =
	/^(?:DEFICIENCIES\.md|CONTEXT\.md|STATE\.md|state\.json|phases\/\d{1,3}(?:\.\d{1,3}){0,4}(?:-[^/\\\p{Cc}\p{Cf}]+)?\/(?:\.physgo-status\.json|\d{1,3}(?:\.\d{1,3}){0,4}-(?:SUMMARY|CONTEXT)\.md)|\.physgo-review-snapshots\/rs-[a-f0-9]{16}\/status\.json)$/u;
function readback(workspace: string, opts: Options) {
	if (!opts.expected) return { performed: false, ok: false };
	const seen = new Set<string>();
	try {
		const base = join(workspace, "PhysGo");
		const ok =
			opts.expected.length > 0 &&
			opts.expected.every(({ file, before, after }) => {
				if (!target.test(file) || seen.has(file) || !after.trim() || before === after) return false;
				seen.add(file);
				const path = join(base, file);
				if (!lstatSync(path).isFile() || (opts.allowRoot && !opts.allowRoot(dirname(path)))) return false;
				return document(base, file, true) === after;
			});
		return { performed: true, ok };
	} catch {
		return { performed: true, ok: false };
	}
}

export function repositoryT6(workspace: string, branch: readonly SessionBranchEntry[], opts: Options = {}) {
	const gaps = new Set<string>();
	const entries = branch.slice(0, 5000);
	if (entries.length < branch.length) gaps.add("scan-truncated");
	const ids = new Set<string>();
	const calls = new Map<string, { block: SessionBranchToolCallBlock; seq: number }>();
	const results = new Map<string, { message: SessionBranchMessage; seq: number }>();
	const paths = new Set<string>();
	const candidates: Candidate[] = [];
	const counts = { total: 0, deliveries: 0, writeEvents: 0, uniqueWritePaths: 0, keyNumbers: 0, userMessages: 0 };
	function add(kind: string, status: string, seq: number, locator: unknown) {
		if (candidates.length >= 2000) {
			gaps.add("candidates-truncated");
			return;
		}
		const key = `${kind}:${sha256Hex(JSON.stringify([entries[seq]?.id, locator]))}`;
		candidates.push({ key, kind, status, preview: `Branch entry ${seq + 1} · ${kind} · ${status}` });
		if (kind === "key_number") counts.keyNumbers++;
		if (kind === "delivery") counts.deliveries++;
		if (kind === "write_event") counts.writeEvents++;
		if (kind === "user_requirement") counts.userMessages++;
		if (kind === "indirect_event") gaps.add("indirect-writes-unknown");
	}
	function numbers(text: string, seq: number) {
		if (text.includes("…[truncated]")) gaps.add("content-truncated");
		let count = 0;
		for (const match of text.matchAll(numberPattern)) {
			if (++count > 40) {
				gaps.add("numbers-truncated");
				break;
			}
			add("key_number", "observed", seq, [match.index, match[0]]);
		}
	}
	function content(m: SessionBranchMessage) {
		if (typeof m.content === "string") return m.content;
		return m.content?.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n") ?? "";
	}
	for (const [seq, e] of entries.entries()) {
		if (!e.id || ids.has(e.id)) gaps.add("duplicate-entry");
		if (e.parentId !== (entries[seq - 1]?.id ?? null)) gaps.add("branch-gap");
		if (e.type === "compaction" && e.firstKeptEntryId && !ids.has(e.firstKeptEntryId)) gaps.add("missing-first-kept");
		if (e.type === "context_edit" && (!e.targetId || !ids.has(e.targetId))) gaps.add("missing-edit-target");
		ids.add(e.id);
		if (e.type === "custom") {
			const type = e.customType ?? "";
			if (/checkpoint|summary|card|compaction|derived|recall/i.test(type)) continue;
			if (/deliver|artifact|result|subagent|worker|job|background|handoff|save/i.test(type)) {
				add("delivery", "delivered", seq, [type, e.data]);
				if (/subagent|worker|job|background/i.test(type)) gaps.add("indirect-writes-unknown");
			}
			continue;
		}
		if (e.type === "custom_message") {
			gaps.add("unavailable-custom-content");
			continue;
		}
		if (e.type !== "message") continue;
		const m = e.message;
		if (!m) {
			gaps.add("missing-message");
			continue;
		}
		if (m.role === "custom") gaps.add("unavailable-custom-content");
		if (m.role === "user") {
			const text = content(m);
			if (text.trim()) {
				numbers(text, seq);
				add("user_requirement", "explicit", seq, text);
			}
			if (m.content === undefined || (typeof m.content !== "string" && m.content.some((b) => b.type === "redacted")))
				gaps.add("unavailable-user-content");
		} else if (m.role === "bashExecution") {
			numbers(m.output ?? "", seq);
			add("indirect_event", m.cancelled || m.exitCode ? "failed" : "observed", seq, [m.command, m.output]);
		} else if (m.role === "assistant" && typeof m.content !== "string") {
			for (const b of m.content ?? []) {
				if (b.type !== "toolCall") continue;
				if (!b.id || calls.has(b.id)) gaps.add("duplicate-tool-call-id");
				else if (calls.size >= 2000) gaps.add("candidates-truncated");
				else calls.set(b.id, { block: b, seq });
			}
		} else if (m.role === "toolResult") {
			const id = m.toolCallId;
			if (!id || results.has(id)) gaps.add("invalid-tool-result");
			else results.set(id, { message: m, seq });
		}
	}
	for (const [id, { block, seq }] of calls) {
		const result = results.get(id);
		results.delete(id);
		if (excluded.has(block.name)) continue;
		if (id === opts.ignoreToolCallId && block.name === "workflow_apply" && !result) continue;
		const valid = result && result.seq > seq && result.message.toolName === block.name;
		if (!valid) gaps.add(result ? "ambiguous-tool-result" : "missing-tool-result");
		const kind = classify(block.name);
		const text = result ? content(result.message) : "";
		if (result) numbers(text, result.seq);
		const status = !valid ? "unconfirmed" : result.message.isError ? "failed" : "success";
		add(kind, status, seq, [id, block.name, block.arguments, text, status, result?.message.details]);
		if (kind === "write_event") {
			const files = writtenPaths(block.arguments);
			if (!files.length) gaps.add("unverified-write-path");
			for (const file of files) {
				if (paths.has(file)) continue;
				if (paths.size >= 500) {
					gaps.add("paths-truncated");
					break;
				}
				paths.add(file);
				if (!inspect(workspace, file, opts)) gaps.add("file-verification-failures");
			}
		}
	}
	for (const { seq } of results.values()) {
		gaps.add("orphan-tool-result");
		add("result_anchor", "unconfirmed", seq, "orphan");
	}
	if (candidates.length > 500) gaps.add("disposition-limit-exceeded");
	counts.total = candidates.length;
	counts.uniqueWritePaths = paths.size;
	const reviewed = review(opts.t6, candidates);
	const unresolvedCount = counts.total - (reviewed?.resolved.size ?? 0);
	const activeGaps = [...gaps]
		.filter((code) => !(code === "indirect-writes-unknown" && reviewed?.indirect))
		.map((code) => ({ code }));
	const blockers = [...activeGaps];
	if (!reviewed) blockers.push({ code: "invalid-dispositions" });
	if (unresolvedCount) blockers.push({ code: "unresolved-candidates" });
	const precheckOk = blockers.length === 0;
	const rb = readback(workspace, opts);
	if (!rb.performed) blockers.push({ code: "readback-not-performed" });
	else if (!rb.ok) blockers.push({ code: "readback-failed" });
	const complete = blockers.length === 0;
	const digest = sha256Hex(JSON.stringify([candidates.map((c) => c.key), [...gaps], opts.t6]));
	return {
		provided: true,
		ok: !!reviewed,
		precheckOk,
		complete,
		closureAllowed: complete,
		readback: rb,
		blockers,
		digest,
		candidateCounts: counts,
		dispositions: {
			allDisposed: !!reviewed && !unresolvedCount,
			unresolvedCount,
			...(opts.forSavePlan
				? {
						unresolvedKeys: candidates.filter((c) => !reviewed?.resolved.has(c.key)).map((c) => c.key),
					}
				: {}),
		},
		t6Candidates: {
			ok: !!reviewed,
			complete,
			candidateCount: candidates.length,
			candidates: candidates.slice(0, 500),
			gaps: activeGaps,
			blockers,
		},
	};
}
