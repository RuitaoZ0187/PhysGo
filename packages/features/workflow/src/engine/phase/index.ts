// Phase layout and unified PLAN identity helpers (P0).
// Phase directories: phases/<phaseId>-<slug>/
// Unified PLAN file:  phases/<phaseId>-<slug>/<phaseId>-<MM>-PLAN.md
// Single resolver: resolveCurrentPlan (no <nodeId>-PLAN.md / <planId>-PLAN.md guessing).

import { join } from "node:path";
import { WorkflowOperationError, type WorkflowResult } from "../contracts/ports.ts";
import { type NodeKind, type PgStateV1, PLAN_ID_PATTERN, type WorkflowNode } from "../contracts/state.ts";
import { existsSync, lstatSync, readdirSync } from "../files.ts";

import { failFromError, okRead } from "../result.ts";

import { resolvePathInsideRoot, type StoragePaths } from "../storage/index.ts";

export const PHASES_RELATIVE_ROOT = "phases" as const;

const PHASE_ID_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?$/;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface ResolvedPhaseDir {
	readonly phaseId: string;
	readonly slug: string;
	readonly relativePath: string;
	readonly absolutePath: string;
}

export interface ResolvedCurrentPlan {
	readonly phaseId: string;
	readonly planId: string;
	readonly phaseDir: ResolvedPhaseDir;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly exists: boolean;
}

export function validatePhaseId(phaseId: string): void {
	if (typeof phaseId !== "string" || !PHASE_ID_PATTERN.test(phaseId)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid phaseId: ${String(phaseId)}`);
	}
}

export function validateSlug(slug: string): void {
	if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) {
		throw new WorkflowOperationError("INVALID_INPUT", "slug must match [a-z0-9][a-z0-9-]{0,63} (lowercase ascii)");
	}
}

export function slugify(value: string, fallback = "phase"): string {
	const raw = String(value ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	if (raw.length === 0) return fallback;
	return /^[a-z0-9]/.test(raw) ? raw : `p-${raw}`;
}

function phasesRootExists(paths: StoragePaths): boolean {
	const root = join(paths.projectRoot, PHASES_RELATIVE_ROOT);
	if (!existsSync(root)) return false;
	const stat = lstatSync(root);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "phases root must be a real directory");
	}
	return true;
}

export function findPhaseDirectory(paths: StoragePaths, phaseId: string): ResolvedPhaseDir | null {
	validatePhaseId(phaseId);
	if (!phasesRootExists(paths)) return null;
	const rootResolved = resolvePathInsideRoot(paths.projectRoot, PHASES_RELATIVE_ROOT, { allowMissing: false });
	const prefix = `${phaseId}-`;
	const matches: ResolvedPhaseDir[] = [];
	for (const entry of readdirSync(rootResolved.absolutePath, { withFileTypes: true })) {
		if (!entry.name.startsWith(prefix)) continue;
		const relativePath = `${PHASES_RELATIVE_ROOT}/${entry.name}`;
		if (entry.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `phase directory must not be a symlink: ${relativePath}`);
		}
		if (!entry.isDirectory()) {
			throw new WorkflowOperationError("CONFLICT", `phase path is not a directory: ${relativePath}`, { phaseId });
		}
		const absolutePath = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: false }).absolutePath;
		const slug = entry.name.slice(prefix.length);
		matches.push({ phaseId, slug, relativePath, absolutePath });
	}
	matches.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	if (matches.length === 0) return null;
	if (matches.length > 1) {
		throw new WorkflowOperationError("CONFLICT", `multiple phase directories match phase ${phaseId}`, {
			phaseId,
			directories: matches.map((m) => m.relativePath),
		});
	}
	return matches[0];
}

export function nextPlanId(node: WorkflowNode): string {
	if (node.keyInfo.currentPlan === null) return `${node.id}-01`;
	const match = /^(.+)-(\d{2,})$/.exec(node.keyInfo.currentPlan);
	if (!match || match[1] !== node.id) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`currentPlan ${node.keyInfo.currentPlan} does not match phase ${node.id}`,
		);
	}
	const next = Number(match[2]) + 1;
	if (!Number.isInteger(next) || next > 99) {
		throw new WorkflowOperationError("CONFLICT", "plan sequence exceeds 99");
	}
	return `${node.id}-${String(next).padStart(2, "0")}`;
}

export function planRelativePathFor(phaseDir: ResolvedPhaseDir, planId: string): string {
	if (!PLAN_ID_PATTERN.test(planId) || !planId.startsWith(`${phaseDir.phaseId}-`)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid planId for phase ${phaseDir.phaseId}: ${planId}`);
	}
	return `${phaseDir.relativePath}/${planId}-PLAN.md`;
}

