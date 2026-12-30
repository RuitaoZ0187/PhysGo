import { createHash } from "node:crypto";
import type { SavedStateSnapshot } from "@physgo/contracts";
import { WorkflowOperationError } from "../contracts/ports.ts";

export type MergeReceipt = NonNullable<SavedStateSnapshot["mergeReceipt"]>;
export function stateVersion(data: unknown) {
	return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
export function unnamedId(version: string, path: string, value: unknown) {
	return path.split("[")[0] + ":" + stateVersion([version, path, value]).slice(0, 24);
}
const marker = "<!-- wf:merge ";
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function lastMerge(text: string, version: string) {
	const line = text.split("\n").findLast((line) => line.startsWith(marker));
	if (!line?.endsWith(" -->")) return;
	const proof = JSON.parse(line.slice(marker.length, -4));
	const r = proof?.receipt;
	if (
		!r ||
		r.version !== version ||
		r.verified !== true ||
		!uuid.test(r.id) ||
		!digest.test(r.baseVersion) ||
		!digest.test(r.selection)
	)
		return;
	if (proof.opId !== undefined && !/^(?:sc-[a-f0-9]{32}|[a-f0-9]{64})$/.test(proof.opId)) return;
	return proof as { receipt: MergeReceipt; opId?: string };
}

const statuses = {
	understanding: [],
	results: ["provisional", "supported", "superseded", "withdrawn"],
	decisions: ["active", "withdrawn"],
	questions: ["open", "resolved"],
	todos: ["open", "doing", "done"],
	negative: [],
} as const;
type Section = keyof typeof statuses;
type Change = {
	section: Section;
	id?: string;
	phase?: string;
	text: string;
	status?: string;
	selected?: boolean;
	refs?: string[];
	reason?: string;
};
export type SaveMerge = Pick<MergeReceipt, "id" | "baseVersion" | "selection"> & { summary: string; changes: Change[] };
export type MergeReview = { merge: SaveMerge; lines: string[] };
export function requireMerge(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new WorkflowOperationError("CONFLICT", "Save Work: " + reason);
}
function closed(data: unknown, fields: string[]): asserts data is Record<string, unknown> {
	if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((k) => !fields.includes(k)))
		throw new WorkflowOperationError("INVALID_INPUT", "Unknown or malformed merge field");
}
function line(v: unknown, limit = 2000) {
	if (typeof v !== "string" || !v.trim() || v.length > limit || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|<!--|-->/u.test(v))
		throw new WorkflowOperationError("INVALID_INPUT", "Expected one non-empty merge line, max " + limit);
	return v.trim();
}
export function normalizeMerge(raw: unknown): SaveMerge {
	closed(raw, ["id", "selection", "baseVersion", "summary", "changes"]);
	const id = line(raw.id),
		selection = line(raw.selection),
		baseVersion = line(raw.baseVersion),
		summary = line(raw.summary);
	requireMerge(
		uuid.test(id) && digest.test(selection) && digest.test(baseVersion),
		"Invalid save ID, selection or State version.",
	);
	requireMerge(Array.isArray(raw.changes) && raw.changes.length <= 100, "Provide up to 100 merge changes.");
	const seen = new Set<string>();
	const changes = raw.changes.map((v: unknown) => {
		closed(v, ["section", "id", "phase", "text", "status", "refs", "reason", "selected"]);
		const section = line(v.section) as Section;
		requireMerge(Object.hasOwn(statuses, section), "Unknown section.");
		const c: Change = { section, text: line(v.text) };
		if (v.id !== undefined) c.id = line(v.id, 160);
		if (v.phase !== undefined) {
			c.phase = line(v.phase, 32);
			requireMerge(/^\d{2,3}(?:\.\d+)*$/.test(c.phase), "Expected normalized phase.");
		}
		if (v.status !== undefined) {
			c.status = line(v.status);
			requireMerge((statuses[section] as readonly string[]).includes(c.status), "Unsupported status for " + section);
		}
		if (v.reason !== undefined) c.reason = line(v.reason, 1000);
		if (v.refs !== undefined) {
			requireMerge(Array.isArray(v.refs) && v.refs.length <= 32, "Invalid refs.");
			c.refs = [...new Set<string>(v.refs.map((r) => line(r, 500)))];
		}
		if (["withdrawn", "superseded", "done", "resolved"].includes(c.status ?? ""))
			requireMerge(c.reason, "Provide resolution or withdrawal evidence.");
		if (v.selected !== undefined) {
			requireMerge(
				section === "results" && typeof v.selected === "boolean" && c.id && c.reason && c.refs?.length,
				"Result selection requires an ID, source and reason.",
			);
			requireMerge(
				!v.selected || !["superseded", "withdrawn"].includes(c.status ?? ""),
				"Cannot select a withdrawn result.",
			);
			c.selected = v.selected;
		}
		if (c.status === "supported") requireMerge(c.refs?.length, "A supported result needs references.");
		const key = [section, c.phase, section === "understanding" ? "" : (c.id ?? c.text)].join("/");
		requireMerge(!seen.has(key), "Consolidate duplicate targets first: " + key);
		seen.add(key);
		return c;
	});
	return { id, selection, baseVersion, summary, changes };
}
export function startReview(merge: SaveMerge, base: unknown): MergeReview {
	requireMerge(merge.baseVersion === stateVersion(base), "State changed. Re-read, re-merge and preview again.");
	return {
		merge,
		lines: [
			"Save Work · " + merge.summary,
			"ID " + merge.id,
			"Selection " + merge.selection,
			"Base " + merge.baseVersion,
		],
	};
}
export function describeChange(review: MergeReview, c: Change, before?: unknown) {
	const prev = typeof before === "string" ? before : before !== undefined ? JSON.stringify(before) : "∅";
	const name = [
		c.section,
		c.phase,
		c.id,
		c.status,
		c.selected === undefined ? undefined : c.selected ? "Select result" : "Deselect result",
	]
		.filter(Boolean)
		.join(" · ");
	review.lines.push(
		name +
			" · " +
			prev +
			" → " +
			c.text +
			(c.reason ? " · " + c.reason : "") +
			(c.refs?.length ? " · " + c.refs.join(", ") : ""),
	);
}
export function appendMerge(text: string, review: MergeReview, after: unknown, opId?: string) {
	const { id, selection, baseVersion } = review.merge;
	requireMerge(
		!text.split("\n").some((s) => s.startsWith(marker) && s.includes(id)),
		"Save ID already recorded. Check the receipt before retrying.",
	);
	const receipt: MergeReceipt = { id, selection, baseVersion, version: stateVersion(after), verified: true };
	const proof = marker + JSON.stringify({ receipt, ...(opId ? { opId } : {}) }) + " -->";
	const lines = review.lines
		.filter((_, i) => i === 0 || i >= 4)
		.map((s) => "- " + s.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;"));
	return { receipt, content: text + "\n\n" + lines.join("\n") + "\n" + proof + "\n" };
}
