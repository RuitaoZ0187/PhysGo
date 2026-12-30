import { join } from "node:path";
import { existsSync, withReadRoots } from "../engine/files.ts";
import { inputDigest, isPlainObject } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import { type Row, record } from "./repository-plan.ts";
import { loadBrief } from "./repository-run-brief.ts";
import { aggregateBudgetRows, assertRunGroupAuthorization, resolveRun, runKey } from "./repository-run-source.ts";

export function checkBudget(raw: unknown, rows: readonly Row[]) {
	if (raw === undefined) return;
	expectSave(
		isPlainObject(raw) &&
			Object.keys(raw).length > 0 &&
			Object.keys(raw).every((k) => k === "maxDispatches" || k === "maxRunning"),
		"Invalid runPlanBudget",
		"INVALID_CONFIG",
	);
	for (const [key, max, total] of [
		["maxDispatches", 500, rows.length],
		// Stale running rows are superseded receipts, not live concurrency.
		["maxRunning", 24, rows.filter((r) => r.state === "running" && r.stale !== true).length],
	] as const) {
		const n = raw[key];
		if (n === undefined) continue;
		expectSave(
			typeof n === "number" && Number.isInteger(n) && n > 0 && n <= max,
			"Invalid runPlanBudget",
			"INVALID_CONFIG",
		);
		expectSave(total <= n, "Run-plan dispatch budget exceeded", "run_plan_budget_exceeded");
	}
}

type Ticket = {
	sessionId: string;
	generation: number;
	row: Row;
	sourceHash: string;
	baselineHash: string;
	phase: "reserved" | "started" | "idle" | "failed" | "closed";
	alias?: string;
	settledHash?: string;
	unknown?: boolean;
};
export type RepositoryDispatch = ReturnType<typeof createRepositoryDispatch>;

