// L4 (derivation) apply + inspect handlers (Lean Full-Capability v2).
// Routes derivation actions brief/checkpoint/review/proof and read-only inspect.

import { WorkflowOperationError, type WorkflowResult } from "../../engine/contracts/ports.ts";

import {
	applyDerivationBrief,
	applyDerivationCheckpoint,
	applyDerivationProof,
	applyDerivationReview,
	inspectDerivation,
	previewDerivationBrief,
	previewDerivationCheckpoint,
	previewDerivationProofAction,
	previewDerivationReview,
} from "../../engine/derivation/index.ts";

import type { ApplyOpHandler, HostOpInput, PreparedHostApply } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	const root = input.config.projectRoot;
	if (typeof root !== "string" || root.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return root;
}

function unwrapPreview<T>(result: WorkflowResult<T>): T {
	if (!result.ok) {
		throw new WorkflowOperationError(result.error.code, result.error.message, result.error.details);
	}
	return result.data;
}

export const prepareDerivationApply: ApplyOpHandler = async (input: HostOpInput): Promise<PreparedHostApply> => {
	const projectRoot = requireProjectRoot(input);
	const payload = input.payload;
	const action = payload.action;
	const clock = input.clock;
	switch (action) {
		case "brief": {
			const preview = unwrapPreview(previewDerivationBrief(projectRoot, payload, { clock }));
			const confirmExtra =
				preview.status === "approved"
					? `High gate: explicit user approval of PHYSICS-BRIEF for phase ${preview.phaseId} (approval marker: user).`
					: preview.status === "rejected"
						? `Record rejected PHYSICS-BRIEF for phase ${preview.phaseId}.`
						: undefined;
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				...(confirmExtra ? { confirmExtra } : {}),
				apply: async (confirm, actor) => applyDerivationBrief(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		case "checkpoint": {
			const preview = unwrapPreview(previewDerivationCheckpoint(projectRoot, payload, { clock }));
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"Latest-only DERIVATION-CHECKPOINT overwrite/append: existing checkpoint is backed up before atomic replacement.",
				apply: async (confirm, actor) => applyDerivationCheckpoint(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		case "review": {
			const preview = unwrapPreview(previewDerivationReview(projectRoot, payload, { clock }));
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"Advisory derivation review report (advisory: true, acceptance: false); P0 REVIEW.json is not overwritten.",
				apply: async (confirm, actor) => applyDerivationReview(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		case "proof": {
			const preview = unwrapPreview(previewDerivationProofAction(projectRoot, payload, { clock }));
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"Advisory proof validation report (acceptance: false); proof pass requires an explicit user marker, AI cannot self-approve.",
				apply: async (confirm, actor) => applyDerivationProof(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		default:
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`unsupported derivation action: ${String(action)} (expected brief|checkpoint|review|proof)`,
			);
	}
};

export async function inspectDerivationTarget(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	const projectRoot = requireProjectRoot(input);
	return inspectDerivation(projectRoot, input.payload);
}
