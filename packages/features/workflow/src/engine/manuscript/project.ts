import { join } from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { lstatSync, readFileSync, unlinkSync } from "../files.ts";
import { findPhaseDirectory, validatePhaseId } from "../phase/index.ts";
import { okCommitted, okRead } from "../result.ts";
import { sha256Hex, writeFileAtomic } from "../storage/index.ts";
import { collectTexDependencyScan, createBinaryBackup } from "./compile.ts";
import {
	MAIN_BRIEF_PATH,
	MAIN_PDF_PATH,
	MAIN_TEX_PATH,
	MAIN_ZH_TEX_PATH,
	MANUSCRIPT_BACKUP_DIR,
	MANUSCRIPT_BACKUP_SCHEMA_VERSION,
	MANUSCRIPT_BLOCKED_BOUNDARY,
	MANUSCRIPT_BUILD_DIR,
	MANUSCRIPT_FIGURES_DIR,
	MANUSCRIPT_ROOT_DIR,
	PROJECT_BIB_PATH,
	SOURCE_BIB_PATH,
} from "./constants.ts";
import {
	computeBaseStateHash,
	computeDigestOf,
	ensureDirSafe,
	fileFingerprint,
	listFilesBounded,
	type ManuscriptContext,
	normalizeManuscriptRelativePath,
	prepareWriteTarget,
	readTextSafe,
	resolveContainedPath,
	validateManuscriptTargetPath,
} from "./paths.ts";
import { makePreparedOperation, type PreparedManuscriptOperation } from "./prepared.ts";

import {
	collectDefaultBackupFiles,
	commitManuscriptWrites,
	createManuscriptBackup,
	listManuscriptBackups,
	readManuscriptBackup,
} from "./storage.ts";

import { readTranslationLedgers } from "./translation-ledger.ts";

import { WRITING_KIT_PROVENANCE, writingKitCommentLine } from "./writing-kit.ts";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function parseOptionalTitle(value: unknown): string {
	if (value === undefined) return "Manuscript";
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "title must be a string", { field: "title" });
	}
	if (CONTROL_CHAR_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "title contains control characters", { field: "title" });
	}
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", "title must be 1..200 characters", { field: "title" });
	}
	return trimmed;
}

