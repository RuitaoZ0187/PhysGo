// LOGIC-MEMORY product write chain under explicitly configured computeDir ids.
//
// Reuses the P0 free-format helper (preview/apply/backup/readback/rollback) and
// adapts local partial updates (line/section/replacement) without any fixed
// heading parser. Also provides explicit backup/restore actions inside the
// compute tree's .logic-memory-backups directory. Projectless use is supported;
// unknown/unconfigured computeDir ids fail closed with PATH_DENIED.

import { randomBytes } from "node:crypto";
import { basename, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import {
	applyLogicMemoryUpdate,
	hashLogicMemoryContent,
	LOGIC_MEMORY_BACKUP_DIR,
	LOGIC_MEMORY_FILENAME,
	LOGIC_MEMORY_MAX_BYTES,
	type LogicMemoryFacts,
	type LogicMemoryUpdateInput,
	previewLogicMemoryUpdate,
	readLogicMemory,
} from "../computation/logic-memory.ts";
import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeSync,
} from "../files.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import { computeDigest } from "../state/owner.ts";

const COMPUTE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface AuthorizedComputeDir {
	readonly id: string;
	readonly path: string;
}

type PlainRecord = Record<string, unknown>;

export function resolveAuthorizedComputeDir(
	computeDirs: readonly AuthorizedComputeDir[],
	computeDir: unknown,
): AuthorizedComputeDir {
	if (typeof computeDir !== "string" || computeDir.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "computeDir id is required");
	}
	if (computeDir.includes("/") || computeDir.includes("\\") || computeDir.includes("..")) {
		throw new WorkflowOperationError("PATH_DENIED", "computeDir must be a configured id, not a path");
	}
	if (!COMPUTE_ID_PATTERN.test(computeDir)) {
		throw new WorkflowOperationError("PATH_DENIED", `invalid computeDir id: ${computeDir}`);
	}
	const found = computeDirs.find((item) => item.id === computeDir);
	if (!found) {
		throw new WorkflowOperationError("PATH_DENIED", `computeDir id not authorized: ${computeDir}`);
	}
	return { id: found.id, path: found.path };
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

function normalizeExpectedHash(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string" || raw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "expectedHash must be a sha256 content hash");
	}
	const trimmed = raw.trim();
	if (/^sha256:[0-9a-f]{64}$/.test(trimmed)) return trimmed;
	if (/^[0-9a-f]{64}$/.test(trimmed)) return `sha256:${trimmed}`;
	throw new WorkflowOperationError("INVALID_INPUT", "expectedHash must be sha256:<64 hex>");
}

function normalizeLocalReplacement(raw: unknown, label: string): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain NUL`);
	}
	if (Buffer.byteLength(raw, "utf8") > LOGIC_MEMORY_MAX_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds maximum supported size`);
	}
	return raw;
}

