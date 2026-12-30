// Two-layer read-only health report (P0 read op `health`):
// engineering/consistency checks + research-semantic checks. Never writes,
// never repairs automatically, never executes git/process/network.

import {
	existsSync as nodeExistsSync,
	lstatSync as nodeLstatSync,
	readFileSync as nodeReadFileSync,
	statSync as nodeStatSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { verifyArchive } from "../archive/index.ts";
import { type ClockPort, WorkflowOperationError, type WorkflowResult } from "../contracts/ports.ts";
import type { PgStateV1, WorkflowNode } from "../contracts/state.ts";
import { type FormalDiscussionDocument, listFormalDiscussions } from "../discussions/formal.ts";
import { queryDiscussionContent } from "../discussions/index.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../files.ts";

import { auditLivingDocs } from "../living-docs/index.ts";

import { checkCurrentPlanResolution, findNode, findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";

import { listResultRecords, readCheckpointContent, readClaimSourceRecords } from "../records/index.ts";

import { failFromError, okRead } from "../result.ts";

import { computeScientificContentHash, readLatestReviewRecord } from "../review/index.ts";
import { createDefaultClock, loadStateOrThrow } from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";
import { readManagedStateMarkdown, renderStateMarkdown, STATE_DOC_PATH } from "../state-doc/index.ts";

import {
	readProjectFile,
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sha256Hex,
} from "../storage/index.ts";

export type HealthSeverity = "important" | "warning" | "info";

export type HealthLayer = "engineering" | "science";

export interface HealthIssue {
	readonly code: string;
	readonly severity: HealthSeverity;
	readonly layer: HealthLayer;
	readonly path?: string;
	readonly phaseId?: string;
	readonly message: string;
	readonly evidence?: unknown;
}

export interface WorkspaceStatusSnapshot {
	readonly available: boolean;
	readonly dirty?: boolean;
	readonly untracked?: number;
	readonly branch?: string;
	readonly note?: string;
}

export interface HealthComputeDir {
	readonly id: string;
	readonly path: string;
}

export interface HealthInput {
	readonly projectRoot: string;
	readonly scope?: "project" | "phase";
	readonly phaseId?: string;
	readonly includeInfo?: boolean;
	readonly workspaceStatus?: WorkspaceStatusSnapshot;
	readonly computeDirs?: readonly HealthComputeDir[];
}

export interface HealthReport {
	readonly readOnly: true;
	readonly generatedAt: string;
	readonly ok: boolean;
	readonly stateHash: string | null;
	readonly layers: {
		readonly engineering: readonly HealthIssue[];
		readonly science: readonly HealthIssue[];
	};
	readonly summary: { readonly important: number; readonly warning: number; readonly info: number };
	readonly workspaceStatus?: WorkspaceStatusSnapshot;
	readonly warnings: readonly string[];
}

function isUrlRef(ref: string): boolean {
	return /^https?:\/\//.test(ref);
}

function isResultRef(ref: string): boolean {
	return /^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(ref);
}

function checkRefExistence(
	paths: StoragePaths,
	state: PgStateV1,
	ref: string,
	location: string,
	phaseId: string,
	issues: HealthIssue[],
): void {
	if (isUrlRef(ref) || isResultRef(ref)) {
		if (isResultRef(ref)) {
			const [nodeId, resultId] = ref.split(":");
			const node = state.workflow.nodes.find((item) => item.id === nodeId);
			if (!node || !node.results.some((item) => item.id === resultId)) {
				issues.push({
					code: "DANGLING_RESULT_REF",
					severity: "important",
					layer: "engineering",
					phaseId,
					message: `result reference not found: ${ref} (at ${location})`,
				});
			}
		}
		return;
	}
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
		if (!existsSync(resolved.absolutePath)) {
			issues.push({
				code: "POINTER_MISSING",
				severity: "important",
				layer: "engineering",
				path: ref,
				phaseId,
				message: `referenced file does not exist: ${ref} (at ${location})`,
			});
		}
	} catch (error) {
		issues.push({
			code: "POINTER_DENIED",
			severity: "important",
			layer: "engineering",
			path: ref,
			phaseId,
			message: `referenced pointer is invalid/escapes project: ${ref} (${error instanceof Error ? error.message : String(error)})`,
		});
	}
}

function checkNodePointers(paths: StoragePaths, state: PgStateV1, node: WorkflowNode, issues: HealthIssue[]): void {
	for (const [index, artifact] of node.artifacts.entries()) {
		if (artifact.kind === "plan" && node.status !== "archived") {
			const check = checkCurrentPlanResolution(paths, node);
			if (check.plan && artifact.path !== check.plan.relativePath) {
				issues.push({
					code: "PLAN_ARTIFACT_MISMATCH",
					severity: "warning",
					layer: "engineering",
					path: artifact.path,
					phaseId: node.id,
					message: `plan artifact ${artifact.path} differs from resolved current plan ${check.plan.relativePath}`,
				});
			}
		}
		checkRefExistence(paths, state, artifact.path, `node.${node.id}.artifacts[${index}]`, node.id, issues);
	}
	for (const [index, evidence] of node.evidenceRefs.entries()) {
		checkRefExistence(paths, state, evidence.ref, `node.${node.id}.evidenceRefs[${index}]`, node.id, issues);
	}
	for (const result of node.results) {
		for (const ref of result.refs) {
			checkRefExistence(paths, state, ref, `node.${node.id}.results.${result.id}`, node.id, issues);
		}
	}
}

function checkArchiveEngineering(paths: StoragePaths, issues: HealthIssue[]): void {
	if (!existsSync(paths.archivedDir)) return;
	const result = verifyArchive(paths);
	if (!result.ok) {
		issues.push({
			code: "ARCHIVE_VERIFY_FAILED",
			severity: "important",
			layer: "engineering",
			path: "archived",
			message: result.error.message,
			evidence: result.error.details,
		});
	}
}

function checkRecordPointers(paths: StoragePaths, state: PgStateV1, issues: HealthIssue[]): void {
	const result = listResultRecords(paths);
	if (!result.ok) {
		issues.push({
			code: "RECORDS_INVALID",
			severity: "important",
			layer: "engineering",
			path: "records",
			message: result.error.message,
		});
		return;
	}
	for (const record of result.data) {
		if (!findNode(state, record.phase)) {
			issues.push({
				code: "RECORD_PHASE_MISSING",
				severity: "warning",
				layer: "engineering",
				path: `records/${record.id}.json`,
				message: `result record ${record.id} references missing phase ${record.phase}`,
			});
		}
		for (const ref of record.evidenceRefs) {
			checkRefExistence(paths, state, ref, `result.${record.id}`, record.phase, issues);
		}
	}
	try {
		const claims = readClaimSourceRecords(paths);
		for (const claim of claims) {
			if (!claim.locator || claim.locator.trim().length === 0) {
				issues.push({
					code: "CLAIM_SOURCE_LOCATOR_MISSING",
					severity: "warning",
					layer: "engineering",
					path: `records/claim-sources/${claim.claimId}.json`,
					message: `claim-source ${claim.claimId} has no locator`,
				});
			}
			if (claim.notesAreNotEvidence !== true) {
				issues.push({
					code: "CLAIM_SOURCE_NOTES_FLAG",
					severity: "important",
					layer: "engineering",
					path: `records/claim-sources/${claim.claimId}.json`,
					message: `claim-source ${claim.claimId} missing notesAreNotEvidence=true`,
				});
			}
		}
	} catch (error) {
		issues.push({
			code: "CLAIM_SOURCE_INVALID",
			severity: "important",
			layer: "engineering",
			path: "records/claim-sources",
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

function inspectGitUpward(start: string): { found: boolean; invalid?: string; repoRoot?: string } {
	let current = start;
	for (let depth = 0; depth < 64; depth++) {
		const gitPath = join(current, ".git");
		try {
			const info = nodeLstatSync(gitPath);
			if (info.isSymbolicLink()) return { found: false, invalid: `${gitPath} is a symbolic link` };
			if (info.isDirectory()) {
				if (nodeExistsSync(join(gitPath, "HEAD"))) return { found: true, repoRoot: current };
				return { found: false, invalid: `${gitPath} is missing HEAD` };
			}
			if (info.isFile()) {
				const text = nodeReadFileSync(gitPath, "utf8").trim();
				if (/^gitdir:\s*\S+/.test(text)) return { found: true, repoRoot: current };
				return { found: false, invalid: `${gitPath} is not a valid gitdir pointer` };
			}
			return { found: false, invalid: `${gitPath} is not a Git repository` };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && (error as { code?: string }).code === "ENOENT")) {
				return { found: false, invalid: `${gitPath} is unreadable` };
			}
		}
		const parent = dirname(current);
		if (parent === current) return { found: false };
		try {
			const parentInfo = nodeStatSync(parent);
			if (!parentInfo.isDirectory()) return { found: false };
		} catch {
			return { found: false };
		}
		current = parent;
	}
	return { found: false };
}

function checkEngineering(paths: StoragePaths, state: PgStateV1, input: HealthInput, issues: HealthIssue[]): void {
	const formalByPhase = new Map<string, FormalDiscussionDocument[]>();
	const formalStatusById = new Map<string, FormalDiscussionDocument["status"]>();
	const formalStatusByPath = new Map<string, FormalDiscussionDocument["status"]>();
	const inScope = (phaseId: string) => input.scope !== "phase" || !input.phaseId || input.phaseId === phaseId;
	for (const node of state.workflow.nodes) {
		let dir = null;
		try {
			dir = findPhaseDirectory(paths, node.id);
		} catch {
			dir = null;
		}
		if (!dir) continue;
		try {
			const formal = listFormalDiscussions(paths.projectRoot, node.id, dir.relativePath);
			formalByPhase.set(node.id, formal.documents);
			if (inScope(node.id)) {
				for (const warning of formal.warnings) {
					issues.push({
						code: "FORMAL_DISCUSSION_INVALID",
						severity: "warning",
						layer: "engineering",
						phaseId: node.id,
						path: dir.relativePath,
						message: warning,
					});
				}
			}
			for (const doc of formal.documents) {
				formalStatusById.set(doc.id, doc.status);
				formalStatusByPath.set(doc.path, doc.status);
			}
		} catch {
			// malformed phase directories are reported by PHASE_DIR_CONFLICT / pointer checks
		}
	}
	if (input.scope !== "phase" && existsSync(join(paths.projectRoot, "phases"))) {
		const known = new Set(state.workflow.nodes.map((node) => node.id));
		try {
			for (const entry of readdirSync(join(paths.projectRoot, "phases")).sort()) {
				const match = /^(\d{2}(?:\.\d+)?)-/.exec(entry);
				if (!match || known.has(match[1]!)) continue;
				const relativePath = `phases/${entry}`;
				try {
					const formal = listFormalDiscussions(paths.projectRoot, match[1]!, relativePath);
					for (const warning of formal.warnings) {
						issues.push({
							code: "FORMAL_DISCUSSION_INVALID",
							severity: "warning",
							layer: "engineering",
							phaseId: match[1]!,
							path: relativePath,
							message: warning,
						});
					}
					for (const doc of formal.documents) {
						issues.push({
							code: "FORMAL_DISCUSSION_ORPHAN",
							severity: "warning",
							layer: "engineering",
							phaseId: match[1]!,
							path: doc.path,
							message: `formal discussion ${doc.id} has no phase node in state/state.json (orphan); check phase ownership before continuing`,
						});
					}
				} catch {
					// unsafe or unreadable orphan phase directory
				}
			}
		} catch {
			// ignore unreadable phases root; storage checks cover it
		}
	}
	if (input.scope !== "phase") {
		for (const decision of state.currentSynthesis.activeDecisions) {
			for (const ref of decision.refs) {
				const status = formalStatusByPath.get(ref);
				if (status === "superseded" || status === "rejected") {
					issues.push({
						code: "WITHDRAWN_DISCUSSION_ACTIVE_DECISION",
						severity: "warning",
						layer: "engineering",
						...(decision.nodeId ? { phaseId: decision.nodeId } : {}),
						path: ref,
						message: `active decision ${decision.id} still references withdrawn formal discussion ${ref} (status ${status})`,
					});
				}
			}
		}
	}
	const gitProbe = inspectGitUpward(paths.projectRoot);
	if (!gitProbe.found) {
		if (gitProbe.invalid) {
			issues.push({
				code: "GIT_REPOSITORY_INVALID",
				severity: "warning",
				layer: "engineering",
				path: ".git",
				message: `local Git repository is invalid: ${gitProbe.invalid} (read-only check)`,
			});
		} else {
			issues.push({
				code: "GIT_REPOSITORY_MISSING",
				severity: "warning",
				layer: "engineering",
				path: ".git",
				message:
					"formal new-format project is not inside a local Git repository; initialize local Git before Save Work (read-only check)",
			});
		}
	}
	const stateDocPath = join(paths.projectRoot, STATE_DOC_PATH);
	if (existsSync(stateDocPath)) {
		try {
			const stateDocInfo = lstatSync(stateDocPath);
			if (stateDocInfo.isSymbolicLink() || !stateDocInfo.isFile()) {
				issues.push({
					code: "STATE_MD_UNSAFE",
					severity: "important",
					layer: "engineering",
					path: STATE_DOC_PATH,
					message: "STATE.md must be a regular file without symbolic links",
				});
				throw new Error("unsafe STATE.md");
			}
			const existing = readFileSync(stateDocPath, "utf8");
			const expected = renderStateMarkdown(state);
			const managed = readManagedStateMarkdown(existing);
			if (managed === null && existing !== expected) {
				issues.push({
					code: "STATE_MD_LEGACY_OR_HANDWRITTEN",
					severity: "warning",
					layer: "engineering",
					path: STATE_DOC_PATH,
					message:
						"STATE.md has no managed block (legacy/handwritten); Save Work will preserve outside text and add a managed block (read-only check)",
				});
			} else if (managed !== null && managed.replace(/\s+$/, "") !== expected.replace(/\s+$/, "")) {
				issues.push({
					code: "STATE_MD_DRIFT",
					severity: "warning",
					layer: "engineering",
					path: STATE_DOC_PATH,
					message:
						"STATE.md differs from current state.json synthesis; run Save Work to regenerate it (read-only check)",
				});
			}
		} catch {
			// unreadable files are reported by storage/pointer checks
		}
	}
	// legacy active PhysGo layout / stray files
	if (existsSync(join(paths.projectRoot, "PhysGo", "state.json"))) {
		issues.push({
			code: "LEGACY_PHYSGO_STATE_PRESENT",
			severity: "warning",
			layer: "engineering",
			path: "PhysGo/state.json",
			message:
				"legacy PhysGo/state.json exists alongside state/state.json; migrate via maintenance migration or archive old layout",
		});
	}
	for (const node of state.workflow.nodes) {
		if (input.scope === "phase" && input.phaseId && node.id !== input.phaseId) continue;
		let phaseDir = null;
		try {
			phaseDir = findPhaseDirectory(paths, node.id);
		} catch (error) {
			issues.push({
				code: "PHASE_DIR_CONFLICT",
				severity: "important",
				layer: "engineering",
				phaseId: node.id,
				message: error instanceof Error ? error.message : String(error),
			});
		}
		if (phaseDir) {
			const formalDocs = formalByPhase.get(node.id) ?? [];
			for (const name of readdirSync(phaseDir.absolutePath).sort()) {
				if (!/^\d{2}(?:\.\d+)?-\d{2}-PLAN\.md$/.test(name)) continue;
				const planPath = `${phaseDir.relativePath}/${name}`;
				let planContent: string;
				try {
					const planInfo = lstatSync(join(paths.projectRoot, planPath));
					if (planInfo.isSymbolicLink() || !planInfo.isFile()) {
						issues.push({
							code: "PLAN_FILE_UNSAFE",
							severity: "important",
							layer: "engineering",
							phaseId: node.id,
							path: planPath,
							message: "PLAN file must be a regular file without symbolic links",
						});
						continue;
					}
					planContent = readFileSync(join(paths.projectRoot, planPath), "utf8");
				} catch {
					continue;
				}
				const seen = new Set<string>();
				for (const match of planContent.matchAll(
					/Discuss\s+((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?-(?:0[1-9]|[1-9][0-9]))/g,
				)) {
					const refId = match[1]!;
					if (seen.has(refId)) continue;
					seen.add(refId);
					const refStatus = formalStatusById.get(refId);
					if (refStatus === "superseded" || refStatus === "rejected") {
						issues.push({
							code: "WITHDRAWN_DISCUSSION_REFERENCED",
							severity: "warning",
							layer: "engineering",
							phaseId: node.id,
							path: planPath,
							message: `plan references withdrawn formal discussion Discuss ${refId} (status ${refStatus}); review the affected basis; the plan number stays unchanged`,
						});
					} else if (refStatus === undefined) {
						const samePhase = refId.startsWith(`${node.id}-`);
						if (samePhase || formalDocs.length > 0) {
							issues.push({
								code: "DISCUSSION_REFERENCE_MISSING",
								severity: "warning",
								layer: "engineering",
								phaseId: node.id,
								path: planPath,
								message: `plan references formal discussion Discuss ${refId}, but no matching DISCUSS file exists`,
							});
						}
					}
				}
			}
		}
		if (!phaseDir && node.status !== "planned" && node.keyInfo.planState !== "none") {
			issues.push({
				code: "PHASE_DIR_MISSING",
				severity: "important",
				layer: "engineering",
				phaseId: node.id,
				message: `phase directory missing for phase ${node.id}`,
			});
		}
		const check =
			node.status === "archived"
				? { ok: true, plan: null, reason: undefined }
				: checkCurrentPlanResolution(paths, node);
		if (!check.ok) {
			if (node.keyInfo.planState !== "none" || node.keyInfo.currentPlan !== null) {
				issues.push({
					code: "PLAN_RESOLUTION_INVALID",
					severity: "important",
					layer: "engineering",
					phaseId: node.id,
					message: check.reason ?? "current plan cannot be resolved",
				});
			}
		}
		if (phaseDir) {
			try {
				const names = readdirSync(phaseDir.absolutePath).filter((name) => /-PLAN\.md$/i.test(name));
				const expected = check.plan ? `${check.plan.planId}-PLAN.md` : null;
				for (const name of names) {
					if (expected && name === expected) continue;
					issues.push({
						code: "UNREGISTERED_PLAN_FILE",
						severity: "warning",
						layer: "engineering",
						phaseId: node.id,
						path: `${phaseDir.relativePath}/${name}`,
						message: `PLAN file not referenced by state.currentPlan (${node.keyInfo.currentPlan ?? "null"}): ${name}`,
					});
				}
			} catch {
				// bounded best-effort
			}
		}
		if (node.status === "accepted") {
			const closeRelative = phaseDir ? `${phaseDir.relativePath}/CLOSE.json` : null;
			const summaryRelative = phaseDir ? `${phaseDir.relativePath}/${node.id}-SUMMARY.md` : null;
			const closeRaw = closeRelative ? readProjectFile(paths, closeRelative) : null;
			const summaryRaw = summaryRelative ? readProjectFile(paths, summaryRelative) : null;
			if (closeRaw === null) {
				issues.push({
					code: "ACCEPTED_WITHOUT_CLOSE",
					severity: "important",
					layer: "engineering",
					phaseId: node.id,
					message: `accepted phase ${node.id} has no CLOSE.json`,
				});
			}
			if (summaryRaw === null) {
				issues.push({
					code: "ACCEPTED_WITHOUT_SUMMARY",
					severity: "warning",
					layer: "engineering",
					phaseId: node.id,
					message: `accepted phase ${node.id} has no SUMMARY.md`,
				});
			}
			if (closeRaw !== null && phaseDir) {
				try {
					const close = JSON.parse(closeRaw) as Record<string, unknown>;
					const mismatch = (message: string): void => {
						issues.push({
							code: "CLOSE_BINDING_MISMATCH",
							severity: "important",
							layer: "engineering",
							phaseId: node.id,
							path: closeRelative ?? undefined,
							message,
						});
					};
					if (close.schemaVersion !== "pg-close-1" || close.phaseId !== node.id) {
						mismatch(`CLOSE.json schemaVersion/phaseId binding invalid for phase ${node.id}`);
					}
					const plan = resolveCurrentPlan(paths, node);
					const planRaw = plan?.exists ? readProjectFile(paths, plan.relativePath) : null;
					const expectedPlanHash = planRaw !== null ? `sha256:${sha256Hex(planRaw)}` : null;
					if (expectedPlanHash === null || close.planHash !== expectedPlanHash) {
						mismatch("CLOSE.json planHash does not match the current PLAN file");
					}
					const expectedSummaryHash = summaryRaw !== null ? `sha256:${sha256Hex(summaryRaw)}` : null;
					if (expectedSummaryHash === null || close.summaryHash !== expectedSummaryHash) {
						mismatch("CLOSE.json summaryHash does not match the SUMMARY.md file");
					}
					const reviewRelative = `${phaseDir.relativePath}/REVIEW.json`;
					const reviewRaw = readProjectFile(paths, reviewRelative);
					const expectedReviewHash = reviewRaw !== null ? `sha256:${sha256Hex(reviewRaw)}` : null;
					if (expectedReviewHash === null || close.reviewHash !== expectedReviewHash) {
						mismatch("CLOSE.json reviewHash does not match the REVIEW.json file");
					}
					const latestReview = readLatestReviewRecord(paths, node.id);
					if (
						latestReview.record &&
						typeof close.reviewedStateHash === "string" &&
						close.reviewedStateHash !== latestReview.record.reviewedStateHash
					) {
						mismatch("CLOSE.json reviewedStateHash does not match the bound REVIEW.json");
					}
					const currentContentHash = computeScientificContentHash(paths, state, node);
					if (close.contentHash !== currentContentHash) {
						mismatch(
							`CLOSE.json contentHash does not match current scientific content (recorded ${String(close.contentHash)}, current ${currentContentHash})`,
						);
					}
					if (typeof close.verdict !== "string" || !close.verdict) {
						mismatch("CLOSE.json missing verdict");
					}
				} catch (error) {
					issues.push({
						code: "CLOSE_RECORD_INVALID",
						severity: "important",
						layer: "engineering",
						phaseId: node.id,
						path: closeRelative ?? undefined,
						message: `CLOSE.json invalid: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
		}
		if (node.status === "archived" && phaseDir) {
			const stub = join(phaseDir.absolutePath, "ARCHIVED.md");
			const stubJson = join(phaseDir.absolutePath, "ARCHIVED.json");
			if (!existsSync(stub) && !existsSync(stubJson)) {
				issues.push({
					code: "ARCHIVED_STUB_MISSING",
					severity: "warning",
					layer: "engineering",
					phaseId: node.id,
					message: `archived phase ${node.id} missing archive stub/pointer`,
				});
			}
		}
		checkNodePointers(paths, state, node, issues);
	}
	checkRecordPointers(paths, state, issues);
	for (const issue of auditLivingDocs(paths, state)) {
		issues.push({
			code: issue.code,
			severity: issue.severity === "notice" ? "warning" : issue.severity,
			layer: "engineering",
			path: issue.path,
			message: issue.message,
		});
	}
	checkArchiveEngineering(paths, issues);
	// lock/temp leftovers
	const lockPath = join(paths.workflowDir, "lock.json");
	if (existsSync(lockPath)) {
		issues.push({
			code: "LOCK_FILE_PRESENT",
			severity: "warning",
			layer: "engineering",
			path: "state/.workflow/lock.json",
			message:
				"project lock file is present; if no writer is active, inspect/clean it manually (health never repairs)",
		});
	}
	try {
		if (existsSync(paths.stateDir)) {
			for (const name of readdirSync(paths.stateDir)) {
				if (name.includes(".tmp-")) {
					issues.push({
						code: "TEMP_FILE_PRESENT",
						severity: "warning",
						layer: "engineering",
						path: `state/${name}`,
						message: "leftover temporary write file present",
					});
				}
			}
		}
	} catch {
		// ignore
	}
	if (input.workspaceStatus) {
		if (!input.workspaceStatus.available) {
			issues.push({
				code: "GIT_STATUS_UNAVAILABLE",
				severity: "info",
				layer: "engineering",
				message: input.workspaceStatus.note ?? "workspace git status unavailable (not blocking ordinary save)",
			});
		} else if (input.workspaceStatus.dirty === true) {
			issues.push({
				code: "WORKSPACE_DIRTY",
				severity: "info",
				layer: "engineering",
				message: `workspace has uncommitted changes (untracked=${input.workspaceStatus.untracked ?? 0}); git dirty is normal during active research`,
			});
		}
	}
	for (const compute of input.computeDirs ?? []) {
		const memoryPath = join(compute.path, "LOGIC-MEMORY.md");
		if (!existsSync(memoryPath)) {
			issues.push({
				code: "LOGIC_MEMORY_MISSING",
				severity: "warning",
				layer: "engineering",
				path: `${compute.path}/LOGIC-MEMORY.md`,
				message: `compute tree ${compute.id} has no LOGIC-MEMORY.md yet (knowledge gap, not a blocker)`,
			});
		}
	}
	// guide legacy path hints
	const guidesDir = join(paths.projectRoot, "guides");
	if (existsSync(guidesDir)) {
		try {
			const guidesStat = lstatSync(guidesDir);
			if (guidesStat.isSymbolicLink() || !guidesStat.isDirectory()) {
				issues.push({
					code: "GUIDES_INVALID",
					severity: "important",
					layer: "engineering",
					path: "guides",
					message: "guides must be a real directory inside the project",
				});
			} else {
				for (const name of readdirSync(guidesDir)) {
					if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/.test(name)) continue;
					let content: string;
					try {
						const full = join(guidesDir, name);
						const info = lstatSync(full);
						if (info.isSymbolicLink() || !info.isFile()) {
							throw new WorkflowOperationError("PATH_DENIED", "guide must be a regular file");
						}
						resolvePathInsideRoot(paths.projectRoot, `guides/${name}`, { allowMissing: false });
						content = readFileSync(full, "utf8");
					} catch (error) {
						issues.push({
							code: "GUIDE_PATH_INVALID",
							severity: "important",
							layer: "engineering",
							path: `guides/${name}`,
							message: error instanceof Error ? error.message : String(error),
						});
						continue;
					}
					if (/PhysGo\/(?:state\.json|phases)/.test(content)) {
						issues.push({
							code: "GUIDE_LEGACY_PATH_HINT",
							severity: "info",
							layer: "engineering",
							path: `guides/${name}`,
							message:
								"guide mentions legacy PhysGo/ active paths; review manually (health never rewrites guides)",
						});
					}
				}
			}
		} catch {
			// ignore
		}
	}
}

function checkScience(paths: StoragePaths, state: PgStateV1, stateHash: string, issues: HealthIssue[]): void {
	const allRecords = listResultRecords(paths);
	for (const node of state.workflow.nodes) {
		if (node.status === "archived") continue;
		if (node.status === "in_review" && node.keyInfo.planState !== "done") {
			issues.push({
				code: "REVIEW_STATE_INCONSISTENT",
				severity: "warning",
				layer: "science",
				phaseId: node.id,
				message: `phase ${node.id} is in_review but planState is ${node.keyInfo.planState} (expected done)`,
			});
		}
		if (node.status === "accepted" && node.keyInfo.planState !== "done") {
			issues.push({
				code: "ACCEPTED_PLAN_NOT_DONE",
				severity: "warning",
				layer: "science",
				phaseId: node.id,
				message: `phase ${node.id} is accepted but planState is ${node.keyInfo.planState} (expected done)`,
			});
		}
		const phaseDir = findPhaseDirectory(paths, node.id);
		// review record binding / staleness (best-effort schema read; detailed verify lives in review module)
		if (phaseDir) {
			const reviewPath = join(phaseDir.absolutePath, "REVIEW.json");
			if (existsSync(reviewPath)) {
				try {
					const latest = readLatestReviewRecord(paths, node.id);
					if (latest.validationErrors.length > 0) {
						issues.push({
							code: "REVIEW_RECORD_INVALID",
							severity: "important",
							layer: "science",
							phaseId: node.id,
							path: `${phaseDir.relativePath}/REVIEW.json`,
							message: `REVIEW.json validation failed: ${latest.validationErrors.map((item) => item.message).join("; ")}`,
						});
					} else if (latest.record) {
						const review = latest.record;
						if (review.phaseId !== node.id) {
							issues.push({
								code: "REVIEW_BINDING_INVALID",
								severity: "warning",
								layer: "science",
								phaseId: node.id,
								path: `${phaseDir.relativePath}/REVIEW.json`,
								message: "REVIEW.json phaseId does not match phase",
							});
						}
						const currentScienceHash = computeScientificContentHash(paths, state, node);
						if (review.contentHash !== currentScienceHash) {
							issues.push({
								code: "REVIEW_STALE",
								severity: "important",
								layer: "science",
								phaseId: node.id,
								path: `${phaseDir.relativePath}/REVIEW.json`,
								message: `review is stale: scientific content changed since REVIEW.json (recorded ${review.contentHash}, current ${currentScienceHash}); re-review before close`,
							});
						}
						if (review.reviewedStateHash !== stateHash) {
							issues.push({
								code: "REVIEW_STATE_HASH_DIFFERS",
								severity: "info",
								layer: "science",
								phaseId: node.id,
								path: `${phaseDir.relativePath}/REVIEW.json`,
								message:
									"state changed since REVIEW.json (focus/todo/activity changes are not scientific staleness; close re-checks current state hash)",
							});
						}
					}
				} catch (error) {
					issues.push({
						code: "REVIEW_RECORD_INVALID",
						severity: "important",
						layer: "science",
						phaseId: node.id,
						path: `${phaseDir.relativePath}/REVIEW.json`,
						message: `REVIEW.json invalid: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
			// active decisions vs discussion effective current entries
			const discussionPath = join(phaseDir.absolutePath, `${node.id}-DISCUSSION.md`);
			if (existsSync(discussionPath)) {
				try {
					const query = queryDiscussionContent(readFileSync(discussionPath, "utf8"));
					const activeForNode = state.currentSynthesis.activeDecisions.filter((item) => item.nodeId === node.id);
					const activeIds = new Set(activeForNode.map((item) => item.id));
					for (const entry of query.entries) {
						if (
							(entry.effectiveStatus === "superseded" || entry.effectiveStatus === "rejected") &&
							activeIds.has(entry.id)
						) {
							issues.push({
								code: "SUPERSEDED_DECISION_ACTIVE",
								severity: "important",
								layer: "science",
								phaseId: node.id,
								message: `state.activeDecisions still treats ${entry.id} (${entry.effectiveStatus}) as active`,
							});
						}
						if (entry.effectiveStatus === "reopened" && activeIds.has(entry.id)) {
							issues.push({
								code: "REOPENED_DECISION_ACTIVE",
								severity: "important",
								layer: "science",
								phaseId: node.id,
								message: `state.activeDecisions still treats ${entry.id} (reopened/pending) as active; reopened decisions must be adjudicated and are not approval to execute`,
							});
						}
					}
					const expectedIds = new Set(query.current.map((entry) => entry.id));
					for (const id of expectedIds) {
						if (!activeIds.has(id)) {
							issues.push({
								code: "ACTIVE_DECISIONS_DRIFT",
								severity: "warning",
								layer: "science",
								phaseId: node.id,
								message: `discussion has current decision ${id} not mirrored in state.activeDecisions`,
							});
						}
					}
					const knownIds = new Set(query.entries.map((entry) => entry.id));
					for (const item of activeForNode) {
						if (!knownIds.has(item.id)) {
							issues.push({
								code: "ACTIVE_DECISIONS_DRIFT",
								severity: "warning",
								layer: "science",
								phaseId: node.id,
								message: `state.activeDecisions lists ${item.id} which is not present in discussion originals`,
							});
						}
					}
				} catch (error) {
					issues.push({
						code: "DISCUSSION_INVALID",
						severity: "important",
						layer: "science",
						phaseId: node.id,
						path: `${phaseDir.relativePath}/${node.id}-DISCUSSION.md`,
						message: error instanceof Error ? error.message : String(error),
					});
				}
			}
			const checkpoint = readCheckpointContent(paths, phaseDir.relativePath);
			if (node.keyInfo.planState === "done" && node.status === "in_review") {
				const reviewExists = existsSync(reviewPath);
				if (!reviewExists) {
					issues.push({
						code: "REVIEW_REQUIRED",
						severity: "warning",
						layer: "science",
						phaseId: node.id,
						message: `phase ${node.id} is in_review without REVIEW.json; close requires a recorded review bound to current science content`,
					});
				}
			}
			if (node.status === "in_review" || node.status === "accepted") {
				const hasEvidence =
					node.evidenceRefs.length > 0 ||
					node.results.length > 0 ||
					node.artifacts.length > 0 ||
					(checkpoint !== null && checkpoint.trim().length > 0);
				if (!hasEvidence) {
					issues.push({
						code: "CONCLUSION_EVIDENCE_MISSING",
						severity: "warning",
						layer: "science",
						phaseId: node.id,
						message: `phase ${node.id} is ${node.status} but has no evidence/results/artifacts/checkpoint pointer`,
					});
				}
			}
		}
		// negative result records not summarized
		if (allRecords.ok) {
			const negativeForPhase = allRecords.data.filter(
				(record) => record.phase === node.id && record.kind === "negative",
			);
			if (negativeForPhase.length > 0) {
				const negativeIds = negativeForPhase.map((record) => record.id);
				const inSynthesis = state.currentSynthesis.negativeResults.some(
					(item) =>
						item.nodeId === node.id ||
						item.refs?.some((ref) => negativeIds.some((id) => ref.includes(`records/${id}`))),
				);
				if (!inSynthesis) {
					issues.push({
						code: "NEGATIVE_RESULT_NOT_IN_SYNTHESIS",
						severity: "warning",
						layer: "science",
						phaseId: node.id,
						message: `negative result records exist for phase ${node.id} but currentSynthesis.negativeResults has no pointer`,
					});
				}
			}
		}
	}
	if (state.openQuestions.some((q) => q.status === "open")) {
		issues.push({
			code: "OPEN_QUESTIONS_PRESENT",
			severity: "info",
			layer: "science",
			message: `${state.openQuestions.filter((q) => q.status === "open").length} open research question(s) remain`,
		});
	}
	// guide / logic memory stale path detection is best-effort info only
	for (const node of state.workflow.nodes) {
		if (node.status === "accepted" && node.results.some((result) => result.status === "provisional")) {
			issues.push({
				code: "ACCEPTED_WITH_PROVISIONAL_RESULT",
				severity: "warning",
				layer: "science",
				phaseId: node.id,
				message: `accepted phase ${node.id} still has provisional result pointer(s); ensure limits/conditions are recorded`,
			});
		}
	}
}

function sortIssues(issues: HealthIssue[]): HealthIssue[] {
	const order: Record<HealthSeverity, number> = { important: 0, warning: 1, info: 2 };
	return issues
		.map((issue, index) => ({ issue, index }))
		.sort((a, b) => order[a.issue.severity] - order[b.issue.severity] || a.index - b.index)
		.map((item) => item.issue);
}

export function previewHealth(
	input: HealthInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<HealthReport> {
	try {
		const clock = options.clock ?? createDefaultClock();
		const generatedAt = clock.now();
		const paths = resolveStoragePaths(input.projectRoot);
		const warnings: string[] = [];
		let state: PgStateV1;
		let stateHash: string;
		try {
			const loaded = loadStateOrThrow(paths);
			const validation = validatePgStateV1(loaded.state);
			if (!validation.ok) {
				const issues: HealthIssue[] = validation.errors.map((error) => ({
					code: error.code,
					severity: "important",
					layer: "engineering",
					path: error.path,
					message: `${error.message} (${error.path})`,
				}));
				return okRead<HealthReport>({
					readOnly: true,
					generatedAt,
					ok: false,
					stateHash: null,
					layers: { engineering: issues, science: [] },
					summary: { important: issues.length, warning: 0, info: 0 },
					...(input.workspaceStatus ? { workspaceStatus: input.workspaceStatus } : {}),
					warnings: ["state failed validation; further checks skipped"],
				});
			}
			state = validation.state;
			stateHash = loaded.stateHash;
		} catch (error) {
			const issue: HealthIssue = {
				code: "STATE_UNREADABLE",
				severity: "important",
				layer: "engineering",
				path: "state/state.json",
				message: error instanceof Error ? error.message : String(error),
			};
			return okRead<HealthReport>({
				readOnly: true,
				generatedAt,
				ok: false,
				stateHash: null,
				layers: { engineering: [issue], science: [] },
				summary: { important: 1, warning: 0, info: 0 },
				...(input.workspaceStatus ? { workspaceStatus: input.workspaceStatus } : {}),
				warnings: ["state unreadable; health is read-only and does not repair"],
			});
		}
		const engineering: HealthIssue[] = [];
		const science: HealthIssue[] = [];
		checkEngineering(paths, state, input, engineering);
		checkScience(paths, state, stateHash, science);
		const filterPhase =
			input.scope === "phase" && input.phaseId
				? (issue: HealthIssue) => issue.phaseId === input.phaseId
				: () => true;
		let eng = engineering.filter(filterPhase);
		let sci = science.filter(filterPhase);
		if (input.includeInfo === false) {
			eng = eng.filter((issue) => issue.severity !== "info");
			sci = sci.filter((issue) => issue.severity !== "info");
		}
		eng = sortIssues(eng);
		sci = sortIssues(sci);
		const all = [...eng, ...sci];
		const summary = {
			important: all.filter((issue) => issue.severity === "important").length,
			warning: all.filter((issue) => issue.severity === "warning").length,
			info: all.filter((issue) => issue.severity === "info").length,
		};
		return okRead<HealthReport>(
			{
				readOnly: true,
				generatedAt,
				ok: summary.important === 0,
				stateHash,
				layers: { engineering: eng, science: sci },
				summary,
				...(input.workspaceStatus ? { workspaceStatus: input.workspaceStatus } : {}),
				warnings,
			},
			warnings.length > 0 ? warnings : undefined,
		);
	} catch (error) {
		return failFromError(error);
	}
}