/** Single PLAN resolver used by plan/resume/health/code/derivation/review/close/archive/migration. */
export function resolveCurrentPlan(paths: StoragePaths, node: WorkflowNode): ResolvedCurrentPlan | null {
	const planId = node.keyInfo.currentPlan;
	if (planId === null) return null;
	if (!PLAN_ID_PATTERN.test(planId)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `invalid currentPlan id: ${planId}`);
	}
	const phaseDir = findPhaseDirectory(paths, node.id);
	if (!phaseDir) {
		throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${node.id}`);
	}
	const relativePath = planRelativePathFor(phaseDir, planId);
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
	return {
		phaseId: node.id,
		planId,
		phaseDir,
		relativePath,
		absolutePath: resolved.absolutePath,
		exists: existsSync(resolved.absolutePath),
	};
}

export interface PlanResolutionCheck {
	readonly ok: boolean;
	readonly plan: ResolvedCurrentPlan | null;
	readonly reason?: string;
}

/** Non-throwing resolver for health/inspect. */
export function checkCurrentPlanResolution(paths: StoragePaths, node: WorkflowNode): PlanResolutionCheck {
	const planId = node.keyInfo.currentPlan;
	if (planId === null) {
		return {
			ok: node.keyInfo.planState === "none",
			plan: null,
			...(node.keyInfo.planState === "none" ? {} : { reason: "planState is not none but currentPlan is null" }),
		};
	}
	try {
		const plan = resolveCurrentPlan(paths, node);
		if (!plan) return { ok: false, plan: null, reason: "currentPlan resolution returned null" };
		if (!plan.exists) return { ok: false, plan, reason: `PLAN file missing: ${plan.relativePath}` };
		return { ok: true, plan };
	} catch (error) {
		return { ok: false, plan: null, reason: error instanceof Error ? error.message : String(error) };
	}
}

export function findNode(state: PgStateV1, phaseId: string): WorkflowNode | null {
	return state.workflow.nodes.find((node) => node.id === phaseId) ?? null;
}

export interface PhaseSummary {
	readonly id: string;
	readonly kind: NodeKind;
	readonly status: WorkflowNode["status"];
	readonly title: string;
	readonly oneLine: string;
	readonly planState: WorkflowNode["keyInfo"]["planState"];
	readonly currentPlan: string | null;
	readonly planFile: string | null;
	readonly planExists: boolean;
	readonly directory: string | null;
}

export function summarizePhase(paths: StoragePaths, node: WorkflowNode): PhaseSummary {
	let directory: string | null = null;
	let planFile: string | null = null;
	let planExists = false;
	try {
		const dir = findPhaseDirectory(paths, node.id);
		directory = dir?.relativePath ?? null;
		const plan = resolveCurrentPlan(paths, node);
		planFile = plan?.relativePath ?? null;
		planExists = plan?.exists ?? false;
	} catch {
		// health/inspect reports resolution failures separately
	}
	return {
		id: node.id,
		kind: node.kind,
		status: node.status,
		title: node.title,
		oneLine: node.oneLine,
		planState: node.keyInfo.planState,
		currentPlan: node.keyInfo.currentPlan,
		planFile,
		planExists,
		directory,
	};
}

export function listPhases(paths: StoragePaths, state: PgStateV1): WorkflowResult<readonly PhaseSummary[]> {
	try {
		const summaries = state.workflow.nodes.map((node) => summarizePhase(paths, node));
		return okRead(summaries);
	} catch (error) {
		return failFromError(error);
	}
}