function applyLocalPatch(currentContent: string | null, payload: PlainRecord): string {
	const replacementRaw = payload.replacement;
	if (replacementRaw === undefined && payload.section === undefined && payload.line === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"logic-memory update requires content or a local patch (line/replacement, section/replacement, or replacement append)",
		);
	}
	const replacement =
		replacementRaw !== undefined ? normalizeLocalReplacement(replacementRaw, "replacement") : undefined;
	if (payload.line !== undefined) {
		if (typeof payload.line !== "number" || !Number.isInteger(payload.line) || payload.line < 1) {
			throw new WorkflowOperationError("INVALID_INPUT", "line must be a positive integer (1-based)");
		}
		if (currentContent === null) {
			throw new WorkflowOperationError(
				"NOT_FOUND",
				"LOGIC-MEMORY.md does not exist; line patch requires existing content",
			);
		}
		const lines = currentContent.split(/\r?\n/);
		if (payload.line > lines.length) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`line ${payload.line} is outside LOGIC-MEMORY.md (${lines.length} lines)`,
			);
		}
		if (replacement === undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "line patch requires replacement");
		}
		const replacementLines = replacement.length === 0 ? [] : replacement.split(/\r?\n/);
		const nextLines = [...lines.slice(0, payload.line - 1), ...replacementLines, ...lines.slice(payload.line)];
		const next = nextLines.join("\n");
		if (next.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "local patch would leave LOGIC-MEMORY.md empty");
		}
		return next;
	}
	if (payload.section !== undefined) {
		if (
			typeof payload.section !== "string" ||
			payload.section.trim().length === 0 ||
			/[\u0000-\u001f\u007f]/.test(payload.section)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"section must be a non-empty heading label without control characters",
			);
		}
		if (replacement === undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "section patch requires replacement");
		}
		const sectionLabel = payload.section.trim();
		const base = currentContent ?? "";
		const lines = base.length > 0 ? base.split(/\r?\n/) : [];
		let matchIndex = -1;
		let matchLevel = 0;
		for (let index = 0; index < lines.length; index += 1) {
			const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index]);
			if (!heading) continue;
			const title = heading[2].trim();
			if (title.toLowerCase() === sectionLabel.toLowerCase()) {
				matchIndex = index;
				matchLevel = heading[1].length;
				break;
			}
		}
		if (matchIndex === -1) {
			const block = [`## ${sectionLabel}`, "", replacement.trimEnd()].join("\n");
			const next = base.trim().length === 0 ? `${block}\n` : `${base.replace(/\s+$/, "")}\n\n${block}\n`;
			return next;
		}
		let end = lines.length;
		for (let index = matchIndex + 1; index < lines.length; index += 1) {
			const heading = /^\s{0,3}(#{1,6})\s+/.exec(lines[index]);
			if (heading && heading[1].length <= matchLevel) {
				end = index;
				break;
			}
		}
		const replacementLines = replacement.length === 0 ? [] : replacement.split(/\r?\n/);
		const before = lines.slice(0, matchIndex + 1);
		const after = lines.slice(end);
		const middle = replacementLines.length > 0 ? ["", ...replacementLines, ""] : [""];
		const merged = [...before, ...middle, ...after].join("\n");
		if (merged.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "section patch would leave LOGIC-MEMORY.md empty");
		}
		return merged;
	}
	// replacement-only appends a local block.
	if (replacement === undefined || replacement.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "replacement append must be non-empty");
	}
	if (currentContent === null || currentContent.trim().length === 0) {
		return `${replacement.trimEnd()}\n`;
	}
	return `${currentContent.replace(/\s+$/, "")}\n\n${replacement}\n`;
}

function buildUpdateInput(computeDirPath: string, payload: PlainRecord): LogicMemoryUpdateInput {
	const expectedBaseHash = normalizeExpectedHash(payload.expectedHash);
	if (payload.content !== undefined) {
		if (typeof payload.content !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "logic-memory content must be a string");
		}
		if (payload.content.includes("\u0000")) {
			throw new WorkflowOperationError("INVALID_INPUT", "logic-memory content must not contain NUL");
		}
		return {
			content: payload.content,
			...(expectedBaseHash !== undefined ? { expectedBaseHash } : {}),
		};
	}
	const current = readLogicMemory(computeDirPath, { scan: false });
	const nextContent = applyLocalPatch(current.content, payload);
	return {
		content: nextContent,
		...(expectedBaseHash !== undefined ? { expectedBaseHash } : {}),
	};
}

export interface LogicMemoryProductPreview {
	readonly action: "logic_memory_preview" | "logic_memory_apply" | "logic_memory_backup" | "logic_memory_restore";
	readonly computeDir: string;
	readonly computeDirPath: string;
	readonly targetPath: string;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly beforeHash: string | null;
	readonly afterHash: string;
	readonly hash: string;
	readonly content: string;
	readonly chars: number;
	readonly changeSummary: string;
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly knowledgeGaps?: readonly unknown[];
	readonly facts?: LogicMemoryFacts;
	readonly partial?: boolean;
	readonly backupId?: string;
	readonly backupPath?: string;
	readonly backupHash?: string;
	readonly expectedHash?: string;
}

