// Minimal complete archive module (phase / records / history packages).
// Layout:
//   archived/ARCHIVE-LOG.jsonl        append-only hash-chained event log
//   archived/HEAD.json                bounded logical head/index (pg-archive-head-1)
//   archived/phases/<ts>-<phaseId>/   phase package (MANIFEST.json + files/...)
//   archived/records/<ts>-<scope>/    records package
//   archived/history/<ts>-<scope>/    history package
// Reads are bounded/desensitized and never write. Writes use lock + preview digest
// binding + backups + atomic file writes + readback + rollback.

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { NODE_STATUSES, type NodeStatus, type PgStateV1, type WorkflowNode } from "../contracts/state.ts";
import {
	closeSync,
	currentWrite,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	type Stats,
	unlinkSync,
} from "../files.ts";

import {
	planManagedDocSync,
	readManagedSection,
	upsertManagedSection,
	validateManagedMarkers,
} from "../living-docs/index.ts";

import { findNode, findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";

import { lookupReceipt, RecoveryError, withRecovery } from "../recovery.ts";
import { failFromError, failResult, okCommitted, okRead } from "../result.ts";

import {
	appendRecentActivity,
	commitStateUnderLock,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import {
	canonicalJson,
	formatJson,
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

export const DEFAULT_ARCHIVE_MAX_ENTRIES = 200;

export const MAX_ARCHIVE_ENTRIES = 200;

export const MAX_ARCHIVE_DEPTH = 8;

const MAX_ARCHIVE_SCAN_FACTOR = 4;

const MAX_ARCHIVE_WARNINGS = 50;

// New P0 archive layout constants.
export const ARCHIVE_DIR_RELATIVE = "archived";

export const ARCHIVE_LOG_RELATIVE = "archived/ARCHIVE-LOG.jsonl";

export const ARCHIVE_HEAD_RELATIVE = "archived/HEAD.json";

export const ARCHIVE_MANIFEST_SCHEMA_VERSION = "pg-archive-manifest-1" as const;

export const ARCHIVE_HEAD_SCHEMA_VERSION = "pg-archive-head-1" as const;

export const ARCHIVE_LOG_SCHEMA_VERSION = "pg-archive-log-1" as const;

export const ARCHIVE_STUB_SCHEMA_VERSION = "pg-archive-stub-1" as const;

export const DEFAULT_ARCHIVE_LARGE_FILE_BYTES = 5 * 1024 * 1024;

export const DEFAULT_HISTORY_KEEP_RECENT = 10;

export const MAX_HEAD_INDEX = 100;

const MAX_SHOW_FILES = 500;

const MAX_VERIFY_ISSUES = 200;

const GENESIS_HASH = `sha256:${"0".repeat(64)}`;

const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ArchivePackageType = "phase" | "records" | "history";

const PACKAGE_TYPE_DIR: Readonly<Record<ArchivePackageType, string>> = {
	phase: "phases",
	records: "records",
	history: "history",
};

export interface ArchiveEntry {
	readonly path: string;
	readonly kind: "file" | "directory";
	readonly depth: number;
	readonly size?: number;
}

export interface ArchivePackageSummary {
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly createdAt: string;
	readonly manifestPath: string;
	readonly manifestSha256: string;
	readonly packageHash?: string;
	readonly reason?: string;
	readonly phase?: string | null;
	readonly closeHash?: string | null;
	readonly restoredAt?: string;
}

export interface ArchiveListOptions {
	readonly maxEntries?: number;
}

export interface ArchiveListResult {
	readonly root: string;
	readonly exists: boolean;
	readonly entries: readonly string[];
	readonly paths: readonly string[];
	readonly items: readonly ArchiveEntry[];
	readonly summary: string;
	readonly truncated: boolean;
	readonly warnings: readonly string[];
	readonly packages?: readonly ArchivePackageSummary[];
	readonly head?: {
		readonly schemaVersion: string;
		readonly latestPackageId: string | null;
		readonly latestPackageHash: string | null;
		readonly logSeq: number;
		readonly indexCount: number;
	};
}

export interface ArchiveManifestFile {
	readonly path: string;
	readonly sha256: string;
	readonly size: number;
	readonly packagePath: string;
	readonly mode: "moved" | "copied" | "referenced";
}

export interface ArchiveExternalRef {
	readonly path: string;
	readonly size?: number;
	readonly sha256?: string;
	readonly reason: string;
}

export interface ArchiveApproval {
	readonly confirmedBy: "user";
	readonly source: "host";
	readonly confirmedAt: string;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly confirm: {
		readonly previewDigest: string;
		readonly baseStateHash: string | null;
	};
}

export interface ArchiveCloseBinding {
	readonly mode: "close-record" | "review-fallback" | "unaccepted-reason" | "unaccepted-close";
	readonly plan: { readonly path: string; readonly sha256: string } | null;
	readonly summary: { readonly path: string; readonly sha256: string } | null;
	readonly review: { readonly path: string; readonly sha256: string } | null;
	readonly close: { readonly path: string; readonly sha256: string } | null;
}

export interface ArchiveManifest {
	readonly schemaVersion: typeof ARCHIVE_MANIFEST_SCHEMA_VERSION;
	readonly id: string;
	readonly type: ArchivePackageType;
	readonly createdAt: string;
	readonly source: Readonly<Record<string, unknown>>;
	readonly phase: string | null;
	readonly plan: string | null;
	readonly planHash: string | null;
	readonly summary: string | null;
	readonly summaryHash: string | null;
	readonly review: string | null;
	readonly reviewHash: string | null;
	readonly closeRecord: string | null;
	readonly closeHash: string | null;
	readonly closeBinding: ArchiveCloseBinding;
	readonly files: readonly ArchiveManifestFile[];
	readonly externalRefs: readonly ArchiveExternalRef[];
	readonly createdBy: { readonly kind: string; readonly source?: string };
	readonly reason: string;
	readonly approval: ArchiveApproval;
}

export interface ArchiveShowResult {
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly packageDir: string;
	readonly manifestPath: string;
	readonly manifestSha256: string;
	readonly packageHash: string;
	readonly createdAt: string;
	readonly phase: string | null;
	readonly plan: string | null;
	readonly closeRecord: string | null;
	readonly closeHash: string | null;
	readonly reason: string;
	readonly source: Readonly<Record<string, unknown>>;
	readonly files: readonly ArchiveManifestFile[];
	readonly externalRefs: readonly ArchiveExternalRef[];
	readonly approval: ArchiveApproval;
	readonly manifest: ArchiveManifest;
	readonly truncated: boolean;
	readonly restoredAt?: string;
}

export interface ArchiveVerifyIssue {
	readonly code: string;
	readonly path: string;
	readonly message: string;
}

export interface ArchiveVerifyResult {
	readonly verified: true;
	readonly ok: true;
	readonly packageCount: number;
	readonly logSeq: number;
	readonly latestPackageId: string | null;
	readonly latestPackageHash: string | null;
	readonly packages: readonly ArchivePackageSummary[];
	readonly issues: readonly ArchiveVerifyIssue[];
}

export interface ArchiveInput {
	readonly memory?: unknown;
	readonly projectRoot: string;
	readonly action: ArchivePackageType;
	readonly phaseId?: string;
	readonly scope?: string;
	readonly reason?: string;
	readonly unacceptedReason?: string;
	readonly allowUnaccepted?: boolean;
	readonly includeRecords?: boolean;
	readonly keepRecent?: number;
	readonly recordIds?: readonly string[];
	readonly before?: string;
	readonly largeFileThresholdBytes?: number;
}

export interface ArchiveOptions {
	readonly clock?: ClockPort;
	readonly largeFileThresholdBytes?: number;
}

export interface ArchivePreviewFile {
	readonly path: string;
	readonly packagePath: string;
	readonly sha256: string | null;
	readonly size: number;
	readonly mode: "moved" | "copied" | "external";
	readonly reason?: string;
}

export interface ArchivePreview {
	readonly action: ArchivePackageType;
	readonly type: ArchivePackageType;
	readonly packageId: string | null;
	readonly phaseId: string | null;
	readonly scope: string;
	readonly reason: string;
	readonly accepted: boolean | null;
	readonly unaccepted: boolean;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly files: readonly ArchivePreviewFile[];
	readonly externalRefs: readonly ArchiveExternalRef[];
	readonly removedFiles: readonly string[];
	readonly closeBinding: ArchiveCloseBinding | null;
	readonly manifestPreview: {
		readonly schemaVersion: typeof ARCHIVE_MANIFEST_SCHEMA_VERSION;
		readonly type: ArchivePackageType;
		readonly phase: string | null;
		readonly plan: string | null;
		readonly closeRecord: string | null;
		readonly closeHash: string | null;
		readonly files: readonly ArchiveManifestFile[];
		readonly externalRefs: readonly ArchiveExternalRef[];
		readonly reason: string;
	};
	readonly warnings: readonly string[];
}

export interface ArchiveApplyInput extends ArchiveInput {
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
}

export interface ArchiveApplyResult {
	readonly action: ArchivePackageType;
	readonly type: ArchivePackageType;
	readonly packageId: string;
	readonly manifestPath: string;
	readonly manifestSha256: string;
	readonly packageHash: string;
	readonly logSeq: number;
	readonly headUpdated: true;
	readonly stateHash: string;
	readonly movedFiles: readonly string[];
	readonly referencedFiles: readonly string[];
	readonly stubPath: string | null;
	readonly backupRef?: string;
	readonly fileBackupRef?: string;
}

export interface ArchiveRestoreInput {
	readonly projectRoot: string;
	readonly packageId: string;
	readonly targetPhaseId?: string;
	readonly reason?: string;
}

export interface ArchiveRestorePreview {
	readonly action: "restore";
	readonly packageId: string;
	readonly packageType: ArchivePackageType;
	readonly phaseId: string | null;
	readonly scope: string;
	readonly previousStatus: string | null;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly files: readonly ArchivePreviewFile[];
	readonly targetPaths: readonly string[];
	readonly warnings: readonly string[];
}

export interface ArchiveRestoreApplyInput extends ArchiveRestoreInput {
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
}

export interface ArchiveRestoreResult {
	readonly action: "restore";
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly restoredPaths: readonly string[];
	readonly removedStub: boolean;
	readonly removedStubFiles: readonly string[];
	readonly logSeq: number;
	readonly headUpdated: true;
	readonly stateHash: string;
	readonly backupRef?: string;
	readonly fileBackupRef?: string;
}

interface LogEvent {
	readonly schemaVersion: typeof ARCHIVE_LOG_SCHEMA_VERSION;
	readonly seq: number;
	readonly at: string;
	readonly event: "archive" | "restore";
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly manifestPath: string;
	readonly manifestSha256: string;
	readonly packageHash: string;
	readonly prevHash: string;
	readonly eventHash: string;
	readonly closeHash: string | null;
	readonly actor: WorkflowActor;
	readonly approval: ArchiveApproval;
	readonly reason: string;
}

interface HeadPackageEntry {
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly manifestPath: string;
	readonly manifestSha256: string;
	readonly packageHash: string;
	readonly createdAt: string;
	readonly closeHash?: string | null;
	readonly restoredAt?: string;
}

interface ArchiveHead {
	readonly schemaVersion: typeof ARCHIVE_HEAD_SCHEMA_VERSION;
	readonly updatedAt: string;
	readonly logSeq: number;
	readonly latestPackageId: string | null;
	readonly latestPackageHash: string | null;
	readonly packages: readonly HeadPackageEntry[];
	readonly index: readonly HeadPackageEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeHash(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const raw = value.trim();
	if (raw.length === 0) return null;
	if (raw.startsWith("sha256:")) return raw;
	if (/^[0-9a-fA-F]{64}$/.test(raw)) return `sha256:${raw.toLowerCase()}`;
	return raw;
}

function sha256Bytes(bytes: string | Uint8Array): string {
	return `sha256:${sha256Hex(bytes)}`;
}

function hashesEqual(a: unknown, b: unknown): boolean {
	const na = normalizeHash(a);
	const nb = normalizeHash(b);
	if (na === null && nb === null) return true;
	return na !== null && nb !== null && na === nb;
}

function compactTimestamp(iso: string): string {
	const parsed = Date.parse(iso);
	if (Number.isNaN(parsed)) throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid timestamp");
	return new Date(parsed).toISOString().replace(/[-:.]/g, "");
}

function validateScope(value: string | undefined, fallback: string): string {
	const raw = (value ?? fallback).trim();
	if (!SCOPE_PATTERN.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid archive scope: ${String(value)}`);
	}
	return raw;
}

function validateThreshold(value: unknown): number {
	if (value === undefined) return DEFAULT_ARCHIVE_LARGE_FILE_BYTES;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "largeFileThresholdBytes must be a positive integer");
	}
	return value;
}

function validateKeepRecent(value: unknown): number {
	if (value === undefined) return DEFAULT_HISTORY_KEEP_RECENT;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000) {
		throw new WorkflowOperationError("INVALID_INPUT", "keepRecent must be an integer between 0 and 1000");
	}
	return value;
}

function assertArchiveActor(actor: unknown): asserts actor is WorkflowActor {
	if (!isWorkflowActor(actor) || actor.kind !== "user") {
		throw new WorkflowOperationError("INVALID_INPUT", "archive writes require a host-constructed user actor");
	}
}

function assertConfirmShape(confirm: unknown): asserts confirm is ConfirmBinding {
	if (!isRecord(confirm) || typeof confirm.previewDigest !== "string") {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	if (confirm.baseStateHash !== null && typeof confirm.baseStateHash !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "invalid confirm.baseStateHash");
	}
}

function readLstatIfExists(absolutePath: string): Stats | null {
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

function ensureSafeRoot(paths: StoragePaths, kind: "project" | "archived"): string {
	const rootStat = readLstatIfExists(paths.projectRoot);
	if (rootStat === null) throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "project root must be a real directory");
	}
	if (kind === "project") return paths.projectRoot;
	const archivedAbs = join(paths.projectRoot, ARCHIVE_DIR_RELATIVE);
	const stat = readLstatIfExists(archivedAbs);
	if (stat === null) return archivedAbs;
	if (stat.isSymbolicLink()) throw new WorkflowOperationError("PATH_DENIED", "archived root must not be a symlink");
	if (!stat.isDirectory()) throw new WorkflowOperationError("CONFLICT", "archived root is not a directory");
	return archivedAbs;
}

function readBytesAt(paths: StoragePaths, relativePath: string): Buffer {
	const rel = sanitizeRelativePath(relativePath);
	const resolved = resolvePathInsideRoot(paths.projectRoot, rel, { allowMissing: false });
	const stat = readLstatIfExists(resolved.absolutePath);
	if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("NOT_FOUND", `file not found or not a regular file: ${rel}`);
	}
	try {
		return readFileSync(resolved.absolutePath);
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read ${rel}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function tryReadBytesAt(paths: StoragePaths, relativePath: string): Buffer | null {
	const rel = sanitizeRelativePath(relativePath);
	const resolved = resolvePathInsideRoot(paths.projectRoot, rel, { allowMissing: true });
	const stat = readLstatIfExists(resolved.absolutePath);
	if (stat === null) return null;
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `expected regular file: ${rel}`);
	}
	return readFileSync(resolved.absolutePath);
}

function collectRegularFiles(
	paths: StoragePaths,
	relativeRoot: string,
): {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly size: number;
}[] {
	const resolvedRoot = resolvePathInsideRoot(paths.projectRoot, relativeRoot, { allowMissing: false });
	const stat = readLstatIfExists(resolvedRoot.absolutePath);
	if (stat === null) return [];
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", `expected real directory: ${relativeRoot}`);
	}
	const out: { relativePath: string; absolutePath: string; size: number }[] = [];
	const walk = (abs: string, rel: string): void => {
		for (const name of readdirSync(abs).sort()) {
			const childAbs = join(abs, name);
			const childRel = `${rel}/${name}`;
			const childStat = readLstatIfExists(childAbs);
			if (childStat === null) continue;
			if (childStat.isSymbolicLink()) {
				throw new WorkflowOperationError("PATH_DENIED", `symlink not allowed in archive source: ${childRel}`);
			}
			if (childStat.isDirectory()) {
				walk(childAbs, childRel);
				continue;
			}
			if (!childStat.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", `unsupported file type: ${childRel}`);
			}
			out.push({ relativePath: childRel, absolutePath: childAbs, size: childStat.size });
		}
	};
	walk(resolvedRoot.absolutePath, sanitizeRelativePath(relativeRoot));
	return out;
}

function fileExists(paths: StoragePaths, relativePath: string): boolean {
	const stat = readLstatIfExists(join(paths.projectRoot, ...relativePath.split("/")));
	if (stat === null) return false;
	return stat.isFile() && !stat.isSymbolicLink();
}

function resolveExistingFileWithCandidates(paths: StoragePaths, candidates: readonly string[]): string | null {
	for (const candidate of candidates) {
		if (fileExists(paths, candidate)) return candidate;
	}
	return null;
}

function parseJsonObject(bytes: Buffer | string, label: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(typeof bytes === "string" ? bytes : bytes.toString("utf8"));
	} catch (error) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isRecord(parsed)) throw new WorkflowOperationError("SCHEMA_INVALID", `${label} must be a JSON object`);
	return parsed;
}

function extractBindingHash(
	obj: Record<string, unknown>,
	role: "plan" | "summary" | "review" | "close",
): string | null {
	const directKeys = [`${role}Hash`, `${role}Sha256`, `${role}_hash`];
	for (const key of directKeys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim().length > 0) return normalizeHash(value);
	}
	const bindings = obj.bindings;
	if (isRecord(bindings)) {
		const entry = bindings[role];
		if (isRecord(entry)) {
			const value = entry.sha256 ?? entry.hash ?? entry.sha;
			if (typeof value === "string" && value.trim().length > 0) return normalizeHash(value);
		}
		if (typeof entry === "string" && entry.trim().length > 0) return normalizeHash(entry);
		const nested = bindings[`${role}Hash`];
		if (typeof nested === "string" && nested.trim().length > 0) return normalizeHash(nested);
	}
	return null;
}

function canonicalHashExcluding(obj: Record<string, unknown>, excluded: readonly string[]): string {
	const copy: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!excluded.includes(key)) copy[key] = value;
	}
	return computeDigest(copy);
}

function verifyInternalCloseHash(closeObj: Record<string, unknown>, closeBytes: Buffer): void {
	if (!Object.hasOwn(closeObj, "closeHash")) return;
	const stored = normalizeHash(closeObj.closeHash);
	if (stored === null) throw new WorkflowOperationError("SCHEMA_INVALID", "CLOSE.json closeHash is invalid");
	const canonical = canonicalHashExcluding(closeObj, ["closeHash"]);
	const fileHash = sha256Bytes(closeBytes);
	if (!hashesEqual(stored, canonical) && !hashesEqual(stored, fileHash)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "CLOSE.json closeHash does not match close record content");
	}
}

function validateReviewBindingsIfPresent(
	paths: StoragePaths,
	reviewRel: string,
	actual: { readonly planHash: string | null; readonly summaryHash: string | null },
	requireBindings: boolean,
): { readonly reviewHash: string; readonly planHash: string | null; readonly summaryHash: string | null } {
	const bytes = readBytesAt(paths, reviewRel);
	const reviewObj = parseJsonObject(bytes, reviewRel);
	const planHash = extractBindingHash(reviewObj, "plan");
	const summaryHash = extractBindingHash(reviewObj, "summary");
	if (requireBindings && (planHash === null || summaryHash === null)) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`${reviewRel} must bind planHash and summaryHash for accepted phase archive`,
		);
	}
	if (planHash !== null && actual.planHash !== null && !hashesEqual(planHash, actual.planHash)) {
		throw new WorkflowOperationError("CONFLICT", `${reviewRel} planHash does not match PLAN file`);
	}
	if (summaryHash !== null && actual.summaryHash !== null && !hashesEqual(summaryHash, actual.summaryHash)) {
		throw new WorkflowOperationError("CONFLICT", `${reviewRel} summaryHash does not match SUMMARY file`);
	}
	return { reviewHash: sha256Bytes(bytes), planHash, summaryHash };
}

interface ResolvedPhaseBinding {
	readonly binding: ArchiveCloseBinding;
	readonly planRel: string | null;
	readonly planHash: string | null;
	readonly summaryRel: string | null;
	readonly summaryHash: string | null;
	readonly reviewRel: string | null;
	readonly reviewHash: string | null;
	readonly closeRel: string | null;
	readonly closeHash: string | null;
}

function resolvePhaseBinding(
	paths: StoragePaths,
	node: WorkflowNode,
	phaseDir: { readonly relativePath: string },
	accepted: boolean,
): ResolvedPhaseBinding {
	const phaseId = node.id;
	const phaseRel = phaseDir.relativePath;

	let planRel: string | null = null;
	try {
		const resolved = resolveCurrentPlan(paths, node);
		if (resolved?.exists) planRel = resolved.relativePath;
	} catch {
		// fall through to directory scan below
	}
	if (planRel === null) {
		const files = collectRegularFiles(paths, phaseRel);
		const pattern = new RegExp(`^${phaseId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{2}-PLAN\\.md$`);
		const matches = files
			.map((item) => item.relativePath.split("/").pop() ?? "")
			.filter((name) => pattern.test(name));
		if (matches.length === 1) planRel = `${phaseRel}/${matches[0]}`;
		else if (matches.length > 1) {
			throw new WorkflowOperationError("CONFLICT", `multiple PLAN files found for phase ${phaseId}`);
		}
	}
	const planHash = planRel !== null ? sha256Bytes(readBytesAt(paths, planRel)) : null;
	const summaryCandidate = `${phaseRel}/${phaseId}-SUMMARY.md`;
	const summaryRel = fileExists(paths, summaryCandidate) ? summaryCandidate : null;
	const summaryHash = summaryRel !== null ? sha256Bytes(readBytesAt(paths, summaryRel)) : null;
	const reviewRel = resolveExistingFileWithCandidates(paths, [
		`${phaseRel}/REVIEW.json`,
		`${phaseRel}/${phaseId}-REVIEW.json`,
		"records/REVIEW.json",
		`records/review-${phaseId}.json`,
		`records/${phaseId}-REVIEW.json`,
	]);
	const closeRel = resolveExistingFileWithCandidates(paths, [
		`${phaseRel}/CLOSE.json`,
		`${phaseRel}/${phaseId}-CLOSE.json`,
		"records/CLOSE.json",
		`records/close-${phaseId}.json`,
		`records/${phaseId}-CLOSE.json`,
	]);

	const actual = { planHash, summaryHash };
	let reviewHash: string | null = null;
	if (reviewRel !== null) {
		const requireReviewBindings = accepted && closeRel === null;
		const checked = validateReviewBindingsIfPresent(paths, reviewRel, actual, requireReviewBindings);
		reviewHash = checked.reviewHash;
	}

	if (closeRel !== null) {
		const closeBytes = readBytesAt(paths, closeRel);
		const closeObj = parseJsonObject(closeBytes, closeRel);
		const closePlan = extractBindingHash(closeObj, "plan");
		const closeSummary = extractBindingHash(closeObj, "summary");
		const closeReview = extractBindingHash(closeObj, "review");
		if (planRel === null || summaryRel === null || reviewRel === null) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`close record ${closeRel} binding requires PLAN, SUMMARY and REVIEW files`,
			);
		}
		if (closePlan === null || closeSummary === null || closeReview === null) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`${closeRel} must contain planHash, summaryHash and reviewHash bindings`,
			);
		}
		if (!hashesEqual(closePlan, planHash)) {
			throw new WorkflowOperationError("CONFLICT", `${closeRel} planHash does not match PLAN file`);
		}
		if (!hashesEqual(closeSummary, summaryHash)) {
			throw new WorkflowOperationError("CONFLICT", `${closeRel} summaryHash does not match SUMMARY file`);
		}
		if (!hashesEqual(closeReview, reviewHash)) {
			throw new WorkflowOperationError("CONFLICT", `${closeRel} reviewHash does not match REVIEW file`);
		}
		verifyInternalCloseHash(closeObj, closeBytes);
		const closeHash = sha256Bytes(closeBytes);
		return {
			binding: {
				mode: accepted ? "close-record" : "unaccepted-close",
				plan: planRel !== null ? { path: planRel, sha256: planHash as string } : null,
				summary: summaryRel !== null ? { path: summaryRel, sha256: summaryHash as string } : null,
				review: reviewRel !== null ? { path: reviewRel, sha256: reviewHash as string } : null,
				close: { path: closeRel, sha256: closeHash },
			},
			planRel,
			planHash,
			summaryRel,
			summaryHash,
			reviewRel,
			reviewHash,
			closeRel,
			closeHash,
		};
	}

	if (accepted) {
		if (planRel === null || summaryRel === null || reviewRel === null || reviewHash === null) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"accepted phase requires CLOSE.json or a REVIEW.json binding PLAN and SUMMARY",
			);
		}
		return {
			binding: {
				mode: "review-fallback",
				plan: { path: planRel, sha256: planHash as string },
				summary: { path: summaryRel, sha256: summaryHash as string },
				review: { path: reviewRel, sha256: reviewHash },
				close: null,
			},
			planRel,
			planHash,
			summaryRel,
			summaryHash,
			reviewRel,
			reviewHash,
			closeRel: null,
			closeHash: null,
		};
	}

	return {
		binding: {
			mode: "unaccepted-reason",
			plan: planRel !== null ? { path: planRel, sha256: planHash as string } : null,
			summary: summaryRel !== null ? { path: summaryRel, sha256: summaryHash as string } : null,
			review: reviewRel !== null && reviewHash !== null ? { path: reviewRel, sha256: reviewHash } : null,
			close: null,
		},
		planRel,
		planHash,
		summaryRel,
		summaryHash,
		reviewRel,
		reviewHash,
		closeRel: null,
		closeHash: null,
	};
}

// ---------------------------------------------------------------------------
// Archive log / head primitives

function computePackageHash(manifestBytes: Buffer, manifest: ArchiveManifest): string {
	const files = [...manifest.files]
		.map((file) => ({
			path: file.path,
			sha256: normalizeHash(file.sha256),
			size: file.size,
		}))
		.sort((a, b) => a.path.localeCompare(b.path));
	const externalRefs = [...manifest.externalRefs]
		.map((ref) => ({ path: ref.path, size: ref.size ?? null }))
		.sort((a, b) => a.path.localeCompare(b.path));
	return computeDigest({
		manifestSha256: sha256Bytes(manifestBytes),
		files,
		externalRefs,
		closeHash: normalizeHash(manifest.closeHash),
	});
}

function computeEventHash(eventWithoutHash: Record<string, unknown>): string {
	return computeDigest(eventWithoutHash);
}

function readArchiveLogRaw(paths: StoragePaths): string {
	const resolved = resolvePathInsideRoot(paths.projectRoot, ARCHIVE_LOG_RELATIVE, { allowMissing: true });
	const stat = readLstatIfExists(resolved.absolutePath);
	if (stat === null) return "";
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `${ARCHIVE_LOG_RELATIVE} must be a regular file`);
	}
	return readFileSync(resolved.absolutePath, "utf8");
}

function parseLogEvents(raw: string): LogEvent[] {
	const events: LogEvent[] = [];
	if (raw.length === 0) return events;
	const lines = raw.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line.trim().length === 0) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG.jsonl has blank line at ${index + 1}`);
		}
		const parsed = parseJsonObject(line, `ARCHIVE-LOG.jsonl:${index + 1}`);
		const event = validateLogEventObject(parsed, index + 1);
		events.push(event);
	}
	return events;
}

function validateLogEventObject(obj: Record<string, unknown>, lineNumber: number): LogEvent {
	const required = [
		"schemaVersion",
		"seq",
		"at",
		"event",
		"packageId",
		"type",
		"manifestPath",
		"manifestSha256",
		"packageHash",
		"prevHash",
		"eventHash",
		"reason",
	];
	for (const key of required) {
		if (!Object.hasOwn(obj, key)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} missing ${key}`);
		}
	}
	if (obj.schemaVersion !== ARCHIVE_LOG_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} schemaVersion invalid`);
	}
	if (obj.event !== "archive" && obj.event !== "restore") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} event invalid`);
	}
	if (obj.type !== "phase" && obj.type !== "records" && obj.type !== "history") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} type invalid`);
	}
	if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq <= 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} seq invalid`);
	}
	if (typeof obj.packageId !== "string" || typeof obj.manifestPath !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} package fields invalid`);
	}
	if (typeof obj.manifestSha256 !== "string" || typeof obj.packageHash !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} hash fields invalid`);
	}
	if (typeof obj.prevHash !== "string" || typeof obj.eventHash !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} chain fields invalid`);
	}
	const withoutHash: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (key !== "eventHash") withoutHash[key] = value;
	}
	const expectedHash = computeEventHash(withoutHash);
	if (!hashesEqual(obj.eventHash, expectedHash)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG line ${lineNumber} eventHash mismatch`);
	}
	return obj as unknown as LogEvent;
}

function parseHead(raw: string): ArchiveHead {
	const obj = parseJsonObject(raw, ARCHIVE_HEAD_RELATIVE);
	if (obj.schemaVersion !== ARCHIVE_HEAD_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} schemaVersion invalid`);
	}
	if (typeof obj.updatedAt !== "string" || Number.isNaN(Date.parse(obj.updatedAt))) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} updatedAt invalid`);
	}
	if (typeof obj.logSeq !== "number" || !Number.isInteger(obj.logSeq) || obj.logSeq < 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} logSeq invalid`);
	}
	if (obj.latestPackageId !== null && typeof obj.latestPackageId !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} latestPackageId invalid`);
	}
	if (obj.latestPackageHash !== null && typeof obj.latestPackageHash !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} latestPackageHash invalid`);
	}
	if (!Array.isArray(obj.packages)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} packages must be an array`);
	}
	if (obj.packages.length > MAX_HEAD_INDEX) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`${ARCHIVE_HEAD_RELATIVE} index exceeds bound ${MAX_HEAD_INDEX}`,
		);
	}
	const packages: HeadPackageEntry[] = [];
	for (const item of obj.packages) {
		if (!isRecord(item))
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} package entry invalid`);
		if (
			typeof item.packageId !== "string" ||
			(item.type !== "phase" && item.type !== "records" && item.type !== "history") ||
			typeof item.manifestPath !== "string" ||
			typeof item.manifestSha256 !== "string" ||
			typeof item.packageHash !== "string" ||
			typeof item.createdAt !== "string"
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} package entry fields invalid`);
		}
		packages.push({
			packageId: item.packageId,
			type: item.type,
			manifestPath: item.manifestPath,
			manifestSha256: item.manifestSha256,
			packageHash: item.packageHash,
			createdAt: item.createdAt,
			closeHash:
				typeof item.closeHash === "string" || item.closeHash === null ? (item.closeHash as string | null) : null,
			...(typeof item.restoredAt === "string" ? { restoredAt: item.restoredAt } : {}),
		});
	}
	const index = packages;
	if (Object.hasOwn(obj, "index")) {
		if (!Array.isArray(obj.index)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} index must be an array`);
		}
		if (canonicalJson(obj.index) !== canonicalJson(obj.packages)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} index does not match packages`);
		}
	}
	return {
		schemaVersion: ARCHIVE_HEAD_SCHEMA_VERSION,
		updatedAt: obj.updatedAt,
		logSeq: obj.logSeq,
		latestPackageId: obj.latestPackageId as string | null,
		latestPackageHash: obj.latestPackageHash as string | null,
		packages,
		index,
	};
}

function readHeadIfExists(paths: StoragePaths): ArchiveHead | null {
	const resolved = resolvePathInsideRoot(paths.projectRoot, ARCHIVE_HEAD_RELATIVE, { allowMissing: true });
	const stat = readLstatIfExists(resolved.absolutePath);
	if (stat === null) return null;
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `${ARCHIVE_HEAD_RELATIVE} must be a regular file`);
	}
	return parseHead(readFileSync(resolved.absolutePath, "utf8"));
}

function buildHeadFromEvents(events: readonly LogEvent[], updatedAt: string): ArchiveHead {
	const entries = new Map<string, HeadPackageEntry>();
	for (const event of events) {
		if (event.event === "archive") {
			entries.set(event.packageId, {
				packageId: event.packageId,
				type: event.type,
				manifestPath: event.manifestPath,
				manifestSha256: event.manifestSha256,
				packageHash: event.packageHash,
				createdAt: event.at,
				closeHash: event.closeHash ?? null,
			});
		} else {
			const existing = entries.get(event.packageId);
			if (existing) entries.set(event.packageId, { ...existing, restoredAt: event.at });
		}
	}
	const all = [...entries.values()].reverse().slice(0, MAX_HEAD_INDEX);
	const last = events.length > 0 ? events[events.length - 1] : null;
	return {
		schemaVersion: ARCHIVE_HEAD_SCHEMA_VERSION,
		updatedAt,
		logSeq: events.length,
		latestPackageId: last?.packageId ?? null,
		latestPackageHash: last?.packageHash ?? null,
		packages: all,
		index: all,
	};
}

function readChainForWrite(paths: StoragePaths): {
	readonly events: readonly LogEvent[];
	readonly raw: string;
	readonly head: ArchiveHead | null;
} {
	const raw = readArchiveLogRaw(paths);
	const events = parseLogEvents(raw);
	let expectedPrev = GENESIS_HASH;
	for (let index = 0; index < events.length; index += 1) {
		const event = events[index];
		if (event.seq !== index + 1) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG seq mismatch at line ${index + 1}`);
		}
		if (!hashesEqual(event.prevHash, expectedPrev)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ARCHIVE-LOG prevHash mismatch at line ${index + 1}`);
		}
		expectedPrev = event.eventHash;
	}
	const head = readHeadIfExists(paths);
	if (events.length > 0 && head === null) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} is missing`);
	}
	if (events.length === 0 && head !== null) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} exists without log events`);
	}
	if (head !== null) {
		if (head.logSeq !== events.length) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} logSeq does not match log`);
		}
		const last = events[events.length - 1];
		if (
			head.latestPackageId !== (last?.packageId ?? null) ||
			!hashesEqual(head.latestPackageHash, last?.packageHash)
		) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`${ARCHIVE_HEAD_RELATIVE} latest package does not match log`,
			);
		}
		const expected = buildHeadFromEvents(events, head.updatedAt);
		if (canonicalJson(head.packages) !== canonicalJson(expected.packages)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${ARCHIVE_HEAD_RELATIVE} index does not match log`);
		}
	}
	return { events, raw, head };
}

function createLogEvent(
	seq: number,
	at: string,
	eventName: "archive" | "restore",
	manifest: ArchiveManifest,
	manifestPath: string,
	manifestSha256: string,
	packageHash: string,
	prevHash: string,
	actor: WorkflowActor,
	approval: ArchiveApproval,
	reason: string,
): LogEvent {
	const base = {
		schemaVersion: ARCHIVE_LOG_SCHEMA_VERSION,
		seq,
		at,
		event: eventName,
		packageId: manifest.id,
		type: manifest.type,
		manifestPath,
		manifestSha256,
		packageHash,
		prevHash,
		closeHash: manifest.closeHash,
		actor,
		approval,
		reason,
	};
	return { ...base, eventHash: computeEventHash(base) };
}

// ---------------------------------------------------------------------------
// Manifest validation / package discovery

function validateManifestObject(obj: Record<string, unknown>, label: string): ArchiveManifest {
	if (obj.schemaVersion !== ARCHIVE_MANIFEST_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} schemaVersion invalid`);
	}
	if (typeof obj.id !== "string" || obj.id.length === 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} id invalid`);
	}
	if (obj.type !== "phase" && obj.type !== "records" && obj.type !== "history") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} type invalid`);
	}
	if (typeof obj.createdAt !== "string" || typeof obj.reason !== "string") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} createdAt/reason invalid`);
	}
	if (!isRecord(obj.source)) throw new WorkflowOperationError("SCHEMA_INVALID", `${label} source invalid`);
	if (!Array.isArray(obj.files)) throw new WorkflowOperationError("SCHEMA_INVALID", `${label} files invalid`);
	if (!Array.isArray(obj.externalRefs))
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} externalRefs invalid`);
	if (!isRecord(obj.approval)) throw new WorkflowOperationError("SCHEMA_INVALID", `${label} approval invalid`);
	if (obj.approval.confirmedBy !== "user" || obj.approval.source !== "host") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} approval must be confirmed by host user`);
	}
	const files: ArchiveManifestFile[] = [];
	for (const item of obj.files) {
		if (!isRecord(item)) throw new WorkflowOperationError("SCHEMA_INVALID", `${label} file entry invalid`);
		if (typeof item.path !== "string" || typeof item.sha256 !== "string" || typeof item.size !== "number") {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} file entry fields invalid`);
		}
		if (!Number.isInteger(item.size) || item.size < 0) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} file size invalid`);
		}
		const safePath = sanitizeRelativePath(item.path);
		const packagePath = sanitizeRelativePath(
			typeof item.packagePath === "string" ? item.packagePath : `files/${safePath}`,
		);
		const mode = item.mode === "copied" || item.mode === "referenced" ? item.mode : "moved";
		files.push({
			path: safePath,
			sha256: normalizeHash(item.sha256) as string,
			size: item.size,
			packagePath,
			mode,
		});
	}
	const externalRefs: ArchiveExternalRef[] = [];
	for (const item of obj.externalRefs) {
		if (!isRecord(item) || typeof item.path !== "string" || typeof item.reason !== "string") {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} externalRef invalid`);
		}
		const safePath = sanitizeRelativePath(item.path);
		const size = item.size === undefined ? undefined : item.size;
		if (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 0)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} externalRef size invalid`);
		}
		const refHash = item.sha256 === undefined ? null : normalizeHash(item.sha256);
		if (item.sha256 !== undefined && refHash === null) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} externalRef sha256 invalid`);
		}
		externalRefs.push({
			path: safePath,
			...(size !== undefined ? { size } : {}),
			...(refHash !== null ? { sha256: refHash } : {}),
			reason: item.reason,
		});
	}
	const bindingRaw = isRecord(obj.closeBinding) ? obj.closeBinding : {};
	const parseBindingEntry = (value: unknown): { path: string; sha256: string } | null => {
		if (!isRecord(value) || typeof value.path !== "string" || typeof value.sha256 !== "string") return null;
		return { path: sanitizeRelativePath(value.path), sha256: normalizeHash(value.sha256) as string };
	};
	const mode = bindingRaw.mode;
	const validModes = ["close-record", "review-fallback", "unaccepted-reason", "unaccepted-close"];
	if (typeof mode !== "string" || !validModes.includes(mode)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} closeBinding mode invalid`);
	}
	const closeBinding: ArchiveCloseBinding = {
		mode: mode as ArchiveCloseBinding["mode"],
		plan: parseBindingEntry(bindingRaw.plan),
		summary: parseBindingEntry(bindingRaw.summary),
		review: parseBindingEntry(bindingRaw.review),
		close: parseBindingEntry(bindingRaw.close),
	};
	const approval: ArchiveApproval = {
		confirmedBy: "user",
		source: "host",
		confirmedAt: typeof obj.approval.confirmedAt === "string" ? obj.approval.confirmedAt : "",
		previewDigest: typeof obj.approval.previewDigest === "string" ? obj.approval.previewDigest : "",
		baseStateHash:
			typeof obj.approval.baseStateHash === "string" ? (normalizeHash(obj.approval.baseStateHash) as string) : null,
		confirm: {
			previewDigest:
				isRecord(obj.approval.confirm) && typeof obj.approval.confirm.previewDigest === "string"
					? obj.approval.confirm.previewDigest
					: typeof obj.approval.previewDigest === "string"
						? obj.approval.previewDigest
						: "",
			baseStateHash:
				isRecord(obj.approval.confirm) && typeof obj.approval.confirm.baseStateHash === "string"
					? (normalizeHash(obj.approval.confirm.baseStateHash) as string)
					: null,
		},
	};
	const createdBy = isRecord(obj.createdBy)
		? {
				kind: typeof obj.createdBy.kind === "string" ? obj.createdBy.kind : "user",
				...(typeof obj.createdBy.source === "string" ? { source: obj.createdBy.source } : {}),
			}
		: { kind: "user" };
	return {
		schemaVersion: ARCHIVE_MANIFEST_SCHEMA_VERSION,
		id: obj.id,
		type: obj.type,
		createdAt: obj.createdAt,
		source: obj.source,
		phase: typeof obj.phase === "string" ? obj.phase : null,
		plan: typeof obj.plan === "string" ? sanitizeRelativePath(obj.plan) : null,
		planHash: normalizeHash(obj.planHash),
		summary: typeof obj.summary === "string" ? sanitizeRelativePath(obj.summary) : null,
		summaryHash: normalizeHash(obj.summaryHash),
		review: typeof obj.review === "string" ? sanitizeRelativePath(obj.review) : null,
		reviewHash: normalizeHash(obj.reviewHash),
		closeRecord: typeof obj.closeRecord === "string" ? sanitizeRelativePath(obj.closeRecord) : null,
		closeHash: normalizeHash(obj.closeHash),
		closeBinding,
		files,
		externalRefs,
		createdBy,
		reason: obj.reason,
		approval,
	};
}

interface LocatedPackage {
	readonly packageDirRel: string;
	readonly manifestPath: string;
	readonly manifestBytes: Buffer;
	readonly manifest: ArchiveManifest;
	readonly manifestSha256: string;
	readonly packageHash: string;
}

function readManifestAt(paths: StoragePaths, manifestPath: string): LocatedPackage {
	const safeManifestPath = sanitizeRelativePath(manifestPath);
	const bytes = readBytesAt(paths, safeManifestPath);
	const obj = parseJsonObject(bytes, safeManifestPath);
	const manifest = validateManifestObject(obj, safeManifestPath);
	const packageDirRel = safeManifestPath.slice(0, safeManifestPath.lastIndexOf("/"));
	return {
		packageDirRel,
		manifestPath: safeManifestPath,
		manifestBytes: bytes,
		manifest,
		manifestSha256: sha256Bytes(bytes),
		packageHash: computePackageHash(bytes, manifest),
	};
}

interface ScannedPackageDir {
	readonly packageDirRel: string;
	readonly dirName: string;
	readonly typeDir: string;
	readonly manifestPath: string;
}

function scanPackageDirs(paths: StoragePaths): ScannedPackageDir[] {
	const archivedAbs = join(paths.projectRoot, ARCHIVE_DIR_RELATIVE);
	const stat = readLstatIfExists(archivedAbs);
	if (stat === null) return [];
	if (stat.isSymbolicLink()) throw new WorkflowOperationError("PATH_DENIED", "archived root must not be a symlink");
	if (!stat.isDirectory()) throw new WorkflowOperationError("CONFLICT", "archived root is not a directory");
	const out: ScannedPackageDir[] = [];
	for (const type of ["phase", "records", "history"] as const) {
		const typeDir = PACKAGE_TYPE_DIR[type];
		const typeAbs = join(archivedAbs, typeDir);
		const typeStat = readLstatIfExists(typeAbs);
		if (typeStat === null) continue;
		if (typeStat.isSymbolicLink())
			throw new WorkflowOperationError("PATH_DENIED", `archived/${typeDir} must not be a symlink`);
		if (!typeStat.isDirectory())
			throw new WorkflowOperationError("CONFLICT", `archived/${typeDir} is not a directory`);
		for (const name of readdirSync(typeAbs).sort()) {
			const dirAbs = join(typeAbs, name);
			const dirStat = readLstatIfExists(dirAbs);
			if (dirStat === null) continue;
			if (dirStat.isSymbolicLink()) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`archive package directory must not be a symlink: archived/${typeDir}/${name}`,
				);
			}
			if (!dirStat.isDirectory()) continue;
			out.push({
				packageDirRel: `archived/${typeDir}/${name}`,
				dirName: name,
				typeDir,
				manifestPath: `archived/${typeDir}/${name}/MANIFEST.json`,
			});
		}
	}
	return out;
}

function findPackageById(paths: StoragePaths, packageId: string): LocatedPackage | null {
	if (typeof packageId !== "string" || !PACKAGE_ID_PATTERN.test(packageId)) {
		throw new WorkflowOperationError("INVALID_INPUT", "invalid packageId");
	}
	const dirs = scanPackageDirs(paths);
	for (const dir of dirs) {
		const stat = readLstatIfExists(join(paths.projectRoot, ...dir.manifestPath.split("/")));
		if (stat === null) continue;
		let located: LocatedPackage;
		try {
			located = readManifestAt(paths, dir.manifestPath);
		} catch {
			continue;
		}
		if (located.manifest.id === packageId || dir.dirName === packageId) return located;
	}
	return null;
}

function packageFileBytes(paths: StoragePaths, located: LocatedPackage, file: ArchiveManifestFile): Buffer {
	const fullPath = `${located.packageDirRel}/${file.packagePath}`;
	return readBytesAt(paths, fullPath);
}

// ---------------------------------------------------------------------------
// Transaction helper (lock is held by caller)

type ArchiveTargets = Record<string, Buffer | string | null>;

// The caller already holds the project lock and has recomputed the preview.
// Use one target set for publication and recovery. Never roll back a verified
// state rename on an acknowledgement error.
async function publishArchive(
	paths: StoragePaths,
	targets: ArchiveTargets,
	candidate: PgStateV1,
	baseStateHash: string,
	actor: WorkflowActor,
	op: string,
	restoreFrom?: string,
) {
	const action = currentWrite();
	if (action.projectRoot !== paths.projectRoot || !action.unchanged())
		throw new WorkflowOperationError("CONFLICT", "Project scope changed");
	const statePath = "state/state.json";
	targets[statePath] = formatJson(candidate);
	const result = await withRecovery({ ...action, baseStateHash, targets, restoreFrom }, async () => {
		for (const [relativePath, content] of Object.entries(targets)) {
			if (relativePath === statePath || content === null) continue;
			const { absolutePath } = resolvePathInsideRoot(paths.projectRoot, relativePath, {
				allowMissing: true,
				forWrite: true,
			});
			mkdirSync(dirname(absolutePath), { recursive: true, mode: 0o700 });
			writeFileAtomic(absolutePath, content, { mode: 0o644 });
			if (!readBytesAt(paths, relativePath).equals(Buffer.from(content)))
				throw new WorkflowOperationError("IO_FAILED", "archive write readback mismatch");
		}
		// Every payload and the event + head must be durable before removing
		// originals or restore stubs. state.json is the sole commit point.
		for (const [relativePath, content] of Object.entries(targets)) {
			if (content !== null) continue;
			const { absolutePath } = resolvePathInsideRoot(paths.projectRoot, relativePath, {
				allowMissing: false,
				forWrite: true,
			});
			unlinkSync(absolutePath);
		}
		const commit = await commitStateUnderLock({
			paths,
			candidate,
			baseStateHash,
			actor,
			clock: { now: () => candidate.updatedAt },
			op,
			...(restoreFrom ? { skipActorChecks: true } : {}),
		});
		if (!commit.ok) throw new WorkflowOperationError(commit.error.code, commit.error.message, commit.error.details);
		return commit.data;
	});
	return { ...result, fileBackupRef: lookupReceipt(action)?.backupRef };
}

function archiveFailure<T>(error: unknown): WorkflowResult<T> {
	if (error instanceof RecoveryError) {
		return error.code === "CONFLICT"
			? failResult({ code: "CONFLICT", message: error.message })
			: failResult({ code: "IO_FAILED", message: error.message }, "unknown");
	}
	return failFromError(error);
}

// State reference rewriting and docs

function rewriteStateFileRefs(state: PgStateV1, mapping: ReadonlyMap<string, string>): PgStateV1 {
	if (mapping.size === 0) return state;
	const mapRef = (value: string): string => mapping.get(value) ?? value;
	const mapRefs = (refs: readonly string[]): string[] => refs.map(mapRef);
	return {
		...state,
		workflow: {
			...state.workflow,
			nodes: state.workflow.nodes.map((node) => ({
				...node,
				artifacts: node.artifacts.map((artifact) => ({ ...artifact, path: mapRef(artifact.path) })),
				evidenceRefs: node.evidenceRefs.map((evidence) => ({ ...evidence, ref: mapRef(evidence.ref) })),
				results: node.results.map((result) => ({ ...result, refs: mapRefs(result.refs) })),
			})),
		},
		humanReminders: state.humanReminders.map((reminder) => ({
			...reminder,
			...(reminder.targetRef !== undefined ? { targetRef: mapRef(reminder.targetRef) } : {}),
			...(reminder.aiResponse?.refs
				? { aiResponse: { ...reminder.aiResponse, refs: mapRefs(reminder.aiResponse.refs) } }
				: {}),
		})),
		currentSynthesis: {
			...state.currentSynthesis,
			method: { ...state.currentSynthesis.method, refs: mapRefs(state.currentSynthesis.method.refs) },
			code: { ...state.currentSynthesis.code, refs: mapRefs(state.currentSynthesis.code.refs) },
			data: { ...state.currentSynthesis.data, refs: mapRefs(state.currentSynthesis.data.refs) },
			activeDecisions: state.currentSynthesis.activeDecisions.map((decision) => ({
				...decision,
				refs: mapRefs(decision.refs),
			})),
			limitsAndOpen: state.currentSynthesis.limitsAndOpen.map((note) => ({
				...note,
				refs: mapRefs(note.refs),
			})),
			negativeResults: state.currentSynthesis.negativeResults.map((note) => ({
				...note,
				refs: mapRefs(note.refs),
			})),
		},
		recentActivity: state.recentActivity.map((entry) => ({
			...entry,
			...(entry.ref !== undefined ? { ref: mapRef(entry.ref) } : {}),
		})),
	};
}

function clearArchivedFocus(state: PgStateV1, archivedNodeIds: ReadonlySet<string>): PgStateV1 {
	if (!state.focus) return state;
	const focusNodeId = state.focus.nodeId;
	const todo =
		state.focus.todoId !== undefined ? state.todos.find((item) => item.id === state.focus?.todoId) : undefined;
	const todoNodeId = todo?.nodeId;
	if (
		(focusNodeId !== undefined && archivedNodeIds.has(focusNodeId)) ||
		(todoNodeId !== undefined && archivedNodeIds.has(todoNodeId))
	) {
		return { ...state, focus: null };
	}
	return state;
}

function validateStateCandidate(candidate: PgStateV1, label: string): void {
	const validation = validatePgStateV1(candidate);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `${label} failed validation`, {
			errors: validation.errors,
		});
	}
}

function appendArchivePointer(content: string, line: string): string {
	const existing = readManagedSection(content, "archive");
	const header =
		"<!-- Archive package pointers (managed by workflow-next; preserve handwritten content outside markers). -->";
	const lines = existing !== null && existing.trim().length > 0 ? existing.split(/\r?\n/) : [header];
	if (!lines.some((item) => item.trim() === line.trim())) lines.push(line);
	return upsertManagedSection(content, "archive", lines.join("\n"));
}

function planDocWrites(
	paths: StoragePaths,
	currentState: PgStateV1,
	nextState: PgStateV1,
	pointerLine: string | null,
	createDocs: boolean,
): { readonly relativePath: string; readonly content: string }[] {
	const planned = planManagedDocSync(paths, currentState, {
		createDocs,
		upcomingState: nextState,
	});
	if (!planned.ok) {
		throw new WorkflowOperationError(planned.error.code, planned.error.message, planned.error.details);
	}
	const writes: { relativePath: string; content: string }[] = [];
	for (const plan of planned.data) {
		let content = plan.preview.nextContent;
		if (plan.relativePath === "CONTEXT.md" && pointerLine !== null) {
			content = appendArchivePointer(content, pointerLine);
		}
		const resolved = resolvePathInsideRoot(paths.projectRoot, plan.relativePath, { allowMissing: true });
		const existing = existsSync(resolved.absolutePath) ? readFileSync(resolved.absolutePath, "utf8") : null;
		if (existing !== content) writes.push({ relativePath: plan.relativePath, content });
	}
	return writes;
}

// ---------------------------------------------------------------------------
// Archive plan builders

interface PlanFileInternal {
	readonly path: string;
	readonly packagePath: string;
	readonly sha256: string;
	readonly size: number;
	readonly mode: "moved" | "copied";
	readonly bytes: Buffer;
}

interface ArchivePlanBase {
	readonly memoryDocs?: string[];
	readonly action: ArchivePackageType;
	readonly type: ArchivePackageType;
	readonly phaseId: string | null;
	readonly scope: string;
	readonly reason: string;
	readonly accepted: boolean | null;
	readonly unaccepted: boolean;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly files: readonly PlanFileInternal[];
	readonly externalRefs: readonly ArchiveExternalRef[];
	readonly removedFiles: readonly string[];
	readonly closeBinding: ArchiveCloseBinding | null;
	readonly warnings: readonly string[];
	readonly source: Readonly<Record<string, unknown>>;
	readonly stateForApply: PgStateV1;
	readonly stateForDigest: PgStateV1;
	readonly stateChanges: Readonly<Record<string, unknown>>;
	readonly phaseDirRel?: string;
	readonly history?: {
		readonly contextContent: string;
		readonly headerLines: readonly string[];
		readonly retainedEntries: readonly string[];
		readonly archivedEntries: readonly string[];
		readonly keepRecent: number;
	};
}

function sha256FileOnDisk(absolutePath: string): { readonly sha256: string; readonly size: number } {
	const hash = createHash("sha256");
	const fd = openSync(absolutePath, "r");
	let size = 0;
	try {
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		while (true) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			size += read;
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
	return { sha256: `sha256:${hash.digest("hex")}`, size };
}

function classifyFiles(
	_paths: StoragePaths,
	entries: readonly { readonly relativePath: string; readonly absolutePath: string; readonly size: number }[],
	threshold: number,
	mode: "moved" | "copied" = "moved",
): {
	readonly inlineFiles: PlanFileInternal[];
	readonly externalRefs: ArchiveExternalRef[];
} {
	const inlineFiles: PlanFileInternal[] = [];
	const externalRefs: ArchiveExternalRef[] = [];
	for (const entry of entries) {
		if (entry.size > threshold) {
			const digest = sha256FileOnDisk(entry.absolutePath);
			externalRefs.push({
				path: entry.relativePath,
				size: entry.size,
				sha256: digest.sha256,
				reason: `exceeds inline threshold (${threshold} bytes); kept in place`,
			});
			continue;
		}
		const bytes = readFileSync(entry.absolutePath);
		inlineFiles.push({
			path: entry.relativePath,
			packagePath: `files/${entry.relativePath}`,
			sha256: sha256Bytes(bytes),
			size: bytes.length,
			mode,
			bytes,
		});
	}
	inlineFiles.sort((a, b) => a.path.localeCompare(b.path));
	externalRefs.sort((a, b) => a.path.localeCompare(b.path));
	return { inlineFiles, externalRefs };
}

function manifestPreviewFromPlan(plan: {
	readonly action: ArchivePackageType;
	readonly phaseId: string | null;
	readonly closeBinding: ArchiveCloseBinding | null;
	readonly files: readonly PlanFileInternal[];
	readonly externalRefs: readonly ArchiveExternalRef[];
	readonly reason: string;
}): ArchivePreview["manifestPreview"] {
	const binding = plan.closeBinding;
	return {
		schemaVersion: ARCHIVE_MANIFEST_SCHEMA_VERSION,
		type: plan.action,
		phase: plan.phaseId,
		plan: binding?.plan?.path ?? null,
		closeRecord: binding?.close?.path ?? null,
		closeHash: binding?.close?.sha256 ?? null,
		files: plan.files.map((file) => ({
			path: file.path,
			sha256: file.sha256,
			size: file.size,
			packagePath: file.packagePath,
			mode: file.mode,
		})),
		externalRefs: plan.externalRefs,
		reason: plan.reason,
	};
}

function toPublicPreview(plan: ArchivePlanBase): ArchivePreview {
	const allFiles: ArchivePreviewFile[] = [
		...plan.files.map((file) => ({
			path: file.path,
			packagePath: file.packagePath,
			sha256: file.sha256,
			size: file.size,
			mode: file.mode as "moved" | "copied",
		})),
		...plan.externalRefs.map((ref) => ({
			path: ref.path,
			packagePath: ref.path,
			sha256: null,
			size: ref.size ?? 0,
			mode: "external" as const,
			reason: ref.reason,
		})),
	];
	return {
		action: plan.action,
		type: plan.type,
		packageId: null,
		phaseId: plan.phaseId,
		scope: plan.scope,
		reason: plan.reason,
		accepted: plan.accepted,
		unaccepted: plan.unaccepted,
		baseStateHash: plan.baseStateHash,
		previewDigest: plan.previewDigest,
		summary: plan.summary,
		files: allFiles,
		externalRefs: plan.externalRefs,
		removedFiles: plan.removedFiles,
		closeBinding: plan.closeBinding,
		manifestPreview: manifestPreviewFromPlan(plan),
		warnings: plan.warnings,
	};
}

function collectSelectedRecordFiles(
	paths: StoragePaths,
	input: {
		readonly recordIds?: readonly string[];
		readonly phaseId?: string;
		readonly before?: string;
	},
): { readonly relativePath: string; readonly absolutePath: string; readonly size: number }[] {
	const recordsRoot = join(paths.projectRoot, "records");
	const stat = readLstatIfExists(recordsRoot);
	if (stat === null) return [];
	if (stat.isSymbolicLink()) throw new WorkflowOperationError("PATH_DENIED", "records must not be a symlink");
	if (!stat.isDirectory()) throw new WorkflowOperationError("CONFLICT", "records is not a directory");
	const all = collectRegularFiles(paths, "records");
	const idSet =
		input.recordIds !== undefined
			? new Set(
					input.recordIds.map((id) => {
						if (typeof id !== "string" || id.trim().length === 0) {
							throw new WorkflowOperationError("INVALID_INPUT", "recordIds entries must be non-empty strings");
						}
						return id.trim();
					}),
				)
			: null;
	const beforeMs = input.before !== undefined ? Date.parse(input.before) : null;
	if (input.before !== undefined && (beforeMs === null || Number.isNaN(beforeMs))) {
		throw new WorkflowOperationError("INVALID_INPUT", "before must be an ISO timestamp");
	}
	const selected: { relativePath: string; absolutePath: string; size: number }[] = [];
	for (const entry of all) {
		const basename = entry.relativePath.split("/").pop() ?? "";
		const isJson = basename.endsWith(".json");
		let matches = true;
		if (idSet !== null) {
			const id = basename.endsWith(".json") ? basename.slice(0, -5) : basename;
			matches =
				idSet.has(id) || idSet.has(entry.relativePath) || idSet.has(entry.relativePath.replace(/^records\//, ""));
		}
		if (matches && (input.phaseId !== undefined || beforeMs !== null)) {
			if (!isJson) {
				matches = false;
			} else {
				const parsed = parseJsonObject(readFileSync(entry.absolutePath), entry.relativePath);
				if (input.phaseId !== undefined) {
					const recordPhase =
						typeof parsed.phase === "string"
							? parsed.phase
							: typeof parsed.phaseId === "string"
								? parsed.phaseId
								: null;
					matches = recordPhase === input.phaseId;
				}
				if (matches && beforeMs !== null) {
					const stamp =
						typeof parsed.updatedAt === "string"
							? parsed.updatedAt
							: typeof parsed.createdAt === "string"
								? parsed.createdAt
								: null;
					matches = stamp !== null && Date.parse(stamp) < beforeMs;
				}
			}
		}
		if (matches) selected.push(entry);
	}
	return selected;
}

import { renderContextOverviewSection, renderContextRecentSection } from "../living-docs/index.ts";
import { readManagedStateMarkdown, renderStateMarkdown, upsertStateMarkdown } from "../state-doc/index.ts";
import {
	checkMemoryRefs,
	digestDependencies,
	indexLine,
	insist,
	memoryDependencies,
	memorySummary,
	reviewMemory,
} from "./memory.ts";

function activeMemory(paths: StoragePaths) {
	return ["state/state.json", "STATE.md", "CONTEXT.md"].map(
		(file) => tryReadBytesAt(paths, file)?.toString("utf8") ?? "",
	);
}
function projectMemory(paths: StoragePaths, before: string[], input: unknown, dir: string, now: string) {
	const review = reviewMemory(input);
	const [raw, markdown, context] = before;
	const state: PgStateV1 = JSON.parse(raw);
	insist(
		raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : "")) === JSON.stringify(state),
		"Ambiguous or lossy state serialization",
	);
	validateStateCandidate(state, "memory source");
	insist(!validateManagedMarkers(context).length, "Invalid context markers");
	const managed = readManagedStateMarkdown(markdown);
	insist(
		!markdown.includes("<!-- wf:state-doc:") || managed?.trim() === renderStateMarkdown(state).trim(),
		"Edited STATE.md block",
	);
	const selected = new Set(state.currentSynthesis.selectedResults.map((r) => r.nodeId + ":" + r.resultId));
	const nodes = state.workflow.nodes.map((node, i) => ({
		...node,
		results: node.results.filter((r, j) => {
			const id = node.id + ":" + r.id;
			return !review.take(
				id,
				"state/state.json#workflow.nodes[" + i + "].results[" + j + "]",
				r.summary,
				selected.has(id) ||
					["accepted", "archived"].includes(node.status) ||
					r.status !== "provisional" ||
					existsSync(join(paths.projectRoot, "records", r.id + ".json")),
			);
		}),
	}));
	const recentActivity = state.recentActivity.filter(
		(a, i) =>
			!review.take(
				"activity:" + i,
				"state/state.json#recentActivity[" + i + "]",
				a.summary,
				!["work", "note"].includes(a.kind),
				true,
			),
	);
	const next = { ...state, updatedAt: now, workflow: { ...state.workflow, nodes }, recentActivity };
	const ids = review.finish();
	const dependencies = memoryDependencies(paths.projectRoot);
	validateStateCandidate(next, "memory projection");
	let updated = context;
	if (recentActivity.length !== state.recentActivity.length) {
		const old = readManagedSection(context, "recent");
		insist(old?.trim() === renderContextRecentSection(state).trim(), "Reconcile recent activity before archiving");
		updated = upsertManagedSection(context, "recent", renderContextRecentSection(next));
	}
	if (
		readManagedSection(context, "overview") !== null &&
		renderContextOverviewSection(state) !== renderContextOverviewSection(next)
	) {
		insist(
			readManagedSection(context, "overview")?.trim() === renderContextOverviewSection(state).trim(),
			"Reconcile context overview before archiving",
		);
		updated = upsertManagedSection(updated, "overview", renderContextOverviewSection(next));
	}
	const positions = /(?:\.results|recentActivity)(?:\[\d+\]|\.\d+)|(?:CONTEXT|STATE)\.md[#:](?:L)?\d+/;
	insist(!positions.test(JSON.stringify(next)), "Review positional references before archiving");
	checkMemoryRefs(ids, dependencies, next, markdown, updated, positions);
	const count = nodes.reduce((sum, n) => sum + n.results.length, 0);
	const after = [
		formatJson(next),
		upsertStateMarkdown(markdown, renderStateMarkdown(next)) +
			indexLine(dir + "/files/memory-index.json", review.moved),
		updated,
	];
	const summary = memorySummary(
		review,
		"精选 " + selected.size + " · 活跃文件内结果 " + count + " · 移出 " + review.moved.length,
		before,
		after,
		0,
	);
	const index = {
		review: review.r,
		entries: review.moved,
		dependencies: digestDependencies(dependencies),
		after: after.map(sha256Bytes),
	};
	return { after, index, next, summary };
}
function buildMemoryPlan(
	paths: StoragePaths,
	input: ArchiveInput,
	options: ArchiveOptions,
	loaded: ReturnType<typeof loadStateOrThrow>,
): ArchivePlanBase {
	insist(input.action === "records" && options.clock, "Record maintenance requires a bound preview clock");
	const now = new Date(options.clock.now()).toISOString();
	const scope = "memory";
	const { packageDirRel } = allocatePackageTarget(paths, "records", scope, now);
	const before = activeMemory(paths);
	const memory = projectMemory(paths, before, input.memory, packageDirRel, now);
	const files = ["state/state.json", "STATE.md", "CONTEXT.md", "memory-index.json"].map((path, i) => {
		const bytes = Buffer.from(i === 3 ? formatJson(memory.index) : before[i]);
		return {
			path,
			packagePath: "files/" + path,
			mode: "copied" as const,
			bytes,
			size: bytes.length,
			sha256: sha256Bytes(bytes),
		};
	});
	const previewDigest = computeDigest({
		op: "memory",
		packageDirRel,
		hashes: files.map((f) => f.sha256),
		head: readChainForWrite(paths).raw,
	});
	return {
		action: "records",
		type: "records",
		scope,
		phaseId: null,
		reason: "Research memory maintenance",
		accepted: null,
		unaccepted: false,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary: memory.summary,
		files,
		externalRefs: [],
		removedFiles: [],
		closeBinding: null,
		warnings: [],
		source: { memory: true, scope },
		stateForApply: memory.next,
		stateForDigest: memory.next,
		stateChanges: { memory: true },
		memoryDocs: memory.after.slice(1),
	};
}

function buildArchivePlan(paths: StoragePaths, input: ArchiveInput, options: ArchiveOptions): ArchivePlanBase {
	if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
	}
	const action = input.action;
	if (action !== "phase" && action !== "records" && action !== "history") {
		throw new WorkflowOperationError("INVALID_INPUT", "action must be phase, records or history");
	}
	ensureSafeRoot(paths, "project");
	readChainForWrite(paths);
	const loaded = loadStateOrThrow(paths);
	if (input.memory !== undefined) return buildMemoryPlan(paths, input, options, loaded);
	const threshold = validateThreshold(input.largeFileThresholdBytes ?? options.largeFileThresholdBytes);
	const warnings: string[] = [];

	if (action === "phase") {
		if (typeof input.phaseId !== "string" || input.phaseId.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required for phase archive");
		}
		const phaseId = input.phaseId.trim();
		const node = findNode(loaded.state, phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
		if (node.status === "archived") {
			throw new WorkflowOperationError("CONFLICT", `phase ${phaseId} is already archived`);
		}
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
		for (const stub of ["ARCHIVED.md", "ARCHIVED.json"]) {
			if (fileExists(paths, `${phaseDir.relativePath}/${stub}`)) {
				throw new WorkflowOperationError("CONFLICT", `phase directory already contains ${stub}`);
			}
		}
		const accepted = node.status === "accepted";
		const explicitReason = (input.reason ?? input.unacceptedReason ?? "").trim();
		if (!accepted && explicitReason.length === 0) {
			throw new WorkflowOperationError(
				"CONFIRM_REQUIRED",
				"archiving a non-accepted phase requires an explicit user reason",
			);
		}
		if (!accepted && input.allowUnaccepted === false) {
			throw new WorkflowOperationError("CONFLICT", "phase is not accepted and allowUnaccepted is false");
		}
		const reason = explicitReason.length > 0 ? explicitReason : `archive phase ${phaseId}`;
		const resolvedBinding = resolvePhaseBinding(paths, node, phaseDir, accepted);
		const phaseFiles = collectRegularFiles(paths, phaseDir.relativePath);
		const classified = classifyFiles(paths, phaseFiles, threshold, "moved");
		const inlineFiles = classified.inlineFiles;
		let externalRefs = [...classified.externalRefs];
		if (input.includeRecords === true) {
			const recordEntries = collectSelectedRecordFiles(paths, { phaseId });
			const recordClassified = classifyFiles(paths, recordEntries, threshold, "moved");
			const existing = new Set(inlineFiles.map((item) => item.path));
			for (const file of recordClassified.inlineFiles) {
				if (!existing.has(file.path)) {
					inlineFiles.push(file);
					existing.add(file.path);
				}
			}
			externalRefs = [...externalRefs, ...recordClassified.externalRefs];
		}
		inlineFiles.sort((a, b) => a.path.localeCompare(b.path));
		externalRefs.sort((a, b) => a.path.localeCompare(b.path));
		const removedFiles = inlineFiles.map((file) => file.path);
		const source = {
			phaseId,
			phaseDir: phaseDir.relativePath,
			statusBefore: node.status,
			previousStatus: node.status,
			unaccepted: !accepted,
			includeRecords: input.includeRecords === true,
			sourcePaths: inlineFiles.map((file) => file.path),
		};
		const previewDigest = computeDigest({
			op: "archive.phase",
			phaseId,
			reason,
			accepted,
			includeRecords: input.includeRecords === true,
			baseStateHash: loaded.stateHash,
			closeBinding: resolvedBinding.binding,
			files: inlineFiles.map((file) => ({ path: file.path, sha256: file.sha256, size: file.size, mode: file.mode })),
			externalRefs,
			removedFiles,
			threshold,
		});
		const mapping = new Map(inlineFiles.map((file) => [file.path, `archived/pending/${file.packagePath}`]));
		const stateForDigestBase = rewriteStateFileRefs(loaded.state, mapping);
		const stateForDigest = clearArchivedFocus(
			appendRecentActivity(
				stateForDigestBase,
				{
					at: loaded.state.updatedAt,
					nodeId: phaseId,
					kind: "note",
					summary: `archived phase ${phaseId}`,
					ref: "archived/pending/MANIFEST.json",
				},
				loaded.state.updatedAt,
			),
			new Set([phaseId]),
		);
		validateStateCandidate(stateForDigest, "phase archive preview state");
		const summary = `archive phase ${phaseId}: ${inlineFiles.length} inline file(s), ${externalRefs.length} external ref(s), binding ${resolvedBinding.binding.mode}`;
		return {
			action,
			type: "phase",
			phaseId,
			scope: phaseId,
			reason,
			accepted,
			unaccepted: !accepted,
			baseStateHash: loaded.stateHash,
			previewDigest,
			summary,
			files: inlineFiles,
			externalRefs,
			removedFiles,
			closeBinding: resolvedBinding.binding,
			warnings,
			source,
			stateForDigest,
			stateForApply: loaded.state,
			stateChanges: {
				nodeStatus: { phaseId, from: node.status, to: "archived" },
				closeBinding: resolvedBinding.binding.mode,
			},
			phaseDirRel: phaseDir.relativePath,
		};
	}

	if (action === "records") {
		const scope = validateScope(input.scope, input.phaseId ? `phase-${input.phaseId}` : "records");
		const reason = (input.reason ?? "").trim() || `archive records ${scope}`;
		const selected = collectSelectedRecordFiles(paths, {
			recordIds: input.recordIds,
			...(input.phaseId !== undefined ? { phaseId: input.phaseId } : {}),
			...(input.before !== undefined ? { before: input.before } : {}),
		});
		if (selected.length === 0) {
			throw new WorkflowOperationError("CONFLICT", "no record files match archive selection");
		}
		const classified = classifyFiles(paths, selected, threshold, "moved");
		const inlineFiles = classified.inlineFiles;
		const externalRefs = classified.externalRefs;
		const removedFiles = inlineFiles.map((file) => file.path);
		const source = {
			scope,
			recordIds: inlineFiles
				.map((file) => file.path.split("/").pop() ?? "")
				.map((name) => (name.endsWith(".json") ? name.slice(0, -5) : name)),
			sourcePaths: inlineFiles.map((file) => file.path),
			...(input.phaseId !== undefined ? { phaseId: input.phaseId } : {}),
		};
		const previewDigest = computeDigest({
			op: "archive.records",
			scope,
			reason,
			baseStateHash: loaded.stateHash,
			files: inlineFiles.map((file) => ({ path: file.path, sha256: file.sha256, size: file.size })),
			externalRefs,
			threshold,
			recordIds: input.recordIds ?? null,
			phaseId: input.phaseId ?? null,
			before: input.before ?? null,
		});
		const mapping = new Map(inlineFiles.map((file) => [file.path, `archived/pending/${file.packagePath}`]));
		const stateForDigest = appendRecentActivity(
			rewriteStateFileRefs(loaded.state, mapping),
			{
				at: loaded.state.updatedAt,
				kind: "note",
				summary: `archived records ${scope}`,
				ref: "archived/pending/MANIFEST.json",
			},
			loaded.state.updatedAt,
		);
		validateStateCandidate(stateForDigest, "records archive preview state");
		return {
			action,
			type: "records",
			phaseId: input.phaseId ?? null,
			scope,
			reason,
			accepted: null,
			unaccepted: false,
			baseStateHash: loaded.stateHash,
			previewDigest,
			summary: `archive records ${scope}: ${inlineFiles.length} inline file(s), ${externalRefs.length} external ref(s)`,
			files: inlineFiles,
			externalRefs,
			removedFiles,
			closeBinding: null,
			warnings,
			source,
			stateForDigest,
			stateForApply: loaded.state,
			stateChanges: { archivedFiles: removedFiles },
		};
	}

	// history
	const scope = validateScope(input.scope, "context");
	const reason = (input.reason ?? "").trim() || `archive history ${scope}`;
	const keepRecent = validateKeepRecent(input.keepRecent);
	const contextRel = "CONTEXT.md";
	const contextBytes = tryReadBytesAt(paths, contextRel);
	if (contextBytes === null) {
		throw new WorkflowOperationError("NOT_FOUND", "CONTEXT.md does not exist");
	}
	const contextContent = contextBytes.toString("utf8");
	const markerIssues = validateManagedMarkers(contextContent);
	if (markerIssues.length > 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `CONTEXT.md managed markers invalid: ${markerIssues[0]}`);
	}
	const recentBody = readManagedSection(contextContent, "recent");
	if (recentBody === null) {
		throw new WorkflowOperationError("CONFLICT", "CONTEXT.md has no managed recent section");
	}
	const bodyLines = recentBody.split(/\r?\n/);
	const headerLines = bodyLines.filter(
		(line) => line.trim().length > 0 && !line.trimStart().startsWith("- ") && line.trim() !== "(no activity yet)",
	);
	const entries = bodyLines.filter((line) => line.trimStart().startsWith("- "));
	if (entries.length <= keepRecent) {
		throw new WorkflowOperationError("CONFLICT", "CONTEXT.md has no older recent entries to archive");
	}
	const retainedEntries = entries.slice(0, keepRecent);
	const archivedEntries = entries.slice(keepRecent);
	const archivedContent = `${archivedEntries.join("\n")}\n`;
	const archivedBytes = Buffer.from(archivedContent, "utf8");
	const file: PlanFileInternal = {
		path: contextRel,
		packagePath: `files/${contextRel}`,
		sha256: sha256Bytes(archivedBytes),
		size: archivedBytes.length,
		mode: "copied",
		bytes: archivedBytes,
	};
	const source = {
		scope,
		sourcePaths: [contextRel],
		previousRecentCount: entries.length,
		archivedEntryCount: archivedEntries.length,
		keepRecent,
	};
	const previewDigest = computeDigest({
		op: "archive.history",
		scope,
		reason,
		baseStateHash: loaded.stateHash,
		contextHash: sha256Bytes(contextBytes),
		archivedEntriesHash: file.sha256,
		archivedEntryCount: archivedEntries.length,
		keepRecent,
		threshold,
	});
	const stateForDigest = appendRecentActivity(
		loaded.state,
		{
			at: loaded.state.updatedAt,
			kind: "note",
			summary: `archived history ${scope}`,
			ref: "archived/pending/MANIFEST.json",
		},
		loaded.state.updatedAt,
	);
	validateStateCandidate(stateForDigest, "history archive preview state");
	return {
		action,
		type: "history",
		phaseId: null,
		scope,
		reason,
		accepted: null,
		unaccepted: false,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary: `archive history ${scope}: ${archivedEntries.length} older CONTEXT entries (keep recent ${keepRecent})`,
		files: [file],
		externalRefs: [],
		removedFiles: [],
		closeBinding: null,
		warnings,
		source,
		stateForDigest,
		stateForApply: loaded.state,
		stateChanges: { contextArchivedEntries: archivedEntries.length, keepRecent },
		history: {
			contextContent,
			headerLines,
			retainedEntries,
			archivedEntries,
			keepRecent,
		},
	};
}

// ---------------------------------------------------------------------------
// Manifest / package naming helpers

function buildManifest(
	plan: ArchivePlanBase,
	packageId: string,
	now: string,
	approval: ArchiveApproval,
): ArchiveManifest {
	const binding = plan.closeBinding ?? {
		mode: "unaccepted-reason" as const,
		plan: null,
		summary: null,
		review: null,
		close: null,
	};
	return {
		schemaVersion: ARCHIVE_MANIFEST_SCHEMA_VERSION,
		id: packageId,
		type: plan.type,
		createdAt: now,
		source: plan.source,
		phase: plan.phaseId,
		plan: binding.plan?.path ?? null,
		planHash: binding.plan?.sha256 ?? null,
		summary: binding.summary?.path ?? null,
		summaryHash: binding.summary?.sha256 ?? null,
		review: binding.review?.path ?? null,
		reviewHash: binding.review?.sha256 ?? null,
		closeRecord: binding.close?.path ?? null,
		closeHash: binding.close?.sha256 ?? null,
		closeBinding: binding,
		files: plan.files.map((file) => ({
			path: file.path,
			sha256: file.sha256,
			size: file.size,
			packagePath: file.packagePath,
			mode: file.mode,
		})),
		externalRefs: plan.externalRefs,
		createdBy: { kind: "user", source: "host" },
		reason: plan.reason,
		approval,
	};
}

function allocatePackageTarget(
	paths: StoragePaths,
	action: ArchivePackageType,
	scope: string,
	now: string,
): { readonly packageId: string; readonly packageDirRel: string; readonly packageDirAbs: string } {
	const timestamp = compactTimestamp(now);
	const typeDir = PACKAGE_TYPE_DIR[action];
	for (let attempt = 1; attempt <= 1000; attempt += 1) {
		const suffix = attempt === 1 ? "" : `-${attempt}`;
		const dirName = `${timestamp}-${scope}${suffix}`;
		const packageDirRel = `archived/${typeDir}/${dirName}`;
		const packageDirAbs = join(paths.projectRoot, ARCHIVE_DIR_RELATIVE, typeDir, dirName);
		if (existsSync(packageDirAbs)) continue;
		return {
			packageId: `pkg-${action}-${timestamp}-${scope}${suffix}`,
			packageDirRel,
			packageDirAbs,
		};
	}
	throw new WorkflowOperationError("CONFLICT", "could not allocate unique archive package directory");
}

function buildApproval(confirm: ConfirmBinding, now: string): ArchiveApproval {
	return {
		confirmedBy: "user",
		source: "host",
		confirmedAt: now,
		previewDigest: confirm.previewDigest,
		baseStateHash: confirm.baseStateHash,
		confirm: {
			previewDigest: confirm.previewDigest,
			baseStateHash: confirm.baseStateHash,
		},
	};
}

function stubMarkdown(manifest: ArchiveManifest, manifestPath: string, previousStatus: string): string {
	return [
		"# Phase archived",
		"",
		"This phase directory is a stub. The archived content is stored in the archive package.",
		"",
		`- phaseId: ${manifest.phase ?? ""}`,
		`- packageId: ${manifest.id}`,
		`- manifest: ${manifestPath}`,
		`- archivedAt: ${manifest.createdAt}`,
		`- previousStatus: ${previousStatus}`,
		`- reason: ${manifest.reason}`,
		"",
		"Do not write to this directory as an active phase. Use archive restore preview/apply to restore it.",
		"",
	].join("\n");
}

function stubJson(
	manifest: ArchiveManifest,
	manifestPath: string,
	manifestSha256: string,
	previousStatus: string,
): string {
	return formatJson({
		schemaVersion: ARCHIVE_STUB_SCHEMA_VERSION,
		phaseId: manifest.phase,
		packageId: manifest.id,
		manifestPath,
		manifestSha256,
		archivedAt: manifest.createdAt,
		previousStatus,
		reason: manifest.reason,
		stubMarkdown: "ARCHIVED.md",
	});
}

// ---------------------------------------------------------------------------
// Verify helpers

function issuePush(issues: ArchiveVerifyIssue[], code: string, path: string, message: string): void {
	if (issues.length < MAX_VERIFY_ISSUES) issues.push({ code, path, message });
}

function verifyPackageFiles(paths: StoragePaths, located: LocatedPackage, issues: ArchiveVerifyIssue[]): void {
	for (const file of located.manifest.files) {
		const fullPath = `${located.packageDirRel}/${file.packagePath}`;
		try {
			const bytes = readBytesAt(paths, fullPath);
			const actualHash = sha256Bytes(bytes);
			if (!hashesEqual(actualHash, file.sha256)) {
				issuePush(issues, "PACKAGE_FILE_HASH_MISMATCH", fullPath, `file hash mismatch for ${file.path}`);
			}
			if (bytes.length !== file.size) {
				issuePush(issues, "PACKAGE_FILE_SIZE_MISMATCH", fullPath, `file size mismatch for ${file.path}`);
			}
		} catch (error) {
			issuePush(issues, "PACKAGE_FILE_MISSING", fullPath, error instanceof Error ? error.message : String(error));
		}
	}
	for (const ref of located.manifest.externalRefs) {
		try {
			const bytes = tryReadBytesAt(paths, ref.path);
			if (bytes === null) {
				issuePush(issues, "EXTERNAL_REF_MISSING", ref.path, "referenced external file is missing");
			} else if (ref.size !== undefined && bytes.length !== ref.size) {
				issuePush(issues, "EXTERNAL_REF_SIZE_MISMATCH", ref.path, "referenced external file size changed");
			} else if (typeof ref.sha256 === "string") {
				const fullPath = resolvePathInsideRoot(paths.projectRoot, ref.path, { allowMissing: false }).absolutePath;
				const digest = sha256FileOnDisk(fullPath);
				if (!hashesEqual(digest.sha256, ref.sha256)) {
					issuePush(issues, "EXTERNAL_REF_HASH_MISMATCH", ref.path, "referenced external file content changed");
				}
			}
		} catch (error) {
			issuePush(issues, "EXTERNAL_REF_INVALID", ref.path, error instanceof Error ? error.message : String(error));
		}
	}
}

function findManifestFile(located: LocatedPackage, path: string): ArchiveManifestFile | null {
	return located.manifest.files.find((file) => file.path === path) ?? null;
}

function readBindingFileFromPackage(
	paths: StoragePaths,
	located: LocatedPackage,
	entry: { readonly path: string; readonly sha256: string } | null,
	issues: ArchiveVerifyIssue[],
	label: string,
): Buffer | null {
	if (entry === null) return null;
	const manifestFile = findManifestFile(located, entry.path);
	if (manifestFile === null) {
		issuePush(issues, "CLOSE_BINDING_FILE_MISSING", entry.path, `${label} ${entry.path} is not in manifest files`);
		return null;
	}
	try {
		const bytes = packageFileBytes(paths, located, manifestFile);
		const actual = sha256Bytes(bytes);
		if (!hashesEqual(actual, entry.sha256)) {
			issuePush(issues, "CLOSE_BINDING_HASH_MISMATCH", entry.path, `${label} hash does not match manifest binding`);
		}
		return bytes;
	} catch (error) {
		issuePush(
			issues,
			"CLOSE_BINDING_FILE_UNREADABLE",
			entry.path,
			error instanceof Error ? error.message : String(error),
		);
		return null;
	}
}

function verifyPhaseCloseBinding(paths: StoragePaths, located: LocatedPackage, issues: ArchiveVerifyIssue[]): void {
	const manifest = located.manifest;
	const binding = manifest.closeBinding;
	if (
		!hashesEqual(manifest.planHash, binding.plan?.sha256) ||
		!hashesEqual(manifest.summaryHash, binding.summary?.sha256) ||
		!hashesEqual(manifest.reviewHash, binding.review?.sha256) ||
		!hashesEqual(manifest.closeHash, binding.close?.sha256)
	) {
		issuePush(issues, "MANIFEST_BINDING_MISMATCH", located.manifestPath, "manifest hashes do not match closeBinding");
	}
	const planBytes = readBindingFileFromPackage(paths, located, binding.plan, issues, "plan");
	const summaryBytes = readBindingFileFromPackage(paths, located, binding.summary, issues, "summary");
	const reviewBytes = readBindingFileFromPackage(paths, located, binding.review, issues, "review");
	const closeBytes = readBindingFileFromPackage(paths, located, binding.close, issues, "close record");
	const actualPlanHash = planBytes !== null ? sha256Bytes(planBytes) : null;
	const actualSummaryHash = summaryBytes !== null ? sha256Bytes(summaryBytes) : null;
	const actualReviewHash = reviewBytes !== null ? sha256Bytes(reviewBytes) : null;
	const actualCloseHash = closeBytes !== null ? sha256Bytes(closeBytes) : null;
	if (binding.mode === "close-record" || binding.mode === "unaccepted-close") {
		if (closeBytes === null || actualCloseHash === null) {
			issuePush(issues, "CLOSE_RECORD_MISSING", located.manifestPath, "close record binding is required");
		} else {
			if (!hashesEqual(manifest.closeHash, actualCloseHash)) {
				issuePush(issues, "CLOSE_HASH_MISMATCH", binding.close?.path ?? located.manifestPath, "closeHash mismatch");
			}
			try {
				const closeObj = parseJsonObject(closeBytes, binding.close?.path ?? "CLOSE.json");
				const closePlan = extractBindingHash(closeObj, "plan");
				const closeSummary = extractBindingHash(closeObj, "summary");
				const closeReview = extractBindingHash(closeObj, "review");
				if (closePlan === null || closeSummary === null || closeReview === null) {
					issuePush(
						issues,
						"CLOSE_BINDING_FIELDS_MISSING",
						binding.close?.path ?? "CLOSE.json",
						"close record must bind plan/summary/review",
					);
				} else {
					if (!hashesEqual(closePlan, actualPlanHash))
						issuePush(issues, "CLOSE_PLAN_HASH_MISMATCH", binding.plan?.path ?? "", "close planHash mismatch");
					if (!hashesEqual(closeSummary, actualSummaryHash))
						issuePush(
							issues,
							"CLOSE_SUMMARY_HASH_MISMATCH",
							binding.summary?.path ?? "",
							"close summaryHash mismatch",
						);
					if (!hashesEqual(closeReview, actualReviewHash))
						issuePush(
							issues,
							"CLOSE_REVIEW_HASH_MISMATCH",
							binding.review?.path ?? "",
							"close reviewHash mismatch",
						);
				}
				try {
					verifyInternalCloseHash(closeObj, closeBytes);
				} catch (error) {
					issuePush(
						issues,
						"CLOSE_INTERNAL_HASH_INVALID",
						binding.close?.path ?? "CLOSE.json",
						error instanceof Error ? error.message : String(error),
					);
				}
			} catch (error) {
				issuePush(
					issues,
					"CLOSE_RECORD_INVALID",
					binding.close?.path ?? "CLOSE.json",
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		if (binding.plan === null || binding.summary === null || binding.review === null) {
			issuePush(
				issues,
				"CLOSE_BINDING_INCOMPLETE",
				located.manifestPath,
				"close-record binding requires plan, summary and review",
			);
		}
	} else if (binding.mode === "review-fallback") {
		if (manifest.closeRecord !== null || manifest.closeHash !== null) {
			issuePush(
				issues,
				"REVIEW_FALLBACK_INVALID",
				located.manifestPath,
				"review-fallback should not declare a close file",
			);
		}
		if (manifest.source.unaccepted === true) {
			issuePush(
				issues,
				"REVIEW_FALLBACK_UNACCEPTED",
				located.manifestPath,
				"review-fallback requires an accepted phase",
			);
		}
		if (reviewBytes === null) {
			issuePush(issues, "REVIEW_MISSING", located.manifestPath, "review-fallback requires REVIEW.json");
		} else {
			try {
				const reviewObj = parseJsonObject(reviewBytes, binding.review?.path ?? "REVIEW.json");
				const reviewPlan = extractBindingHash(reviewObj, "plan");
				const reviewSummary = extractBindingHash(reviewObj, "summary");
				if (reviewPlan === null || reviewSummary === null) {
					issuePush(
						issues,
						"REVIEW_BINDING_FIELDS_MISSING",
						binding.review?.path ?? "REVIEW.json",
						"REVIEW.json must bind planHash and summaryHash",
					);
				} else {
					if (!hashesEqual(reviewPlan, actualPlanHash))
						issuePush(issues, "REVIEW_PLAN_HASH_MISMATCH", binding.plan?.path ?? "", "review planHash mismatch");
					if (!hashesEqual(reviewSummary, actualSummaryHash))
						issuePush(
							issues,
							"REVIEW_SUMMARY_HASH_MISMATCH",
							binding.summary?.path ?? "",
							"review summaryHash mismatch",
						);
				}
			} catch (error) {
				issuePush(
					issues,
					"REVIEW_INVALID",
					binding.review?.path ?? "REVIEW.json",
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		if (!hashesEqual(manifest.reviewHash, actualReviewHash)) {
			issuePush(issues, "REVIEW_HASH_MISMATCH", binding.review?.path ?? "", "reviewHash mismatch");
		}
	} else {
		if (manifest.source.unaccepted !== true || manifest.reason.trim().length === 0) {
			issuePush(
				issues,
				"UNACCEPTED_REASON_MISSING",
				located.manifestPath,
				"unaccepted package requires recorded user reason",
			);
		}
		if (manifest.closeRecord !== null || manifest.closeHash !== null) {
			issuePush(
				issues,
				"UNACCEPTED_CLOSE_INVALID",
				located.manifestPath,
				"unaccepted-reason should not claim a close record",
			);
		}
		if (binding.plan !== null && !hashesEqual(manifest.planHash, actualPlanHash)) {
			issuePush(issues, "PLAN_HASH_MISMATCH", binding.plan.path, "planHash mismatch");
		}
		if (binding.summary !== null && !hashesEqual(manifest.summaryHash, actualSummaryHash)) {
			issuePush(issues, "SUMMARY_HASH_MISMATCH", binding.summary.path, "summaryHash mismatch");
		}
		if (binding.review !== null && !hashesEqual(manifest.reviewHash, actualReviewHash)) {
			issuePush(issues, "REVIEW_HASH_MISMATCH", binding.review.path, "reviewHash mismatch");
		}
	}
}

function verifyStubForPackage(
	paths: StoragePaths,
	located: LocatedPackage,
	issues: ArchiveVerifyIssue[],
	restored: boolean,
): void {
	if (located.manifest.type !== "phase") return;
	const phaseDirRel =
		typeof located.manifest.source.phaseDir === "string"
			? sanitizeRelativePath(located.manifest.source.phaseDir)
			: null;
	if (phaseDirRel === null) {
		issuePush(issues, "PHASE_DIR_SOURCE_MISSING", located.manifestPath, "phase manifest missing source.phaseDir");
		return;
	}
	const stubMdRel = `${phaseDirRel}/ARCHIVED.md`;
	const stubJsonRel = `${phaseDirRel}/ARCHIVED.json`;
	if (restored) {
		if (fileExists(paths, stubMdRel) || fileExists(paths, stubJsonRel)) {
			issuePush(issues, "RESTORED_STUB_PRESENT", phaseDirRel, "restored phase still has archive stub");
		}
		return;
	}
	if (!fileExists(paths, stubMdRel))
		issuePush(issues, "STUB_MISSING", stubMdRel, "phase archive stub ARCHIVED.md is missing");
	if (!fileExists(paths, stubJsonRel)) {
		issuePush(issues, "STUB_MISSING", stubJsonRel, "phase archive stub ARCHIVED.json is missing");
		return;
	}
	try {
		const stub = parseJsonObject(readBytesAt(paths, stubJsonRel), stubJsonRel);
		if (stub.schemaVersion !== ARCHIVE_STUB_SCHEMA_VERSION) {
			issuePush(issues, "STUB_INVALID", stubJsonRel, "stub schemaVersion invalid");
		}
		if (stub.packageId !== located.manifest.id) {
			issuePush(issues, "STUB_PACKAGE_MISMATCH", stubJsonRel, "stub packageId does not match manifest");
		}
		if (stub.manifestPath !== located.manifestPath) {
			issuePush(issues, "STUB_MANIFEST_MISMATCH", stubJsonRel, "stub manifestPath does not match manifest");
		}
		if (!hashesEqual(stub.manifestSha256, located.manifestSha256)) {
			issuePush(
				issues,
				"STUB_MANIFEST_HASH_MISMATCH",
				stubJsonRel,
				"stub manifestSha256 does not match manifest file",
			);
		}
	} catch (error) {
		issuePush(issues, "STUB_INVALID", stubJsonRel, error instanceof Error ? error.message : String(error));
	}
	try {
		const md = readBytesAt(paths, stubMdRel).toString("utf8");
		if (!md.includes(located.manifest.id) || !md.includes(located.manifestPath)) {
			issuePush(issues, "STUB_POINTER_MISMATCH", stubMdRel, "ARCHIVED.md does not point to package/manifest");
		}
	} catch (error) {
		issuePush(issues, "STUB_INVALID", stubMdRel, error instanceof Error ? error.message : String(error));
	}
}

function verifyDanglingStubs(
	paths: StoragePaths,
	packageMap: ReadonlyMap<string, LocatedPackage>,
	issues: ArchiveVerifyIssue[],
): void {
	const phasesAbs = join(paths.projectRoot, "phases");
	const stat = readLstatIfExists(phasesAbs);
	if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) return;
	for (const name of readdirSync(phasesAbs).sort()) {
		const dirAbs = join(phasesAbs, name);
		const dirStat = readLstatIfExists(dirAbs);
		if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
		const stubMdRel = `phases/${name}/ARCHIVED.md`;
		const stubJsonRel = `phases/${name}/ARCHIVED.json`;
		const hasMd = fileExists(paths, stubMdRel);
		const hasJson = fileExists(paths, stubJsonRel);
		if (!hasMd && !hasJson) continue;
		let packageId: string | null = null;
		if (hasJson) {
			try {
				const obj = parseJsonObject(readBytesAt(paths, stubJsonRel), stubJsonRel);
				if (typeof obj.packageId === "string") packageId = obj.packageId;
				if (typeof obj.manifestPath === "string") {
					const manifestStat = readLstatIfExists(
						join(paths.projectRoot, ...sanitizeRelativePath(obj.manifestPath).split("/")),
					);
					if (manifestStat === null) {
						issuePush(
							issues,
							"STUB_DANGLING",
							stubJsonRel,
							`stub points to missing manifest ${obj.manifestPath}`,
						);
					}
				}
			} catch (error) {
				issuePush(issues, "STUB_INVALID", stubJsonRel, error instanceof Error ? error.message : String(error));
			}
		} else if (hasMd) {
			const match = /packageId:\s*(\S+)/.exec(readBytesAt(paths, stubMdRel).toString("utf8"));
			if (match) packageId = match[1];
		}
		if (packageId !== null && !packageMap.has(packageId)) {
			issuePush(
				issues,
				"STUB_DANGLING",
				hasJson ? stubJsonRel : stubMdRel,
				`stub points to missing package ${packageId}`,
			);
		}
	}
}

function verifyArchiveInternal(paths: StoragePaths, packageId?: string): WorkflowResult<ArchiveVerifyResult> {
	try {
		if (packageId !== undefined && (typeof packageId !== "string" || !PACKAGE_ID_PATTERN.test(packageId))) {
			throw new WorkflowOperationError("INVALID_INPUT", "invalid packageId");
		}
		const archivedAbs = join(paths.projectRoot, ARCHIVE_DIR_RELATIVE);
		const archivedStat = readLstatIfExists(archivedAbs);
		if (archivedStat === null) {
			if (packageId !== undefined) {
				throw new WorkflowOperationError("NOT_FOUND", `archive package not found: ${packageId}`);
			}
			return okRead<ArchiveVerifyResult>({
				verified: true,
				ok: true,
				packageCount: 0,
				logSeq: 0,
				latestPackageId: null,
				latestPackageHash: null,
				packages: [],
				issues: [],
			});
		}
		ensureSafeRoot(paths, "archived");
		const issues: ArchiveVerifyIssue[] = [];
		const logRaw = readArchiveLogRaw(paths);
		let events: LogEvent[] = [];
		try {
			events = parseLogEvents(logRaw);
		} catch (error) {
			issuePush(issues, "LOG_INVALID", ARCHIVE_LOG_RELATIVE, error instanceof Error ? error.message : String(error));
		}
		let expectedPrev = GENESIS_HASH;
		for (let index = 0; index < events.length; index += 1) {
			const event = events[index];
			if (event.seq !== index + 1) {
				issuePush(
					issues,
					"LOG_SEQ_MISMATCH",
					`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
					"event seq is not sequential",
				);
			}
			if (!hashesEqual(event.prevHash, expectedPrev)) {
				issuePush(
					issues,
					"LOG_CHAIN_BROKEN",
					`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
					"prevHash does not match previous eventHash",
				);
			}
			expectedPrev = event.eventHash;
			try {
				const safeManifestPath = sanitizeRelativePath(event.manifestPath);
				const manifestBytes = readBytesAt(paths, safeManifestPath);
				const manifestSha = sha256Bytes(manifestBytes);
				if (!hashesEqual(manifestSha, event.manifestSha256)) {
					issuePush(
						issues,
						"LOG_MANIFEST_HASH_MISMATCH",
						`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
						"manifestSha256 does not match manifest file",
					);
				}
				const manifestObj = parseJsonObject(manifestBytes, safeManifestPath);
				const manifest = validateManifestObject(manifestObj, safeManifestPath);
				const pkgHash = computePackageHash(manifestBytes, manifest);
				if (!hashesEqual(pkgHash, event.packageHash)) {
					issuePush(
						issues,
						"LOG_PACKAGE_HASH_MISMATCH",
						`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
						"packageHash does not match manifest content",
					);
				}
				if (
					manifest.id !== event.packageId ||
					manifest.type !== event.type ||
					safeManifestPath !== event.manifestPath
				) {
					issuePush(
						issues,
						"LOG_EVENT_MANIFEST_MISMATCH",
						`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
						"event package fields do not match manifest",
					);
				}
				if (!hashesEqual(manifest.closeHash, event.closeHash)) {
					issuePush(
						issues,
						"LOG_CLOSE_HASH_MISMATCH",
						`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
						"event closeHash does not match manifest",
					);
				}
			} catch (error) {
				issuePush(
					issues,
					"LOG_MANIFEST_INVALID",
					`${ARCHIVE_LOG_RELATIVE}:${index + 1}`,
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		const eventPackages = new Map<string, HeadPackageEntry>();
		for (const event of events) {
			if (event.event === "archive") {
				eventPackages.set(event.packageId, {
					packageId: event.packageId,
					type: event.type,
					manifestPath: event.manifestPath,
					manifestSha256: event.manifestSha256,
					packageHash: event.packageHash,
					createdAt: event.at,
					closeHash: event.closeHash ?? null,
				});
			} else {
				const existing = eventPackages.get(event.packageId);
				if (!existing) {
					issuePush(
						issues,
						"LOG_RESTORE_UNKNOWN_PACKAGE",
						ARCHIVE_LOG_RELATIVE,
						`restore event references unknown package ${event.packageId}`,
					);
				} else {
					eventPackages.set(event.packageId, { ...existing, restoredAt: event.at });
				}
			}
		}

		let head: ArchiveHead | null = null;
		try {
			head = readHeadIfExists(paths);
		} catch (error) {
			issuePush(
				issues,
				"HEAD_INVALID",
				ARCHIVE_HEAD_RELATIVE,
				error instanceof Error ? error.message : String(error),
			);
		}
		if (head === null) {
			if (events.length > 0) issuePush(issues, "HEAD_MISSING", ARCHIVE_HEAD_RELATIVE, "HEAD.json is missing");
		} else {
			if (head.logSeq !== events.length) {
				issuePush(issues, "HEAD_LOG_SEQ_MISMATCH", ARCHIVE_HEAD_RELATIVE, "head.logSeq does not match log length");
			}
			const last = events.length > 0 ? events[events.length - 1] : null;
			if (
				head.latestPackageId !== (last?.packageId ?? null) ||
				!hashesEqual(head.latestPackageHash, last?.packageHash)
			) {
				issuePush(
					issues,
					"HEAD_LATEST_MISMATCH",
					ARCHIVE_HEAD_RELATIVE,
					"head latest package does not match log tail",
				);
			}
			const headMap = new Map(head.packages.map((entry) => [entry.packageId, entry]));
			for (const [id, expected] of eventPackages) {
				const actual = headMap.get(id);
				if (!actual) {
					issuePush(issues, "HEAD_PACKAGE_MISSING", ARCHIVE_HEAD_RELATIVE, `head index missing package ${id}`);
					continue;
				}
				if (
					actual.type !== expected.type ||
					actual.manifestPath !== expected.manifestPath ||
					!hashesEqual(actual.manifestSha256, expected.manifestSha256) ||
					!hashesEqual(actual.packageHash, expected.packageHash) ||
					actual.createdAt !== expected.createdAt ||
					!hashesEqual(actual.closeHash, expected.closeHash) ||
					actual.restoredAt !== expected.restoredAt
				) {
					issuePush(issues, "HEAD_PACKAGE_MISMATCH", ARCHIVE_HEAD_RELATIVE, `head entry mismatch for ${id}`);
				}
			}
			for (const actual of head.packages) {
				if (!eventPackages.has(actual.packageId)) {
					issuePush(
						issues,
						"HEAD_UNKNOWN_PACKAGE",
						ARCHIVE_HEAD_RELATIVE,
						`head index contains unknown package ${actual.packageId}`,
					);
				}
			}
		}

		const scanned = scanPackageDirs(paths);
		const packageMap = new Map<string, LocatedPackage>();
		for (const dir of scanned) {
			try {
				const located = readManifestAt(paths, dir.manifestPath);
				packageMap.set(located.manifest.id, located);
				const logged = eventPackages.get(located.manifest.id);
				if (!logged) {
					issuePush(
						issues,
						"UNLOGGED_PACKAGE",
						dir.manifestPath,
						`package ${located.manifest.id} is not recorded in ARCHIVE-LOG`,
					);
				} else {
					if (logged.manifestPath !== dir.manifestPath) {
						issuePush(
							issues,
							"PACKAGE_MANIFEST_PATH_MISMATCH",
							dir.manifestPath,
							"package manifest path differs from log",
						);
					}
					if (!hashesEqual(logged.manifestSha256, located.manifestSha256)) {
						issuePush(
							issues,
							"PACKAGE_MANIFEST_HASH_MISMATCH",
							dir.manifestPath,
							"manifest hash differs from log",
						);
					}
					if (!hashesEqual(logged.packageHash, located.packageHash)) {
						issuePush(issues, "PACKAGE_HASH_MISMATCH", dir.manifestPath, "package hash differs from log");
					}
				}
			} catch (error) {
				issuePush(
					issues,
					"PACKAGE_MANIFEST_INVALID",
					dir.manifestPath,
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		if (packageId !== undefined && !packageMap.has(packageId)) {
			issuePush(issues, "PACKAGE_MISSING", ARCHIVE_DIR_RELATIVE, `archive package not found: ${packageId}`);
		}

		const headRestoredMap = new Map<string, string>();
		if (head !== null) {
			for (const entry of head.packages) {
				if (entry.restoredAt !== undefined) headRestoredMap.set(entry.packageId, entry.restoredAt);
			}
		}
		for (const [id, located] of packageMap) {
			if (packageId !== undefined && id !== packageId) continue;
			verifyPackageFiles(paths, located, issues);
			if (located.manifest.type === "phase") {
				verifyPhaseCloseBinding(paths, located, issues);
				verifyStubForPackage(paths, located, issues, headRestoredMap.has(id));
			}
		}
		verifyDanglingStubs(paths, packageMap, issues);

		// If state exists, archived nodes must map to a phase package.
		const stateResolved = resolvePathInsideRoot(paths.projectRoot, "state/state.json", { allowMissing: true });
		if (readLstatIfExists(stateResolved.absolutePath) !== null) {
			try {
				const loaded = loadStateOrThrow(paths);
				for (const node of loaded.state.workflow.nodes) {
					if (node.status !== "archived") continue;
					const matching = [...packageMap.values()].find(
						(located) => located.manifest.type === "phase" && located.manifest.phase === node.id,
					);
					if (!matching) {
						issuePush(
							issues,
							"ARCHIVED_NODE_MISSING_PACKAGE",
							"state/state.json",
							`archived node ${node.id} has no archive package`,
						);
					}
				}
			} catch (error) {
				issuePush(
					issues,
					"STATE_UNREADABLE",
					"state/state.json",
					error instanceof Error ? error.message : String(error),
				);
			}
		}

		if (issues.length > 0) {
			return failResult<ArchiveVerifyResult>(
				{
					code: "SCHEMA_INVALID",
					message: `archive verification failed: ${issues[0].message}`,
					details: { issues: issues.slice(0, MAX_VERIFY_ISSUES) },
				},
				"not_committed",
			);
		}
		const last = events.length > 0 ? events[events.length - 1] : null;
		const summaries: ArchivePackageSummary[] = [...packageMap.values()].slice(0, MAX_HEAD_INDEX).map((located) => ({
			packageId: located.manifest.id,
			type: located.manifest.type,
			createdAt: located.manifest.createdAt,
			manifestPath: located.manifestPath,
			manifestSha256: located.manifestSha256,
			packageHash: located.packageHash,
			reason: located.manifest.reason,
			phase: located.manifest.phase,
			closeHash: located.manifest.closeHash,
			...(headRestoredMap.has(located.manifest.id) ? { restoredAt: headRestoredMap.get(located.manifest.id) } : {}),
		}));
		return okRead<ArchiveVerifyResult>({
			verified: true,
			ok: true,
			packageCount: packageMap.size,
			logSeq: events.length,
			latestPackageId: last?.packageId ?? null,
			latestPackageHash: last?.packageHash ?? null,
			packages: summaries,
			issues: [],
		});
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Public read-only APIs

function lstatIfExists(absolutePath: string) {
	try {
		return lstatSync(absolutePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect archive path: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function resolveEntryLimit(options: ArchiveListOptions | undefined, warnings: string[]): number {
	const requested = options?.maxEntries;
	if (requested === undefined) return DEFAULT_ARCHIVE_MAX_ENTRIES;
	if (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "maxEntries must be a positive integer");
	}
	if (requested > MAX_ARCHIVE_ENTRIES) {
		warnings.push(`maxEntries clamped to ${MAX_ARCHIVE_ENTRIES}`);
		return MAX_ARCHIVE_ENTRIES;
	}
	return requested;
}

export function listArchive(paths: StoragePaths, options?: ArchiveListOptions): WorkflowResult<ArchiveListResult> {
	try {
		const newAbs = join(paths.projectRoot, ARCHIVE_DIR_RELATIVE);
		const newStat = lstatIfExists(newAbs);
		if (newStat === null) {
			const warnings = ["archived does not exist"];
			const result: ArchiveListResult = {
				root: ARCHIVE_DIR_RELATIVE,
				exists: false,
				entries: [],
				paths: [],
				items: [],
				summary: "archived does not exist",
				truncated: false,
				warnings,
				packages: [],
			};
			return okRead<ArchiveListResult>(result, warnings);
		}
		if (newStat.isSymbolicLink())
			throw new WorkflowOperationError("PATH_DENIED", "archived root must not be a symlink");
		if (!newStat.isDirectory()) throw new WorkflowOperationError("CONFLICT", "archived root is not a directory");
		ensureSafeRoot(paths, "archived");
		const warnings: string[] = [];
		const limit = resolveEntryLimit(options, warnings);
		const addWarning = (message: string): void => {
			if (warnings.length < MAX_ARCHIVE_WARNINGS) warnings.push(message);
			else if (warnings.length === MAX_ARCHIVE_WARNINGS)
				warnings.push(`warning limit reached (${MAX_ARCHIVE_WARNINGS})`);
		};
		const archiveRoot = resolvePathInsideRoot(paths.projectRoot, ARCHIVE_DIR_RELATIVE, {
			allowMissing: false,
		}).absolutePath;
		const items: ArchiveEntry[] = [];
		const scanLimit = limit * MAX_ARCHIVE_SCAN_FACTOR;
		let scanned = 0;
		let truncated = false;
		let entryLimitWarned = false;
		let depthLimitWarned = false;
		let scanLimitWarned = false;
		const markEntryLimit = (): void => {
			truncated = true;
			if (!entryLimitWarned) {
				entryLimitWarned = true;
				addWarning(`entry limit reached (${limit})`);
			}
		};
		const walk = (dirAbsolute: string, dirRelative: string, depth: number, isRoot: boolean): boolean => {
			let names: string[];
			try {
				names = readdirSync(dirAbsolute).sort();
			} catch (error) {
				if (isRoot) {
					throw new WorkflowOperationError(
						"IO_FAILED",
						`failed to list archived: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				addWarning(`skipped unreadable directory: ${dirRelative}`);
				return true;
			}
			for (const name of names) {
				if (scanned >= scanLimit) {
					truncated = true;
					if (!scanLimitWarned) {
						scanLimitWarned = true;
						addWarning(`archive scan limit reached (${scanLimit})`);
					}
					return false;
				}
				scanned += 1;
				const childAbsolute = join(dirAbsolute, name);
				const childRelative = `${dirRelative}/${name}`;
				let stat: Stats | null;
				try {
					stat = lstatIfExists(childAbsolute);
				} catch {
					addWarning(`skipped uninspectable entry: ${childRelative}`);
					continue;
				}
				if (stat === null) continue;
				if (stat.isSymbolicLink()) {
					addWarning(`skipped symlink: ${childRelative}`);
					continue;
				}
				if (stat.isDirectory()) {
					if (items.length >= limit) {
						markEntryLimit();
						return false;
					}
					items.push({ path: childRelative, kind: "directory", depth, size: stat.size });
					if (depth >= MAX_ARCHIVE_DEPTH) {
						truncated = true;
						if (!depthLimitWarned) {
							depthLimitWarned = true;
							addWarning(`depth limit reached (${MAX_ARCHIVE_DEPTH}) at ${childRelative}`);
						}
						continue;
					}
					if (!walk(childAbsolute, childRelative, depth + 1, false)) return false;
					continue;
				}
				if (stat.isFile()) {
					if (items.length >= limit) {
						markEntryLimit();
						return false;
					}
					items.push({ path: childRelative, kind: "file", depth, size: stat.size });
					continue;
				}
				addWarning(`skipped unsupported entry: ${childRelative}`);
			}
			return true;
		};
		walk(archiveRoot, ARCHIVE_DIR_RELATIVE, 1, true);

		const packages: ArchivePackageSummary[] = [];
		try {
			const dirs = scanPackageDirs(paths);
			for (const dir of dirs) {
				if (packages.length >= MAX_HEAD_INDEX) {
					addWarning(`package list limit reached (${MAX_HEAD_INDEX})`);
					break;
				}
				try {
					const located = readManifestAt(paths, dir.manifestPath);
					packages.push({
						packageId: located.manifest.id,
						type: located.manifest.type,
						createdAt: located.manifest.createdAt,
						manifestPath: located.manifestPath,
						manifestSha256: located.manifestSha256,
						packageHash: located.packageHash,
						reason: located.manifest.reason,
						phase: located.manifest.phase,
						closeHash: located.manifest.closeHash,
					});
				} catch (error) {
					addWarning(
						`skipped invalid package manifest ${dir.manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		} catch (error) {
			addWarning(`package scan failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		let headSummary: ArchiveListResult["head"];
		try {
			const head = readHeadIfExists(paths);
			if (head !== null) {
				headSummary = {
					schemaVersion: head.schemaVersion,
					latestPackageId: head.latestPackageId,
					latestPackageHash: head.latestPackageHash,
					logSeq: head.logSeq,
					indexCount: head.index.length,
				};
			}
		} catch (error) {
			addWarning(`HEAD.json invalid: ${error instanceof Error ? error.message : String(error)}`);
		}
		const pathsList = items.map((item) => item.path);
		const fileCount = items.reduce((count, item) => count + (item.kind === "file" ? 1 : 0), 0);
		const directoryCount = items.length - fileCount;
		const summary =
			items.length === 0 && !truncated
				? "archived is empty"
				: `listed ${fileCount} file(s), ${directoryCount} director(ies), ${packages.length} package(s) under archived${truncated ? " (truncated)" : ""}`;
		return okRead<ArchiveListResult>(
			{
				root: ARCHIVE_DIR_RELATIVE,
				exists: true,
				entries: pathsList,
				paths: pathsList,
				items,
				summary,
				truncated,
				warnings,
				packages,
				...(headSummary ? { head: headSummary } : {}),
			},
			warnings,
		);
	} catch (error) {
		return failFromError(error);
	}
}

export function showArchivePackage(paths: StoragePaths, packageId: string): WorkflowResult<ArchiveShowResult> {
	try {
		ensureSafeRoot(paths, "project");
		const located = findPackageById(paths, packageId);
		if (!located) throw new WorkflowOperationError("NOT_FOUND", `archive package not found: ${packageId}`);
		let restoredAt: string | undefined;
		try {
			const head = readHeadIfExists(paths);
			const entry = head?.packages.find((item) => item.packageId === located.manifest.id);
			if (entry?.restoredAt) restoredAt = entry.restoredAt;
		} catch {
			// show remains readable even if HEAD is damaged; verify reports it
		}
		const truncated = located.manifest.files.length > MAX_SHOW_FILES;
		const files = located.manifest.files.slice(0, MAX_SHOW_FILES);
		return okRead<ArchiveShowResult>({
			packageId: located.manifest.id,
			type: located.manifest.type,
			packageDir: located.packageDirRel,
			manifestPath: located.manifestPath,
			manifestSha256: located.manifestSha256,
			packageHash: located.packageHash,
			createdAt: located.manifest.createdAt,
			phase: located.manifest.phase,
			plan: located.manifest.plan,
			closeRecord: located.manifest.closeRecord,
			closeHash: located.manifest.closeHash,
			reason: located.manifest.reason,
			source: located.manifest.source,
			files,
			externalRefs: located.manifest.externalRefs,
			approval: located.manifest.approval,
			manifest: located.manifest,
			truncated,
			...(restoredAt ? { restoredAt } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}

export function verifyArchive(paths: StoragePaths, packageId?: string): WorkflowResult<ArchiveVerifyResult> {
	return verifyArchiveInternal(paths, packageId);
}

// ---------------------------------------------------------------------------
// Public preview APIs

export function previewArchive(input: ArchiveInput, options: ArchiveOptions = {}): WorkflowResult<ArchivePreview> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		const plan = buildArchivePlan(paths, input, options);
		return okRead(toPublicPreview(plan));
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Apply archive

function finalizeStateCandidate(
	base: PgStateV1,
	now: string,
	plan: ArchivePlanBase,
	packageDirRel: string,
	packageId: string,
	manifestPath: string,
): PgStateV1 {
	const mapping = new Map(plan.files.map((file) => [file.path, `${packageDirRel}/${file.packagePath}`]));
	let next = plan.action === "history" ? base : rewriteStateFileRefs(base, mapping);
	if (plan.action === "phase" && plan.phaseId !== null) {
		const node = findNode(next, plan.phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${plan.phaseId}`);
		const archivedNode: WorkflowNode = { ...node, status: "archived" };
		next = {
			...next,
			workflow: {
				...next.workflow,
				nodes: next.workflow.nodes.map((item) => (item.id === archivedNode.id ? archivedNode : item)),
			},
		};
		next = clearArchivedFocus(next, new Set([plan.phaseId]));
	}
	next = appendRecentActivity(
		next,
		{
			at: now,
			...(plan.action === "phase" && plan.phaseId !== null ? { nodeId: plan.phaseId } : {}),
			kind: "note",
			summary: `archived ${plan.action} ${plan.phaseId ?? plan.scope} as ${packageId}`.slice(0, 280),
			ref: manifestPath,
		},
		now,
	);
	next = { ...next, updatedAt: now };
	validateStateCandidate(next, "archive state candidate");
	return next;
}

function buildHistoryContentAfterArchive(
	_paths: StoragePaths,
	plan: ArchivePlanBase,
	packageId: string,
	manifestPath: string,
	now: string,
): string {
	if (!plan.history) throw new WorkflowOperationError("INVALID_INPUT", "history plan missing context details");
	const base = plan.history.contextContent;
	const retained = plan.history.retainedEntries;
	const header = plan.history.headerLines;
	const recentLines = [...header, ...retained];
	if (retained.length === 0) recentLines.push("(no activity yet)");
	let next = upsertManagedSection(base, "recent", recentLines.join("\n"));
	const pointer = `- history package ${packageId}: ${manifestPath} (${plan.history.archivedEntries.length} older entries archived at ${now})`;
	next = appendArchivePointer(next, pointer);
	const validationIssues = validateManagedMarkers(next);
	if (validationIssues.length > 0) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`CONTEXT.md markers invalid after history archive: ${validationIssues[0]}`,
		);
	}
	return next;
}

async function commitArchivePlan(
	paths: StoragePaths,
	plan: ArchivePlanBase,
	input: ArchiveApplyInput,

	now: string,
): Promise<WorkflowResult<ArchiveApplyResult>> {
	const target = allocatePackageTarget(paths, plan.action, plan.scope, now);
	const { packageId, packageDirRel } = target;
	const manifestPath = `${packageDirRel}/MANIFEST.json`;
	const approval = buildApproval(input.confirm, now);
	const manifest = buildManifest(plan, packageId, now, approval);
	const manifestText = formatJson(manifest);
	const manifestBytes = Buffer.from(manifestText, "utf8");
	const manifestSha256 = sha256Bytes(manifestBytes);
	const packageHash = computePackageHash(manifestBytes, manifest);

	const chain = readChainForWrite(paths);
	const prevHash = chain.events.length > 0 ? chain.events[chain.events.length - 1].eventHash : GENESIS_HASH;
	const seq = chain.events.length + 1;
	const logEvent = createLogEvent(
		seq,
		now,
		"archive",
		manifest,
		manifestPath,
		manifestSha256,
		packageHash,
		prevHash,
		input.actor,
		approval,
		plan.reason,
	);
	const appendedLog = `${chain.raw}${JSON.stringify(logEvent)}\n`;
	const nextHead = buildHeadFromEvents([...chain.events, logEvent], now);

	const loadedState = loadStateOrThrow(paths);
	if (loadedState.stateHash !== plan.baseStateHash) {
		throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state", {
			currentStateHash: loadedState.stateHash,
		});
	}
	const nextState = plan.memoryDocs
		? plan.stateForApply
		: finalizeStateCandidate(loadedState.state, now, plan, packageDirRel, packageId, manifestPath);

	let docWrites: { relativePath: string; content: string }[] = [];
	const pointerLine =
		plan.action === "history"
			? `- history package ${packageId}: ${manifestPath} (${plan.history?.archivedEntries.length ?? 0} older entries archived at ${now})`
			: `- ${plan.type} package ${packageId}: ${manifestPath} (${plan.reason})`;
	if (plan.memoryDocs) {
		docWrites = [
			{ relativePath: "STATE.md", content: plan.memoryDocs[0] },
			{ relativePath: "CONTEXT.md", content: plan.memoryDocs[1] },
		];
	} else if (plan.action === "history") {
		const content = buildHistoryContentAfterArchive(paths, plan, packageId, manifestPath, now);
		if (content !== readFileSync(join(paths.projectRoot, "CONTEXT.md"), "utf8")) {
			docWrites = [{ relativePath: "CONTEXT.md", content }];
		}
	} else {
		docWrites = planDocWrites(paths, loadedState.state, nextState, pointerLine, true);
	}

	const targets: ArchiveTargets = Object.create(null);
	for (const file of plan.files) targets[`${packageDirRel}/${file.packagePath}`] = file.bytes;
	targets[manifestPath] = manifestBytes;
	for (const write of docWrites) targets[write.relativePath] = write.content;
	if (plan.action === "phase" && plan.phaseId !== null && plan.phaseDirRel !== undefined) {
		const previousStatus = typeof plan.source.previousStatus === "string" ? plan.source.previousStatus : "active";
		targets[`${plan.phaseDirRel}/ARCHIVED.md`] = stubMarkdown(manifest, manifestPath, previousStatus);
		targets[`${plan.phaseDirRel}/ARCHIVED.json`] = stubJson(manifest, manifestPath, manifestSha256, previousStatus);
	}
	targets[ARCHIVE_LOG_RELATIVE] = appendedLog;
	targets[ARCHIVE_HEAD_RELATIVE] = formatJson(nextHead);
	for (const path of plan.removedFiles) targets[path] = null;
	const {
		stateHash: committedStateHash,
		backupRef,
		fileBackupRef,
	} = await publishArchive(paths, targets, nextState, plan.baseStateHash, input.actor, `archive.${plan.action}`);
	return okCommitted<ArchiveApplyResult>({
		action: plan.action,
		type: plan.type,
		packageId,
		manifestPath,
		manifestSha256,
		packageHash,
		logSeq: seq,
		headUpdated: true,
		stateHash: committedStateHash,
		movedFiles: plan.removedFiles,
		referencedFiles: plan.externalRefs.map((ref) => ref.path),
		stubPath: plan.action === "phase" && plan.phaseDirRel ? `${plan.phaseDirRel}/ARCHIVED.md` : null,
		...(backupRef ? { backupRef } : {}),
		...(fileBackupRef ? { fileBackupRef } : {}),
	});
}

export async function applyArchive(
	input: ArchiveApplyInput,
	options: ArchiveOptions = {},
): Promise<WorkflowResult<ArchiveApplyResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		assertArchiveActor(input.actor);
		assertConfirmShape(input.confirm);
		const paths = resolveStoragePaths(input.projectRoot);
		const initialPlan = buildArchivePlan(paths, input, options);
		if (input.confirm.baseStateHash !== initialPlan.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== initialPlan.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current archive preview");
		}
		return await withProjectLock(
			paths,
			`archive.${initialPlan.action}`,
			async () => {
				const lockedPlan = buildArchivePlan(paths, input, options);
				if (
					lockedPlan.baseStateHash !== input.confirm.baseStateHash ||
					lockedPlan.previewDigest !== input.confirm.previewDigest
				) {
					throw new WorkflowOperationError("CONFLICT", "archive target changed before apply");
				}
				const nowRaw = clock.now();
				const parsedNow = Date.parse(nowRaw);
				if (Number.isNaN(parsedNow))
					throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid timestamp");
				const now = new Date(parsedNow).toISOString();
				return commitArchivePlan(paths, lockedPlan, input, now);
			},
			{ clock },
		);
	} catch (error) {
		return archiveFailure<ArchiveApplyResult>(error);
	}
}

// ---------------------------------------------------------------------------
// Restore plan / preview / apply

interface RestorePlanFile {
	readonly path: string;
	readonly packagePath: string;
	readonly sha256: string;
	readonly size: number;
	readonly bytes: Buffer;
}

interface RestorePlan {
	readonly memory?: { state: PgStateV1; docs: string[] };
	readonly packageId: string;
	readonly type: ArchivePackageType;
	readonly phaseId: string | null;
	readonly scope: string;
	readonly previousStatus: string | null;
	readonly packageDirRel: string;
	readonly manifestPath: string;
	readonly manifest: ArchiveManifest;
	readonly manifestSha256: string;
	readonly packageHash: string;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly files: readonly RestorePlanFile[];
	readonly removedStubFiles: readonly string[];
	readonly warnings: readonly string[];
	readonly history?: {
		readonly contextContent: string;
		readonly currentHeaderLines: readonly string[];
		readonly currentEntries: readonly string[];
		readonly archivedEntries: readonly string[];
	};
}

function parseRecentContext(content: string): {
	readonly headerLines: readonly string[];
	readonly entries: readonly string[];
} {
	const issues = validateManagedMarkers(content);
	if (issues.length > 0)
		throw new WorkflowOperationError("SCHEMA_INVALID", `CONTEXT.md managed markers invalid: ${issues[0]}`);
	const body = readManagedSection(content, "recent");
	if (body === null) throw new WorkflowOperationError("CONFLICT", "CONTEXT.md has no managed recent section");
	const lines = body.split(/\r?\n/);
	const headerLines = lines.filter(
		(line) => line.trim().length > 0 && !line.trimStart().startsWith("- ") && line.trim() !== "(no activity yet)",
	);
	const entries = lines.filter((line) => line.trimStart().startsWith("- "));
	return { headerLines, entries };
}

function buildRestorePlan(paths: StoragePaths, input: ArchiveRestoreInput): RestorePlan {
	if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
	}
	if (typeof input.packageId !== "string" || !PACKAGE_ID_PATTERN.test(input.packageId)) {
		throw new WorkflowOperationError("INVALID_INPUT", "invalid packageId");
	}
	// Restore preview must fail closed on any corrupted package/log/head/stub/close binding.
	const verified = verifyArchiveInternal(paths, input.packageId);
	if (!verified.ok)
		throw new WorkflowOperationError(verified.error.code, verified.error.message, verified.error.details);
	const located = findPackageById(paths, input.packageId);
	if (!located) throw new WorkflowOperationError("NOT_FOUND", `archive package not found: ${input.packageId}`);
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const manifest = located.manifest;
	const files: RestorePlanFile[] = [];
	for (const file of manifest.files) {
		const bytes = packageFileBytes(paths, located, file);
		const actualHash = sha256Bytes(bytes);
		if (!hashesEqual(actualHash, file.sha256) || bytes.length !== file.size) {
			throw new WorkflowOperationError("CONFLICT", `package file integrity mismatch: ${file.path}`);
		}
		files.push({
			path: file.path,
			packagePath: file.packagePath,
			sha256: file.sha256,
			size: file.size,
			bytes,
		});
	}
	const warnings: string[] = [];

	if (manifest.type === "phase") {
		const phaseId = manifest.phase;
		if (phaseId === null) throw new WorkflowOperationError("SCHEMA_INVALID", "phase manifest missing phase id");
		if (input.targetPhaseId !== undefined && input.targetPhaseId !== phaseId) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`targetPhaseId ${input.targetPhaseId} does not match archived phase ${phaseId}`,
			);
		}
		const node = findNode(loaded.state, phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found in state: ${phaseId}`);
		if (node.status !== "archived") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${phaseId} is not archived (current status ${node.status})`,
			);
		}
		const previousStatusRaw = manifest.source.previousStatus;
		if (
			typeof previousStatusRaw !== "string" ||
			!(NODE_STATUSES as readonly string[]).includes(previousStatusRaw) ||
			previousStatusRaw === "archived"
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "phase manifest has invalid previousStatus");
		}
		const previousStatus = previousStatusRaw as NodeStatus;
		const phaseDir = findPhaseDirectory(paths, phaseId);
		const phaseDirRel =
			typeof manifest.source.phaseDir === "string"
				? sanitizeRelativePath(manifest.source.phaseDir)
				: phaseDir?.relativePath;
		if (!phaseDirRel) throw new WorkflowOperationError("CONFLICT", `phase directory missing for ${phaseId}`);
		// Target conflicts: any manifest file target existing in project is a conflict.
		for (const file of files) {
			if (readLstatIfExists(join(paths.projectRoot, ...sanitizeRelativePath(file.path).split("/"))) !== null) {
				throw new WorkflowOperationError("CONFLICT", `restore target already exists: ${file.path}`);
			}
		}
		// Unexpected files in archived phase directory (anything besides stubs/external refs) are conflicts.
		const allowed = new Set<string>([
			`${phaseDirRel}/ARCHIVED.md`,
			`${phaseDirRel}/ARCHIVED.json`,
			...manifest.externalRefs.map((ref) => ref.path),
		]);
		const dirStat = readLstatIfExists(join(paths.projectRoot, ...phaseDirRel.split("/")));
		if (dirStat === null || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
			throw new WorkflowOperationError("CONFLICT", `archived phase directory missing: ${phaseDirRel}`);
		}
		for (const entry of collectRegularFiles(paths, phaseDirRel)) {
			if (!allowed.has(entry.relativePath)) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`unexpected file in archived phase directory: ${entry.relativePath}`,
				);
			}
		}
		const removedStubFiles = [`${phaseDirRel}/ARCHIVED.md`, `${phaseDirRel}/ARCHIVED.json`].filter((rel) =>
			fileExists(paths, rel),
		);
		if (removedStubFiles.length === 0) {
			throw new WorkflowOperationError("CONFLICT", "archived phase stub is missing");
		}
		const stateForPreview = appendRecentActivity(
			{
				...loaded.state,
				workflow: {
					...loaded.state.workflow,
					nodes: loaded.state.workflow.nodes.map((item) =>
						item.id === phaseId ? { ...item, status: previousStatus } : item,
					),
				},
			},
			{
				at: loaded.state.updatedAt,
				nodeId: phaseId,
				kind: "note",
				summary: `restored phase ${phaseId} from ${manifest.id}`,
				ref: located.manifestPath,
			},
			loaded.state.updatedAt,
		);
		validateStateCandidate(stateForPreview, "phase restore preview state");
		const previewDigest = computeDigest({
			op: "archive.restore",
			packageId: manifest.id,
			type: manifest.type,
			packageHash: located.packageHash,
			manifestSha256: located.manifestSha256,
			baseStateHash,
			targetPhaseId: input.targetPhaseId ?? null,
			previousStatus,
			files: files.map((file) => ({ path: file.path, sha256: file.sha256, size: file.size })),
		});
		return {
			packageId: manifest.id,
			type: manifest.type,
			phaseId,
			scope: manifest.id,
			previousStatus,
			packageDirRel: located.packageDirRel,
			manifestPath: located.manifestPath,
			manifest,
			manifestSha256: located.manifestSha256,
			packageHash: located.packageHash,
			baseStateHash,
			previewDigest,
			summary: `restore phase ${phaseId} (previous status ${previousStatus}) from ${manifest.id}`,
			files,
			removedStubFiles,
			warnings,
		};
	}

	if (manifest.type === "records" && manifest.source.memory === true) {
		insist(
			files.map((f) => f.path).join(",") === "state/state.json,STATE.md,CONTEXT.md,memory-index.json",
			"Incomplete memory package",
		);
		const before = files.slice(0, 3).map((f) => f.bytes.toString());
		const original = JSON.parse(before[0]) as PgStateV1;
		const index = JSON.parse(files[3].bytes.toString());
		const replay = projectMemory(paths, before, index.review, located.packageDirRel, manifest.createdAt);
		insist(
			JSON.stringify(index) === JSON.stringify(replay.index) &&
				activeMemory(paths).every((v, i) => v === replay.after[i]),
			"Memory changed since archive. Review manually.",
		);
		return {
			packageId: manifest.id,
			type: "records",
			phaseId: null,
			scope: "memory",
			previousStatus: null,
			packageDirRel: located.packageDirRel,
			manifestPath: located.manifestPath,
			manifest,
			manifestSha256: located.manifestSha256,
			packageHash: located.packageHash,
			baseStateHash,
			previewDigest: computeDigest({
				op: "memory.restore",
				baseStateHash,
				hash: located.packageHash,
				chain: readChainForWrite(paths).raw,
			}),
			summary: "恢复三份活跃文件中的原始记录，保留归档和日志。" + manifest.id,
			files,
			removedStubFiles: [],
			warnings: [],
			memory: { state: original, docs: before.slice(1) },
		};
	}
	if (manifest.type === "records") {
		for (const file of files) {
			if (readLstatIfExists(join(paths.projectRoot, ...sanitizeRelativePath(file.path).split("/"))) !== null) {
				throw new WorkflowOperationError("CONFLICT", `restore target already exists: ${file.path}`);
			}
		}
		const reverse = new Map(files.map((file) => [`${located.packageDirRel}/${file.packagePath}`, file.path]));
		const stateForPreview = appendRecentActivity(
			rewriteStateFileRefs(loaded.state, reverse),
			{
				at: loaded.state.updatedAt,
				kind: "note",
				summary: `restored records ${manifest.id}`,
				ref: located.manifestPath,
			},
			loaded.state.updatedAt,
		);
		validateStateCandidate(stateForPreview, "records restore preview state");
		const previewDigest = computeDigest({
			op: "archive.restore",
			packageId: manifest.id,
			type: manifest.type,
			packageHash: located.packageHash,
			manifestSha256: located.manifestSha256,
			baseStateHash,
			targetPaths: files.map((file) => file.path),
			fileHashes: files.map((file) => file.sha256),
		});
		return {
			packageId: manifest.id,
			type: manifest.type,
			phaseId: manifest.phase,
			scope: manifest.id,
			previousStatus: null,
			packageDirRel: located.packageDirRel,
			manifestPath: located.manifestPath,
			manifest,
			manifestSha256: located.manifestSha256,
			packageHash: located.packageHash,
			baseStateHash,
			previewDigest,
			summary: `restore ${files.length} record file(s) from ${manifest.id}`,
			files,
			removedStubFiles: [],
			warnings,
		};
	}

	// history
	const historyFile = manifest.files.find((file) => file.path === "CONTEXT.md");
	if (!historyFile || manifest.files.length !== 1) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"history package must contain exactly one CONTEXT.md history file",
		);
	}
	const archivedBytes = packageFileBytes(paths, located, historyFile);
	const archivedEntries = archivedBytes
		.toString("utf8")
		.split(/\r?\n/)
		.filter((line) => line.trimStart().startsWith("- "));
	if (archivedEntries.length === 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "history package has no archived entries");
	}
	const contextBytes = tryReadBytesAt(paths, "CONTEXT.md");
	if (contextBytes === null)
		throw new WorkflowOperationError("CONFLICT", "CONTEXT.md is missing; cannot restore history");
	const contextContent = contextBytes.toString("utf8");
	const current = parseRecentContext(contextContent);
	const existingEntries = new Set(current.entries.map((line) => line.trim()));
	for (const entry of archivedEntries) {
		if (existingEntries.has(entry.trim())) {
			throw new WorkflowOperationError("CONFLICT", "history entries already present in CONTEXT.md recent section");
		}
	}
	const stateForPreview = appendRecentActivity(
		loaded.state,
		{
			at: loaded.state.updatedAt,
			kind: "note",
			summary: `restored history ${manifest.id}`,
			ref: located.manifestPath,
		},
		loaded.state.updatedAt,
	);
	validateStateCandidate(stateForPreview, "history restore preview state");
	const previewDigest = computeDigest({
		op: "archive.restore",
		packageId: manifest.id,
		type: manifest.type,
		packageHash: located.packageHash,
		manifestSha256: located.manifestSha256,
		baseStateHash,
		contextHash: sha256Bytes(contextBytes),
		historyFileHash: historyFile.sha256,
		archivedEntryCount: archivedEntries.length,
	});
	const historyRestoreFile: RestorePlanFile = {
		path: historyFile.path,
		packagePath: historyFile.packagePath,
		sha256: historyFile.sha256,
		size: historyFile.size,
		bytes: archivedBytes,
	};
	return {
		packageId: manifest.id,
		type: manifest.type,
		phaseId: null,
		scope: manifest.id,
		previousStatus: null,
		packageDirRel: located.packageDirRel,
		manifestPath: located.manifestPath,
		manifest,
		manifestSha256: located.manifestSha256,
		packageHash: located.packageHash,
		baseStateHash,
		previewDigest,
		summary: `restore ${archivedEntries.length} archived CONTEXT entries from ${manifest.id}`,
		files: [historyRestoreFile],
		removedStubFiles: [],
		warnings,
		history: {
			contextContent,
			currentHeaderLines: current.headerLines,
			currentEntries: current.entries,
			archivedEntries,
		},
	};
}

// ---------------------------------------------------------------------------
// Restore apply

function createRestoreEvent(
	seq: number,
	now: string,
	manifest: ArchiveManifest,
	located: { manifestPath: string; manifestSha256: string; packageHash: string },
	prevHash: string,
	actor: WorkflowActor,
	approval: ArchiveApproval,
	reason: string,
): LogEvent {
	return createLogEvent(
		seq,
		now,
		"restore",
		manifest,
		located.manifestPath,
		located.manifestSha256,
		located.packageHash,
		prevHash,
		actor,
		approval,
		reason,
	);
}

function buildHistoryContentAfterRestore(
	plan: RestorePlan,
	packageId: string,
	manifestPath: string,
	now: string,
): string {
	if (!plan.history) throw new WorkflowOperationError("INVALID_INPUT", "history restore plan missing context");
	const mergedEntries = [...plan.history.currentEntries, ...plan.history.archivedEntries];
	const lines = [...plan.history.currentHeaderLines, ...mergedEntries];
	if (mergedEntries.length === 0) lines.push("(no activity yet)");
	let next = upsertManagedSection(plan.history.contextContent, "recent", lines.join("\n"));
	next = appendArchivePointer(next, `- restored history package ${packageId}: ${manifestPath} at ${now}`);
	const issues = validateManagedMarkers(next);
	if (issues.length > 0)
		throw new WorkflowOperationError("SCHEMA_INVALID", `CONTEXT.md markers invalid: ${issues[0]}`);
	return next;
}

export function previewArchiveRestore(
	input: ArchiveRestoreInput,
	_options: ArchiveOptions = {},
): WorkflowResult<ArchiveRestorePreview> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		const plan = buildRestorePlan(paths, input);
		return okRead<ArchiveRestorePreview>({
			action: "restore",
			packageId: plan.packageId,
			packageType: plan.type,
			phaseId: plan.phaseId,
			scope: plan.scope,
			previousStatus: plan.previousStatus,
			baseStateHash: plan.baseStateHash,
			previewDigest: plan.previewDigest,
			summary: plan.summary,
			files: plan.files.map((file) => ({
				path: file.path,
				packagePath: file.packagePath,
				sha256: file.sha256,
				size: file.size,
				mode: "moved" as const,
			})),
			targetPaths: plan.files.map((file) => file.path),
			warnings: plan.warnings,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyArchiveRestore(
	input: ArchiveRestoreApplyInput,
	options: ArchiveOptions = {},
): Promise<WorkflowResult<ArchiveRestoreResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		assertArchiveActor(input.actor);
		assertConfirmShape(input.confirm);
		const paths = resolveStoragePaths(input.projectRoot);
		const initialPlan = buildRestorePlan(paths, input);
		if (input.confirm.baseStateHash !== initialPlan.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== initialPlan.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current restore preview");
		}
		return await withProjectLock(
			paths,
			"archive.restore",
			async () => {
				const plan = buildRestorePlan(paths, input);
				if (
					plan.baseStateHash !== input.confirm.baseStateHash ||
					plan.previewDigest !== input.confirm.previewDigest
				) {
					throw new WorkflowOperationError("CONFLICT", "restore target changed before apply");
				}
				const nowRaw = clock.now();
				const parsedNow = Date.parse(nowRaw);
				if (Number.isNaN(parsedNow))
					throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid timestamp");
				const now = new Date(parsedNow).toISOString();
				return await commitRestorePlan(paths, plan, input, now);
			},
			{ clock },
		);
	} catch (error) {
		return archiveFailure<ArchiveRestoreResult>(error);
	}
}

async function commitRestorePlan(
	paths: StoragePaths,
	plan: RestorePlan,
	input: ArchiveRestoreApplyInput,

	now: string,
): Promise<WorkflowResult<ArchiveRestoreResult>> {
	const loaded = loadStateOrThrow(paths);
	if (loaded.stateHash !== plan.baseStateHash) {
		throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state", {
			currentStateHash: loaded.stateHash,
		});
	}
	const located: LocatedPackage = {
		packageDirRel: plan.packageDirRel,
		manifestPath: plan.manifestPath,
		manifestBytes: readBytesAt(paths, plan.manifestPath),
		manifest: plan.manifest,
		manifestSha256: plan.manifestSha256,
		packageHash: plan.packageHash,
	};
	const chain = readChainForWrite(paths);
	const prevHash = chain.events.length > 0 ? chain.events[chain.events.length - 1].eventHash : GENESIS_HASH;
	const seq = chain.events.length + 1;
	const approval = buildApproval(input.confirm, now);
	const restoreReason = (input.reason ?? "").trim() || `restore ${plan.packageId}`;
	const restoreEvent = createRestoreEvent(
		seq,
		now,
		plan.manifest,
		located,
		prevHash,
		input.actor,
		approval,
		restoreReason,
	);
	const appendedLog = `${chain.raw}${JSON.stringify(restoreEvent)}\n`;
	const nextHead = buildHeadFromEvents([...chain.events, restoreEvent], now);

	let nextState: PgStateV1;
	let docWrites: { readonly relativePath: string; readonly content: string }[] = [];
	const removedStubFiles: string[] = [];

	if (plan.memory) {
		nextState = { ...plan.memory.state, updatedAt: now };
		docWrites = [
			{ relativePath: "STATE.md", content: plan.memory.docs[0] },
			{ relativePath: "CONTEXT.md", content: plan.memory.docs[1] },
		];
	} else if (plan.type === "phase") {
		const phaseId = plan.phaseId as string;
		const previousStatus = plan.previousStatus as NodeStatus;
		const node = findNode(loaded.state, phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found in state: ${phaseId}`);
		const reverse = new Map(plan.files.map((file) => [`${plan.packageDirRel}/${file.packagePath}`, file.path]));
		let updated = rewriteStateFileRefs(loaded.state, reverse);
		updated = {
			...updated,
			workflow: {
				...updated.workflow,
				nodes: updated.workflow.nodes.map((item) =>
					item.id === phaseId ? { ...item, status: previousStatus } : item,
				),
			},
		};
		updated = appendRecentActivity(
			updated,
			{
				at: now,
				nodeId: phaseId,
				kind: "note",
				summary: `restored phase ${phaseId} from ${plan.packageId}`.slice(0, 280),
				ref: plan.manifestPath,
			},
			now,
		);
		nextState = { ...updated, updatedAt: now };
		validateStateCandidate(nextState, "phase restore state candidate");
		removedStubFiles.push(...plan.removedStubFiles);
		docWrites = planDocWrites(
			paths,
			loaded.state,
			nextState,
			`- restored phase package ${plan.packageId}: ${plan.manifestPath} at ${now}`,
			true,
		);
	} else if (plan.type === "records") {
		const reverse = new Map(plan.files.map((file) => [`${plan.packageDirRel}/${file.packagePath}`, file.path]));
		let updated = rewriteStateFileRefs(loaded.state, reverse);
		updated = appendRecentActivity(
			updated,
			{
				at: now,
				kind: "note",
				summary: `restored records ${plan.packageId}`.slice(0, 280),
				ref: plan.manifestPath,
			},
			now,
		);
		nextState = { ...updated, updatedAt: now };
		validateStateCandidate(nextState, "records restore state candidate");
		docWrites = planDocWrites(
			paths,
			loaded.state,
			nextState,
			`- restored records package ${plan.packageId}: ${plan.manifestPath} at ${now}`,
			true,
		);
	} else {
		const contextContent = buildHistoryContentAfterRestore(plan, plan.packageId, plan.manifestPath, now);
		const updated = appendRecentActivity(
			loaded.state,
			{
				at: now,
				kind: "note",
				summary: `restored history ${plan.packageId}`.slice(0, 280),
				ref: plan.manifestPath,
			},
			now,
		);
		nextState = { ...updated, updatedAt: now };
		validateStateCandidate(nextState, "history restore state candidate");
		docWrites = [{ relativePath: "CONTEXT.md", content: contextContent }];
	}

	const targets: ArchiveTargets = Object.create(null);
	if (!plan.memory && plan.type !== "history") for (const file of plan.files) targets[file.path] = file.bytes;
	for (const stub of removedStubFiles) targets[stub] = null;
	for (const write of docWrites) targets[write.relativePath] = write.content;
	targets[ARCHIVE_LOG_RELATIVE] = appendedLog;
	targets[ARCHIVE_HEAD_RELATIVE] = formatJson(nextHead);
	const {
		stateHash: committedStateHash,
		backupRef,
		fileBackupRef,
	} = await publishArchive(
		paths,
		targets,
		nextState,
		plan.baseStateHash,
		input.actor,
		"archive.restore",
		plan.packageDirRel,
	);
	return okCommitted<ArchiveRestoreResult>({
		action: "restore",
		packageId: plan.packageId,
		type: plan.type,
		restoredPaths: plan.files.map((file) => file.path),
		removedStub: removedStubFiles.length > 0,
		removedStubFiles,
		logSeq: seq,
		headUpdated: true,
		stateHash: committedStateHash,
		...(backupRef ? { backupRef } : {}),
		...(fileBackupRef ? { fileBackupRef } : {}),
	});
}
