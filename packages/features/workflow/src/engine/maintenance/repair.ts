// Explicit state repair maintenance helper (P0): preview and apply restoring
// state/state.json from the newest valid pg-state-1 backup under state/backups/state/.
// Read-only preview; apply requires explicit user/owner actor + confirm binding,
// snapshots the damaged state before writing, writes atomically and reads back.
// Never deletes/mutates a legacy PhysGo/ layout and never creates a mirror state;
// health checks do not call this module automatically.

import { randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { ClockPort, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";
import { isWorkflowActor, WorkflowOperationError } from "../contracts/ports.ts";
import type { StateHash } from "../contracts/state.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, type Stats, unlinkSync } from "../files.ts";

import { fail, failFromError, failResult, okCommitted, okRead } from "../result.ts";

import { computeDigest, computeStateHash, createDefaultClock } from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import {
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

const STATE_RELATIVE_PATH = "state/state.json";

const BACKUP_DIR_RELATIVE = "state/backups/state";

const MAX_BACKUP_BYTES = 4 * 1024 * 1024;

const MAX_BACKUP_SCAN = 200;

const ISSUE_MESSAGE_LIMIT = 300;

export interface StateRepairOptions {
	/** Accepted for parity with other preview helpers; preview never uses timestamps. */
	readonly clock?: ClockPort;
}

export interface StateRepairIssue {
	readonly code: string;
	readonly path: string;
	readonly message: string;
}

export interface StateRepairBackupCandidate {
	readonly name: string;
	readonly relativePath: string;
	readonly stateHash: StateHash;
	readonly createdAt: string | null;
	readonly selected: boolean;
}

export interface StateRepairPreview {
	readonly projectRoot: string;
	readonly statePath: string;
	readonly needsRepair: boolean;
	readonly alreadyValid: boolean;
	readonly baseStateHash: StateHash | null;
	readonly sourceBackupRef: string | null;
	readonly candidateStateHash: StateHash | null;
	readonly previewDigest: string | null;
	readonly summary: string;
	readonly issues: readonly StateRepairIssue[];
	readonly backups: readonly StateRepairBackupCandidate[];
	readonly warnings: readonly string[];
}

export interface StateRepairConfirmBinding {
	readonly previewDigest: string | null;
	readonly baseStateHash: StateHash | null;
	readonly sourceBackupRef?: string | null;
}

export interface StateRepairApplyInput {
	readonly confirm: StateRepairConfirmBinding;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
	readonly sourceBackupRef?: string | null;
}

export interface StateRepairResult {
	readonly stateHash: StateHash;
	readonly sourceBackupRef: string | null;
	readonly backupRef?: string;
	readonly repaired: boolean;
	readonly warnings: readonly string[];
}

interface InspectedPath {
	readonly exists: boolean;
	readonly absolutePath: string;
}

interface BackupScanEntry {
	readonly name: string;
	readonly relativePath: string;
	readonly stateHash: StateHash;
	readonly createdAt: string | null;
	readonly parsedTimeMs: number | null;
	readonly mtimeMs: number;
}

interface RepairComputation {
	readonly preview: StateRepairPreview;
	readonly currentRawText: string | null;
	readonly candidateRawText: string | null;
}

interface RepairBindingFailure {
	readonly code: "CONFIRM_REQUIRED" | "CONFLICT";
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

function normalizePathsInput(input: StoragePaths | string): StoragePaths {
	if (typeof input === "string") {
		if (input.length === 0 || input.includes("\u0000") || !isAbsolute(input)) {
			throw new WorkflowOperationError("PATH_DENIED", "projectRoot must be an explicit absolute path without NUL");
		}
		return resolveStoragePaths(resolve(input));
	}
	if (!input || typeof input !== "object" || typeof input.projectRoot !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "StoragePaths or absolute project root is required");
	}
	return input;
}

function lstatIfExists(absolutePath: string): Stats | null {
	try {
		return lstatSync(absolutePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect path: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function assertProjectRoot(paths: StoragePaths): void {
	const stat = lstatIfExists(paths.projectRoot);
	if (stat === null) throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	if (stat.isSymbolicLink()) throw new WorkflowOperationError("PATH_DENIED", "project root must not be a symlink");
	if (!stat.isDirectory()) throw new WorkflowOperationError("PATH_DENIED", "project root must be a directory");
}

function inspectRelativeChain(
	paths: StoragePaths,
	relativePath: string,
	expectation: "file" | "directory",
): InspectedPath {
	const segments = relativePath.split("/");
	let currentRelative = "";
	for (let index = 0; index < segments.length; index += 1) {
		currentRelative = currentRelative.length === 0 ? segments[index] : `${currentRelative}/${segments[index]}`;
		const lexical = join(paths.projectRoot, ...currentRelative.split("/"));
		const stat = lstatIfExists(lexical);
		const isLast = index === segments.length - 1;
		if (stat === null) {
			const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, {
				allowMissing: true,
				forWrite: true,
			});
			return { exists: false, absolutePath: resolved.absolutePath };
		}
		if (stat.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink not allowed in managed path: ${currentRelative}`);
		}
		if (!isLast && !stat.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `path component is not a directory: ${currentRelative}`);
		}
		if (isLast) {
			if (expectation === "file" && !stat.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", `expected a regular file: ${relativePath}`);
			}
			if (expectation === "directory" && !stat.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", `expected a directory: ${relativePath}`);
			}
			const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: false });
			return { exists: true, absolutePath: resolved.absolutePath };
		}
	}
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	return { exists: false, absolutePath: resolved.absolutePath };
}

function isSafeBackupName(name: string): boolean {
	if (!name.endsWith(".json") || name === "." || name === "..") return false;
	if (name.includes("/") || name.includes("\\") || name.includes("\u0000")) return false;
	for (const char of name) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return false;
	}
	return true;
}

function parseBackupFilenameTime(name: string): { readonly ms: number | null; readonly iso: string | null } {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{1,3}))?Z/.exec(name);
	if (!match) return { ms: null, iso: null };
	const milliseconds = match[7] === undefined ? "000" : match[7].padEnd(3, "0");
	const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${milliseconds}Z`;
	const parsed = Date.parse(iso);
	if (Number.isNaN(parsed)) return { ms: null, iso: null };
	return { ms: parsed, iso };
}

function addBoundedWarning(warnings: string[], message: string): void {
	if (warnings.length < MAX_BACKUP_SCAN) warnings.push(message);
}

function currentStateIssues(rawText: string | null): readonly StateRepairIssue[] {
	if (rawText === null) {
		return [{ code: "STATE_MISSING", path: STATE_RELATIVE_PATH, message: "state/state.json is missing" }];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		const message = `state/state.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
		return [
			{
				code: "STATE_CORRUPT",
				path: STATE_RELATIVE_PATH,
				message: message.length <= ISSUE_MESSAGE_LIMIT ? message : `${message.slice(0, ISSUE_MESSAGE_LIMIT)}...`,
			},
		];
	}
	const validation = validatePgStateV1(parsed);
	if (!validation.ok) {
		const first = validation.errors[0];
		const detail =
			first === undefined
				? ""
				: `: ${first.code} at ${first.path.length > 0 ? first.path : "<root>"} (${first.message})`;
		const message = `state/state.json failed pg-state-1 validation (${validation.errors.length} error(s))${detail}`;
		return [
			{
				code: "SCHEMA_INVALID",
				path: STATE_RELATIVE_PATH,
				message: message.length <= ISSUE_MESSAGE_LIMIT ? message : `${message.slice(0, ISSUE_MESSAGE_LIMIT)}...`,
			},
		];
	}
	return [];
}

function scanValidBackups(
	paths: StoragePaths,
	warnings: string[],
): { readonly backups: readonly BackupScanEntry[]; readonly dirExists: boolean } {
	const backupDir = inspectRelativeChain(paths, BACKUP_DIR_RELATIVE, "directory");
	if (!backupDir.exists) {
		addBoundedWarning(warnings, `state backup directory is missing: ${BACKUP_DIR_RELATIVE}`);
		return { backups: [], dirExists: false };
	}
	let names: string[];
	try {
		names = readdirSync(backupDir.absolutePath).sort();
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to list state backups: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const valid: BackupScanEntry[] = [];
	let scanned = 0;
	for (const name of names) {
		if (!isSafeBackupName(name)) {
			addBoundedWarning(warnings, `skipped unsafe backup filename: ${name}`);
			continue;
		}
		scanned += 1;
		if (scanned > MAX_BACKUP_SCAN) {
			addBoundedWarning(warnings, `backup scan limited to first ${MAX_BACKUP_SCAN} candidate files`);
			break;
		}
		const relativePath = `${BACKUP_DIR_RELATIVE}/${name}`;
		const lexical = join(backupDir.absolutePath, name);
		let stat: Stats | null;
		try {
			stat = lstatIfExists(lexical);
		} catch {
			addBoundedWarning(warnings, `skipped unreadable backup entry: ${relativePath}`);
			continue;
		}
		if (stat === null) continue;
		if (stat.isSymbolicLink()) {
			addBoundedWarning(warnings, `skipped symlink backup: ${relativePath}`);
			continue;
		}
		if (!stat.isFile()) {
			addBoundedWarning(warnings, `skipped non-regular backup: ${relativePath}`);
			continue;
		}
		if (stat.size > MAX_BACKUP_BYTES) {
			addBoundedWarning(warnings, `skipped oversized backup: ${relativePath}`);
			continue;
		}
		let absolutePath: string;
		try {
			absolutePath = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: false }).absolutePath;
		} catch {
			addBoundedWarning(warnings, `skipped out-of-root backup: ${relativePath}`);
			continue;
		}
		let rawText: string;
		try {
			rawText = readFileSync(absolutePath, "utf8");
		} catch (error) {
			addBoundedWarning(
				warnings,
				`skipped unreadable backup ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawText);
		} catch {
			addBoundedWarning(warnings, `skipped invalid JSON backup: ${relativePath}`);
			continue;
		}
		const validation = validatePgStateV1(parsed);
		if (!validation.ok) {
			addBoundedWarning(warnings, `skipped non pg-state-1 backup: ${relativePath}`);
			continue;
		}
		const time = parseBackupFilenameTime(name);
		valid.push({
			name,
			relativePath,
			stateHash: computeStateHash(rawText),
			createdAt: time.iso,
			parsedTimeMs: time.ms,
			mtimeMs: stat.mtimeMs,
		});
	}
	valid.sort((a, b) => {
		if (a.parsedTimeMs !== null && b.parsedTimeMs !== null && a.parsedTimeMs !== b.parsedTimeMs) {
			return b.parsedTimeMs - a.parsedTimeMs;
		}
		if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
		if (a.parsedTimeMs !== b.parsedTimeMs) return (b.parsedTimeMs ?? 0) - (a.parsedTimeMs ?? 0);
		if (a.name === b.name) return 0;
		return a.name < b.name ? 1 : -1;
	});
	return { backups: valid, dirExists: true };
}

function computeStateRepair(paths: StoragePaths): RepairComputation {
	assertProjectRoot(paths);
	const warnings: string[] = [];
	let currentRawText: string | null = null;
	const stateTarget = inspectRelativeChain(paths, STATE_RELATIVE_PATH, "file");
	if (stateTarget.exists) {
		try {
			currentRawText = readFileSync(stateTarget.absolutePath, "utf8");
		} catch (error) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`failed to read state/state.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const baseStateHash = currentRawText === null ? null : computeStateHash(currentRawText);
	const issues = currentStateIssues(currentRawText);
	const scan = scanValidBackups(paths, warnings);
	if (lstatIfExists(join(paths.projectRoot, "PhysGo")) !== null) {
		addBoundedWarning(
			warnings,
			"legacy PhysGo/ layout detected; repair only touches state/state.json and leaves legacy files untouched",
		);
	}
	const backups: StateRepairBackupCandidate[] = scan.backups.map((entry, index) => ({
		name: entry.name,
		relativePath: entry.relativePath,
		stateHash: entry.stateHash,
		createdAt: entry.createdAt,
		selected: issues.length > 0 && index === 0,
	}));
	if (issues.length === 0 && currentRawText !== null && baseStateHash !== null) {
		const preview: StateRepairPreview = {
			projectRoot: paths.projectRoot,
			statePath: STATE_RELATIVE_PATH,
			needsRepair: false,
			alreadyValid: true,
			baseStateHash,
			sourceBackupRef: null,
			candidateStateHash: null,
			previewDigest: null,
			summary: "state/state.json is valid pg-state-1; no repair needed",
			issues: [],
			backups,
			warnings,
		};
		return { preview, currentRawText, candidateRawText: null };
	}
	if (!scan.dirExists) {
		throw new WorkflowOperationError(
			"NOT_FOUND",
			"state/state.json needs repair and state/backups/state does not exist",
			{ issues, warnings },
		);
	}
	if (scan.backups.length === 0) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"state/state.json needs repair but no valid pg-state-1 backup is available",
			{ issues, warnings },
		);
	}
	const selected = scan.backups[0];
	const selectedAbs = resolvePathInsideRoot(paths.projectRoot, selected.relativePath, {
		allowMissing: false,
	}).absolutePath;
	let candidateRawText: string;
	try {
		candidateRawText = readFileSync(selectedAbs, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read selected state backup: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const candidateStateHash = computeStateHash(candidateRawText);
	const previewDigest = computeDigest({
		op: "maintenance.state.repair",
		baseStateHash,
		sourceBackupRef: selected.relativePath,
		candidateStateHash,
		issues,
	});
	const preview: StateRepairPreview = {
		projectRoot: paths.projectRoot,
		statePath: STATE_RELATIVE_PATH,
		needsRepair: true,
		alreadyValid: false,
		baseStateHash,
		sourceBackupRef: selected.relativePath,
		candidateStateHash,
		previewDigest,
		summary: `repair state/state.json from ${selected.relativePath}`,
		issues,
		backups,
		warnings,
	};
	return { preview, currentRawText, candidateRawText };
}

export function previewStateRepair(
	pathsInput: StoragePaths | string,
	_options: StateRepairOptions = {},
): WorkflowResult<StateRepairPreview> {
	try {
		const paths = normalizePathsInput(pathsInput);
		const computation = computeStateRepair(paths);
		return okRead(computation.preview, computation.preview.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

function requireUserOrOwnerActor(actor: unknown): asserts actor is WorkflowActor {
	if (!isWorkflowActor(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", "state repair requires a valid workflow actor", {
			field: "actor",
		});
	}
	if (actor.kind !== "user" && actor.kind !== "owner") {
		throw new WorkflowOperationError("INVALID_INPUT", "state repair requires a user or owner actor", {
			actorKind: actor.kind,
		});
	}
}

function checkRepairBinding(
	preview: StateRepairPreview,
	confirm: StateRepairConfirmBinding | undefined,
	extraSourceBackupRef: string | null | undefined,
): RepairBindingFailure | null {
	if (!confirm || typeof confirm !== "object") {
		return { code: "CONFIRM_REQUIRED", message: "explicit confirmation binding is required" };
	}
	if (!Object.hasOwn(confirm, "previewDigest")) {
		return { code: "CONFIRM_REQUIRED", message: "confirmation previewDigest is required" };
	}
	if (!Object.hasOwn(confirm, "baseStateHash")) {
		return { code: "CONFIRM_REQUIRED", message: "confirmation baseStateHash is required" };
	}
	if (preview.needsRepair) {
		if (typeof confirm.previewDigest !== "string" || confirm.previewDigest.length === 0) {
			return { code: "CONFIRM_REQUIRED", message: "confirmation previewDigest must be a non-empty string" };
		}
		if (confirm.baseStateHash !== preview.baseStateHash) {
			return {
				code: "CONFLICT",
				message: "confirmation baseStateHash does not match current state",
				details: { currentStateHash: preview.baseStateHash },
			};
		}
		if (confirm.previewDigest !== preview.previewDigest) {
			return { code: "CONFLICT", message: "confirmation previewDigest does not match current repair preview" };
		}
	} else {
		if (typeof confirm.previewDigest !== "string" && confirm.previewDigest !== null) {
			return { code: "CONFIRM_REQUIRED", message: "confirmation previewDigest must be a string or null" };
		}
		if (confirm.previewDigest !== null && confirm.previewDigest !== "") {
			return { code: "CONFLICT", message: "confirmation previewDigest does not match no-repair preview" };
		}
		if (confirm.baseStateHash !== preview.baseStateHash) {
			return {
				code: "CONFLICT",
				message: "confirmation baseStateHash does not match current state",
				details: { currentStateHash: preview.baseStateHash },
			};
		}
	}
	const suppliedSource =
		extraSourceBackupRef !== undefined
			? extraSourceBackupRef
			: Object.hasOwn(confirm, "sourceBackupRef")
				? confirm.sourceBackupRef
				: undefined;
	if (suppliedSource !== undefined && suppliedSource !== preview.sourceBackupRef) {
		return {
			code: "CONFLICT",
			message: "confirmation sourceBackupRef does not match repair preview",
			details: { sourceBackupRef: preview.sourceBackupRef },
		};
	}
	return null;
}

function failBinding<T>(failure: RepairBindingFailure): WorkflowResult<T> {
	return fail<T>(failure.code, failure.message, failure.details);
}

function timestampSafe(clock: ClockPort): string {
	return clock.now().replace(/[:.]/g, "-");
}

export async function applyStateRepair(
	pathsInput: StoragePaths | string,
	input: StateRepairApplyInput,
): Promise<WorkflowResult<StateRepairResult>> {
	try {
		if (!input || typeof input !== "object") {
			return fail<StateRepairResult>("INVALID_INPUT", "apply input is required");
		}
		const paths = normalizePathsInput(pathsInput);
		requireUserOrOwnerActor(input.actor);
		if (!input.confirm || typeof input.confirm !== "object") {
			return fail<StateRepairResult>("CONFIRM_REQUIRED", "explicit confirmation binding is required");
		}
		const precheck = computeStateRepair(paths);
		const precheckFailure = checkRepairBinding(precheck.preview, input.confirm, input.sourceBackupRef);
		if (precheckFailure) return failBinding<StateRepairResult>(precheckFailure);
		if (!precheck.preview.needsRepair) {
			if (precheck.preview.baseStateHash === null) {
				return fail<StateRepairResult>("CONFLICT", "valid state preview did not include a state hash");
			}
			return okRead<StateRepairResult>(
				{
					stateHash: precheck.preview.baseStateHash,
					sourceBackupRef: null,
					repaired: false,
					warnings: precheck.preview.warnings,
				},
				precheck.preview.warnings,
			);
		}
		const clock = input.clock ?? createDefaultClock();
		const stateDirExistedBefore = existsSync(paths.stateDir);
		const result = await withProjectLock(
			paths,
			"maintenance.state.repair",
			async () => {
				const recomputed = computeStateRepair(paths);
				const staleFailure = checkRepairBinding(recomputed.preview, input.confirm, input.sourceBackupRef);
				if (staleFailure) return failBinding<StateRepairResult>(staleFailure);
				const preview = recomputed.preview;
				if (!preview.needsRepair || preview.sourceBackupRef === null || preview.candidateStateHash === null) {
					return fail<StateRepairResult>("CONFLICT", "state repair preview changed during apply");
				}
				if (recomputed.candidateRawText === null) {
					return fail<StateRepairResult>("CONFLICT", "state repair preview is missing a backup candidate");
				}
				const sourceAbs = resolvePathInsideRoot(paths.projectRoot, preview.sourceBackupRef, {
					allowMissing: false,
				}).absolutePath;
				const sourceStat = lstatIfExists(sourceAbs);
				if (sourceStat === null || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
					return fail<StateRepairResult>("CONFLICT", "source state backup is missing or not a regular file", {
						sourceBackupRef: preview.sourceBackupRef,
					});
				}
				let sourceRaw: string;
				try {
					sourceRaw = readFileSync(sourceAbs, "utf8");
				} catch (error) {
					return fail<StateRepairResult>(
						"IO_FAILED",
						`failed to read source state backup: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				if (
					sourceRaw !== recomputed.candidateRawText ||
					computeStateHash(sourceRaw) !== preview.candidateStateHash
				) {
					return fail<StateRepairResult>("CONFLICT", "source state backup changed after preview", {
						sourceBackupRef: preview.sourceBackupRef,
					});
				}
				const validation = validatePgStateV1(JSON.parse(sourceRaw));
				if (!validation.ok) {
					return fail<StateRepairResult>("CONFLICT", "source state backup failed pg-state-1 validation");
				}
				const stateBefore = inspectRelativeChain(paths, STATE_RELATIVE_PATH, "file");
				let currentRaw: string | null = null;
				if (stateBefore.exists) {
					try {
						currentRaw = readFileSync(stateBefore.absolutePath, "utf8");
					} catch (error) {
						return fail<StateRepairResult>(
							"IO_FAILED",
							`failed to read current state/state.json: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				}
				let backupAbs: string | null = null;
				let backupRel: string | null = null;
				let wroteState = false;
				const rollback = (error: unknown): WorkflowResult<StateRepairResult> => {
					let rollbackError: string | null = null;
					if (wroteState) {
						try {
							if (currentRaw !== null) {
								const targetDir = join(paths.projectRoot, "state");
								if (!existsSync(targetDir)) {
									throw new Error("state directory missing during rollback");
								}
								writeFileAtomic(paths.statePath, currentRaw, { mode: 0o600 });
							} else if (existsSync(paths.statePath)) {
								unlinkSync(paths.statePath);
							}
						} catch (rollbackErr) {
							rollbackError = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
						}
					}
					if (backupAbs && rollbackError === null) {
						try {
							if (existsSync(backupAbs)) unlinkSync(backupAbs);
						} catch (rollbackErr) {
							rollbackError = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
						}
					}
					if (rollbackError !== null) {
						const original = error instanceof Error ? error.message : String(error);
						return failResult<StateRepairResult>(
							{
								code: "IO_FAILED",
								message: `state repair failed and rollback was incomplete: ${original}; rollback: ${rollbackError}`,
							},
							"unknown",
						);
					}
					return failFromError<StateRepairResult>(error);
				};
				try {
					if (currentRaw !== null) {
						const backupsDir = join(paths.projectRoot, ...BACKUP_DIR_RELATIVE.split("/"));
						let fileName = `${timestampSafe(clock)}-pre-repair-${randomBytes(4).toString("hex")}.json`;
						for (let attempt = 0; attempt < 20; attempt += 1) {
							const candidateAbs = join(backupsDir, fileName);
							if (lstatIfExists(candidateAbs) === null) break;
							fileName = `${timestampSafe(clock)}-pre-repair-${randomBytes(4).toString("hex")}.json`;
						}
						backupRel = `${BACKUP_DIR_RELATIVE}/${fileName}`;
						backupAbs = join(backupsDir, fileName);
						writeFileAtomic(backupAbs, currentRaw, { mode: 0o600 });
						const backupRead = readFileSync(backupAbs, "utf8");
						if (backupRead !== currentRaw) {
							throw new WorkflowOperationError("IO_FAILED", "pre-repair state backup readback mismatch");
						}
					}
					writeFileAtomic(paths.statePath, sourceRaw, { mode: 0o600 });
					wroteState = true;
					const readBackRaw = readFileSync(paths.statePath, "utf8");
					const readBackParsed = JSON.parse(readBackRaw);
					const readBackValidation = validatePgStateV1(readBackParsed);
					if (!readBackValidation.ok) {
						throw new WorkflowOperationError("IO_FAILED", "state repair readback failed pg-state-1 validation");
					}
					const readBackHash = computeStateHash(readBackRaw);
					if (readBackHash !== preview.candidateStateHash) {
						throw new WorkflowOperationError("IO_FAILED", "state repair readback hash mismatch");
					}
					return okCommitted<StateRepairResult>(
						{
							stateHash: readBackHash,
							sourceBackupRef: preview.sourceBackupRef,
							...(backupRel !== null ? { backupRef: backupRel } : {}),
							repaired: true,
							warnings: preview.warnings,
						},
						preview.warnings,
					);
				} catch (error) {
					return rollback(error);
				}
			},
			{ clock },
		);
		if (!result.ok && !stateDirExistedBefore) {
			try {
				if (existsSync(paths.stateDir) && readdirSync(paths.stateDir).length === 0) rmdirSync(paths.stateDir);
			} catch {
				// best effort cleanup
			}
		}
		return result;
	} catch (error) {
		return failFromError(error);
	}
}