function previewSummary(actionLabel: string, id: string, changed: boolean, targetPath: string): string {
	return `${actionLabel} LOGIC-MEMORY for computeDir ${id} at ${targetPath}${changed ? "" : " (unchanged)"}`;
}

export function previewLogicMemoryProduct(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
): LogicMemoryProductPreview {
	const updateInput = buildUpdateInput(computeDir.path, payload);
	const preview = previewLogicMemoryUpdate(computeDir.path, updateInput);
	return {
		action: "logic_memory_preview",
		computeDir: computeDir.id,
		computeDirPath: computeDir.path,
		targetPath: preview.targetPath,
		exists: preview.exists,
		changed: preview.changed,
		previewDigest: preview.previewDigest,
		baseStateHash: preview.baseStateHash,
		beforeHash: preview.beforeHash,
		afterHash: preview.afterHash,
		hash: preview.afterHash,
		content: preview.content,
		chars: preview.chars,
		changeSummary: preview.changeSummary,
		summary: previewSummary("preview", computeDir.id, preview.changed, preview.targetPath),
		warnings: preview.warnings,
		...(preview.knowledgeGaps.length > 0 ? { knowledgeGaps: preview.knowledgeGaps } : {}),
		...(preview.facts ? { facts: preview.facts, partial: preview.facts.partial } : {}),
		...(typeof payload.expectedHash === "string"
			? { expectedHash: normalizeExpectedHash(payload.expectedHash) }
			: {}),
	};
}

export async function applyLogicMemoryProduct(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"logic-memory apply requires a user or owner actor; ai is not allowed",
			);
		}
		const updateInput = buildUpdateInput(computeDir.path, payload);
		const preview = previewLogicMemoryUpdate(computeDir.path, updateInput);
		if (confirm.previewDigest !== preview.previewDigest || confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "confirmation binding does not match LOGIC-MEMORY preview");
		}
		const applied = applyLogicMemoryUpdate(preview, confirm, actor, {
			...(options.clock ? { clock: options.clock } : {}),
		});
		return okCommitted<Record<string, unknown>>({
			action: "logic_memory_apply",
			computeDir: computeDir.id,
			computeDirPath: computeDir.path,
			targetPath: applied.targetPath,
			path: applied.targetPath,
			applied: applied.applied,
			changed: applied.changed,
			beforeHash: applied.beforeHash,
			afterHash: applied.afterHash,
			hash: applied.hash,
			chars: applied.chars,
			backupPath: applied.backupPath,
			backupRelativePath: applied.backupRelativePath,
			appliedAt: applied.appliedAt,
			readbackVerified: true,
			warnings: applied.warnings,
		});
	} catch (error) {
		return failFromError(error);
	}
}

interface ResolvedBackup {
	readonly backupId: string;
	readonly backupPath: string;
	readonly backupRelativePath: string;
	readonly content: string;
	readonly hash: string;
}

function resolveBackupDir(computeDirPath: string): { readonly dir: string; readonly real: string } {
	const realCompute = realpathSync(computeDirPath);
	const dir = join(realCompute, LOGIC_MEMORY_BACKUP_DIR);
	if (!existsSync(dir)) {
		throw new WorkflowOperationError("NOT_FOUND", "LOGIC-MEMORY backup directory does not exist");
	}
	const stats = lstatSync(dir);
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup directory must not be a symlink");
	}
	if (!stats.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup path must be a directory");
	}
	const real = realpathSync(dir);
	if (!isWithinRoot(realCompute, real)) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup directory escapes computeDir");
	}
	return { dir, real };
}

