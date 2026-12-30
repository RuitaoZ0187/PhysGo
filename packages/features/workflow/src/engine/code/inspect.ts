// Read-only inspection for target=code.

import type { WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths } from "../storage/index.ts";

import { readCodeLogState } from "./execute.ts";

import { readCodePlan } from "./plan.ts";

import { readCodeReview } from "./review.ts";

type PlainRecord = Record<string, unknown>;

export function inspectCode(projectRoot: string, payload: PlainRecord): WorkflowResult<unknown> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const loaded = loadStateOrThrow(paths);
		const phaseId = payload.phaseId;
		if (typeof phaseId !== "string" || phaseId.length === 0) {
			const phases = loaded.state.workflow.nodes
				.filter((node) => node.kind === "code")
				.map((node) => {
					const dir = findPhaseDirectory(paths, node.id);
					return {
						id: node.id,
						kind: node.kind,
						status: node.status,
						title: node.title,
						planState: node.keyInfo.planState,
						currentPlan: node.keyInfo.currentPlan,
						directory: dir?.relativePath ?? null,
					};
				});
			return okRead({ target: "code", phases });
		}
		const node = findNode(loaded.state, phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
		const plan = (() => {
			try {
				return readCodePlan(paths, phaseId, payload);
			} catch (error) {
				if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") throw error;
				return {
					exists: false,
					targetPath: `${phaseDir.relativePath}/work/CODE-PLAN.md`,
					content: null,
					contentHash: null,
					validation: null,
					approved: false,
					approvalStatus: "missing" as const,
					warnings: [error instanceof Error ? error.message : String(error)],
				};
			}
		})();
		let codeLog: unknown;
		try {
			const log = readCodeLogState(paths, phaseId, payload);
			codeLog = {
				exists: log.exists,
				targetPath: log.targetPath,
				mirrorPath: log.mirrorPath,
				entryCount: log.entryCount,
				entries: log.entries,
				lastEntry: log.lastEntry,
				entryHash: log.entryHash,
				logHash: log.logHash,
				currentStateHash: log.currentStateHash,
				stale: log.stale,
				warnings: log.warnings,
			};
		} catch (error) {
			if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") throw error;
			codeLog = {
				exists: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		const review = readCodeReview(paths, phaseId, payload);
		return okRead({
			target: "code",
			phase: {
				id: node.id,
				kind: node.kind,
				status: node.status,
				title: node.title,
				planState: node.keyInfo.planState,
				currentPlan: node.keyInfo.currentPlan,
				directory: phaseDir.relativePath,
			},
			codePlan: {
				exists: plan.exists,
				targetPath: plan.targetPath,
				planPath: plan.targetPath,
				planHash: plan.contentHash,
				contentHash: plan.contentHash,
				approved: plan.approved,
				approvalStatus: plan.approvalStatus,
				approvedByUser: plan.validation?.approvedByUser ?? false,
				valid: plan.validation?.valid ?? false,
				sections: plan.validation?.sections ?? null,
				errors: plan.validation?.errors ?? [],
				warnings: plan.warnings,
			},
			codeLog,
			codeReview: {
				exists: review.exists,
				targetPath: review.targetPath,
				mirrorPath: review.mirrorPath,
				reportHash: review.reportHash,
				contentHash: review.contentHash,
				report: review.report,
				warnings: review.warnings,
			},
			readOnly: true,
		});
	} catch (error) {
		return failFromError(error);
	}
}
