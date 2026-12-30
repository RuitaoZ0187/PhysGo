/**
 * Runtime wiring for session_recall: binds the pure recall engine to the
 * current extension context, generation tracking, and per-turn quota.
 * Read-only by construction: no session append, no UI, no executeTool/exec,
 * no filesystem or network access.
 *
 * Host-neutral: the context is consumed structurally (only the public
 * sessionManager methods are read) and no Pi types or SDK imports are used.
 */
import {
	BranchGenerationTracker,
	branchSignature,
	createRecallFailure,
	createRecallSnapshot,
	DEFAULT_RECALL_LIMITS,
	queryRecall,
	type RecallLimits,
	RecallQuota,
} from "./recall.ts";

interface SessionManagerLike {
	getBranch?: () => unknown;
	getSessionId?: () => unknown;
	getHeader?: () => { id?: unknown } | null | undefined;
	getLeafId?: () => unknown;
}

export interface RecallContext {
	sessionManager?: SessionManagerLike | null;
}

export interface RecallRuntimeOptions {
	limits?: (Partial<RecallLimits> & Record<string, unknown>) | null;
}

type RuntimeLimits = RecallLimits & Record<string, unknown>;

type PreparedSnapshot =
	| { snapshot: ReturnType<typeof createRecallSnapshot>; error?: undefined }
	| { error: { code: string; message: string }; snapshot?: undefined };

export interface CompactToolDetails {
	ok: boolean;
	op?: unknown;
	truncated?: boolean;
	hasNextCursor?: boolean;
	errorCode?: string | null;
	count?: number | undefined;
	entryId?: string | undefined;
	ambiguous?: true | undefined;
	untrusted?: boolean;
}

export class RecallRuntime {
	limits: RuntimeLimits;
	tracker: BranchGenerationTracker;
	quota: RecallQuota;

	constructor(options: RecallRuntimeOptions = {}) {
		this.limits = { ...DEFAULT_RECALL_LIMITS, ...(options.limits ?? {}) } as RuntimeLimits;
		this.tracker = new BranchGenerationTracker();
		this.quota = new RecallQuota(this.limits.maxCallsPerTurn);
	}

	sessionStart(): void {
		// A new/reloaded session invalidates cursors issued before it.
		this.tracker.bump();
		this.quota.resetTurn();
	}

	sessionTree(): void {
		// Branch navigation invalidates old cursors even if a branch is revisited.
		this.tracker.bump();
	}

	turnStart(): void {
		this.quota.resetTurn();
	}

	sessionShutdown(): void {
		this.tracker.reset();
		this.quota.resetTurn();
	}

	snapshotFromContext(ctx?: RecallContext | null): PreparedSnapshot {
		const sessionManager = ctx?.sessionManager;
		if (!sessionManager || typeof sessionManager.getBranch !== "function") {
			return {
				error: {
					code: "API_UNAVAILABLE",
					message: "ctx.sessionManager.getBranch() is unavailable in this Pi runtime.",
				},
			};
		}
		let branch: unknown;
		try {
			branch = sessionManager.getBranch();
		} catch {
			return { error: { code: "API_ERROR", message: "sessionManager.getBranch() failed." } };
		}
		if (!Array.isArray(branch)) {
			return { error: { code: "API_ERROR", message: "sessionManager.getBranch() did not return an array." } };
		}
		let sessionId: unknown;
		try {
			sessionId =
				typeof sessionManager.getSessionId === "function"
					? sessionManager.getSessionId()
					: typeof sessionManager.getHeader === "function"
						? sessionManager.getHeader()?.id
						: undefined;
		} catch {
			sessionId = undefined;
		}
		const resolvedSessionId: string =
			typeof sessionId === "string" && sessionId.length > 0 ? sessionId : "current-session";
		let leafId: unknown = null;
		try {
			if (typeof sessionManager.getLeafId === "function") leafId = sessionManager.getLeafId();
		} catch {
			leafId = null;
		}
		if (typeof leafId !== "string" && leafId !== null) leafId = null;
		if (leafId === null && branch.length > 0) {
			const last = branch[branch.length - 1];
			if (last && typeof last.id === "string") leafId = last.id;
		}
		const signature = branchSignature(branch);
		const generation = this.tracker.observe(resolvedSessionId, signature);
		try {
			return {
				snapshot: createRecallSnapshot({
					branchEntries: branch,
					sessionId: resolvedSessionId,
					leafId,
					generation,
					limits: this.limits,
				}),
			};
		} catch {
			return { error: { code: "SNAPSHOT_ERROR", message: "Could not build the read-only recall snapshot." } };
		}
	}

	execute(
		params: unknown,
		ctx: RecallContext | null | undefined,
		signal?: { readonly aborted?: boolean } | null,
	): ReturnType<typeof queryRecall> {
		const op =
			params && typeof params === "object" && (params as Record<string, unknown>).op === "read" ? "read" : "search";
		if (signal?.aborted) {
			return createRecallFailure(op, "ABORTED", "Recall aborted before execution.");
		}
		const prepared = this.snapshotFromContext(ctx);
		if (prepared.error) {
			return createRecallFailure(op, prepared.error.code, prepared.error.message);
		}
		const snapshot = prepared.snapshot;
		if (!this.quota.consume()) {
			const result = createRecallFailure(
				op,
				"QUOTA_EXCEEDED",
				`Per-turn session_recall quota exceeded (${this.limits.maxCallsPerTurn} calls per turn).`,
				snapshot,
			);
			if (result.coverage) result.coverage.complete = false;
			return result;
		}
		return queryRecall(snapshot, params, { signal });
	}
}

export function compactToolDetails(result: unknown): CompactToolDetails {
	if (!result || typeof result !== "object") return { ok: false };
	const r = result as Record<string, any>;
	return {
		ok: r.ok === true,
		op: r.op,
		truncated: r.truncated === true,
		hasNextCursor: typeof r.nextCursor === "string",
		errorCode: r.error?.code ?? null,
		count: typeof r.count === "number" ? r.count : undefined,
		entryId: typeof r.entry?.entryId === "string" ? r.entry.entryId : undefined,
		ambiguous: r.ambiguous === true ? true : undefined,
		untrusted: true,
	};
}