// Only a confirmed insertion into the ledger can produce a one-shot, host-local launch ticket.
// A restart, an uncertain result or a late completion never reconstructs the permit from disk.
export function createRepositoryDispatch(workspace: string, budget: () => unknown, allowRoot: (p: string) => boolean) {
	const base = join(workspace, "PhysGo");
	const tickets = new Map<string, Ticket>();
	function start(args: {
		label: string;
		sessionId: string;
		generation: number;
		role: string;
		task: string;
		alias: string;
	}) {
		const ticket = tickets.get(args.label);
		expectSave(
			ticket &&
				ticket.phase === "reserved" &&
				ticket.sessionId === args.sessionId &&
				ticket.generation === args.generation &&
				ticket.row.slot === args.role,
			"Missing or stale dispatch reservation",
		);
		withReadRoots([workspace], () => {
			expectSave(
				allowRoot(workspace) &&
					allowRoot(base) &&
					[".plan-backups", ".save-backups", ".run-backups", ".review-backups", ".discussion-backups"].every(
						(dir) => !existsSync(join(base, dir, "pending.json")),
					),
				"Project write incomplete",
			);
			const source = resolveRun(base, runKey(args.label.split(":")[1]), allowRoot);
			const rows = source.data?.dispatches;
			expectSave(
				source.hash === ticket.sourceHash &&
					!source.errors.length &&
					Array.isArray(rows) &&
					inputDigest(source.data?.baseline) === ticket.baselineHash &&
					record(source.data?.delivery).status === "in_progress" &&
					record(source.data?.cursor).state !== "paused" &&
					!rows.some((r) => record(r).state === "unknown" && record(r).stale !== true),
				"Changed run-plan inputs",
			);
			const matches = rows.filter((r) => record(r).child_id === ticket.row.child_id);
			expectSave(
				matches.length === 1 && inputDigest(matches[0]) === inputDigest(ticket.row),
				"Changed dispatch reservation",
			);
			const task = ticket.row.brief_id ? checkBrief(source.key, ticket.row).submission_text : ticket.row.task;
			expectSave(task === args.task, "Dispatch does not match approved task");
			assertRunGroupAuthorization(base, source.key, source.data, allowRoot);
			checkBudget(budget(), aggregateBudgetRows(base, source.key, source.data, rows, allowRoot));
		});
		ticket.phase = "started";
		ticket.alias = args.alias;
		return (status: string) => {
			if (ticket.phase !== "started") return;
			if (status === "idle") ticket.phase = "idle";
			else if (status === "offline" || status === "failed") ticket.phase = "failed";
		};
	}
	function checkBrief(plan: string, row: Row) {
		const brief = loadBrief(base, row.brief_id, allowRoot);
		expectSave(
			brief.plan_key === plan &&
				brief.role === row.slot &&
				brief.task_mode === "evidence" &&
				brief.dispatch_mode === "fresh" &&
				!brief.reused_existing &&
				!brief.agent_id &&
				brief.review_mode === (row.review_mode ?? null) &&
				(!brief.review_mode || brief.review_mode === "new"),
			"Brief and dispatch do not match",
		);
		return brief;
	}
	function guard(plan: string, prior: Row | undefined, next: Row, sourceHash: string, baseline: unknown) {
		const id = next.child_id;
		if (typeof id !== "string" || !id.startsWith("run-")) return;
		const label = `run-plan:${plan}:${id}`;
		const ticket = tickets.get(label);
		if (!prior) {
			expectSave(
				!ticket &&
					/^run-[A-Za-z0-9_-]{4,64}$/.test(id) &&
					next.state === "running" &&
					next.task_mode === "evidence" &&
					["worker", "thinker", "reviewer"].includes(String(next.slot)) &&
					(next.dispatch_mode ?? "fresh") === "fresh" &&
					next.reused_existing !== true &&
					!next.agent_id &&
					(next.purpose ?? "evidence") === "evidence" &&
					(next.isolation_level ?? "read_only") === "read_only",
				"Expected a new read-only evidence reservation",
			);
			const submission = next.brief_id ? checkBrief(plan, next).submission_text : undefined;
			return {
				label,
				submission,
				valid: () =>
					!tickets.has(label) && (!next.brief_id || checkBrief(plan, next).submission_text === submission),
				arm(sessionId: string, generation: number) {
					if (!tickets.has(label))
						tickets.set(label, {
							row: structuredClone(next),
							sourceHash,
							baselineHash: inputDigest(baseline),
							sessionId,
							generation,
							phase: "reserved",
						});
				},
			};
		}
		expectSave(
			prior.state === "running" &&
				["settled", "failed", "abandoned", "unknown"].includes(String(next.state)) &&
				Object.keys(next).every((k) => k === "state" || k === "usage" || k === "agent_id" || next[k] === prior[k]),
			"Only completion of an existing reservation is supported",
		);
		if (next.state === "unknown")
			expectSave(
				!ticket ||
					(ticket.phase !== "closed" &&
						sourceHash === ticket.sourceHash &&
						inputDigest(baseline) === ticket.baselineHash),
				"Stale host dispatch ticket for an unknown outcome",
				"CONFLICT",
			);
		if (next.state === "settled")
			expectSave(
				ticket?.phase === "idle" &&
					sourceHash === ticket.sourceHash &&
					inputDigest(baseline) === ticket.baselineHash &&
					inputDigest(prior) === inputDigest(ticket.row),
				"No verified completion for this dispatch",
				"CONFLICT",
			);
		if (next.state === "failed") expectSave(ticket?.phase === "failed", "No verified dispatch failure", "CONFLICT");
		if (next.state !== "unknown")
			expectSave(
				ticket?.phase !== "started",
				"Interrupt the running child before abandoning its dispatch",
				"CONFLICT",
			);
		if (next.agent_id !== undefined) expectSave(ticket?.alias === next.agent_id, "Incorrect child alias");
		if (ticket?.alias) next.agent_id = ticket.alias;
		const expected = ticket?.phase;
		return {
			label,
			valid: () => tickets.get(label)?.phase === expected,
			arm() {
				if (ticket) {
					if (next.state === "unknown") ticket.unknown = true;
					else {
						if (next.state === "settled") ticket.settledHash = inputDigest(next);
						ticket.phase = "closed";
					}
				}
			},
		};
	}
	function reconcile(
		plan: string,
		prior: Row,
		next: Row,
		target: "settled" | "failed" | "abandoned",
		sourceHash: string,
		baseline: unknown,
	) {
		const label = `run-plan:${plan}:${prior.child_id}`;
		const ticket = tickets.get(label);
		if (!ticket) {
			// After a host restart no launch ticket survives. Only a host-confirmed
			// failed/abandoned reconcile is allowed: an unverifiable settled outcome
			// must never be fabricated, and no redispatch happens automatically.
			expectSave(
				target !== "settled",
				"No host dispatch ticket for a settled reconciliation",
				"run_plan_reconcile_denied",
			);
			expectSave(
				prior.state === "unknown",
				"Only unknown dispatches can be reconciled",
				"run_plan_reconcile_denied",
			);
			return {
				label,
				valid: () => true,
				arm() {},
			};
		}
		expectSave(
			ticket.phase !== "closed" &&
				prior.state === "unknown" &&
				String(prior.child_id).startsWith("run-") &&
				prior.child_id === ticket.row.child_id &&
				prior.slot === ticket.row.slot &&
				prior.task === ticket.row.task &&
				sourceHash === ticket.sourceHash &&
				inputDigest(baseline) === ticket.baselineHash,
			"No host dispatch ticket for reconciliation",
			"run_plan_reconcile_denied",
		);
		const hostConfirmed =
			target === "settled"
				? ticket.phase === "idle"
				: target === "failed"
					? ticket.phase === "failed"
					: ticket.phase === "failed" || ticket.phase === "idle";
		expectSave(
			hostConfirmed,
			"Host confirmation gate has not confirmed this dispatch outcome",
			"run_plan_reconcile_denied",
		);
		if (ticket.alias && next.agent_id === undefined) next.agent_id = ticket.alias;
		const expectedPhase = ticket.phase;
		return {
			label,
			valid: () => {
				const current = tickets.get(label);
				return current?.phase === expectedPhase && current.unknown === true;
			},
			arm() {
				if (target === "settled") ticket.settledHash = inputDigest(next);
				ticket.unknown = false;
				ticket.phase = "closed";
			},
		};
	}
	function verified(
		plan: string,
		row: Row,
		sourceHash: string,
		options: { readonly baselineHistory?: readonly unknown[] } = {},
	) {
		const ticket = tickets.get(`run-plan:${plan}:${row.child_id}`);
		const recorded = Array.isArray(options.baselineHistory)
			? options.baselineHistory
					.map(record)
					.map((entry) => entry.source_hash)
					.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [];
		return (
			ticket?.phase === "closed" &&
			(ticket.sourceHash === sourceHash || recorded.includes(ticket.sourceHash)) &&
			ticket.settledHash === inputDigest(row)
		);
	}
	function checkPolicy(before: unknown) {
		return inputDigest(budget() ?? null) === inputDigest(before ?? null);
	}
	return { start, guard, verified, checkPolicy, reconcile };
}