function resolveBackup(computeDirPath: string, rawBackupId: unknown): ResolvedBackup {
	if (typeof rawBackupId !== "string" || rawBackupId.trim().length === 0 || rawBackupId.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", "backupId is required");
	}
	const backupId = rawBackupId.trim();
	const { dir, real } = resolveBackupDir(computeDirPath);
	let candidatePath: string;
	if (isAbsolute(backupId)) {
		const resolved = resolvePath(backupId);
		if (!isWithinRoot(real, resolved)) {
			throw new WorkflowOperationError("PATH_DENIED", "restore backupId must stay inside .logic-memory-backups");
		}
		candidatePath = resolved;
	} else {
		const normalized = backupId.startsWith(`${LOGIC_MEMORY_BACKUP_DIR}/`)
			? backupId.slice(LOGIC_MEMORY_BACKUP_DIR.length + 1)
			: backupId;
		if (normalized.includes("/") || normalized.includes("\\") || normalized.includes("..") || normalized === ".") {
			throw new WorkflowOperationError("PATH_DENIED", "backupId must be a backup file inside .logic-memory-backups");
		}
		candidatePath = join(dir, normalized);
	}
	if (!existsSync(candidatePath)) {
		throw new WorkflowOperationError("NOT_FOUND", `LOGIC-MEMORY backup does not exist: ${backupId}`);
	}
	const stats = lstatSync(candidatePath);
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup must not be a symlink");
	}
	if (!stats.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup must be a regular file");
	}
	if (stats.size > LOGIC_MEMORY_MAX_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", "LOGIC-MEMORY backup exceeds maximum supported size");
	}
	const realCandidate = realpathSync(candidatePath);
	if (!isWithinRoot(real, realCandidate) || !isWithinRoot(dir, realCandidate)) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup escapes backup directory");
	}
	const content = readFileSync(realCandidate, "utf8");
	if (content.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", "LOGIC-MEMORY backup contains NUL");
	}
	if (content.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "LOGIC-MEMORY backup is empty");
	}
	return {
		backupId: `${LOGIC_MEMORY_BACKUP_DIR}/${basename(realCandidate)}`,
		backupPath: realCandidate,
		backupRelativePath: `${LOGIC_MEMORY_BACKUP_DIR}/${basename(realCandidate)}`,
		content,
		hash: hashLogicMemoryContent(content),
	};
}

export interface LogicMemoryBackupPreview {
	readonly action: "logic_memory_backup";
	readonly computeDir: string;
	readonly computeDirPath: string;
	readonly targetPath: string;
	readonly exists: true;
	readonly changed: true;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly beforeHash: string;
	readonly afterHash: string;
	readonly hash: string;
	readonly chars: number;
	readonly summary: string;
	readonly warnings: readonly string[];
}

export function previewLogicMemoryBackup(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
): LogicMemoryBackupPreview {
	const read = readLogicMemory(computeDir.path, { scan: false });
	if (!read.exists || read.content === null || read.hash === null) {
		throw new WorkflowOperationError("NOT_FOUND", "LOGIC-MEMORY.md does not exist; nothing to back up");
	}
	const expected = normalizeExpectedHash(payload.expectedHash);
	if (expected !== undefined && expected !== read.hash) {
		throw new WorkflowOperationError("CONFLICT", "LOGIC-MEMORY.md hash does not match expectedHash", {
			expectedHash: expected,
			currentHash: read.hash,
		});
	}
	const previewDigest = computeDigest({
		op: "logic-memory.backup.preview-v1",
		computeDir: computeDir.id,
		computeDirPath: computeDir.path,
		targetPath: read.targetPath,
		hash: read.hash,
		reason: typeof payload.reason === "string" ? payload.reason : null,
	});
	return {
		action: "logic_memory_backup",
		computeDir: computeDir.id,
		computeDirPath: computeDir.path,
		targetPath: read.targetPath,
		exists: true,
		changed: true,
		previewDigest,
		baseStateHash: read.hash,
		beforeHash: read.hash,
		afterHash: read.hash,
		hash: read.hash,
		chars: read.chars,
		summary: `backup LOGIC-MEMORY.md for computeDir ${computeDir.id} inside ${LOGIC_MEMORY_BACKUP_DIR}`,
		warnings: read.warnings,
	};
}