function escapeTexText(value: string): string {
	return value
		.replace(/([%&#_$])/g, "\\$1")
		.replace(/\{/g, "\\{")
		.replace(/\}/g, "\\}");
}

function renderInitialMainTex(title: string): string {
	return [
		`% ${writingKitCommentLine()}`,
		"% mode=manuscript depth=standard",
		"\\documentclass{article}",
		"\\usepackage{amsmath}",
		`\\title{${escapeTexText(title)}}`,
		"\\begin{document}",
		"\\maketitle",
		"\\end{document}",
		"",
	].join("\n");
}

function renderInitialBrief(title: string): string {
	return [
		`<!-- ${writingKitCommentLine()}`,
		"    schemaVersion: pg-manuscript-brief-1 mode=manuscript depth=standard -->",
		"",
		`# ${title}`,
		"",
		"## Objective / 目标",
		"",
		"（在此填写手稿目标、范围、读者、venue、素材与禁止改动项）",
		"",
	].join("\n");
}

function renderEmptyRefBib(): string {
	return "% Exported from references/ref.bib (empty)\n";
}

// ---------------------------------------------------------------------------
// init_project

interface InitPlan {
	readonly title: string;
	readonly missingDirs: readonly string[];
	readonly writes: readonly { readonly relativePath: string; readonly content: string }[];
	readonly existingFiles: readonly string[];
	readonly warnings: readonly string[];
}

function hasDuplicateBibKeys(content: string): string[] {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	const regex = /@\s*([A-Za-z]+)\s*\{\s*([^,\s{}]*)\s*,/g;
	for (const match of content.matchAll(regex)) {
		const type = (match[1] ?? "").toLowerCase();
		if (type === "comment" || type === "preamble" || type === "string") continue;
		const key = (match[2] ?? "").trim();
		if (key.length === 0) continue;
		if (seen.has(key)) duplicates.add(key);
		else seen.add(key);
	}
	return [...duplicates].sort();
}

function normalizeBibExport(raw: string): { content: string; entryCount: number; keys: string[] } {
	let text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const keys: string[] = [];
	const regex = /@\s*([A-Za-z]+)\s*\{\s*([^,\s{}]*)\s*,/g;
	for (const match of text.matchAll(regex)) {
		const type = (match[1] ?? "").toLowerCase();
		if (type === "comment" || type === "preamble" || type === "string") continue;
		const key = (match[2] ?? "").trim();
		if (key.length > 0) keys.push(key);
	}
	text = text.replace(/\s+$/g, "");
	if (text.length === 0) {
		text = "% Exported from references/ref.bib (empty)";
	}
	return { content: `${text}\n`, entryCount: keys.length, keys: [...new Set(keys)] };
}

function buildInitPlan(ctx: ManuscriptContext, payload: Record<string, unknown>): InitPlan {
	const title = parseOptionalTitle(payload.title);
	const warnings: string[] = [];
	const dirs = [MANUSCRIPT_ROOT_DIR, MANUSCRIPT_BUILD_DIR, MANUSCRIPT_FIGURES_DIR, MANUSCRIPT_BACKUP_DIR];
	const missingDirs: string[] = [];
	for (const dir of dirs) {
		const resolved = resolveContainedPath(ctx, dir, { allowMissing: true, expect: "dir" });
		if (!resolved.exists) missingDirs.push(dir);
	}
	const writes: { relativePath: string; content: string }[] = [];
	const existingFiles: string[] = [];
	const mainExists = resolveContainedPath(ctx, MAIN_TEX_PATH, { allowMissing: true, expect: "file" }).exists;
	if (!mainExists) writes.push({ relativePath: MAIN_TEX_PATH, content: renderInitialMainTex(title) });
	else existingFiles.push(MAIN_TEX_PATH);
	const briefExists = resolveContainedPath(ctx, MAIN_BRIEF_PATH, { allowMissing: true, expect: "file" }).exists;
	if (!briefExists) writes.push({ relativePath: MAIN_BRIEF_PATH, content: renderInitialBrief(title) });
	else existingFiles.push(MAIN_BRIEF_PATH);
	const refExists = resolveContainedPath(ctx, PROJECT_BIB_PATH, { allowMissing: true, expect: "file" }).exists;
	if (!refExists) {
		const sourceBib = readTextSafe(ctx, SOURCE_BIB_PATH, { allowMissing: true, maxBytes: 2_097_152 });
		if (sourceBib === null) {
			warnings.push(`${SOURCE_BIB_PATH} is missing; project/ref.bib initialized empty until export_bib`);
			writes.push({ relativePath: PROJECT_BIB_PATH, content: renderEmptyRefBib() });
		} else {
			const duplicates = hasDuplicateBibKeys(sourceBib);
			if (duplicates.length > 0) {
				throw new WorkflowOperationError("CONFLICT", "references/ref.bib contains duplicate citation keys", {
					reason: "bib_key_conflict",
					duplicates,
				});
			}
			writes.push({ relativePath: PROJECT_BIB_PATH, content: normalizeBibExport(sourceBib).content });
		}
	} else existingFiles.push(PROJECT_BIB_PATH);
	return { title, missingDirs, writes, existingFiles, warnings };
}

export function prepareInitProject(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	return makePreparedOperation<InitPlan>(
		ctx,
		"init_project",
		() => {
			const plan = buildInitPlan(ctx, payload);
			const baseStateHash = computeBaseStateHash(ctx, [MAIN_TEX_PATH, MAIN_BRIEF_PATH, PROJECT_BIB_PATH]);
			const previewDigest = computeDigestOf({
				action: "init_project",
				title: plan.title,
				missingDirs: plan.missingDirs,
				writes: plan.writes.map((write) => ({
					path: write.relativePath,
					sha256: `sha256:${sha256Hex(write.content)}`,
				})),
				baseStateHash,
			});
			const summary =
				plan.writes.length === 0 && plan.missingDirs.length === 0
					? "init_project: project/ layout already exists (unchanged, 0 writes)"
					: `init_project: create ${plan.missingDirs.length} dir(s), ${plan.writes.length} file(s) under project/ (existing files preserved)`;
			return {
				preview: { previewDigest, baseStateHash, summary },
				plan,
			};
		},
		(plan) => {
			const createdDirs: string[] = [];
			try {
				for (const dir of [
					MANUSCRIPT_ROOT_DIR,
					MANUSCRIPT_BUILD_DIR,
					MANUSCRIPT_FIGURES_DIR,
					MANUSCRIPT_BACKUP_DIR,
				]) {
					const ensured = ensureDirSafe(ctx, dir);
					createdDirs.push(...ensured.createdDirs);
				}
				const commit =
					plan.writes.length > 0
						? commitManuscriptWrites(
								ctx,
								plan.writes.map((write) => ({ ...write, mode: 0o644 })),
								{ action: "init_project", reason: "initialize project/ layout" },
							)
						: { changed: false, files: [], readBackOk: true as const };
				const changed = commit.changed || createdDirs.length > 0;
				const data = {
					changed,
					created: plan.writes.map((write) => write.relativePath),
					existing: plan.existingFiles,
					createdDirs: [...new Set(createdDirs)],
					layout: {
						projectDir: MANUSCRIPT_ROOT_DIR,
						mainTex: MAIN_TEX_PATH,
						mainZhTex: MAIN_ZH_TEX_PATH,
						mainPdf: MAIN_PDF_PATH,
						mainBrief: MAIN_BRIEF_PATH,
						refBib: PROJECT_BIB_PATH,
						build: MANUSCRIPT_BUILD_DIR,
						figures: MANUSCRIPT_FIGURES_DIR,
						backup: MANUSCRIPT_BACKUP_DIR,
						reviewPattern: "project/review-*.md",
					},
					writingKit: WRITING_KIT_PROVENANCE,
					files: commit.files,
					readBackOk: true as const,
					warnings: plan.warnings,
					advisory: true as const,
					acceptance: false as const,
				};
				return changed ? okCommitted(data, plan.warnings) : okRead(data, plan.warnings);
			} catch (error) {
				if (error instanceof WorkflowOperationError) throw error;
				throw new WorkflowOperationError(
					"IO_FAILED",
					`init_project failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
	) as unknown as PreparedManuscriptOperation;
}

// ---------------------------------------------------------------------------
// export_bib

interface ExportBibPlan {
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly content: string;
	readonly existing: string | null;
	readonly sourceSha256: string;
	readonly exportSha256: string;
	readonly entryCount: number;
	readonly keys: readonly string[];
	readonly warnings: readonly string[];
}

function parseExpectedHash(value: unknown): string | null {
	if (value === undefined) return null;
	if (typeof value !== "string" || value.length === 0 || value.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", "expectedHash must be a bounded string", {
			field: "expectedHash",
		});
	}
	return value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
}

function buildExportBibPlan(ctx: ManuscriptContext, payload: Record<string, unknown>): ExportBibPlan {
	const targetPath = validateManuscriptTargetPath(ctx, PROJECT_BIB_PATH, {
		allowRefBib: true,
		allowedExtensions: [".bib"],
	});
	const sourceText = readTextSafe(ctx, SOURCE_BIB_PATH, { allowMissing: false, maxBytes: 2_097_152 });
	if (sourceText === null) {
		throw new WorkflowOperationError("NOT_FOUND", `${SOURCE_BIB_PATH} does not exist; nothing to export`);
	}
	const duplicates = hasDuplicateBibKeys(sourceText);
	if (duplicates.length > 0) {
		throw new WorkflowOperationError("CONFLICT", "references/ref.bib contains duplicate citation keys", {
			reason: "bib_key_conflict",
			conflicts: duplicates.map((key) => ({ key, reason: "duplicate_key" })),
			duplicates,
		});
	}
	const normalized = normalizeBibExport(sourceText);
	const existing = readTextSafe(ctx, targetPath, { allowMissing: true, maxBytes: 2_097_152 });
	const expectedHash = parseExpectedHash(payload.expectedHash);
	if (expectedHash !== null) {
		const actual = existing === null ? null : sha256Hex(existing);
		if (actual !== expectedHash) {
			throw new WorkflowOperationError("CONFLICT", "expectedHash does not match current project/ref.bib", {
				path: targetPath,
				expected: expectedHash,
				actual,
			});
		}
	}
	const warnings: string[] = [];
	if (normalized.entryCount === 0) warnings.push("references/ref.bib has no BibTeX entries");
	return {
		sourcePath: SOURCE_BIB_PATH,
		targetPath,
		content: normalized.content,
		existing,
		sourceSha256: `sha256:${sha256Hex(sourceText)}`,
		exportSha256: `sha256:${sha256Hex(normalized.content)}`,
		entryCount: normalized.entryCount,
		keys: normalized.keys,
		warnings,
	};
}

export function prepareExportBib(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	return makePreparedOperation<ExportBibPlan>(
		ctx,
		"export_bib",
		() => {
			const plan = buildExportBibPlan(ctx, payload);
			const baseStateHash = computeBaseStateHash(ctx, [SOURCE_BIB_PATH, PROJECT_BIB_PATH]);
			const previewDigest = computeDigestOf({
				action: "export_bib",
				sourcePath: plan.sourcePath,
				targetPath: plan.targetPath,
				sourceSha256: plan.sourceSha256,
				exportSha256: plan.exportSha256,
				baseStateHash,
			});
			const changed = plan.existing !== plan.content;
			const summary = changed
				? `export_bib: ${plan.sourcePath} -> ${plan.targetPath} (${plan.entryCount} entries, reproducible sha256 ${plan.exportSha256.slice(0, 18)}…)`
				: `export_bib: ${plan.targetPath} already matches reproducible export (unchanged)`;
			return { preview: { previewDigest, baseStateHash, summary }, plan };
		},
		(plan) => {
			const changed = plan.existing !== plan.content;
			const commit = changed
				? commitManuscriptWrites(ctx, [{ relativePath: plan.targetPath, content: plan.content, mode: 0o644 }], {
						action: "export_bib",
						reason: "reproducible bib export",
					})
				: { changed: false, files: [], readBackOk: true as const };
			const data = {
				changed: commit.changed,
				sourcePath: plan.sourcePath,
				targetPath: plan.targetPath,
				sourceSha256: plan.sourceSha256,
				exportSha256: plan.exportSha256,
				refSha256: plan.exportSha256,
				entryCount: plan.entryCount,
				keys: plan.keys,
				conflicts: [],
				reproducible: true as const,
				...(commit.changed && "backupRef" in commit && commit.backupRef !== undefined
					? { backupRef: commit.backupRef, backupId: commit.backupId }
					: {}),
				files: commit.files,
				readBackOk: true as const,
				warnings: plan.warnings,
				advisory: true as const,
				acceptance: false as const,
			};
			return commit.changed ? okCommitted(data, plan.warnings) : okRead(data, plan.warnings);
		},
	);
}

// ---------------------------------------------------------------------------
// backup / restore

interface BackupPlan {
	readonly files: readonly string[];
	readonly existingFiles: readonly string[];
	readonly reason?: string;
}

const RESTORE_BACKUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isRestorableManuscriptPath(relativePath: string): boolean {
	const segments = relativePath.split("/");
	if (segments[0] === "project") {
		if (segments.length < 2) return false;
		if (segments[1] === "backup" || segments[1] === "build") return false;
		return true;
	}
	if (segments[0] === "phases" && segments.length >= 4 && segments[2] === "work") return true;
	return false;
}

function readBackupManifestEntries(
	ctx: ManuscriptContext,
	backupId: string,
): {
	readonly backupRef: string;
	readonly manifestPath: string;
	readonly entries: readonly { path: string; sha256: string; bytes: number }[];
} {
	if (typeof backupId !== "string" || !RESTORE_BACKUP_ID_PATTERN.test(backupId)) {
		throw new WorkflowOperationError("PATH_DENIED", "backupId must be a safe identifier", {
			field: "backupId",
			reason: "invalid_backup_id",
		});
	}
	const backupRef = `${MANUSCRIPT_BACKUP_DIR}/${backupId}`;
	const manifestPath = `${backupRef}/manifest.json`;
	const raw = readTextSafe(ctx, manifestPath, { allowMissing: false, maxBytes: 512 * 1024 });
	if (raw === null) throw new WorkflowOperationError("NOT_FOUND", `backup not found: ${backupId}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`backup manifest is not valid JSON: ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest is invalid: ${manifestPath}`);
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.schemaVersion !== MANUSCRIPT_BACKUP_SCHEMA_VERSION) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest schemaVersion invalid: ${manifestPath}`);
	}
	if (obj.backupId !== backupId) {
		throw new WorkflowOperationError("STATE_CORRUPT", "backup manifest id does not match directory", {
			backupId,
			manifestBackupId: obj.backupId,
		});
	}
	if (!Array.isArray(obj.files)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest files invalid: ${manifestPath}`);
	}
	const entries: { path: string; sha256: string; bytes: number }[] = [];
	for (const item of obj.files) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest file entry invalid: ${manifestPath}`);
		}
		const entry = item as Record<string, unknown>;
		if (
			typeof entry.path !== "string" ||
			typeof entry.sha256 !== "string" ||
			typeof entry.bytes !== "number" ||
			!Number.isInteger(entry.bytes) ||
			entry.bytes < 0
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest file entry invalid: ${manifestPath}`);
		}
		entries.push({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes });
	}
	return { backupRef, manifestPath, entries };
}

export function prepareBackup(ctx: ManuscriptContext, payload: Record<string, unknown>): PreparedManuscriptOperation {
	const phaseIdRaw = payload.phaseId;
	let backupPhaseId: string | undefined;
	if (phaseIdRaw !== undefined) {
		if (typeof phaseIdRaw !== "string" || phaseIdRaw.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
		}
		validatePhaseId(phaseIdRaw);
		backupPhaseId = phaseIdRaw;
	}
	const requested: string[] = [];
	if (payload.files !== undefined) {
		if (!Array.isArray(payload.files)) {
			throw new WorkflowOperationError("INVALID_INPUT", "files must be an array of project-relative paths");
		}
		for (const item of payload.files) {
			if (typeof item !== "string" || item.length === 0) {
				throw new WorkflowOperationError("INVALID_INPUT", "files entries must be non-empty strings");
			}
			requested.push(normalizeManuscriptRelativePath(item, "files"));
		}
	}
	if (typeof payload.path === "string" && payload.path.length > 0) {
		const normalizedPath = normalizeManuscriptRelativePath(payload.path, "path");
		if (normalizedPath !== MANUSCRIPT_ROOT_DIR && !normalizedPath.endsWith("/")) {
			requested.push(
				validateManuscriptTargetPath(ctx, normalizedPath, {
					...(backupPhaseId !== undefined ? { phaseId: backupPhaseId } : {}),
					allowedExtensions: [".tex", ".md", ".bib", ".json"],
				}),
			);
		}
	}
	const reason =
		typeof payload.notes === "string" && payload.notes.trim().length > 0
			? payload.notes.trim().slice(0, 500)
			: undefined;
	return makePreparedOperation<BackupPlan>(
		ctx,
		"backup",
		() => {
			const files = requested.length > 0 ? [...new Set(requested)].sort() : collectDefaultBackupFiles(ctx);
			const existingFiles: string[] = [];
			for (const file of files) {
				if (file.startsWith("project/") && file.toLowerCase().endsWith(".pdf")) {
					validateManuscriptTargetPath(ctx, file, {
						allowMainPdf: true,
					});
				}
				const resolved = resolveContainedPath(ctx, file, { allowMissing: true, expect: "file" });
				if (resolved.exists) existingFiles.push(file);
			}
			if (existingFiles.length === 0) {
				throw new WorkflowOperationError("NOT_FOUND", "no manuscript files exist to back up");
			}
			const baseStateHash = computeBaseStateHash(ctx, existingFiles);
			const previewDigest = computeDigestOf({
				action: "backup",
				files: existingFiles.map((file) => fileFingerprint(ctx, file)),
				reason: reason ?? null,
				baseStateHash,
			});
			const summary = `backup: snapshot ${existingFiles.length} manuscript file(s) under project/backup/ (manifest + sha256; no writes to manuscript files)`;
			return {
				preview: { previewDigest, baseStateHash, summary },
				plan: { files, existingFiles, ...(reason !== undefined ? { reason } : {}) },
			};
		},
		(plan) => {
			const includesPdf = plan.existingFiles.some((file) => file.toLowerCase().endsWith(".pdf"));
			const backup = includesPdf
				? createBinaryBackup(ctx, {
						action: "backup",
						files: plan.existingFiles,
						...(plan.reason !== undefined ? { reason: plan.reason } : {}),
					})
				: createManuscriptBackup(ctx, {
						action: "backup",
						files: plan.existingFiles,
						...(plan.reason !== undefined ? { reason: plan.reason } : {}),
					});
			const summary =
				"manifest" in backup
					? {
							backupId: backup.manifest.backupId,
							createdAt: backup.manifest.createdAt,
							files: backup.manifest.files,
						}
					: { backupId: backup.backupId, createdAt: backup.createdAt, files: backup.files };
			const data = {
				changed: true,
				backupId: summary.backupId,
				backupRef: backup.backupRef,
				manifestPath: backup.manifestPath,
				createdAt: summary.createdAt,
				files: summary.files,
				fileCount: summary.files.length,
				reason: plan.reason ?? null,
				readBackOk: true as const,
				advisory: true as const,
				acceptance: false as const,
			};
			return okCommitted(data);
		},
	);
}

interface RestorePlan {
	readonly backupId: string;
	readonly manifestPath: string;
	readonly backupManifestHash: string;
	readonly manifestFiles: readonly { readonly path: string; readonly sha256: string }[];
	readonly files: readonly {
		readonly path: string;
		readonly content: string | null;
		readonly bytes: Buffer | null;
		readonly sha256: string;
		readonly binary: boolean;
		readonly phaseId?: string;
	}[];
	readonly existingBefore: readonly string[];
}

function resolveRestorePhaseIdForPath(
	ctx: ManuscriptContext,
	relativePath: string,
	requestedPhaseId: string | undefined,
): string | undefined {
	const segments = relativePath.split("/");
	if (segments[0] !== "phases") return undefined;
	if (segments.length < 4 || segments[2] !== "work") {
		throw new WorkflowOperationError("PATH_DENIED", `restore path is not a phase work file: ${relativePath}`, {
			path: relativePath,
			reason: "phase_path_denied",
		});
	}
	const phaseDirRelative = `${segments[0]}/${segments[1]}`;
	let phaseId: string;
	if (requestedPhaseId !== undefined) {
		validatePhaseId(requestedPhaseId);
		const phaseDir = findPhaseDirectory(ctx.storage, requestedPhaseId);
		if (phaseDir === null) {
			throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${requestedPhaseId}`);
		}
		if (phaseDir.relativePath !== phaseDirRelative) {
			throw new WorkflowOperationError("PATH_DENIED", "restore path phase does not match payload phaseId", {
				path: relativePath,
				phaseId: requestedPhaseId,
				phaseDir: phaseDir.relativePath,
				reason: "phase_path_denied",
			});
		}
		phaseId = requestedPhaseId;
	} else {
		const match = /^(\d+(?:\.\d+)?)-/.exec(segments[1] ?? "");
		if (match === null) {
			throw new WorkflowOperationError("PATH_DENIED", `unknown phase directory in restore path: ${relativePath}`, {
				path: relativePath,
				reason: "phase_path_denied",
			});
		}
		phaseId = match[1] as string;
		validatePhaseId(phaseId);
		const phaseDir = findPhaseDirectory(ctx.storage, phaseId);
		if (phaseDir === null || phaseDir.relativePath !== phaseDirRelative) {
			throw new WorkflowOperationError("PATH_DENIED", `unknown phase directory in restore path: ${relativePath}`, {
				path: relativePath,
				phaseId,
				reason: "phase_path_denied",
			});
		}
	}
	return phaseId;
}

function loadRestoreFiles(
	ctx: ManuscriptContext,
	backupId: string,
	pathFilter: string | undefined,
	requestedPhaseId: string | undefined,
): {
	readonly manifestPath: string;
	readonly manifestFiles: readonly { readonly path: string; readonly sha256: string }[];
	readonly files: RestorePlan["files"];
} {
	const manifestInfo = readBackupManifestEntries(ctx, backupId);
	const hasPdf = manifestInfo.entries.some((entry) => entry.path.toLowerCase().endsWith(".pdf"));
	if (!hasPdf) {
		const allBackup = readManuscriptBackup(ctx, backupId);
		const selectedFiles =
			pathFilter === undefined ? allBackup.files : allBackup.files.filter((file) => file.path === pathFilter);
		if (pathFilter !== undefined && selectedFiles.length === 0) {
			throw new WorkflowOperationError("NOT_FOUND", `backup ${backupId} does not contain path ${pathFilter}`, {
				backupId,
				path: pathFilter,
			});
		}
		const mappedFiles = selectedFiles.map((file) => {
			const phaseId = resolveRestorePhaseIdForPath(ctx, file.path, requestedPhaseId);
			return {
				path: file.path,
				content: file.content,
				bytes: null,
				sha256: file.sha256,
				binary: false,
				...(phaseId !== undefined ? { phaseId } : {}),
			};
		});
		return {
			manifestPath: allBackup.manifestPath,
			manifestFiles: allBackup.manifest.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
			files: mappedFiles,
		};
	}
	const selectedEntries =
		pathFilter === undefined
			? manifestInfo.entries
			: manifestInfo.entries.filter((entry) => entry.path === pathFilter);
	if (pathFilter !== undefined && selectedEntries.length === 0) {
		throw new WorkflowOperationError("NOT_FOUND", `backup ${backupId} does not contain path ${pathFilter}`, {
			backupId,
			path: pathFilter,
		});
	}
	const files: {
		path: string;
		content: string | null;
		bytes: Buffer | null;
		sha256: string;
		binary: boolean;
		phaseId?: string;
	}[] = [];
	for (const entry of selectedEntries) {
		const relative = normalizeManuscriptRelativePath(entry.path, "backup file path");
		if (relative !== entry.path) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest path is not canonical: ${entry.path}`, {
				path: entry.path,
				canonical: relative,
			});
		}
		if (!isRestorableManuscriptPath(relative)) {
			throw new WorkflowOperationError("PATH_DENIED", `backup entry path is protected: ${relative}`, {
				path: relative,
			});
		}
		const phaseId = resolveRestorePhaseIdForPath(ctx, relative, requestedPhaseId);
		const storedPath = `${manifestInfo.backupRef}/files/${relative}`;
		const resolved = resolveContainedPath(ctx, storedPath, { allowMissing: false, expect: "file" });
		const stats = lstatSync(resolved.absolutePath);
		if (stats.size > 64 * 1024 * 1024) {
			throw new WorkflowOperationError("INVALID_INPUT", `backup file is too large: ${relative}`, {
				path: relative,
				bytes: stats.size,
			});
		}
		const raw = readFileSync(resolved.absolutePath);
		if (raw.length !== entry.bytes) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest byte size mismatch: ${relative}`, {
				path: relative,
				expectedBytes: entry.bytes,
				actualBytes: raw.length,
			});
		}
		const actual = sha256Hex(raw);
		const expected = entry.sha256.startsWith("sha256:") ? entry.sha256.slice("sha256:".length) : entry.sha256;
		if (actual !== expected) {
			throw new WorkflowOperationError("CONFLICT", `backup file hash mismatch: ${relative}`, {
				path: relative,
				expected: entry.sha256,
				actual,
			});
		}
		const binary = relative.toLowerCase().endsWith(".pdf");
		files.push({
			path: relative,
			content: binary ? null : raw.toString("utf8"),
			bytes: binary ? raw : null,
			sha256: expected,
			binary,
			...(phaseId !== undefined ? { phaseId } : {}),
		});
	}
	return {
		manifestPath: manifestInfo.manifestPath,
		manifestFiles: manifestInfo.entries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })),
		files,
	};
}

export function prepareRestore(ctx: ManuscriptContext, payload: Record<string, unknown>): PreparedManuscriptOperation {
	const backupIdRaw = payload.backupId;
	if (typeof backupIdRaw !== "string" || backupIdRaw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "restore requires backupId", { field: "backupId" });
	}
	const backupId = backupIdRaw;
	const phaseIdRaw = payload.phaseId;
	let restorePhaseId: string | undefined;
	if (phaseIdRaw !== undefined) {
		if (typeof phaseIdRaw !== "string" || phaseIdRaw.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
		}
		validatePhaseId(phaseIdRaw);
		restorePhaseId = phaseIdRaw;
	}
	const pathFilter =
		typeof payload.path === "string" && payload.path.length > 0
			? normalizeManuscriptRelativePath(payload.path, "path")
			: undefined;
	return makePreparedOperation<RestorePlan>(
		ctx,
		"restore",
		() => {
			const backup = loadRestoreFiles(ctx, backupId, pathFilter, restorePhaseId);
			const existingBefore: string[] = [];
			for (const file of backup.files) {
				if (resolveContainedPath(ctx, file.path, { allowMissing: true, expect: "file" }).exists) {
					existingBefore.push(file.path);
				}
			}
			const baseStateHash = computeBaseStateHash(ctx, [
				backup.manifestPath,
				...backup.files.map((file) => file.path),
			]);
			const previewDigest = computeDigestOf({
				action: "restore",
				backupId,
				phaseId: restorePhaseId ?? null,
				pathFilter: pathFilter ?? null,
				manifestPath: backup.manifestPath,
				manifestHash: backup.manifestFiles,
				files: backup.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
				baseStateHash,
			});
			const summary = `restore backup ${backupId}: restore ${backup.files.length} file(s)${pathFilter ? ` (path filter ${pathFilter})` : ""} (current files backed up under project/backup/ before overwrite)`;
			return {
				preview: { previewDigest, baseStateHash, summary },
				plan: {
					backupId,
					manifestPath: backup.manifestPath,
					backupManifestHash: computeDigestOf(backup.manifestFiles),
					manifestFiles: backup.manifestFiles,
					files: backup.files,
					existingBefore,
				},
			};
		},
		(plan) => {
			const textFiles = plan.files.filter((file) => !file.binary);
			const binaryFiles = plan.files.filter((file) => file.binary);
			const commit =
				textFiles.length > 0
					? commitManuscriptWrites(
							ctx,
							textFiles.map((file) => ({
								relativePath: file.path,
								content: file.content ?? "",
								mode: 0o644,
							})),
							{ action: "restore", reason: `restore ${plan.backupId}` },
						)
					: { changed: false, files: [], readBackOk: true as const };
			const binaryStates = binaryFiles.map((file) => {
				validateManuscriptTargetPath(ctx, file.path, {
					allowMainPdf: true,
					...(file.phaseId !== undefined ? { phaseId: file.phaseId } : {}),
				});
				const resolved = resolveContainedPath(ctx, file.path, { allowMissing: true, expect: "file" });
				let existingBytes: Buffer | null = null;
				if (resolved.exists) {
					const stats = lstatSync(resolved.absolutePath);
					if (!stats.isFile()) {
						throw new WorkflowOperationError(
							"PATH_DENIED",
							`restore target must be a regular file: ${file.path}`,
							{
								path: file.path,
							},
						);
					}
					existingBytes = readFileSync(resolved.absolutePath);
				}
				const bytes = file.bytes as Buffer;
				return {
					file,
					existingBytes,
					changed: existingBytes === null || sha256Hex(existingBytes) !== sha256Hex(bytes),
				};
			});
			const changedBinaryStates = binaryStates.filter((state) => state.changed);
			let binaryBackup: { backupRef: string; backupId: string } | null = null;
			if (changedBinaryStates.some((state) => state.existingBytes !== null)) {
				const existingPaths = changedBinaryStates
					.filter((state) => state.existingBytes !== null)
					.map((state) => state.file.path);
				const backup = createBinaryBackup(ctx, {
					action: "restore",
					files: existingPaths,
					reason: `restore ${plan.backupId}`,
				});
				binaryBackup = { backupRef: backup.backupRef, backupId: backup.backupId };
			}
			const writtenBinaryStates: typeof changedBinaryStates = [];
			try {
				for (const state of changedBinaryStates) {
					const bytes = state.file.bytes as Buffer;
					const target = prepareWriteTarget(ctx, state.file.path);
					writeFileAtomic(target.absolutePath, bytes, { mode: 0o644 });
					writtenBinaryStates.push(state);
					const readBack = readFileSync(target.absolutePath);
					if (sha256Hex(readBack) !== sha256Hex(bytes)) {
						throw new WorkflowOperationError("IO_FAILED", `restore readback mismatch: ${state.file.path}`, {
							path: state.file.path,
						});
					}
				}
			} catch (error) {
				let rollbackOk = true;
				for (const state of [...writtenBinaryStates].reverse()) {
					try {
						if (state.existingBytes === null) {
							const resolved = resolveContainedPath(ctx, state.file.path, {
								allowMissing: true,
								expect: "file",
							});
							if (resolved.exists) unlinkSync(resolved.absolutePath);
						} else {
							const target = prepareWriteTarget(ctx, state.file.path);
							writeFileAtomic(target.absolutePath, state.existingBytes, { mode: 0o644 });
							const readBack = readFileSync(target.absolutePath);
							if (sha256Hex(readBack) !== sha256Hex(state.existingBytes)) {
								throw new Error("rollback readback mismatch");
							}
						}
					} catch {
						rollbackOk = false;
					}
				}
				if (!rollbackOk) {
					throw new WorkflowOperationError(
						"IO_FAILED",
						`binary restore failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
						{ partialFailure: true, reason: "rollback_failed" },
					);
				}
				if (error instanceof WorkflowOperationError) throw error;
				throw new WorkflowOperationError(
					"IO_FAILED",
					`binary restore failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const binaryChanged = changedBinaryStates.length > 0;
			const changed = commit.changed || binaryChanged;
			const preBackupRef =
				commit.changed && "backupRef" in commit && commit.backupRef !== undefined
					? { backupRef: commit.backupRef, backupId: commit.backupId }
					: binaryBackup;
			const data = {
				changed,
				backupId: plan.backupId,
				restored: plan.files.map((file) => file.path),
				restoredFiles: plan.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
				...(preBackupRef !== null
					? { preRestoreBackupRef: preBackupRef.backupRef, preRestoreBackupId: preBackupRef.backupId }
					: {}),
				files: [
					...commit.files,
					...binaryStates.map((state) => ({
						path: state.file.path,
						sha256: `sha256:${sha256Hex(state.file.bytes as Buffer)}`,
						bytes: (state.file.bytes as Buffer).length,
						changed: state.changed,
					})),
				],
				readBackOk: true as const,
				advisory: true as const,
				acceptance: false as const,
			};
			return changed ? okCommitted(data) : okRead(data);
		},
	);
}

// ---------------------------------------------------------------------------
// read-only inspect target=manuscript

export interface InspectManuscriptOptions {
	readonly limit?: number;
	readonly texConfig?: { readonly enabled: boolean; readonly tools?: readonly string[] };
	readonly texPortAvailable?: boolean;
}

function describeFile(ctx: ManuscriptContext, relativePath: string): Record<string, unknown> {
	const fp = fileFingerprint(ctx, relativePath);
	return {
		path: relativePath,
		exists: fp.exists,
		bytes: fp.bytes,
		sha256: fp.sha256,
	};
}

function describeMainPdf(ctx: ManuscriptContext): Record<string, unknown> {
	const fp = fileFingerprint(ctx, MAIN_PDF_PATH);
	const base = {
		path: MAIN_PDF_PATH,
		exists: fp.exists,
		bytes: fp.bytes,
		sha256: fp.sha256,
	};
	if (!fp.exists) {
		return {
			...base,
			mtime: null,
			sourcePath: MAIN_TEX_PATH,
			sourceExists: resolveContainedPath(ctx, MAIN_TEX_PATH, { allowMissing: true, expect: "file" }).exists,
			sourceMtime: null,
			ageVsSourceMs: null,
			staleCandidate: false,
			staleReason: null,
			dependencyStaleCandidate: false,
			dependencyStaleReason: null,
			newestDependencyPath: null,
			newestDependencyMtime: null,
			dependencyCount: 0,
			magicValid: null,
		};
	}
	const pdfResolved = resolveContainedPath(ctx, MAIN_PDF_PATH, { allowMissing: false, expect: "file" });
	const pdfStats = lstatSync(pdfResolved.absolutePath);
	const sourceResolved = resolveContainedPath(ctx, MAIN_TEX_PATH, { allowMissing: true, expect: "file" });
	let sourceMtime: string | null = null;
	let ageVsSourceMs: number | null = null;
	let staleCandidate = false;
	let staleReason: string | null = null;
	let dependencyStaleCandidate = false;
	let newestDependencyPath: string | null = null;
	let newestDependencyMtimeMs: number | null = null;
	let dependencyCount = 0;
	if (sourceResolved.exists) {
		const sourceStats = lstatSync(sourceResolved.absolutePath);
		sourceMtime = new Date(sourceStats.mtimeMs).toISOString();
		ageVsSourceMs = pdfStats.mtimeMs - sourceStats.mtimeMs;
		if (ageVsSourceMs < 0) {
			staleCandidate = true;
			staleReason = "source_newer_than_pdf";
		}
	}
	try {
		const scan = collectTexDependencyScan(ctx, [MAIN_TEX_PATH]);
		const dependencyPaths = new Set(scan.dependencies);
		for (const rc of scan.rc) {
			dependencyPaths.add(rc.relativePath);
		}
		dependencyCount = dependencyPaths.size;
		for (const dependency of dependencyPaths) {
			let absolutePath: string;
			try {
				if (
					dependency.startsWith("project/.latexmkrc") ||
					dependency.includes("/.latexmkrc") ||
					dependency.endsWith("/latexmkrc")
				) {
					absolutePath = join(ctx.storage.projectRoot, ...dependency.split("/"));
					const stats = lstatSync(absolutePath);
					if (!stats.isFile()) continue;
					if (stats.mtimeMs > pdfStats.mtimeMs) {
						dependencyStaleCandidate = true;
						if (newestDependencyMtimeMs === null || stats.mtimeMs > newestDependencyMtimeMs) {
							newestDependencyMtimeMs = stats.mtimeMs;
							newestDependencyPath = dependency;
						}
					}
					continue;
				}
				const resolved = resolveContainedPath(ctx, dependency, { allowMissing: true, expect: "file" });
				if (!resolved.exists) continue;
				absolutePath = resolved.absolutePath;
			} catch {
				continue;
			}
			try {
				const stats = lstatSync(absolutePath);
				if (!stats.isFile()) continue;
				if (stats.mtimeMs > pdfStats.mtimeMs) {
					dependencyStaleCandidate = true;
					if (newestDependencyMtimeMs === null || stats.mtimeMs > newestDependencyMtimeMs) {
						newestDependencyMtimeMs = stats.mtimeMs;
						newestDependencyPath = dependency;
					}
				}
			} catch {
				// Skip inaccessible dependency markers.
			}
		}
	} catch {
		// Dependency scan is best-effort for stale diagnostics; source check remains.
	}
	if (dependencyStaleCandidate) {
		staleCandidate = true;
		if (staleReason === null) staleReason = "dependency_newer_than_pdf";
	}
	let magicValid = false;
	try {
		const bytes = readFileSync(pdfResolved.absolutePath);
		magicValid = bytes.length >= 5 && bytes.subarray(0, 5).toString("latin1") === "%PDF-";
	} catch {
		magicValid = false;
	}
	if (!magicValid) {
		staleCandidate = true;
		staleReason = staleReason ?? "invalid_pdf_magic";
	}
	return {
		...base,
		mtime: new Date(pdfStats.mtimeMs).toISOString(),
		sourcePath: MAIN_TEX_PATH,
		sourceExists: sourceResolved.exists,
		sourceMtime,
		ageVsSourceMs,
		staleCandidate,
		staleReason,
		dependencyStaleCandidate,
		dependencyStaleReason: dependencyStaleCandidate ? "dependency_newer_than_pdf" : null,
		newestDependencyPath,
		newestDependencyMtime: newestDependencyMtimeMs === null ? null : new Date(newestDependencyMtimeMs).toISOString(),
		dependencyCount,
		magicValid,
	};
}

function describeDir(ctx: ManuscriptContext, relativeDir: string): Record<string, unknown> {
	try {
		const resolved = resolveContainedPath(ctx, relativeDir, { allowMissing: true, expect: "dir" });
		if (!resolved.exists) return { path: relativeDir, exists: false };
		const files = listFilesBounded(ctx, relativeDir, { limit: 100, maxDepth: 2 });
		return { path: relativeDir, exists: true, fileCount: files.length };
	} catch (error) {
		return {
			path: relativeDir,
			exists: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function inspectManuscript(
	ctx: ManuscriptContext,
	options: InspectManuscriptOptions = {},
): Record<string, unknown> {
	const limit = typeof options.limit === "number" ? Math.min(Math.max(options.limit, 1), 100) : 50;
	const warnings: string[] = [];
	const projectResolved = resolveContainedPath(ctx, MANUSCRIPT_ROOT_DIR, {
		allowMissing: true,
		expect: "dir",
	});
	const layout = {
		mainTex: describeFile(ctx, MAIN_TEX_PATH),
		mainZhTex: describeFile(ctx, MAIN_ZH_TEX_PATH),
		mainPdf: describeMainPdf(ctx),
		mainBrief: describeFile(ctx, MAIN_BRIEF_PATH),
		refBib: describeFile(ctx, PROJECT_BIB_PATH),
		build: describeDir(ctx, MANUSCRIPT_BUILD_DIR),
		figures: describeDir(ctx, MANUSCRIPT_FIGURES_DIR),
		backup: describeDir(ctx, MANUSCRIPT_BACKUP_DIR),
		reviewFiles: listFilesBounded(ctx, MANUSCRIPT_ROOT_DIR, { limit: 100, maxDepth: 2 }).filter((file) => {
			const base = file.slice(file.lastIndexOf("/") + 1);
			return base.startsWith("review-") && base.endsWith(".md");
		}),
	};
	const files = listFilesBounded(ctx, MANUSCRIPT_ROOT_DIR, { limit, maxDepth: 4 });
	if (!projectResolved.exists)
		warnings.push("project/ manuscript root does not exist; run manuscript action=init_project");

	let brief: Record<string, unknown> = { path: MAIN_BRIEF_PATH, exists: false };
	if (layout.mainBrief.exists === true) {
		const content = readTextSafe(ctx, MAIN_BRIEF_PATH, { allowMissing: true, maxBytes: 65_536 });
		if (content !== null) {
			const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
			brief = {
				path: MAIN_BRIEF_PATH,
				exists: true,
				bytes: Buffer.byteLength(content, "utf8"),
				sha256: `sha256:${sha256Hex(content)}`,
				title:
					lines
						.find((line) => line.startsWith("# "))
						?.slice(2)
						.trim() ?? null,
				excerpt: content.slice(0, 2000),
				content,
			};
		}
	}

	const backups = listManuscriptBackups(ctx, Math.min(limit, 20));

	let ledger: Record<string, unknown>;
	try {
		const read = readTranslationLedgers(ctx);
		ledger = {
			valid: true,
			translation: {
				path: read.ledgerPath,
				exists: read.ledgerExists,
				sha256: read.ledgerRawSha256,
				entryCount: read.ledger?.entries.length ?? 0,
				updatedAt: read.ledger?.updatedAt ?? null,
				sourceFile: read.ledger?.sourceFile ?? null,
				translatedFile: read.ledger?.translatedFile ?? null,
			},
			terminology: {
				path: read.terminologyPath,
				exists: read.terminologyExists,
				sha256: read.terminologyRawSha256,
				entryCount: read.terminology?.entries.length ?? 0,
				updatedAt: read.terminology?.updatedAt ?? null,
			},
			glossary: {
				path: read.glossaryPath,
				exists: read.glossaryExists,
				sha256: read.glossaryRawSha256,
				entryCount: read.glossary?.entries.length ?? 0,
				updatedAt: read.glossary?.updatedAt ?? null,
			},
			glossaryRecord: read.glossaryRecord,
			warnings: read.warnings,
		};
	} catch (error) {
		ledger = {
			valid: false,
			error: error instanceof Error ? error.message : String(error),
			warnings: ["translation ledgers failed validation"],
		};
	}

	const texConfig = options.texConfig ?? { enabled: false };
	const texEnabled = texConfig.enabled === true;
	const texPortAvailable = options.texPortAvailable === true;
	return {
		target: "manuscript",
		projectRootConfigured: true,
		projectDir: MANUSCRIPT_ROOT_DIR,
		exists: projectResolved.exists,
		initialized: layout.mainTex.exists === true,
		layout,
		project: {
			exists: projectResolved.exists,
			dir: MANUSCRIPT_ROOT_DIR,
			initialized: layout.mainTex.exists === true,
			layout,
			files,
		},
		files,
		sections: listFilesBounded(ctx, `${MANUSCRIPT_ROOT_DIR}/sections`, { limit, maxDepth: 3 }),
		brief,
		backups: {
			path: MANUSCRIPT_BACKUP_DIR,
			count: backups.length,
			latest: backups[0] ?? null,
			items: backups,
		},
		backupItems: backups,
		ledger,
		ledgers: ledger,
		writingKit: WRITING_KIT_PROVENANCE,
		compile: {
			connector: "tex",
			enabled: texEnabled,
			tools: texConfig.tools ?? [],
			processPortAvailable: texPortAvailable,
			status: texEnabled && texPortAvailable ? "available" : "disabled",
			compileStatus: texEnabled ? "configured (not executed; deterministic checks are BLOCKED/offline)" : "BLOCKED",
			visualStatus: "BLOCKED",
			liveStatus: "BLOCKED",
		},
		boundaries: MANUSCRIPT_BLOCKED_BOUNDARY,
		compileStatus: "BLOCKED",
		visualStatus: "BLOCKED",
		liveStatus: "BLOCKED",
		advisory: true,
		acceptance: false,
		warnings,
	};
}
