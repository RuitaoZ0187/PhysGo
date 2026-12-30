import { materialRoot, materialWork } from "../code/task.ts";
// Read-only inspection for target=derivation.

import { join } from "node:path";
import type { WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync } from "../files.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths } from "../storage/index.ts";

import { readDerivationBrief } from "./brief.ts";

import { readDerivationCheckpointState } from "./checkpoint.ts";

import { computeDerivationReviewStaleReasons, readPersistedDerivationReport } from "./review.ts";

type PlainRecord = Record<string, unknown>;

export function inspectDerivation(projectRoot: string, payload: PlainRecord): WorkflowResult<unknown> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const loaded = loadStateOrThrow(paths);
		const phaseId = payload.phaseId;
		if (typeof phaseId !== "string" || phaseId.length === 0) {
			const phases = loaded.state.workflow.nodes
				.filter((node) => node.kind === "derivation")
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
			return okRead({ target: "derivation", phases });
		}
		const node = findNode(loaded.state, phaseId);
		if (!node) {
			throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
		}
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (!phaseDir) {
			throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
		}
		const root = materialRoot(paths, node, phaseDir.relativePath, payload);
		const brief = (() => {
			try {
				return readDerivationBrief(paths, phaseId, payload);
			} catch (error) {
				if (error instanceof Error && "code" in error && (error as { code?: string }).code === "STATE_CORRUPT") {
					throw error;
				}
				return {
					exists: false,
					targetPath: `${materialWork(root)}/PHYSICS-BRIEF.md`,
					metadataPath: `${materialWork(root)}/PHYSICS-BRIEF.json`,
					content: null,
					contentHash: null,
					conventionsHash: null,
					planPath: null,
					planHash: null,
					staleReasons: [],
					validation: null,
					record: null,
					warnings: [error instanceof Error ? error.message : String(error)],
				};
			}
		})();
		let checkpoint: unknown;
		try {
			checkpoint = readDerivationCheckpointState(paths, phaseId, payload);
		} catch (error) {
			if (error instanceof Error && "code" in error && (error as { code?: string }).code === "STATE_CORRUPT") {
				throw error;
			}
			checkpoint = {
				exists: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		const reviewsDir = `${root}/reviews`;
		const reviewEntries: Record<string, unknown> = {};
		const latestReport = readPersistedDerivationReport(paths, `${reviewsDir}/DERIVATION-REVIEW.json`, payload);
		let latestStaleReasons: readonly string[] = [];
		if (latestReport.exists && latestReport.report) {
			latestStaleReasons = computeDerivationReviewStaleReasons(paths, phaseId, latestReport.report, payload);
			reviewEntries.latest = {
				targetPath: `${reviewsDir}/DERIVATION-REVIEW.json`,
				mode: latestReport.report.mode,
				verdict: latestReport.report.verdict,
				advisory: true,
				acceptance: false,
				reportHash: latestReport.report.reportHash,
				stale: latestStaleReasons.length > 0,
				staleReasons: latestStaleReasons,
				report: latestReport.report,
			};
		}
		const byMode: Record<string, unknown> = {};
		for (const mode of ["blind", "audit", "proof"] as const) {
			const persisted = readPersistedDerivationReport(
				paths,
				`${reviewsDir}/DERIVATION-REVIEW-${mode}.json`,
				payload,
			);
			if (persisted.exists && persisted.report) {
				const modeStaleReasons = computeDerivationReviewStaleReasons(paths, phaseId, persisted.report, payload);
				byMode[mode] = {
					targetPath: `${reviewsDir}/DERIVATION-REVIEW-${mode}.json`,
					verdict: persisted.report.verdict,
					advisory: true,
					acceptance: false,
					proofUserApproved: persisted.report.proofUserApproved ?? null,
					reportHash: persisted.report.reportHash,
					stale: modeStaleReasons.length > 0,
					staleReasons: modeStaleReasons,
					report: persisted.report,
				};
			}
		}
		const proofAction = readPersistedDerivationReport(paths, `${reviewsDir}/DERIVATION-PROOF.json`, payload);
		let proofSection: Record<string, unknown>;
		if (proofAction.exists && proofAction.report) {
			const proofStaleReasons = computeDerivationReviewStaleReasons(paths, phaseId, proofAction.report, payload);
			proofSection = {
				exists: true,
				targetPath: `${reviewsDir}/DERIVATION-PROOF.json`,
				valid: true,
				verdict: proofAction.report.verdict,
				proofUserApproved: proofAction.report.proofUserApproved === true,
				acceptance: false,
				advisory: true,
				reportHash: proofAction.report.reportHash,
				stale: proofStaleReasons.length > 0,
				staleReasons: proofStaleReasons,
				report: proofAction.report,
			};
		} else {
			proofSection = { exists: false, targetPath: `${reviewsDir}/DERIVATION-PROOF.json` };
		}
		const p0ReviewPath = `${phaseDir.relativePath}/REVIEW.json`;
		const p0ReviewExists = existsSync(join(paths.projectRoot, ...p0ReviewPath.split("/")));
		return okRead({
			target: "derivation",
			phase: {
				id: node.id,
				kind: node.kind,
				status: node.status,
				title: node.title,
				planState: node.keyInfo.planState,
				currentPlan: node.keyInfo.currentPlan,
				directory: phaseDir.relativePath,
			},
			brief: {
				exists: brief.exists,
				targetPath: brief.targetPath,
				metadataPath: brief.metadataPath ?? null,
				contentHash: brief.contentHash,
				briefHash: brief.contentHash,
				conventionsHash: brief.conventionsHash,
				planPath: brief.planPath,
				planHash: brief.planHash,
				stale: brief.staleReasons.length > 0,
				staleReasons: brief.staleReasons,
				content: brief.content,
				status: brief.validation?.approvalStatus ?? brief.record?.status ?? null,
				approvalStatus: brief.validation?.approvalStatus ?? brief.record?.status ?? null,
				approved: brief.validation?.approvedByUser === true,
				approvedByUser: brief.validation?.approvedByUser === true,
				readyToExecute: brief.validation?.readyToExecute === true,
				valid: brief.validation?.valid ?? false,
				errors: brief.validation?.errors ?? [],
				fields: brief.validation?.fields ?? null,
				record: brief.record,
				warnings: brief.warnings,
			},
			checkpoint,
			reviews: {
				latest: reviewEntries.latest ?? null,
				byMode,
				count: Object.keys(byMode).length,
				latestReport: { ...latestReport, staleReasons: latestStaleReasons },
				warnings: [
					...latestReport.warnings,
					...(latestStaleReasons.length > 0 ? [`latest review is stale: ${latestStaleReasons.join(", ")}`] : []),
				],
			},
			proof: proofSection,
			p0Review: { path: p0ReviewPath, exists: p0ReviewExists },
			readOnly: true,
		});
	} catch (error) {
		return failFromError(error);
	}
}
