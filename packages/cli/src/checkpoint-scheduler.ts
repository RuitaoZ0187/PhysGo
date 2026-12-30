import { lstatSync } from "node:fs";
import {
	buildContextAdvisory,
	buildContextViews,
	getCompactionConfigPath,
	loadCompactionConfig,
} from "@physgo/compaction";

interface SchedulerOptions {
	agentDir: string;
	canAuto(): boolean;
	/** Actual Pi compaction reserve for the active model (defaults to ADVISORY_DEFAULTS.reserveTokens). */
	reserveTokens?: number | (() => number | undefined);
	/** Optional read-only background preparation before the compaction model call. */
	prepare?(triggerCode: string | null): Promise<void> | void;
	compact(triggerCode: string | null): Promise<void>;
	kernel: {
		readonly isIdle: boolean;
		readonly isRetrying: boolean;
		readonly isStreaming: boolean;
		readonly isCompacting: boolean;
		readonly pendingMessageCount: number;
		readonly model?: { contextWindow: number };
		getContextUsage(): unknown;
		readonly sessionManager: {
			getSessionId(): string;
			getLeafId(): string | null;
			getBranch(): readonly { id: string; type: string }[];
			buildSessionProjection(): unknown;
		};
	};
}

// One scheduler per live kernel. Resetting detaches even a late summary callback.
export function createCheckpointScheduler({
	agentDir,
	kernel,
	canAuto,
	reserveTokens,
	prepare,
	compact,
}: SchedulerOptions) {
	const filePath = getCompactionConfigPath(agentDir);
	const fresh = () => ({
		sid: "",
		lastAttempt: "",
		pending: false,
		successLength: -1,
		failures: 0,
		backoffUntil: 0,
		compacted: false,
	});
	let current = fresh();
	let timer: ReturnType<typeof setTimeout> | undefined;

	function idle() {
		return (
			kernel.isIdle &&
			!kernel.isRetrying &&
			!kernel.isStreaming &&
			!kernel.isCompacting &&
			kernel.pendingMessageCount === 0
		);
	}
	async function check(state: ReturnType<typeof fresh>) {
		const manager = kernel.sessionManager;
		if (
			state !== current ||
			state.sid !== manager.getSessionId() ||
			state.compacted ||
			state.pending ||
			Date.now() < state.backoffUntil ||
			!idle() ||
			!canAuto()
		)
			return;
		const file = lstatSync(filePath, { throwIfNoEntry: false });
		if (file && (!file.isFile() || file.nlink !== 1)) return;
		const loaded = loadCompactionConfig({ filePath });
		if (loaded.warnings.length || loaded.config.mode !== "auto") return;
		const pressureFraction = loaded.config.adapter?.pressureFraction;
		const toolReliefFraction = loaded.config.adapter?.toolReliefFraction;

		const branch = manager.getBranch();
		const last = branch.at(-1);
		if (!last || last.type === "compaction" || branch.length <= state.successLength) return;
		// Raw branch estimates are evidence only. Reuse the two request views
		// and the advisory defaults (including reserve) used by the auto hook.
		const { activeProjection, providerUsage } = buildContextViews({
			sessionManager: { buildSessionProjection: () => manager.buildSessionProjection() },
			getContextUsage: () => kernel.getContextUsage(),
		});
		const resolvedReserve = typeof reserveTokens === "function" ? reserveTokens() : reserveTokens;
		const advisory = buildContextAdvisory({
			activeProjection,
			providerUsage,
			contextWindow: providerUsage.contextWindow ?? kernel.model?.contextWindow,
			...(typeof resolvedReserve === "number" && Number.isFinite(resolvedReserve)
				? { reserveTokens: resolvedReserve }
				: {}),
			options: { pressureFraction, toolReliefFraction },
		});
		if (!advisory.available || !advisory.thresholds.valid || advisory.total === null || !idle()) return;
		const { P, R, U } = advisory.thresholds;
		if (typeof P !== "number" || typeof R !== "number" || typeof U !== "number") return;
		// A09.2: total P defaults to 80% U; background preparation may begin at
		// min(P, max(65% U, U - 96k)). Body warning alone is a reminder only.
		const prepareThreshold = Math.min(P, Math.max(R, U - 96_000));
		const compactDue = advisory.totalPressure;
		if (advisory.total < prepareThreshold) return;
		const key = JSON.stringify([manager.getLeafId(), branch.length, last.id, compactDue ? "compact" : "prepare"]);
		if (key === state.lastAttempt) return;

		state.lastAttempt = key;
		state.pending = true;
		const triggerCode = compactDue ? (advisory.primaryCode ?? "total-pressure") : "prepare-threshold";
		try {
			if (prepare) {
				try {
					await prepare(triggerCode);
				} catch {
					// Preparation is best-effort; the compaction hook re-validates raw state.
				}
				if (
					state !== current ||
					state.sid !== manager.getSessionId() ||
					Date.now() < state.backoffUntil ||
					!idle() ||
					!canAuto()
				) {
					state.lastAttempt = "";
					return;
				}
			}
			if (!compactDue) return;
			await compact(triggerCode);
			if (current !== state) return;
			state.failures = 0;
			state.backoffUntil = 0;
			try {
				state.successLength = manager.getBranch().length;
			} catch {
				// A committed checkpoint itself appends one entry.
				state.successLength = branch.length + 1;
			}
		} catch {
			state.failures = Math.min(8, state.failures + 1);
			state.backoffUntil = Date.now() + Math.min(120_000, 5000 * 2 ** (state.failures - 1));
		} finally {
			state.pending = false;
		}
	}
	function reset() {
		clearTimeout(timer);
		current = fresh();
	}
	function onEvent(event: { type: string; aborted?: boolean; reason?: string }) {
		if (event.type !== "agent_start" && event.type !== "compaction_start" && event.type !== "agent_settled") return;
		clearTimeout(timer);
		if (event.type !== "agent_settled") {
			// Pi handles overflow/threshold before emitting the final settlement.
			current.compacted = event.type === "compaction_start";
			return;
		}
		if (event.aborted || current.pending || current.compacted) return;
		try {
			const sid = kernel.sessionManager.getSessionId();
			if (!sid) return;
			if (current.sid !== sid) current = { ...fresh(), sid };
			const state = current;
			timer = setTimeout(() => {
				void check(state).catch(() => {});
			}, 25);
			timer.unref?.();
		} catch {
			// No advisory failure can break settlement.
		}
	}
	return { onEvent, reset };
}
