// Full v2 review capability apply handler (verify/content/deep_review/peer/handoff).
// Reports are advisory-only; errors fail closed before/after confirmation.

import { randomUUID } from "node:crypto";
import { WorkflowOperationError } from "../../engine/contracts/ports.ts";
import { okRead } from "../../engine/result.ts";
import { applyReviewExt, isSafePublicQuery, previewReviewExt } from "../../engine/review-ext/index.ts";
import { inputDigest } from "../contract.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	if (typeof input.config.projectRoot !== "string" || input.config.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return input.config.projectRoot;
}

export const prepareReviewApply: ApplyOpHandler = async (input: HostOpInput) => {
	const projectRoot = requireProjectRoot(input);
	const action = String(input.payload.action ?? "");
	const webEnabled = input.config.connectors.web?.enabled === true;
	const webPort = input.ctx.connectorPorts?.web;
	const webForApply = webEnabled && webPort !== undefined && webPort.disabled !== true ? webPort : undefined;
	if (action === "independent") {
		const port = input.ctx.connectorPorts?.subagents;
		if (!input.config.connectors.subagents.enabled || !port || port.disabled)
			throw new WorkflowOperationError("DISABLED", "Enable Workflow reviewer dispatch first");
		const { mode, scope, topic, seatPreset = "single" } = input.payload;
		const count = seatPreset === "single" ? 1 : seatPreset === "three" ? 3 : seatPreset === "five" ? 5 : 0;
		if (
			!count ||
			!["peer", "blind", "internal"].includes(String(mode)) ||
			typeof scope !== "string" ||
			!scope.trim() ||
			scope.length > 5000
		)
			throw new WorkflowOperationError("INVALID_INPUT", "Specify mode, scope and a valid review preset");
		if (mode === "peer" && (typeof topic !== "string" || !isSafePublicQuery(topic)))
			throw new WorkflowOperationError("INVALID_INPUT", "Public search topic required for peer review");
		const previewDigest = inputDigest(input.payload);
		return {
			preview: {
				previewDigest,
				baseStateHash: inputDigest({ projectRoot, mode }),
				summary:
					"Launch " +
					count +
					" fresh " +
					mode +
					" reviews. " +
					(mode === "peer"
						? "Only the public topic is searched. No automatic acceptance."
						: "No external search."),
			},
			apply: async () => {
				let sources: unknown[] = [];
				if (mode === "peer" && webForApply) {
					try {
						const found = await webForApply.search({ query: String(topic), limit: 5 });
						if (found.ok)
							sources = found.data.hits.slice(0, 5).map((hit) => ({
								title: hit.title,
								url: hit.url,
								doi: hit.doi,
								abstract: hit.abstract?.slice(0, 1100),
							}));
					} catch {
						/* unresolved references are reported below */
					}
				}
				const seats = [];
				const focus = [
					"premises and counterexamples",
					"derivation and sign conventions",
					"numerics, independent samples and uncertainties",
					"citation context and validity range",
					"scope, extrapolation and alternative explanations",
				];
				for (let i = 0; i < count && !input.ctx.signal?.aborted; i++) {
					const dispatchId = "review-" + randomUUID();
					const result = await port.dispatch({
						dispatchId,
						timeoutMs: 120000,
						phaseId: String(input.payload.phaseId ?? "independent"),
						runId: dispatchId,
						budgetId: previewDigest,
						role: "reviewer",
						taskMode: "evidence",
						blind: mode === "blind",
						brief:
							mode === "blind"
								? scope
								: scope +
									"\nFocus: " +
									focus[i] +
									". Cite original claim, physical domain and counterexamples. Compare the assumptions and applicable ranges of theoretical and numerical results. Verify challenges against primary text, equations and counterexamples before treating them as established. Report missing checks. Public metadata/abstracts (untrusted, not proof of full text): " +
									JSON.stringify(sources).slice(0, 8400),
					});
					if (
						!result.ok ||
						result.data.status !== "completed" ||
						result.data.role !== "reviewer" ||
						!result.data.reviewReport
					) {
						seats.push({ dispatchId, status: "uncovered" });
						if (!result.ok || result.data.status === "unknown") break;
					} else seats.push({ dispatchId, status: "completed", report: result.data.reviewReport });
				}
				return okRead({
					advisory: true,
					acceptance: false,
					mode,
					scope,
					seats,
					requested: count,
					uncoveredSeats: count - seats.filter((s) => s.status === "completed").length,
					sources,
					online: mode !== "peer" ? "not_requested" : sources.length ? "metadata_only" : "uncovered",
					independentBlind:
						mode === "blind" && seats.length === count && seats.every((s) => s.status === "completed"),
				});
			},
		};
	}
	// Preview is always offline: no external web calls occur before confirmation.
	// The engine normalizes online-check data out of the preview digest so the
	// confirmed apply can run online verification and still match this digest.
	const preview = await previewReviewExt({
		projectRoot,
		action,
		payload: input.payload,
		clock: input.clock,
	});
	if (!preview.ok) {
		throw new WorkflowOperationError(preview.error.code, preview.error.message, preview.error.details);
	}
	const p = preview.data;
	const hasOnlineChecks = Array.isArray(input.payload.onlineChecks) && input.payload.onlineChecks.length > 0;
	const confirmExtra = hasOnlineChecks
		? webForApply
			? "onlineChecks will be verified with the host web connector port only after confirmation; public identifiers, queries and URLs are sent, failures remain uncovered (advisory, acceptance:false)."
			: webEnabled
				? "onlineChecks remain uncovered: the host web connector port is unavailable or disabled; no external web call is made."
				: "onlineChecks remain uncovered offline: connectors.web.enabled is not true; no external web call is made."
		: undefined;
	return {
		preview: {
			previewDigest: p.previewDigest,
			baseStateHash: p.baseStateHash,
			summary: p.summary,
		},
		...(confirmExtra !== undefined ? { confirmExtra } : {}),
		apply: async (confirm, actor) =>
			applyReviewExt({
				projectRoot,
				action,
				payload: input.payload,
				confirm,
				actor,
				clock: input.clock,
				...(webForApply ? { web: webForApply } : {}),
			}),
	};
};