function safeTimestamp(value: string): string {
	return (
		value
			.replace(/[^0-9A-Za-z_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "unknown-time"
	);
}

function writeBackupExclusive(
	computeDirPath: string,
	content: string,
	nowIso: string,
	hash: string,
): {
	readonly backupPath: string;
	readonly backupId: string;
} {
	const realCompute = realpathSync(computeDirPath);
	const dir = join(realCompute, LOGIC_MEMORY_BACKUP_DIR);
	if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
	const stats = lstatSync(dir);
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup directory is not safe");
	}
	const realDir = realpathSync(dir);
	if (!isWithinRoot(realCompute, realDir)) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY backup directory escapes computeDir");
	}
	const stamp = safeTimestamp(nowIso);
	const hashPart = hash.startsWith("sha256:") ? hash.slice(7, 15) : "missing";
	let attempt = 0;
	while (attempt < 5) {
		const suffix = randomBytes(4).toString("hex");
		const name = `${LOGIC_MEMORY_FILENAME}.${stamp}.${hashPart}.${suffix}.bak`;
		const full = join(realDir, name);
		try {
			const fd = openSync(full, "wx", 0o600);
			try {
				writeSync(fd, Buffer.from(content, "utf8"));
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			const readback = readFileSync(full, "utf8");
			if (readback !== content) {
				try {
					unlinkSync(full);
				} catch {
					// best effort cleanup
				}
				throw new WorkflowOperationError("IO_FAILED", "LOGIC-MEMORY backup readback mismatch");
			}
			return { backupPath: full, backupId: `${LOGIC_MEMORY_BACKUP_DIR}/${name}` };
		} catch (error) {
			if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
				attempt += 1;
				continue;
			}
			if (error instanceof WorkflowOperationError) throw error;
			throw new WorkflowOperationError(
				"IO_FAILED",
				`LOGIC-MEMORY backup write failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new WorkflowOperationError("IO_FAILED", "LOGIC-MEMORY backup failed after name collisions");
}

export async function applyLogicMemoryBackup(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"logic-memory backup requires a user or owner actor; ai is not allowed",
			);
		}
		const preview = previewLogicMemoryBackup(computeDir, payload);
		if (confirm.previewDigest !== preview.previewDigest || confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"confirmation binding does not match LOGIC-MEMORY backup preview",
			);
		}
		const current = readLogicMemory(computeDir.path, { scan: false });
		if (!current.exists || current.content === null || current.hash === null) {
			throw new WorkflowOperationError("NOT_FOUND", "LOGIC-MEMORY.md disappeared before backup");
		}
		if (current.hash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "LOGIC-MEMORY.md changed before backup; zero writes", {
				expectedHash: preview.baseStateHash,
				currentHash: current.hash,
			});
		}
		const nowIso = options.clock ? options.clock.now() : new Date().toISOString();
		const created = writeBackupExclusive(computeDir.path, current.content, nowIso, current.hash);
		return okCommitted<Record<string, unknown>>({
			action: "logic_memory_backup",
			computeDir: computeDir.id,
			computeDirPath: computeDir.path,
			targetPath: current.targetPath,
			path: current.targetPath,
			applied: true,
			changed: true,
			backupId: created.backupId,
			backupRelativePath: created.backupId,
			backupPath: created.backupPath,
			backupHash: current.hash,
			hash: current.hash,
			beforeHash: current.hash,
			afterHash: current.hash,
			chars: current.chars,
			createdAt: nowIso,
			readbackVerified: true,
			warnings: preview.warnings,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export interface LogicMemoryRestorePreview {
	readonly action: "logic_memory_restore";
	readonly computeDir: string;
	readonly computeDirPath: string;
	readonly targetPath: string;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly beforeHash: string | null;
	readonly afterHash: string;
	readonly hash: string;
	readonly content: string;
	readonly chars: number;
	readonly backupId: string;
	readonly backupPath: string;
	readonly backupHash: string;
	readonly changeSummary: string;
	readonly summary: string;
	readonly warnings: readonly string[];
}

function buildRestorePreview(computeDir: AuthorizedComputeDir, payload: PlainRecord): LogicMemoryRestorePreview {
	const backup = resolveBackup(computeDir.path, payload.backupId);
	const current = readLogicMemory(computeDir.path, { scan: false });
	const preview = previewLogicMemoryUpdate(computeDir.path, {
		content: backup.content,
		expectedBaseHash: current.hash,
	});
	return {
		action: "logic_memory_restore",
		computeDir: computeDir.id,
		computeDirPath: computeDir.path,
		targetPath: preview.targetPath,
		exists: preview.exists,
		changed: preview.changed,
		previewDigest: preview.previewDigest,
		baseStateHash: preview.baseStateHash,
		beforeHash: preview.beforeHash,
		afterHash: preview.afterHash,
		hash: preview.afterHash,
		content: preview.content,
		chars: preview.chars,
		backupId: backup.backupId,
		backupPath: backup.backupPath,
		backupHash: backup.hash,
		changeSummary: preview.changed
			? `Restore LOGIC-MEMORY.md from ${backup.backupId} (${preview.beforeHash ?? "missing"} -> ${preview.afterHash})`
			: `LOGIC-MEMORY.md already matches ${backup.backupId}`,
		warnings: preview.warnings,
		summary: `restore LOGIC-MEMORY for computeDir ${computeDir.id} from ${backup.backupId}`,
	};
}

export function previewLogicMemoryRestore(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
): LogicMemoryRestorePreview {
	return buildRestorePreview(computeDir, payload);
}

export async function applyLogicMemoryRestore(
	computeDir: AuthorizedComputeDir,
	payload: PlainRecord,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"logic-memory restore requires a user or owner actor; ai is not allowed",
			);
		}
		const backup = resolveBackup(computeDir.path, payload.backupId);
		const current = readLogicMemory(computeDir.path, { scan: false });
		const preview = previewLogicMemoryUpdate(computeDir.path, {
			content: backup.content,
			expectedBaseHash: current.hash,
		});
		if (confirm.previewDigest !== preview.previewDigest || confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"confirmation binding does not match LOGIC-MEMORY restore preview",
			);
		}
		const freshBackup = resolveBackup(computeDir.path, payload.backupId);
		if (freshBackup.hash !== backup.hash) {
			throw new WorkflowOperationError("CONFLICT", "LOGIC-MEMORY backup changed after preview");
		}
		const applied = applyLogicMemoryUpdate(preview, confirm, actor, {
			...(options.clock ? { clock: options.clock } : {}),
		});
		return okCommitted<Record<string, unknown>>({
			action: "logic_memory_restore",
			computeDir: computeDir.id,
			computeDirPath: computeDir.path,
			targetPath: applied.targetPath,
			path: applied.targetPath,
			applied: applied.applied,
			changed: applied.changed,
			restoredFrom: freshBackup.backupId,
			restoredFromPath: freshBackup.backupPath,
			restoredFromHash: freshBackup.hash,
			backupId: applied.backupRelativePath ?? null,
			backupPath: applied.backupPath,
			backupRelativePath: applied.backupRelativePath,
			beforeHash: applied.beforeHash,
			afterHash: applied.afterHash,
			hash: applied.hash,
			chars: applied.chars,
			appliedAt: applied.appliedAt,
			readbackVerified: true,
			warnings: applied.warnings,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export function inspectLogicMemoryProduct(
	computeDirs: readonly AuthorizedComputeDir[],
	payload: PlainRecord,
): WorkflowResult<Record<string, unknown>> {
	try {
		const resolved = resolveAuthorizedComputeDir(computeDirs, payload.computeDir);
		const read = readLogicMemory(resolved.path);
		return okRead({
			computeDir: resolved.id,
			computeDirPath: resolved.path,
			targetPath: read.targetPath,
			path: read.path,
			exists: read.exists,
			content: read.content,
			chars: read.chars,
			hash: read.hash,
			guidance: read.guidance,
			warnings: read.warnings,
			facts: read.facts,
			knowledgeGaps: read.knowledgeGaps ?? [],
			...(read.facts ? { partial: read.facts.partial, stalePaths: read.facts.stalePaths } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}
