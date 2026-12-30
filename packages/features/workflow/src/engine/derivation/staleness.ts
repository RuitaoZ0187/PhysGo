import { materialRoot, materialWork, type TaskRef } from "../code/task.ts";
// Derivation staleness helpers: bind brief/conventions/plan file hashes and
// derive stale reasons without any hard checklist or CAS dependency.

import type { WorkflowNode } from "../contracts/state.ts";
import { findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";
import type { StoragePaths } from "../storage/index.ts";

import { inspectArtifact } from "./fs-tx.ts";

export const DERIVATION_STALE_REASONS = [
	"brief_changed",
	"plan_changed",
	"conventions_changed",
	"state_changed",
] as const;

export type DerivationStaleReason = (typeof DERIVATION_STALE_REASONS)[number];

export const DERIVATION_BRIEF_RELATIVE_FILENAME = "work/PHYSICS-BRIEF.md";

export const DERIVATION_CONVENTIONS_RELATIVE_PATH = "state/conventions.json";

const HASH_READ_LIMIT = 2 * 1024 * 1024;

export interface DerivationFileHashes {
	readonly briefHash: string | null;
	readonly conventionsHash: string | null;
	readonly planPath: string | null;
	readonly planHash: string | null;
	readonly stateHash: string | null;
}

export interface DerivationRecordedHashes {
	readonly stateHash?: string | null;
	readonly briefHash?: string | null;
	readonly conventionsHash?: string | null;
	readonly planPath?: string | null;
	readonly planHash?: string | null;
}

function safeArtifactHash(paths: StoragePaths, relativePath: string | null): string | null {
	if (relativePath === null) return null;
	try {
		const artifact = inspectArtifact(paths, relativePath, HASH_READ_LIMIT);
		return artifact.exists ? artifact.contentHash : null;
	} catch {
		return null;
	}
}

export function currentDerivationHashes(
	paths: StoragePaths,
	node: WorkflowNode,
	stateHash: string | null,
	payload: TaskRef = {},
): DerivationFileHashes {
	const phaseDir = findPhaseDirectory(paths, node.id);
	const briefPath = phaseDir
		? `${materialWork(materialRoot(paths, node, phaseDir.relativePath, payload))}/PHYSICS-BRIEF.md`
		: null;
	let planPath: string | null = null;
	try {
		const plan = resolveCurrentPlan(paths, node);
		if (plan?.exists) planPath = plan.relativePath;
	} catch {
		planPath = null;
	}
	return {
		briefHash: safeArtifactHash(paths, briefPath),
		conventionsHash: safeArtifactHash(paths, DERIVATION_CONVENTIONS_RELATIVE_PATH),
		planPath,
		planHash: safeArtifactHash(paths, planPath),
		stateHash,
	};
}

function isBriefPath(path: string | null | undefined): boolean {
	return typeof path === "string" && path.endsWith("PHYSICS-BRIEF.md");
}

export function computeDerivationStaleReasons(
	paths: StoragePaths,
	node: WorkflowNode,
	currentStateHash: string,
	recorded: DerivationRecordedHashes,
	payload: TaskRef = {},
): { readonly staleReasons: DerivationStaleReason[]; readonly current: DerivationFileHashes } {
	const current = currentDerivationHashes(paths, node, currentStateHash, payload);
	const reasons: DerivationStaleReason[] = [];
	if (recorded.briefHash !== undefined && recorded.briefHash !== current.briefHash) {
		reasons.push("brief_changed");
	}
	let planChanged = false;
	if (recorded.planPath !== undefined && recorded.planPath !== null) {
		if (isBriefPath(recorded.planPath)) {
			// Records bound to an approved brief stored the brief hash as planHash.
			// New records carry briefHash, so a brief edit is reported as
			// brief_changed only; legacy records fall back to planHash comparison.
			if (recorded.briefHash === undefined) {
				if (recorded.planHash !== undefined && recorded.planHash !== current.briefHash) planChanged = true;
			}
		} else {
			const recordedPathHash = safeArtifactHash(paths, recorded.planPath);
			if (recorded.planHash !== undefined && recorded.planHash !== recordedPathHash) {
				planChanged = true;
			}
			if (current.planPath !== null && current.planPath !== recorded.planPath) {
				planChanged = true;
			}
		}
	} else if (recorded.planHash !== undefined) {
		// Legacy reviews may have bound an approved PHYSICS-BRIEF hash as planHash
		// without planPath; do not misreport that as PLAN drift when the brief hash
		// still matches.
		if (recorded.planHash !== current.planHash && recorded.planHash !== current.briefHash) planChanged = true;
	}
	if (planChanged) reasons.push("plan_changed");
	if (recorded.conventionsHash !== undefined && recorded.conventionsHash !== current.conventionsHash) {
		reasons.push("conventions_changed");
	}
	if (recorded.stateHash !== undefined && recorded.stateHash !== null && recorded.stateHash !== currentStateHash) {
		reasons.push("state_changed");
	}
	return { staleReasons: reasons, current };
}
