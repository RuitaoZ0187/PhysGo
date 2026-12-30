import { withRecovery } from "../recovery.ts";

// Minimal project initialization and lookup for the P0 new layout.
// New project layout: state/state.json is the only mandatory artifact; other
// directories/files are created on demand. Legacy PhysGo/ is only handled by
// the explicit one-time maintenance migration tool (see maintenance/migration.ts).

import { isAbsolute, join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	toWorkflowError,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { PG_STATE_SCHEMA_VERSION, type PgStateV1, type ProjectMode } from "../contracts/state.ts";
import { currentWrite, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "../files.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import { computeDigest, computeStateHash, createDefaultClock } from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import {
	ensurePrivateDir,
	formatJson,
	resolveStoragePaths,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

export const NEW_STATE_RELATIVE_PATH = "state/state.json" as const;

export function createInitialState(name: string, mode: ProjectMode, now: string): PgStateV1 {
	const state: PgStateV1 = {
		schemaVersion: PG_STATE_SCHEMA_VERSION,
		updatedAt: now,
		project: { name, mode },
		focus: null,
		workflow: { nodes: [], edges: [] },
		todos: [],
		openQuestions: [],
		humanReminders: [],
		currentSynthesis: {
			method: { summary: "", refs: [] },
			code: { summary: "", refs: [] },
			data: { summary: "", refs: [] },
			selectedResults: [],
			activeDecisions: [],
			limitsAndOpen: [],
			negativeResults: [],
		},
		recentActivity: [],
	};
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "initial state failed validation", {
			errors: validation.errors,
		});
	}
	return state;
}

export interface ProjectInitInput {
	readonly targetRoot: string;
	readonly project: { readonly name: string; readonly mode: ProjectMode };
}

export interface ProjectInitPreview {
	readonly previewDigest: string;
	readonly baseStateHash: null;
	readonly targetRoot: string;
	readonly files: readonly string[];
	readonly warnings: readonly string[];
	readonly stateHash: string;
}

export interface ProjectInitApplyInput extends ProjectInitInput {
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
}

export interface ProjectInitResult {
	readonly stateHash: string;
	readonly projectRoot: string;
	readonly createdFiles: readonly string[];
}

function validateInitInput(input: ProjectInitInput): void {
	if (typeof input.targetRoot !== "string" || !isAbsolute(input.targetRoot) || input.targetRoot.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "targetRoot must be an explicit absolute path");
	}
	if (
		typeof input.project?.name !== "string" ||
		input.project.name.length < 1 ||
		input.project.name.length > 120 ||
		!/\S/.test(input.project.name)
	) {
		throw new WorkflowOperationError("INVALID_INPUT", "project.name must be 1..120 non-whitespace characters");
	}
	if (input.project.mode !== "standard" && input.project.mode !== "free") {
		throw new WorkflowOperationError("INVALID_INPUT", "project.mode must be standard or free");
	}
}

function targetDirectoryAvailable(targetRoot: string): boolean {
	if (!existsSync(targetRoot)) return true;
	const stat = lstatSync(targetRoot);
	if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
	const allEntries = readdirSync(targetRoot);
	if (allEntries.includes(".git")) {
		const gitStat = lstatSync(join(targetRoot, ".git"));
		if (gitStat.isSymbolicLink() || (!gitStat.isDirectory() && !gitStat.isFile())) return false;
	}
	// Existing manuscripts and data are not initialization targets. Never take over another state tree.
	if (existsSync(join(targetRoot, "PhysGo/state.json")) || existsSync(join(targetRoot, "project/state/state.json")))
		return false;
	if (!allEntries.includes("state")) return true;
	const state = join(targetRoot, "state");
	const metadata = join(state, ".workflow");
	if (!lstatSync(state).isDirectory() || lstatSync(state).isSymbolicLink()) return false;
	return (
		readdirSync(state).every((n) => n === ".workflow") &&
		(!existsSync(metadata) || readdirSync(metadata).every((n) => n === "receipts" || n === "lock.json"))
	);
}

function previewDigestFor(input: ProjectInitInput): string {
	// Initial state is deterministic given project name/mode; exclude clock timestamps
	// so preview/confirmation/recheck stay stable across the confirmation boundary.
	return computeDigest({ op: "project.init", targetRoot: input.targetRoot, project: input.project });
}

export function previewProjectInit(
	input: ProjectInitInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<ProjectInitPreview> {
	try {
		validateInitInput(input);
		const clock = options.clock ?? createDefaultClock();
		const now = clock.now();
		const state = createInitialState(input.project.name, input.project.mode, now);
		const stateText = formatJson(state);
		const stateHash = computeStateHash(stateText);
		if (!targetDirectoryAvailable(input.targetRoot)) {
			throw new WorkflowOperationError("CONFLICT", "Check for existing project state or an unsafe project root");
		}
		if (existsSync(join(input.targetRoot, "state", "state.json"))) {
			throw new WorkflowOperationError("CONFLICT", "state/state.json already exists");
		}
		const previewDigest = previewDigestFor(input);
		return okRead({
			previewDigest,
			baseStateHash: null,
			targetRoot: input.targetRoot,
			files: [NEW_STATE_RELATIVE_PATH],
			warnings: ["Only state/state.json is created; other project files are created on demand."],
			stateHash,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyProjectInit(
	input: ProjectInitApplyInput,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<ProjectInitResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		validateInitInput(input);
		if (input.actor.kind !== "user" && input.actor.kind !== "owner") {
			throw new WorkflowOperationError("INVALID_INPUT", "project init requires a user or owner actor");
		}
		if (input.confirm.baseStateHash !== null) {
			throw new WorkflowOperationError("CONFLICT", "project init requires baseStateHash null");
		}
		const now = clock.now();
		const state = createInitialState(input.project.name, input.project.mode, now);
		const stateText = formatJson(state);
		const expectedDigest = previewDigestFor(input);
		if (input.confirm.previewDigest !== expectedDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current init preview");
		}
		if (!targetDirectoryAvailable(input.targetRoot)) {
			throw new WorkflowOperationError("CONFLICT", "Check for existing project state or an unsafe project root");
		}
		const existedBefore = existsSync(input.targetRoot);
		if (!existedBefore) mkdirSync(input.targetRoot, { recursive: true, mode: 0o755 });
		const paths = resolveStoragePaths(input.targetRoot);
		const createdFiles: string[] = [];
		return await withProjectLock(
			paths,
			"project.init",
			() => {
				const rootStat = lstatSync(input.targetRoot);
				if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
					throw new WorkflowOperationError(
						"CONFLICT",
						"targetRoot changed to a non-directory/symlink before init",
					);
				}
				if (!targetDirectoryAvailable(input.targetRoot))
					throw new WorkflowOperationError("CONFLICT", "Target changed before init");
				const action = currentWrite();
				if (!action.unchanged() || action.projectRoot !== paths.projectRoot)
					throw new WorkflowOperationError("CONFLICT", "Project scope changed");
				return withRecovery(
					{
						...action,
						baseStateHash: null,
						existingProjectFiles: existedBefore,
						targets: { [NEW_STATE_RELATIVE_PATH]: stateText },
					},
					async () => {
						ensurePrivateDir(paths.stateDir);
						writeFileAtomic(paths.statePath, stateText, { mode: 0o600 });
						createdFiles.push(NEW_STATE_RELATIVE_PATH);
						const readBack = validatePgStateV1(JSON.parse(readFileSync(paths.statePath, "utf8")));
						if (!readBack.ok) {
							throw new WorkflowOperationError(
								"SCHEMA_INVALID",
								"initialized state failed readback validation",
								{
									errors: readBack.errors,
								},
							);
						}
						return okCommitted<ProjectInitResult>({
							stateHash: computeStateHash(stateText),
							projectRoot: paths.projectRoot,
							createdFiles,
						});
					},
				);
			},
			{ clock: createDefaultClock() },
		);
	} catch (error) {
		const wf = toWorkflowError(error);
		return failFromError(new WorkflowOperationError(wf.code, wf.message, wf.details));
	}
}
