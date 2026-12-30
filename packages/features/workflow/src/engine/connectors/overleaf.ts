// Overleaf host connector engine (0.0.11 W10.2).
//
// Scope: bind/status/unbind/diff/push/pull only. All network/credential access
// is behind the host-injected OverleafTransportPort; this module only reads and
// writes local manuscript files under a safe project-relative localRoot
// (default project/), non-sensitive binding metadata under
// state/.workflow/connectors/overleaf-binding.json, and recoverable backups
// under <localRoot>/backup/overleaf-<stamp>/.
//
// Safety rules: default disabled; missing/disabled port fails closed for
// remote operations; preview is read-only; apply requires an explicit
// confirmation digest; push/pull re-fetch the remote snapshot before writing,
// back up local files before overwrite, verify readback bytes/sha256, and only
// update per-file baselines for verified files. Conflicts stop affected writes
// with zero manuscript/baseline changes. Port failures/aborts return outcome
// "unknown", never auto-retry, and never update baselines. Credentials never
// enter bindings, logs, backups, or results.

import { dirname, join } from "node:path";
import {
	hasLegacyOverleafFields,
	isPortDisabled,
	normalizeOverleafProjectId,
	OVERLEAF_LEGACY_HINT,
	type OverleafBaselineV1,
	type OverleafBindingV1,
	type OverleafFileEncoding,
	type OverleafRemoteFile,
	type OverleafRemoteSnapshot,
	type OverleafTransportPort,
} from "../contracts/connectors.ts";
import {
	type ClockPort,
	type WorkflowError,
	type WorkflowErrorCode,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	unlinkSync,
} from "../files.ts";
import { fail, failFromError, failResult, okCommitted, okRead } from "../result.ts";
import { computeDigest, createDefaultClock } from "../state/owner.ts";
import {
	ensurePrivateDir,
	formatJson,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";
import { CONTROL_CHAR_PATTERN, isRecord, projectRootReal, sha256Prefixed } from "./common.ts";

export const OVERLEAF_BINDING_RELATIVE_PATH = "state/.workflow/connectors/overleaf-binding.json";

export const OVERLEAF_BINDING_SCHEMA_VERSION = "pg-overleaf-binding-1" as const;

export const OVERLEAF_BACKUP_SCHEMA_VERSION = "pg-overleaf-backup-1" as const;

export const OVERLEAF_DEFAULT_LOCAL_ROOT = "project" as const;

const MAX_BINDING_BYTES = 1_048_576;

const MAX_FILES = 1024;

const MAX_FILE_BYTES = 16 * 1024 * 1024;

const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const MAX_PATH_LENGTH = 500;

const MAX_REVISION_LENGTH = 256;

const MAX_OLIGNORE_BYTES = 65_536;

const MAX_BASELINE_FILES = 1024;

const SECRET_KEY_PATTERN = /cookie|token|password|passwd|secret|privatekey|private_key|session/i;

const CREDENTIAL_TEXT_PATTERN =
	/(?:authorization|bearer|cookie|set-cookie|password|passwd|passcode|secret|token|credential|credentials|oauth|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|auth[_-]?token)/i;

const CREDENTIAL_ASSIGN_PATTERN =
	/(?:^|[\s?&;:,=/'"`(])(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|cookie|session|api[_-]?key|apikey|key)\s*[:=])/i;

const API_KEY_LIKE_PATTERN =
	/(?:\bsk-[A-Za-z0-9_-]{3,}|\b(?:ghp|gho|ghu|ghs|github_pat|AKIA|ASIA)[A-Za-z0-9_]{6,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/i;

const USERINFO_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;

const USERINFO_BARE_PATTERN = /[^\s@/:]+:[^\s@/]+@[A-Za-z0-9.-]+/;

const LOCAL_PATH_MATERIAL_PATTERN =
	/(?:\/(?:home|Users|tmp|var|etc|mnt|opt|private|root|workspace|data|srv)\/|~[\\/]|[A-Za-z]:[\\/]|file:\/\/|(?:^|[\s?&;:,=/'"`(])(?:project|PhysGo|state|phases|records|references|work)\/|\.(?:tex|bib|aux|log|csv|json|npz|npy|py|ipynb|md|txt|docx?|xlsx?)\b)/i;

const LOCAL_ROOT_FORBIDDEN_FIRST_SEGMENTS = new Set(["state"]);

const DEFAULT_EXCLUDED_DIRS = new Set(["build", "backup"]);

const DEFAULT_AUX_EXTENSIONS = [
	".aux",
	".bbl",
	".blg",
	".fdb_latexmk",
	".fls",
	".log",
	".out",
	".synctex.gz",
	".toc",
	".lof",
	".lot",
	".bcf",
	".run.xml",
	".nav",
	".snm",
	".vrb",
	".xdv",
	".dvi",
];

export const OVERLEAF_DIFF_STATES = [
	"same",
	"local_only",
	"remote_only",
	"local_changed",
	"remote_changed",
	"both_changed_conflict",
	"missing_baseline_conflict",
	"ignored",
] as const;

export type OverleafDiffState = (typeof OVERLEAF_DIFF_STATES)[number];

export const OVERLEAF_ACTIONS = ["status", "bind", "unbind", "push", "pull", "diff"] as const;

export type OverleafAction = (typeof OVERLEAF_ACTIONS)[number];

export interface OverleafConfigLike {
	readonly enabled: boolean;
	readonly projectId?: string;
	readonly legacyConfig?: boolean;
	readonly legacyProfile?: boolean;
	readonly label?: string;
}

export interface OverleafBindingSummary {
	readonly exists: boolean;
	readonly bound: boolean;
	readonly projectId: string | null;
	readonly label?: string;
	readonly localRoot: string | null;
	readonly baselineHash: string | null;
	/** Per-file baseline when available (paths relative to localRoot). */
	readonly baseline?: {
		readonly files: Readonly<Record<string, string>>;
		readonly revision?: string;
	};
	readonly boundAt: string | null;
	readonly bindingPath: string;
	readonly bindingFileHash: string | null;
}

export type OverleafStatusResult = OverleafBindingSummary & ReturnType<typeof overleafReadiness>;

interface BindingState {
	readonly exists: boolean;
	readonly binding: OverleafBindingV1 | null;
	readonly rawText: string | null;
	readonly fileHash: string | null;
	readonly summary: OverleafBindingSummary;
}

export interface OverleafBaseInput {
	readonly projectRoot?: string;
	readonly storagePaths?: StoragePaths;
	readonly config?: OverleafConfigLike;
	readonly port?: OverleafTransportPort;
	readonly clock?: ClockPort;
}

export interface OverleafConfirmBinding {
	readonly previewDigest: string;
	/** Alias of bindingFileHash (generic ConfirmBinding compatibility). */
	readonly baseStateHash?: string | null;
	readonly bindingFileHash?: string | null;
}

export interface OverleafGrantInvalidation {
	readonly reason: "bind" | "rebind" | "refresh" | "unbind";
	readonly projectId: string;
	readonly localRoot: string;
	readonly previousProjectId?: string;
	readonly previousLocalRoot?: string;
	readonly previousBaselineHash?: string | null;
}

export type OverleafGrantInvalidationHook = (event: OverleafGrantInvalidation) => void | Promise<void>;

export interface OverleafBindInput extends OverleafBaseInput {
	readonly projectId?: string;
	readonly label?: string;
	readonly localRoot?: string;
	readonly rebind?: boolean;
	readonly payload?: Readonly<Record<string, unknown>>;
	readonly invalidateGrant?: OverleafGrantInvalidationHook;
}

export interface OverleafUnbindInput extends OverleafBaseInput {
	readonly projectId?: string;
	readonly payload?: Readonly<Record<string, unknown>>;
	readonly invalidateGrant?: OverleafGrantInvalidationHook;
}

export interface OverleafPushInput extends OverleafBaseInput {
	readonly projectId?: string;
	/** Optional subset of localRoot-relative paths to push. */
	readonly paths?: readonly string[];
	readonly payload?: Readonly<Record<string, unknown>>;
}

export interface OverleafPullInput extends OverleafBaseInput {
	readonly projectId?: string;
	/** Optional subset of localRoot-relative paths to pull. */
	readonly paths?: readonly string[];
	readonly payload?: Readonly<Record<string, unknown>>;
}

export interface OverleafDiffEntry {
	readonly path: string;
	readonly state: OverleafDiffState;
	readonly localSha256: string | null;
	readonly remoteSha256: string | null;
	readonly baselineSha256: string | null;
	readonly localChanged: boolean;
	readonly remoteChanged: boolean;
	readonly conflict: boolean;
}

export interface OverleafDiffResult {
	readonly entries: readonly OverleafDiffEntry[];
	readonly byState: Readonly<Record<OverleafDiffState, readonly string[]>>;
	readonly conflicts: readonly OverleafDiffEntry[];
	readonly hasConflicts: boolean;
	readonly changed: readonly OverleafDiffEntry[];
}

export interface OverleafLocalFileInfo {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly encoding: OverleafFileEncoding;
}

export interface OverleafPreview {
	readonly connector: "overleaf";
	readonly action: "bind" | "unbind" | "push" | "pull" | "diff";
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly bindingFileHash: string | null;
	readonly binding: OverleafBindingSummary;
	readonly summary: string;
	readonly changed: boolean;
	readonly applyable: boolean;
	readonly projectId?: string | null;
	readonly localRoot?: string;
	readonly diff?: OverleafDiffResult;
	readonly conflicts?: readonly OverleafDiffEntry[];
	readonly targetFiles?: readonly string[];
	readonly local?: {
		readonly hash: string;
		readonly fileCount: number;
		readonly files: readonly OverleafLocalFileInfo[];
	};
	readonly remote?:
		| {
				readonly projectId: string;
				readonly revision: string;
				readonly hash: string;
				readonly fileCount: number;
		  }
		| {
				readonly available: false;
				readonly status: "unavailable";
				readonly reason: string;
		  };
	readonly nextBinding?: OverleafBindingV1;
	readonly createFolder?: boolean;
	readonly warnings: readonly string[];
}

export interface OverleafBackupInfo {
	readonly relativePath: string;
	readonly manifestRelativePath: string;
	readonly files: readonly {
		readonly path: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly backupPath: string;
	}[];
	readonly remoteConflicts?: readonly {
		readonly path: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly backupPath: string;
		readonly state: string;
	}[];
	/** Old remote bytes overwritten by push (recoverable comparison copy). */
	readonly priorRemote?: readonly {
		readonly path: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly backupPath: string;
		readonly state: string;
	}[];
}

interface NormalizedRemoteFile {
	readonly path: string;
	readonly content: string;
	readonly sha256: string;
	readonly encoding: OverleafFileEncoding;
	readonly bytes: Buffer;
}

interface NormalizedRemoteSnapshot {
	readonly projectId: string;
	readonly revision: string;
	readonly files: readonly NormalizedRemoteFile[];
	readonly hash: string;
	readonly byPath: ReadonlyMap<string, NormalizedRemoteFile>;
}

interface LocalFile {
	readonly path: string;
	readonly bytes: Buffer;
	readonly sha256: string;
	readonly size: number;
}

interface LocalSnapshot {
	readonly files: readonly LocalFile[];
	readonly byPath: ReadonlyMap<string, LocalFile>;
	readonly hash: string;
	readonly ignoredPaths: readonly string[];
	readonly localRootAbs: string;
	readonly projectRootReal: string;
	readonly ignoreMatcher: IgnoreMatcher;
}

interface IgnoreRule {
	readonly negate: boolean;
	readonly directoryOnly: boolean;
	readonly test: (relativePath: string) => boolean;
}

interface IgnoreMatcher {
	isIgnored(relativePath: string, isDirectory: boolean): boolean;
}

// ---------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------

function normalizeSha256(value: string): string | null {
	if (/^sha256:[0-9a-f]{64}$/.test(value)) return value;
	if (/^[0-9a-f]{64}$/.test(value)) return `sha256:${value}`;
	return null;
}

function requireSha256Value(value: unknown, label: string, code: WorkflowErrorCode = "SCHEMA_INVALID"): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError(code, `${label} must be a sha256 string`);
	}
	const normalized = normalizeSha256(value);
	if (normalized === null) {
		throw new WorkflowOperationError(code, `${label} is not a valid sha256`);
	}
	return normalized;
}

function validateBoundAt(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > 64 ||
		CONTROL_CHAR_PATTERN.test(value) ||
		Number.isNaN(Date.parse(value))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf binding boundAt is invalid");
	}
	return value;
}

function validateLocalRootString(value: unknown, code: WorkflowErrorCode = "PATH_DENIED"): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new WorkflowOperationError(code, "overleaf localRoot must be a non-empty relative path");
	}
	if (value.length > MAX_PATH_LENGTH || CONTROL_CHAR_PATTERN.test(value)) {
		throw new WorkflowOperationError(code, "overleaf localRoot is too long or contains control characters");
	}
	let safe: string;
	try {
		safe = sanitizeRelativePath(value);
	} catch (error) {
		throw new WorkflowOperationError(
			code,
			`overleaf localRoot rejected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const segments = safe.split("/");
	if (segments.some((segment) => segment.startsWith("."))) {
		throw new WorkflowOperationError(code, "overleaf localRoot must not contain hidden segments");
	}
	if (LOCAL_ROOT_FORBIDDEN_FIRST_SEGMENTS.has(segments[0] ?? "")) {
		throw new WorkflowOperationError(code, "overleaf localRoot must not point into workflow state");
	}
	return safe;
}

function validateRelativeFilePath(value: string, label: string): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_PATH_LENGTH ||
		CONTROL_CHAR_PATTERN.test(value)
	) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} is not a safe relative path`);
	}
	let safe: string;
	try {
		safe = sanitizeRelativePath(value);
	} catch (error) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`${label} rejected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return safe;
}

function decodeScreenedBindingText(value: string): string | null {
	let current = value;
	for (let index = 0; index < 3; index += 1) {
		let next: string;
		try {
			next = decodeURIComponent(current);
		} catch {
			return null;
		}
		if (next === current) break;
		current = next;
	}
	if (/%[0-9a-fA-F]{2}/.test(current)) return null;
	return current;
}

function containsCredentialMaterial(text: string): boolean {
	return (
		CREDENTIAL_TEXT_PATTERN.test(text) ||
		CREDENTIAL_ASSIGN_PATTERN.test(text) ||
		API_KEY_LIKE_PATTERN.test(text) ||
		USERINFO_URL_PATTERN.test(text)
	);
}

function assertSafeBindingLabelValue(value: string, code: WorkflowErrorCode): void {
	if (value.length > 200 || CONTROL_CHAR_PATTERN.test(value)) {
		throw new WorkflowOperationError(code, "overleaf binding label is invalid");
	}
	const decoded = decodeScreenedBindingText(value);
	if (decoded === null || decoded.includes("\\") || CONTROL_CHAR_PATTERN.test(decoded)) {
		throw new WorkflowOperationError(code, "overleaf binding label is invalid");
	}
	for (const text of new Set([value, decoded])) {
		if (
			containsCredentialMaterial(text) ||
			USERINFO_BARE_PATTERN.test(text) ||
			LOCAL_PATH_MATERIAL_PATTERN.test(text)
		) {
			throw new WorkflowOperationError(code, "overleaf binding label is invalid");
		}
	}
	if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(decoded)) {
		throw new WorkflowOperationError(code, "overleaf binding label is invalid");
	}
}

function rejectSecretPayloadFields(payload: Record<string, unknown>, label: string): void {
	for (const key of Object.keys(payload)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain credential fields like ${key}`);
		}
	}
}

function isWithinRoot(rootReal: string, candidate: string, sep: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

function isLinkRefusalError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /link|symlink|special file/i.test(message);
}

// ---------------------------------------------------------------------------
// Baseline / binding validation and state
// ---------------------------------------------------------------------------

function manifestHashOfFiles(files: Readonly<Record<string, string>>): string {
	const lines = Object.keys(files)
		.sort()
		.map((path) => `${path}\u0000${normalizeSha256(files[path] ?? "") ?? files[path] ?? ""}`)
		.join("\n");
	return sha256Prefixed(lines);
}

export function overleafBaselineHash(files: Readonly<Record<string, string>>): string {
	return manifestHashOfFiles(files);
}

function validateBaselineRecord(value: unknown): OverleafBaselineV1 {
	if (!isRecord(value)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf baseline must be an object");
	}
	const allowed = new Set(["files", "revision"]);
	for (const key of Object.keys(value)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf baseline must not store credentials/secrets");
		}
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `unknown field in overleaf baseline: ${key}`);
		}
	}
	if (!isRecord(value.files)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf baseline.files must be an object");
	}
	const entries = Object.entries(value.files);
	if (entries.length > MAX_BASELINE_FILES) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf baseline.files exceeds maximum entries");
	}
	const files: Record<string, string> = {};
	for (const [rawPath, rawHash] of entries) {
		const path = validateRelativeFilePath(rawPath, "overleaf baseline file path");
		files[path] = requireSha256Value(rawHash, `overleaf baseline hash for ${path}`);
	}
	let revision: string | undefined;
	if (value.revision !== undefined) {
		if (
			typeof value.revision !== "string" ||
			value.revision.length === 0 ||
			value.revision.length > MAX_REVISION_LENGTH ||
			CONTROL_CHAR_PATTERN.test(value.revision)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf baseline revision is invalid");
		}
		revision = value.revision;
	}
	return { files, ...(revision !== undefined ? { revision } : {}) };
}

export function resolveBindingBaseline(binding: OverleafBindingV1): OverleafBaselineV1 {
	if (binding.baseline) {
		const files: Record<string, string> = {};
		for (const [path, hash] of Object.entries(binding.baseline.files)) {
			files[path] = normalizeSha256(hash) ?? hash;
		}
		return { files, ...(binding.baseline.revision !== undefined ? { revision: binding.baseline.revision } : {}) };
	}
	if (binding.baselineHash && binding.localRoot === OVERLEAF_DEFAULT_LOCAL_ROOT) {
		// Legacy single-hash binding compatibility: derive the default project
		// single-file baseline for main.tex. Mismatched hashes fail closed via diff.
		return { files: { "main.tex": normalizeSha256(binding.baselineHash) ?? binding.baselineHash } };
	}
	return { files: {} };
}

function validateBindingRecord(value: unknown): OverleafBindingV1 {
	if (!isRecord(value)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf binding record must be an object");
	}
	const projectId = normalizeOverleafProjectId(value.projectId);
	if (Object.keys(value).some((key) => SECRET_KEY_PATTERN.test(key)))
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf binding must not store credentials/secrets");
	if (!projectId || hasLegacyOverleafFields(value)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", OVERLEAF_LEGACY_HINT, {
			reason: "legacy_binding",
			remoteVerified: false,
		});
	}
	const allowedKeys = new Set([
		"schemaVersion",
		"projectId",
		"label",
		"localRoot",
		"baselineHash",
		"baseline",
		"boundAt",
	]);
	for (const key of Object.keys(value)) {
		if (!allowedKeys.has(key)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `unknown field in overleaf binding record: ${key}`);
		}
	}
	if (value.schemaVersion !== OVERLEAF_BINDING_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "unsupported overleaf binding schemaVersion");
	}
	const rawLocalRoot = value.localRoot === undefined ? OVERLEAF_DEFAULT_LOCAL_ROOT : value.localRoot;
	const localRoot = validateLocalRootString(rawLocalRoot, "SCHEMA_INVALID");
	let baseline: OverleafBaselineV1 | undefined;
	if (value.baseline !== undefined) {
		baseline = validateBaselineRecord(value.baseline);
	}
	let baselineHash: string | undefined;
	if (value.baselineHash !== undefined) {
		baselineHash = requireSha256Value(value.baselineHash, "overleaf binding baselineHash");
	}
	if (baseline === undefined && baselineHash === undefined) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"overleaf binding must contain baseline or legacy baselineHash",
		);
	}
	const boundAt = validateBoundAt(value.boundAt);
	if (value.label !== undefined) {
		if (typeof value.label !== "string") {
			throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf binding label is invalid");
		}
		assertSafeBindingLabelValue(value.label, "SCHEMA_INVALID");
	}
	return {
		schemaVersion: OVERLEAF_BINDING_SCHEMA_VERSION,
		projectId,
		...(typeof value.label === "string" ? { label: value.label } : {}),
		localRoot,
		...(baseline !== undefined ? { baseline } : {}),
		...(baselineHash !== undefined ? { baselineHash } : {}),
		boundAt,
	};
}

function emptyBindingSummary(): OverleafBindingSummary {
	return {
		exists: false,
		bound: false,
		projectId: null,
		localRoot: null,
		baselineHash: null,
		boundAt: null,
		bindingPath: OVERLEAF_BINDING_RELATIVE_PATH,
		bindingFileHash: null,
	};
}

function summaryFromBinding(binding: OverleafBindingV1, fileHash: string): OverleafBindingSummary {
	const baseline = resolveBindingBaseline(binding);
	const baselineHash = binding.baselineHash ?? manifestHashOfFiles(baseline.files);
	return {
		exists: true,
		bound: true,
		projectId: binding.projectId,
		...(binding.label !== undefined ? { label: binding.label } : {}),
		localRoot: binding.localRoot,
		baselineHash,
		baseline: {
			files: { ...baseline.files },
			...(baseline.revision !== undefined ? { revision: baseline.revision } : {}),
		},
		boundAt: binding.boundAt,
		bindingPath: OVERLEAF_BINDING_RELATIVE_PATH,
		bindingFileHash: fileHash,
	};
}

function assertLocalRootTraversalSafe(
	paths: StoragePaths,
	localRoot: string,
	requireDirectory: boolean,
): { readonly absolutePath: string; readonly rootReal: string; readonly exists: boolean } {
	const rootReal = projectRootReal(paths.projectRoot);
	const segments = localRoot.split("/");
	let cursor = rootReal;
	let exists = true;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index]!;
		cursor = join(cursor, segment);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(cursor);
		} catch (error) {
			if (isLinkRefusalError(error)) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`overleaf localRoot must not traverse symlinks: ${localRoot}`,
					{
						reason: "local_root_symlink_denied",
						localRoot,
					},
				);
			}
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				exists = false;
				if (requireDirectory) {
					throw new WorkflowOperationError("NOT_FOUND", `overleaf localRoot does not exist: ${localRoot}`, {
						localRoot,
					});
				}
				break;
			}
			throw new WorkflowOperationError(
				"IO_FAILED",
				`failed to inspect overleaf localRoot: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`overleaf localRoot must not traverse symlinks: ${localRoot}`,
				{
					reason: "local_root_symlink_denied",
					localRoot,
				},
			);
		}
		const real = realpathSync(cursor);
		if (!isWithinRoot(rootReal, real, "/")) {
			throw new WorkflowOperationError("PATH_DENIED", `overleaf localRoot escapes project root: ${localRoot}`, {
				reason: "local_root_escape_denied",
				localRoot,
			});
		}
		const last = index === segments.length - 1;
		if (!last && !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `overleaf localRoot parent is not a directory: ${localRoot}`);
		}
		if (last && requireDirectory && !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `overleaf localRoot is not a directory: ${localRoot}`);
		}
	}
	return { absolutePath: join(rootReal, ...segments), rootReal, exists };
}

function readBindingState(paths: StoragePaths): BindingState {
	const inspected = inspectSafeFileForBinding(paths);
	if (!inspected.exists) {
		return {
			exists: false,
			binding: null,
			rawText: null,
			fileHash: null,
			summary: emptyBindingSummary(),
		};
	}
	let raw: string;
	try {
		raw = readFileSync(inspected.absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read overleaf binding: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (raw.length > MAX_BINDING_BYTES) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "overleaf binding file exceeds maximum size");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", "Overleaf binding file is not valid JSON.");
	}
	const binding = validateBindingRecord(parsed);
	assertLocalRootTraversalSafe(paths, binding.localRoot, false);
	const fileHash = sha256Prefixed(raw);
	return {
		exists: true,
		binding,
		rawText: raw,
		fileHash,
		summary: summaryFromBinding(binding, fileHash),
	};
}

function inspectSafeFileForBinding(paths: StoragePaths): {
	readonly absolutePath: string;
	readonly exists: boolean;
} {
	const rootReal = projectRootReal(paths.projectRoot);
	const relativeSafe = sanitizeRelativePath(OVERLEAF_BINDING_RELATIVE_PATH);
	const segments = relativeSafe.split("/");
	let cursor = rootReal;
	let exists = true;
	for (let index = 0; index < segments.length; index += 1) {
		cursor = join(cursor, segments[index]!);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(cursor);
		} catch (error) {
			if (isLinkRefusalError(error)) {
				throw new WorkflowOperationError("PATH_DENIED", "overleaf binding path must not traverse symlinks", {
					reason: "binding_symlink_denied",
				});
			}
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				exists = false;
				break;
			}
			throw new WorkflowOperationError(
				"IO_FAILED",
				`failed to inspect overleaf binding path: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "overleaf binding path must not traverse symlinks", {
				reason: "binding_symlink_denied",
			});
		}
		if (index < segments.length - 1 && !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "overleaf binding parent is not a directory");
		}
		if (index === segments.length - 1 && !stats.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", "overleaf binding must be a regular file");
		}
	}
	return { absolutePath: join(rootReal, ...segments), exists };
}

// ---------------------------------------------------------------------------
// Ignore rules and local file scope
// ---------------------------------------------------------------------------

function escapeRegExpChar(ch: string): string {
	return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function compileGlob(pattern: string, mode: "full" | "basename"): RegExp {
	let out = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const ch = pattern[index]!;
		if (ch === "*") {
			if (pattern[index + 1] === "*") {
				while (pattern[index + 1] === "*") index += 1;
				if (pattern[index + 1] === "/") {
					index += 1;
					out += "(?:.*/)?";
				} else {
					out += ".*";
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else if (ch === "[") {
			const close = pattern.indexOf("]", index + 1);
			if (close > index + 1) {
				const body = pattern.slice(index + 1, close);
				out += `[${body.replace(/\\/g, "\\\\")}]`;
				index = close;
			} else {
				out += "\\[";
			}
		} else {
			out += escapeRegExpChar(ch);
		}
	}
	return mode === "full" ? new RegExp(`^${out}$`) : new RegExp(`(?:^|/)${out}$`);
}

function parseOlignoreRules(localRoot: string, localRootAbs: string): IgnoreRule[] {
	const ignorePath = join(localRootAbs, ".olignore");
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(ignorePath);
	} catch (error) {
		if (isLinkRefusalError(error)) {
			throw new WorkflowOperationError("PATH_DENIED", "overleaf .olignore must not be a symlink", {
				path: `${localRoot}/.olignore`,
			});
		}
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect .olignore: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "overleaf .olignore must not be a symlink", {
			path: `${localRoot}/.olignore`,
		});
	}
	if (!stats.isFile() || stats.size > MAX_OLIGNORE_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", "overleaf .olignore must be a bounded regular file");
	}
	const text = readFileSync(ignorePath, "utf8") as string;
	const rules: IgnoreRule[] = [];
	for (const rawLine of text.split("\n")) {
		let line = rawLine.replace(/\r$/, "").trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		let negate = false;
		if (line.startsWith("!")) {
			negate = true;
			line = line.slice(1).trim();
			if (line.length === 0) continue;
		}
		if (line.length > 500) {
			throw new WorkflowOperationError("INVALID_INPUT", "overleaf .olignore pattern exceeds 500 chars");
		}
		if (line.includes("\\") || CONTROL_CHAR_PATTERN.test(line)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"overleaf .olignore pattern contains unsupported characters",
			);
		}
		const directoryOnly = line.endsWith("/");
		if (directoryOnly) line = line.slice(0, -1);
		const anchored = line.startsWith("/");
		if (anchored) line = line.slice(1);
		if (line.length === 0) continue;
		const hasSlash = line.includes("/");
		if (directoryOnly && !hasSlash && !anchored) {
			const regex = compileGlob(line, "basename");
			rules.push({
				negate,
				directoryOnly,
				test: (relativePath) => {
					const segments = relativePath.split("/");
					const dirSegments = segments.length > 1 ? segments.slice(0, -1) : segments;
					return dirSegments.some((segment) => regex.test(segment));
				},
			});
		} else if (hasSlash || anchored || directoryOnly) {
			const regex = compileGlob(line, "full");
			rules.push({
				negate,
				directoryOnly,
				test: (relativePath) => regex.test(relativePath) || relativePath.startsWith(`${line}/`),
			});
		} else {
			const regex = compileGlob(line, "basename");
			rules.push({ negate, directoryOnly, test: (relativePath) => regex.test(relativePath) });
		}
	}
	return rules;
}

function isBuiltinIgnored(relativePath: string, isDirectory: boolean): boolean {
	const segments = relativePath.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment.startsWith(".")) return true;
		if (DEFAULT_EXCLUDED_DIRS.has(segment.toLowerCase())) return true;
	}
	if (isDirectory) return false;
	const lower = relativePath.toLowerCase();
	return DEFAULT_AUX_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function buildIgnoreMatcher(localRoot: string, localRootAbs: string): IgnoreMatcher {
	const rules = parseOlignoreRules(localRoot, localRootAbs);
	return {
		isIgnored(relativePath: string, isDirectory: boolean): boolean {
			if (isBuiltinIgnored(relativePath, isDirectory)) return true;
			let ignored = false;
			for (const rule of rules) {
				if (rule.directoryOnly && !isDirectory) {
					// Directory-only patterns still apply to files inside that directory.
					if (rule.test(relativePath)) ignored = !rule.negate;
					continue;
				}
				if (rule.test(relativePath)) ignored = !rule.negate;
			}
			return ignored;
		},
	};
}

function localFileEncoding(bytes: Buffer): OverleafFileEncoding {
	if (bytes.includes(0)) return "base64";
	const text = bytes.toString("utf8");
	const roundTrip = Buffer.from(text, "utf8");
	return roundTrip.equals(bytes) ? "utf8" : "base64";
}

function encodeFileContent(bytes: Buffer): { readonly encoding: OverleafFileEncoding; readonly content: string } {
	const encoding = localFileEncoding(bytes);
	return {
		encoding,
		content: encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8"),
	};
}

function encodeRemoteFile(file: LocalFile): OverleafRemoteFile {
	const encoded = encodeFileContent(file.bytes);
	return {
		path: file.path,
		content: encoded.content,
		sha256: file.sha256,
		encoding: encoded.encoding,
	};
}

function scanLocalRoot(paths: StoragePaths, localRoot: string): LocalSnapshot {
	const rootInfo = assertLocalRootTraversalSafe(paths, localRoot, true);
	const matcher = buildIgnoreMatcher(localRoot, rootInfo.absolutePath);
	const files: LocalFile[] = [];
	const ignoredPaths: string[] = [];
	let totalBytes = 0;
	const walk = (absoluteDir: string, prefix: string): void => {
		const entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const name = entry.name;
			if (name.includes("\\") || name.includes("\u0000") || CONTROL_CHAR_PATTERN.test(name)) {
				throw new WorkflowOperationError("PATH_DENIED", `unsafe file name under overleaf localRoot: ${name}`);
			}
			const relativePath = prefix.length > 0 ? `${prefix}/${name}` : name;
			if (relativePath.length > MAX_PATH_LENGTH) {
				throw new WorkflowOperationError("INVALID_INPUT", "overleaf file path exceeds maximum length");
			}
			const absolute = join(absoluteDir, name);
			let stats: ReturnType<typeof lstatSync>;
			try {
				stats = lstatSync(absolute);
			} catch (error) {
				if (isLinkRefusalError(error)) {
					throw new WorkflowOperationError("PATH_DENIED", "overleaf localRoot must not contain symlinks", {
						path: relativePath,
					});
				}
				throw error;
			}
			if (stats.isSymbolicLink()) {
				throw new WorkflowOperationError("PATH_DENIED", "overleaf localRoot must not contain symlinks", {
					path: relativePath,
				});
			}
			if (stats.isDirectory()) {
				if (matcher.isIgnored(relativePath, true)) continue;
				walk(absolute, relativePath);
				continue;
			}
			if (!stats.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", "overleaf localRoot contains a non-regular file", {
					path: relativePath,
				});
			}
			if (matcher.isIgnored(relativePath, false)) {
				ignoredPaths.push(relativePath);
				continue;
			}
			if (stats.size > MAX_FILE_BYTES) {
				throw new WorkflowOperationError("INVALID_INPUT", `overleaf file exceeds ${MAX_FILE_BYTES} bytes`, {
					path: relativePath,
				});
			}
			const bytes = Buffer.from(readFileSync(absolute));
			totalBytes += bytes.length;
			if (totalBytes > MAX_TOTAL_BYTES) {
				throw new WorkflowOperationError("INVALID_INPUT", "overleaf localRoot exceeds total sync size limit");
			}
			files.push({
				path: relativePath,
				bytes,
				sha256: sha256Prefixed(bytes),
				size: bytes.length,
			});
			if (files.length > MAX_FILES) {
				throw new WorkflowOperationError("INVALID_INPUT", `overleaf file count exceeds ${MAX_FILES}`);
			}
		}
	};
	walk(rootInfo.absolutePath, "");
	files.sort((a, b) => a.path.localeCompare(b.path));
	ignoredPaths.sort();
	return {
		files,
		byPath: new Map(files.map((file) => [file.path, file])),
		hash: manifestHashOfFiles(Object.fromEntries(files.map((file) => [file.path, file.sha256]))),
		ignoredPaths,
		localRootAbs: rootInfo.absolutePath,
		projectRootReal: rootInfo.rootReal,
		ignoreMatcher: matcher,
	};
}

// ---------------------------------------------------------------------------
// Remote snapshot normalization (utf8/base64 lossless bytes)
// ---------------------------------------------------------------------------

function decodeRemoteContent(content: string, encoding: OverleafFileEncoding, path: string): Buffer {
	if (encoding === "utf8") {
		return Buffer.from(content, "utf8");
	}
	if (content.length === 0) return Buffer.alloc(0);
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
		throw new WorkflowOperationError("IO_FAILED", `overleaf remote base64 content is invalid: ${path}`);
	}
	const bytes = Buffer.from(content, "base64");
	if (bytes.toString("base64") !== content) {
		throw new WorkflowOperationError("IO_FAILED", `overleaf remote base64 content is not canonical: ${path}`);
	}
	return bytes;
}

function normalizeRemoteSnapshot(raw: unknown, expectedProjectId: string): NormalizedRemoteSnapshot {
	if (!isRecord(raw)) {
		throw new WorkflowOperationError("IO_FAILED", "overleaf transport returned an invalid snapshot");
	}
	if (normalizeOverleafProjectId(raw.projectId) !== expectedProjectId) {
		throw new WorkflowOperationError("CONFLICT", "overleaf remote snapshot projectId does not match binding", {
			reason: "project_id_mismatch",
			remoteStatus: "project_id_mismatch",
			remoteVerified: false,
			expectedProjectId,
		});
	}
	if (
		typeof raw.revision !== "string" ||
		raw.revision.length === 0 ||
		raw.revision.length > MAX_REVISION_LENGTH ||
		CONTROL_CHAR_PATTERN.test(raw.revision)
	) {
		throw new WorkflowOperationError("IO_FAILED", "overleaf remote snapshot revision is invalid");
	}
	if (!Array.isArray(raw.files) || raw.files.length > MAX_FILES) {
		throw new WorkflowOperationError("IO_FAILED", "overleaf remote snapshot files must be a bounded array");
	}
	const seen = new Set<string>();
	const files: NormalizedRemoteFile[] = [];
	let totalBytes = 0;
	for (const item of raw.files) {
		if (!isRecord(item)) {
			throw new WorkflowOperationError("IO_FAILED", "overleaf remote file entry must be an object");
		}
		if (typeof item.path !== "string") {
			throw new WorkflowOperationError("PATH_DENIED", "overleaf remote file path must be a string");
		}
		const path = validateRelativeFilePath(item.path, "overleaf remote file path");
		if (seen.has(path)) {
			throw new WorkflowOperationError("CONFLICT", `duplicate overleaf remote file path: ${path}`);
		}
		seen.add(path);
		if (typeof item.content !== "string") {
			throw new WorkflowOperationError("IO_FAILED", `overleaf remote file content must be a string: ${path}`);
		}
		const encodingRaw = item.encoding === undefined ? "utf8" : item.encoding;
		if (encodingRaw !== "utf8" && encodingRaw !== "base64") {
			throw new WorkflowOperationError("IO_FAILED", `overleaf remote file encoding is invalid: ${path}`);
		}
		const encoding = encodingRaw as OverleafFileEncoding;
		const bytes = decodeRemoteContent(item.content, encoding, path);
		if (bytes.length > MAX_FILE_BYTES) {
			throw new WorkflowOperationError("INVALID_INPUT", `overleaf remote file exceeds size limit: ${path}`);
		}
		totalBytes += bytes.length;
		if (totalBytes > MAX_TOTAL_BYTES) {
			throw new WorkflowOperationError("INVALID_INPUT", "overleaf remote snapshot exceeds total size limit");
		}
		const actual = sha256Prefixed(bytes);
		const declared = requireSha256Value(item.sha256, `overleaf remote file sha256 for ${path}`, "IO_FAILED");
		if (declared !== actual) {
			throw new WorkflowOperationError("CONFLICT", `overleaf remote file hash mismatch: ${path}`, {
				reason: "remote_file_hash_mismatch",
				path,
				expected: declared,
				actual,
			});
		}
		files.push({ path, content: item.content, sha256: actual, encoding, bytes });
	}
	files.sort((a, b) => a.path.localeCompare(b.path));
	return {
		projectId: expectedProjectId,
		revision: raw.revision,
		files,
		hash: manifestHashOfFiles(Object.fromEntries(files.map((file) => [file.path, file.sha256]))),
		byPath: new Map(files.map((file) => [file.path, file])),
	};
}

// Only stable categories cross the host boundary. Host messages and warnings
// may include response fragments and must never enter tool output or backups.
function transportError(error?: WorkflowError): WorkflowError {
	const reason = typeof error?.details?.reason === "string" ? error.details.reason.replace(/^overleaf_/, "") : "";
	const diagnostic = (code: WorkflowErrorCode, reason: string, message: string): WorkflowError => ({
		code,
		message,
		details: { connector: "overleaf", reason, remoteStatus: reason, remoteVerified: false },
	});
	switch (reason) {
		case "auth_invalid":
			return diagnostic(
				"UNAUTHORIZED",
				reason,
				"Overleaf client profile is invalid or not private. Check sign-in in the trusted client.",
			);
		case "auth_missing":
			return diagnostic(
				"UNAUTHORIZED",
				reason,
				"No usable Overleaf sign-in for this profile. Authenticate in the trusted client, then reopen /overleaf to verify access. Rebinding cannot sign you in.",
			);
		case "auth_expired":
			return diagnostic(
				"UNAUTHORIZED",
				reason,
				"Overleaf sign-in expired. Authenticate in the trusted client, then reopen /overleaf to verify access.",
			);
		case "permission_denied":
			return diagnostic("UNAUTHORIZED", reason, "Overleaf access denied. Check access to the exact project ID.");
		case "network_error":
			return diagnostic("IO_FAILED", reason, "Overleaf network failure. The remote result is unverified.");
		case "project_id_mismatch":
			return diagnostic("CONFLICT", reason, "Overleaf project ID mismatch. Check the project binding.");
		case "unsupported":
			return diagnostic("DISABLED", reason, "The Overleaf host does not support this operation.");
	}
	if (error?.code === "CONFLICT")
		return diagnostic(
			"CONFLICT",
			"revision_conflict",
			"Overleaf revision conflict. Refresh the diff before proceeding.",
		);
	if (error?.code === "DISABLED")
		return diagnostic("DISABLED", "connector_port_unavailable", "Overleaf transport unavailable or offline.");
	if (error?.code === "UNAUTHORIZED" || error?.code === "PATH_DENIED")
		return diagnostic(error.code, "permission_denied", "Overleaf access denied.");
	return diagnostic("IO_FAILED", "transport_error", "Overleaf transport failed. Remote state is unverified.");
}

async function fetchRemoteSnapshot(
	port: OverleafTransportPort,
	projectId: string,
): Promise<WorkflowResult<NormalizedRemoteSnapshot>> {
	let raw: WorkflowResult<OverleafRemoteSnapshot>;
	try {
		raw = await port.fetchSnapshot({ projectId });
	} catch {
		return failResult(transportError());
	}
	if (!raw || raw.ok !== true) return failResult(transportError(raw?.error));
	try {
		return okRead(normalizeRemoteSnapshot(raw.data, projectId));
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Pure per-file diff
// ---------------------------------------------------------------------------

export interface OverleafFileHashInput {
	readonly path: string;
	readonly sha256: string;
}

type FileListInput = readonly OverleafFileHashInput[] | Readonly<Record<string, string>> | ReadonlyMap<string, string>;

type BaselineInput =
	| OverleafBaselineV1
	| { readonly files?: Readonly<Record<string, string>> }
	| Readonly<Record<string, string>>
	| null
	| undefined;

function fileInputToMap(input: FileListInput | null | undefined): Map<string, string> {
	const out = new Map<string, string>();
	if (input === null || input === undefined) return out;
	if (Array.isArray(input)) {
		for (const item of input as readonly OverleafFileHashInput[]) {
			if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string") continue;
			out.set(item.path, normalizeSha256(item.sha256) ?? item.sha256);
		}
		return out;
	}
	if (input instanceof Map) {
		for (const [path, hash] of input) {
			if (typeof path === "string" && typeof hash === "string") out.set(path, normalizeSha256(hash) ?? hash);
		}
		return out;
	}
	if (typeof input === "object") {
		for (const [path, hash] of Object.entries(input as Readonly<Record<string, string>>)) {
			if (typeof hash === "string") out.set(path, normalizeSha256(hash) ?? hash);
		}
	}
	return out;
}

function baselineInputToMap(baseline: BaselineInput): Map<string, string> {
	if (baseline === null || baseline === undefined) return new Map();
	if (typeof baseline === "object" && isRecord(baseline) && "files" in baseline && isRecord(baseline.files)) {
		return fileInputToMap(baseline.files as Readonly<Record<string, string>>);
	}
	if (typeof baseline === "object") {
		return fileInputToMap(baseline as Readonly<Record<string, string>>);
	}
	return new Map();
}

function ignoredSetOf(
	options:
		| {
				readonly ignored?:
					| readonly string[]
					| ReadonlySet<string>
					| ((path: string) => boolean)
					| { readonly paths?: readonly string[]; readonly isIgnored?: (path: string) => boolean };
		  }
		| undefined,
): (path: string) => boolean {
	const ignored = options?.ignored;
	if (ignored === undefined) return () => false;
	if (typeof ignored === "function") return ignored;
	if (Array.isArray(ignored)) {
		const set = new Set(ignored as readonly string[]);
		return (path) => set.has(path);
	}
	if (ignored instanceof Set) return (path) => (ignored as Set<string>).has(path);
	if (typeof ignored === "object" && ignored !== null) {
		const candidateMatcher = ignored as { isIgnored?: unknown };
		if (typeof candidateMatcher.isIgnored === "function") {
			return candidateMatcher.isIgnored as (path: string) => boolean;
		}
		const candidatePaths = (ignored as { paths?: unknown }).paths;
		if (Array.isArray(candidatePaths)) {
			const set = new Set(candidatePaths as readonly string[]);
			return (path) => set.has(path);
		}
	}
	return () => false;
}

function extraIgnoredPaths(
	options:
		| {
				readonly ignored?:
					| readonly string[]
					| ReadonlySet<string>
					| ((path: string) => boolean)
					| { readonly paths?: readonly string[]; readonly isIgnored?: (path: string) => boolean };
		  }
		| undefined,
): string[] {
	const ignored = options?.ignored;
	if (ignored === undefined || typeof ignored === "function") return [];
	if (Array.isArray(ignored)) return [...(ignored as readonly string[])];
	if (ignored instanceof Set) return [...(ignored as Set<string>)];
	if (typeof ignored === "object" && ignored !== null) {
		const candidatePaths = (ignored as { paths?: unknown }).paths;
		if (Array.isArray(candidatePaths)) return [...(candidatePaths as readonly string[])];
	}
	return [];
}

/**
 * Pure per-file comparison of local, remote and confirmed baseline hashes.
 * State semantics:
 * - same: both sides agree (including both missing baseline entries)
 * - local_only: local file absent on remote and not in baseline
 * - remote_only: remote file absent locally and not in baseline
 * - local_changed: local differs / was deleted while remote still matches baseline
 * - remote_changed: remote differs / was deleted while local still matches baseline
 * - both_changed_conflict: both sides differ from baseline with different results
 * - missing_baseline_conflict: same path exists on both sides with different bytes
 *   but no confirmed common baseline
 * - ignored: excluded by scope/ignore rules
 */
export function computeDiff(
	local: FileListInput,
	remote: FileListInput,
	baseline?: BaselineInput,
	options?: {
		readonly ignored?:
			| readonly string[]
			| ReadonlySet<string>
			| ((path: string) => boolean)
			| { readonly paths?: readonly string[]; readonly isIgnored?: (path: string) => boolean };
	},
): OverleafDiffResult {
	const localMap = fileInputToMap(local);
	const remoteMap = fileInputToMap(remote);
	const baselineMap = baselineInputToMap(baseline);
	const ignore = ignoredSetOf(options);
	const ignoredPaths = extraIgnoredPaths(options);
	const paths = new Set<string>([...localMap.keys(), ...remoteMap.keys(), ...baselineMap.keys(), ...ignoredPaths]);
	const entries: OverleafDiffEntry[] = [];
	for (const path of [...paths].sort()) {
		const localSha = localMap.get(path) ?? null;
		const remoteSha = remoteMap.get(path) ?? null;
		const baselineSha = baselineMap.get(path) ?? null;
		let state: OverleafDiffState;
		if (ignore(path)) {
			state = "ignored";
		} else if (localSha !== null && remoteSha !== null) {
			if (localSha === remoteSha) state = "same";
			else if (baselineSha === null) state = "missing_baseline_conflict";
			else if (localSha === baselineSha && remoteSha !== baselineSha) state = "remote_changed";
			else if (remoteSha === baselineSha && localSha !== baselineSha) state = "local_changed";
			else if (localSha !== baselineSha && remoteSha !== baselineSha) state = "both_changed_conflict";
			else state = "both_changed_conflict";
		} else if (localSha !== null && remoteSha === null) {
			if (baselineSha === null) state = "local_only";
			else if (localSha === baselineSha) state = "remote_changed";
			else state = "both_changed_conflict";
		} else if (localSha === null && remoteSha !== null) {
			if (baselineSha === null) state = "remote_only";
			else if (remoteSha === baselineSha) state = "local_changed";
			else state = "both_changed_conflict";
		} else if (baselineSha !== null) {
			state = "same";
		} else {
			state = "same";
		}
		entries.push({
			path,
			state,
			localSha256: localSha,
			remoteSha256: remoteSha,
			baselineSha256: baselineSha,
			localChanged: state === "local_changed" || state === "local_only",
			remoteChanged: state === "remote_changed" || state === "remote_only",
			conflict: state === "both_changed_conflict" || state === "missing_baseline_conflict",
		});
	}
	const byState = Object.fromEntries(OVERLEAF_DIFF_STATES.map((state) => [state, [] as string[]])) as Record<
		OverleafDiffState,
		string[]
	>;
	for (const entry of entries) byState[entry.state].push(entry.path);
	const conflicts = entries.filter((entry) => entry.conflict);
	return {
		entries,
		byState,
		conflicts,
		hasConflicts: conflicts.length > 0,
		changed: entries.filter((entry) => entry.state !== "same" && entry.state !== "ignored"),
	};
}

// ---------------------------------------------------------------------------
// Shared input handling
// ---------------------------------------------------------------------------

function resolveInputPaths(input: OverleafBaseInput): StoragePaths {
	if (input.storagePaths) return input.storagePaths;
	if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
	}
	return resolveStoragePaths(input.projectRoot);
}

function authFailure(status: OverleafTransportPort["authStatus"]) {
	return status === "missing" || status === "invalid" || status === "expired" ? "auth_" + status : null;
}
function requireOverleafRuntime(
	config: OverleafConfigLike | undefined,
	port: OverleafTransportPort | undefined,
	action: string,
): OverleafTransportPort {
	if (config?.legacyConfig || (config && hasLegacyOverleafFields(config)))
		throw new WorkflowOperationError("DISABLED", OVERLEAF_LEGACY_HINT, {
			reason: "legacy_config",
			remoteVerified: false,
		});
	const reason =
		authFailure(port?.authStatus) ??
		((action === "push" && port?.supportsPush === false) || (action === "pull" && port?.supportsPull === false)
			? "unsupported"
			: null);
	if (reason) {
		const error = transportError({ code: "DISABLED", message: "", details: { reason } });
		throw new WorkflowOperationError(error.code, error.message, error.details);
	}
	if (!port || isPortDisabled(port))
		throw new WorkflowOperationError("DISABLED", "Overleaf transport port unavailable or disabled.", {
			reason: "connector_port_unavailable",
			remoteVerified: false,
		});
	return port;
}

function validateConfirm(confirm: unknown): {
	readonly previewDigest: string;
	readonly bindingFileHash?: string | null;
} {
	if (!isRecord(confirm)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit overleaf confirmation binding is required");
	}
	if (typeof confirm.previewDigest !== "string" || confirm.previewDigest.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation previewDigest is required");
	}
	let bindingFileHash: string | null | undefined;
	const baseHash = confirm.baseStateHash;
	const bindingHash = confirm.bindingFileHash;
	for (const [key, value] of [
		["baseStateHash", baseHash],
		["bindingFileHash", bindingHash],
	] as const) {
		if (value === undefined) continue;
		if (value !== null && typeof value !== "string") {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", `confirmation ${key} must be a string or null`);
		}
		if (bindingFileHash !== undefined && value !== bindingFileHash) {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation baseStateHash/bindingFileHash mismatch");
		}
		bindingFileHash = value;
	}
	return {
		previewDigest: confirm.previewDigest,
		...(bindingFileHash !== undefined ? { bindingFileHash } : {}),
	};
}

function checkConfirmMatches(
	confirm: { readonly previewDigest: string; readonly bindingFileHash?: string | null },
	preview: { readonly previewDigest: string; readonly bindingFileHash: string | null },
): void {
	if (confirm.previewDigest !== preview.previewDigest) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"confirmation previewDigest does not match current overleaf preview",
			{
				reason: "preview_digest_mismatch",
			},
		);
	}
	if (confirm.bindingFileHash !== undefined && confirm.bindingFileHash !== preview.bindingFileHash) {
		throw new WorkflowOperationError("CONFLICT", "overleaf binding changed after confirmation", {
			reason: "binding_file_hash_mismatch",
			expected: preview.bindingFileHash,
			actual: confirm.bindingFileHash,
		});
	}
}

function requestedProjectIdOf(
	input: OverleafBindInput | OverleafUnbindInput | OverleafPushInput | OverleafPullInput,
	payload: Record<string, unknown>,
): string | undefined {
	const raw = (input as { projectId?: unknown }).projectId ?? payload.projectId;
	if (raw === undefined || raw === null) return undefined;
	const id = normalizeOverleafProjectId(raw);
	if (!id)
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"Overleaf projectId must contain the 24 hexadecimal digits from the project URL.",
		);
	return id;
}

function bindField(
	input: OverleafBindInput,
	payload: Record<string, unknown>,
	key: "label" | "localRoot" | "rebind",
): unknown {
	const direct = (input as unknown as Record<string, unknown>)[key];
	return direct !== undefined ? direct : payload[key];
}

function parseSelectionPaths(input: {
	readonly paths?: readonly string[];
	readonly payload?: Readonly<Record<string, unknown>>;
}): Set<string> | null {
	const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
	const raw = input.paths ?? payload.paths ?? payload.files;
	if (raw === undefined || raw === null) return null;
	if (!Array.isArray(raw) || raw.length > MAX_FILES) {
		throw new WorkflowOperationError("INVALID_INPUT", "overleaf paths must be a bounded array");
	}
	const out = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "overleaf paths entries must be strings");
		}
		out.add(validateRelativeFilePath(item, "overleaf selected path"));
	}
	if (out.size === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "overleaf paths must not be empty");
	}
	return out;
}

function localRootOfBinding(binding: OverleafBindingV1): string {
	return validateLocalRootString(binding.localRoot, "SCHEMA_INVALID");
}

function projectIdMismatchCheck(
	requested: string | undefined,
	config: OverleafConfigLike | undefined,
	binding: OverleafBindingV1,
): void {
	if (requested !== undefined && requested !== binding.projectId) {
		throw new WorkflowOperationError("CONFLICT", "requested projectId does not match overleaf binding", {
			reason: "project_id_mismatch",
			boundProjectId: binding.projectId,
			requestedProjectId: requested,
		});
	}
	if (config?.projectId !== undefined && normalizeOverleafProjectId(config.projectId) !== binding.projectId) {
		throw new WorkflowOperationError("CONFLICT", "configured projectId does not match overleaf binding", {
			reason: "project_id_mismatch",
			boundProjectId: binding.projectId,
			remoteVerified: false,
		});
	}
}

function bindingDigestFields(binding: OverleafBindingV1 | null): Record<string, unknown> | null {
	if (!binding) return null;
	const baseline = resolveBindingBaseline(binding);
	return {
		schemaVersion: binding.schemaVersion,
		projectId: binding.projectId,
		label: binding.label ?? null,
		localRoot: binding.localRoot,
		baseline: {
			files: { ...baseline.files },
			...(baseline.revision !== undefined ? { revision: baseline.revision } : {}),
		},
	};
}

function makeBindingRecord(input: {
	readonly projectId: string;
	readonly label?: string;
	readonly localRoot: string;
	readonly baseline: OverleafBaselineV1;
	readonly boundAt: string;
}): OverleafBindingV1 {
	return {
		schemaVersion: OVERLEAF_BINDING_SCHEMA_VERSION,
		projectId: input.projectId,
		...(input.label !== undefined ? { label: input.label } : {}),
		localRoot: input.localRoot,
		baseline: {
			files: { ...input.baseline.files },
			...(input.baseline.revision !== undefined ? { revision: input.baseline.revision } : {}),
		},
		boundAt: input.boundAt,
	};
}

function localSnapshotToPublic(snapshot: LocalSnapshot): {
	readonly hash: string;
	readonly fileCount: number;
	readonly files: readonly OverleafLocalFileInfo[];
} {
	return {
		hash: snapshot.hash,
		fileCount: snapshot.files.length,
		files: snapshot.files.map((file) => {
			const encoded = encodeFileContent(file.bytes);
			return { path: file.path, sha256: file.sha256, bytes: file.size, encoding: encoded.encoding };
		}),
	};
}

// ---------------------------------------------------------------------------
// Binding state writes and backups
// ---------------------------------------------------------------------------

function stampForPath(value: string): string {
	return value.replace(/[:.]/g, "-");
}

function createStateBindingBackup(paths: StoragePaths, clock: ClockPort, existingRaw: string): string {
	const now = clock.now();
	const parsed = Date.parse(now);
	const stamp = stampForPath(Number.isNaN(parsed) ? now : new Date(parsed).toISOString());
	const dirAbs = join(paths.projectRoot, "state", "backups", "connectors");
	ensurePrivateDir(dirAbs);
	let name = `overleaf-binding-${stamp}.json`;
	let suffix = 1;
	while (existsSync(join(dirAbs, name))) {
		suffix += 1;
		name = `overleaf-binding-${stamp}-${suffix}.json`;
	}
	writeFileAtomic(join(dirAbs, name), existingRaw, { mode: 0o600 });
	return `state/backups/connectors/${name}`;
}

function writeBindingAtomic(
	paths: StoragePaths,
	clock: ClockPort,
	nextBinding: OverleafBindingV1,
	expectedBindingHash: string | null,
): { readonly backupRelativePath: string | null; readonly summary: OverleafBindingSummary; readonly fileHash: string } {
	const existing = readBindingState(paths);
	if (existing.fileHash !== expectedBindingHash)
		throw new WorkflowOperationError("CONFLICT", "Overleaf binding changed during the operation.", {
			reason: "binding_file_hash_mismatch",
		});
	let backupRelativePath: string | null = null;
	if (existing.rawText !== null) {
		backupRelativePath = createStateBindingBackup(paths, clock, existing.rawText);
	}
	const targetAbs = join(projectRootReal(paths.projectRoot), ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
	ensurePrivateDir(dirname(targetAbs));
	writeFileAtomic(targetAbs, formatJson(nextBinding), { mode: 0o600 });
	const after = readBindingState(paths);
	if (!after.exists || !after.binding) {
		throw new WorkflowOperationError("IO_FAILED", "overleaf binding readback missing after write");
	}
	const expectedBaseline = nextBinding.baseline ?? { files: {} };
	const afterBaseline = resolveBindingBaseline(after.binding);
	if (
		after.binding.projectId !== nextBinding.projectId ||
		after.binding.localRoot !== nextBinding.localRoot ||
		(after.binding.label ?? null) !== (nextBinding.label ?? null) ||
		expectedBaseline.revision !== afterBaseline.revision ||
		JSON.stringify(expectedBaseline.files) !== JSON.stringify(afterBaseline.files)
	) {
		throw new WorkflowOperationError("IO_FAILED", "overleaf binding readback mismatch");
	}
	return {
		backupRelativePath,
		summary: after.summary,
		fileHash: after.fileHash!,
	};
}

function createOverleafBackup(
	snapshot: LocalSnapshot,
	localRoot: string,
	clock: ClockPort,
	options: {
		readonly operation: "push" | "pull";
		readonly projectId: string;
		readonly baseRevision?: string;
		readonly files: readonly LocalFile[];
		readonly remoteConflicts?: readonly {
			readonly path: string;
			readonly sha256: string;
			readonly bytes: Buffer;
			readonly state: string;
		}[];
		readonly priorRemote?: readonly {
			readonly path: string;
			readonly sha256: string;
			readonly bytes: Buffer;
			readonly state: string;
		}[];
	},
): OverleafBackupInfo {
	const now = clock.now();
	const parsed = Date.parse(now);
	const stamp = stampForPath(Number.isNaN(parsed) ? now : new Date(parsed).toISOString());
	const backupRoot = join(snapshot.localRootAbs, "backup");
	ensurePrivateDir(backupRoot);
	let name = `overleaf-${stamp}`;
	let suffix = 1;
	while (existsSync(join(backupRoot, name))) {
		suffix += 1;
		name = `overleaf-${stamp}-${suffix}`;
	}
	const backupAbs = join(backupRoot, name);
	ensurePrivateDir(backupAbs);
	const fileEntries: {
		path: string;
		sha256: string;
		bytes: number;
		backupPath: string;
	}[] = [];
	for (const file of options.files) {
		const target = join(backupAbs, ...file.path.split("/"));
		ensurePrivateDir(dirname(target));
		writeFileAtomic(target, file.bytes, { mode: 0o600 });
		fileEntries.push({
			path: file.path,
			sha256: file.sha256,
			bytes: file.size,
			backupPath: file.path,
		});
	}
	const remoteConflictEntries: {
		path: string;
		sha256: string;
		bytes: number;
		backupPath: string;
		state: string;
	}[] = [];
	for (const conflict of options.remoteConflicts ?? []) {
		const backupPath = `conflicts/${conflict.path}`;
		const target = join(backupAbs, "conflicts", ...conflict.path.split("/"));
		ensurePrivateDir(dirname(target));
		writeFileAtomic(target, conflict.bytes, { mode: 0o600 });
		remoteConflictEntries.push({
			path: conflict.path,
			sha256: conflict.sha256,
			bytes: conflict.bytes.length,
			backupPath,
			state: conflict.state,
		});
	}
	const priorRemoteEntries: {
		path: string;
		sha256: string;
		bytes: number;
		backupPath: string;
		state: string;
	}[] = [];
	for (const prior of options.priorRemote ?? []) {
		const backupPath = `prior-remote/${prior.path}`;
		const target = join(backupAbs, "prior-remote", ...prior.path.split("/"));
		ensurePrivateDir(dirname(target));
		writeFileAtomic(target, prior.bytes, { mode: 0o600 });
		priorRemoteEntries.push({
			path: prior.path,
			sha256: prior.sha256,
			bytes: prior.bytes.length,
			backupPath,
			state: prior.state,
		});
	}
	const manifest = {
		schemaVersion: OVERLEAF_BACKUP_SCHEMA_VERSION,
		operation: options.operation,
		projectId: options.projectId,
		localRoot,
		createdAt: now,
		...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
		filesHash: manifestHashOfFiles(Object.fromEntries(fileEntries.map((file) => [file.path, file.sha256]))),
		files: fileEntries,
		...(remoteConflictEntries.length > 0 ? { remoteConflicts: remoteConflictEntries } : {}),
		...(priorRemoteEntries.length > 0 ? { priorRemote: priorRemoteEntries } : {}),
	};
	writeFileAtomic(join(backupAbs, "manifest.json"), formatJson(manifest), { mode: 0o600 });
	const relativeRoot = `${localRoot}/backup/${name}`;
	return {
		relativePath: relativeRoot,
		manifestRelativePath: `${relativeRoot}/manifest.json`,
		files: fileEntries,
		...(remoteConflictEntries.length > 0 ? { remoteConflicts: remoteConflictEntries } : {}),
		...(priorRemoteEntries.length > 0 ? { priorRemote: priorRemoteEntries } : {}),
	};
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export function overleafReadiness(
	config: OverleafConfigLike | undefined,
	port: OverleafTransportPort | undefined,
	binding?: OverleafBindingSummary,
	legacyBinding = false,
) {
	const portAvailable = !isPortDisabled(port);
	const authStatus = port?.authStatus ?? "unverified";
	const configuredId = normalizeOverleafProjectId(config?.projectId);
	const mismatch = !!(configuredId && binding?.projectId && configuredId !== binding.projectId);
	const legacyConfig = config?.legacyConfig === true || (!!config && hasLegacyOverleafFields(config));
	const enabled = !!binding?.bound && !mismatch && !legacyConfig;
	let reasonCode: string | null = null;
	if (legacyBinding) reasonCode = "legacy_binding";
	else if (legacyConfig) reasonCode = "legacy_config";
	else if (mismatch) reasonCode = "project_id_mismatch";
	else if (!binding?.bound) reasonCode = "overleaf_not_bound";
	else reasonCode = authFailure(authStatus) ?? (portAvailable ? null : "connector_port_unavailable");
	let reason = "Local binding only. Request diff to check the bound remote project.";
	if (legacyBinding || legacyConfig) reason = OVERLEAF_LEGACY_HINT;
	else if (reasonCode === "overleaf_not_bound")
		reason = "Bind the 24-hex project ID and local manuscript directory in this project.";
	else if (reasonCode === "connector_port_unavailable") reason = "Overleaf transport port unavailable or disabled.";
	else if (reasonCode)
		reason = transportError({ code: "DISABLED", message: "", details: { reason: reasonCode } }).message;
	const ready = reasonCode === null;
	return {
		enabled,
		portAvailable,
		authStatus,
		legacyConfig,
		...(config?.legacyProfile
			? {
					profileNotice:
						"Legacy host settings do not select or authorize a project. Resolve any old project ID mismatch explicitly.",
				}
			: {}),
		reasonCode,
		localOnly: true,
		configFile: OVERLEAF_BINDING_RELATIVE_PATH,
		configuredProjectId: configuredId ?? null,
		remoteStatus: "not_checked",
		remoteVerified: false,
		capabilities: {
			bind: !legacyBinding && !legacyConfig,
			diff: ready,
			push: ready && port?.supportsPush !== false,
			pull: ready && port?.supportsPull !== false,
		},
		remote: { available: false, status: ready ? "not_checked" : "unavailable", reason },
	};
}

export async function overleafLocalStatus(
	paths: StoragePaths,
	config: OverleafConfigLike | undefined,
	port: OverleafTransportPort | undefined,
): Promise<WorkflowResult<OverleafStatusResult>> {
	let summary: OverleafBindingSummary;
	let legacy = false;
	try {
		summary = readBindingState(paths).summary;
	} catch (error) {
		if (!(error instanceof WorkflowOperationError && error.details?.reason === "legacy_binding"))
			return failFromError(error);
		summary = { ...emptyBindingSummary(), exists: true };
		legacy = true;
	}
	return okRead({ ...summary, ...overleafReadiness(config, port, summary, legacy) });
}

export async function overleafStatus(input: OverleafBaseInput): Promise<WorkflowResult<OverleafStatusResult>> {
	try {
		return await overleafLocalStatus(resolveInputPaths(input), input.config, input.port);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Bind
// ---------------------------------------------------------------------------

// Local discovery for /overleaf and ID-only binding. Do not walk an entire research
// tree or load manuscript contents, credentials, project notes or remote data.
export function overleafManuscripts(projectRoot: string) {
	const candidates: string[] = [];
	const skip = /^(?:physgo|state|node_modules|dist|data|results|runs|logs|output|vendor|venv)$/iu;
	const common = /^(?:paper|papers|project|manuscript|manuscripts|tex|latex|overleaf|draft|docs|论文|稿件)$/iu;
	const pending = [""];
	let budget = 40;
	while (pending.length && budget-- > 0) {
		const folder = pending.shift()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(join(projectRoot, folder), { withFileTypes: true });
		} catch (error) {
			if (folder && (error as NodeJS.ErrnoException).code === "EACCES") continue;
			throw error;
		}
		if (folder && entries.some((e) => e.isFile() && !e.name.startsWith(".") && /\.tex$/iu.test(e.name))) {
			candidates.push(folder);
			continue;
		}
		if (folder && !common.test(folder)) continue;
		const children = entries.filter(
			(e) =>
				e.isDirectory() &&
				!skip.test(e.name) &&
				!isBuiltinIgnored(e.name, true) &&
				!/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(e.name) &&
				e.name.trim() === e.name,
		);
		children.sort(
			(a, b) => Number(common.test(b.name)) - Number(common.test(a.name)) || a.name.localeCompare(b.name),
		);
		for (const child of children.slice(0, budget)) pending.push(folder ? join(folder, child.name) : child.name);
	}
	return {
		candidates,
		defaultExists: existsSync(join(projectRoot, OVERLEAF_DEFAULT_LOCAL_ROOT)),
	};
}

export async function previewBind(input: OverleafBindInput): Promise<WorkflowResult<OverleafPreview>> {
	try {
		const paths = resolveInputPaths(input);
		const clock = input.clock ?? createDefaultClock();
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf bind payload");
		const bindingState = readBindingState(paths);
		const existing = bindingState.binding;
		if (input.config?.legacyConfig)
			throw new WorkflowOperationError("DISABLED", OVERLEAF_LEGACY_HINT, { reason: "legacy_config" });
		if (hasLegacyOverleafFields(input) || hasLegacyOverleafFields(payload))
			throw new WorkflowOperationError("INVALID_INPUT", OVERLEAF_LEGACY_HINT);
		const projectId = requestedProjectIdOf(input, payload);
		if (!projectId) throw new WorkflowOperationError("INVALID_INPUT", "Overleaf bind requires a 24-hex projectId.");
		if (input.config?.projectId !== undefined && normalizeOverleafProjectId(input.config.projectId) !== projectId)
			throw new WorkflowOperationError(
				"CONFLICT",
				"Requested projectId does not match the configured Overleaf project.",
				{ reason: "project_id_mismatch", remoteVerified: false },
			);
		const requestedRoot = bindField(input, payload, "localRoot");
		const candidates =
			requestedRoot === undefined && !existing ? overleafManuscripts(paths.projectRoot).candidates : [];
		// A direct tool request with no folder retains the existing project/ convention.
		// The interactive picker always passes the user's choice when there are several.
		const canonical = candidates.includes(OVERLEAF_DEFAULT_LOCAL_ROOT);
		if (candidates.length > 1 && !canonical)
			throw new WorkflowOperationError(
				"CONFLICT",
				"Multiple TeX folders. Choose the manuscript in /overleaf before binding.",
				{ candidates },
			);
		const localRootRaw =
			requestedRoot ??
			existing?.localRoot ??
			(canonical ? OVERLEAF_DEFAULT_LOCAL_ROOT : candidates[0]) ??
			OVERLEAF_DEFAULT_LOCAL_ROOT;
		const localRoot = validateLocalRootString(localRootRaw, "PATH_DENIED");
		const labelRaw = bindField(input, payload, "label") ?? existing?.label;
		let label: string | undefined;
		if (labelRaw !== undefined && labelRaw !== null) {
			if (typeof labelRaw !== "string") {
				throw new WorkflowOperationError("INVALID_INPUT", "overleaf bind label is invalid");
			}
			assertSafeBindingLabelValue(labelRaw, "INVALID_INPUT");
			label = labelRaw;
		}
		const rebindRaw = bindField(input, payload, "rebind");
		if (rebindRaw !== undefined && typeof rebindRaw !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", "overleaf bind rebind must be boolean");
		}
		const rebind = rebindRaw === true;
		if (existing && (existing.projectId !== projectId || existing.localRoot !== localRoot) && !rebind) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"overleaf local binding is already bound to a different project/localRoot; unbind first or set rebind:true",
				{
					reason: "already_bound_different_target",
					boundProjectId: existing.projectId,
					boundLocalRoot: existing.localRoot,
					requestedProjectId: projectId,
					requestedLocalRoot: localRoot,
				},
			);
		}
		// Binding is a local choice. Do not infer a common ancestor from local files alone.
		const newDefault = !existing && requestedRoot === undefined && localRoot === OVERLEAF_DEFAULT_LOCAL_ROOT;
		const createFolder = newDefault && !assertLocalRootTraversalSafe(paths, localRoot, false).exists;
		const local = createFolder
			? { hash: manifestHashOfFiles({}), files: [], fileCount: 0 }
			: localSnapshotToPublic(scanLocalRoot(paths, localRoot));
		const sameTarget = existing !== null && existing.projectId === projectId && existing.localRoot === localRoot;
		const baseline = sameTarget && existing ? resolveBindingBaseline(existing) : { files: {} };
		const nextBinding = makeBindingRecord({
			projectId,
			...(label !== undefined ? { label } : {}),
			localRoot,
			baseline,
			boundAt: sameTarget && existing ? existing.boundAt : clock.now(),
		});
		const changed = existing === null || canonicalBinding(existing) !== canonicalBinding(nextBinding);
		const previewDigest = computeDigest({
			op: "connectors.overleaf.bind",
			bindingFileHash: bindingState.fileHash,
			binding: bindingDigestFields(existing),
			localHash: local.hash,
			...(createFolder ? { createFolder } : {}),
			nextBinding: { ...nextBinding, boundAt: sameTarget ? "preserved" : "new" },
		});
		const preview: OverleafPreview = {
			connector: "overleaf",
			action: "bind",
			previewDigest,
			baseStateHash: bindingState.fileHash,
			bindingFileHash: bindingState.fileHash,
			binding: bindingState.summary,
			summary: [
				existing ? "Overleaf · Change binding" : "Overleaf · Bind project",
				"Project ID · " + projectId,
				"Local folder · " + localRoot + "/",
				candidates.length > 1 ? "存在多个 TeX 目录，本次按约定使用 project/。请核对后确认。" : "",
				createFolder ? "确认后会新建空的 project/ 手稿目录。" : "",
				"仅保存本地绑定，不联网、不上传或下载。",
				existing && !sameTarget ? "更改目标会重置同步基线，并使原推送授权失效。" : "",
				!changed ? "Already bound." : "",
			]
				.filter(Boolean)
				.join("\n"),
			changed,
			applyable: changed,
			projectId,
			localRoot,
			local,
			...(createFolder ? { createFolder } : {}),
			nextBinding,
			warnings: [],
		};
		return okRead(preview);
	} catch (error) {
		return failFromError(error);
	}
}

function canonicalBinding(binding: OverleafBindingV1): string {
	const baseline = resolveBindingBaseline(binding);
	return JSON.stringify({
		schemaVersion: binding.schemaVersion,
		projectId: binding.projectId,
		label: binding.label ?? null,
		localRoot: binding.localRoot,
		baseline: {
			files: Object.fromEntries(Object.entries(baseline.files).sort(([a], [b]) => a.localeCompare(b))),
			...(baseline.revision !== undefined ? { revision: baseline.revision } : {}),
		},
		boundAt: binding.boundAt,
	});
}

export async function applyBind(
	input: OverleafBindInput & { readonly confirm: OverleafConfirmBinding },
): Promise<WorkflowResult<unknown>> {
	try {
		const paths = resolveInputPaths(input);
		const clock = input.clock ?? createDefaultClock();
		const confirm = validateConfirm(input.confirm);
		const pre = await previewBind(input);
		if (!pre.ok) return pre;
		checkConfirmMatches(confirm, pre.data);
		if (!pre.data.changed) {
			return okRead({
				connector: "overleaf",
				action: "bind",
				localOnly: true,
				remoteVerified: false,
				remoteStatus: "not_checked",
				changed: false,
				projectId: pre.data.projectId ?? null,
				localRoot: pre.data.localRoot,
				binding: pre.data.binding,
				bindingFileHash: pre.data.bindingFileHash,
				previewDigest: pre.data.previewDigest,
				baseStateHash: pre.data.baseStateHash,
				summary: pre.data.summary,
			});
		}
		return await withProjectLock(
			paths,
			"connectors.overleaf.bind",
			async () => {
				const fresh = await previewBind(input);
				if (!fresh.ok) return fresh;
				checkConfirmMatches(confirm, fresh.data);
				if (!fresh.data.changed || !fresh.data.nextBinding) {
					return okRead({
						connector: "overleaf",
						action: "bind",
						localOnly: true,
						remoteVerified: false,
						remoteStatus: "not_checked",
						changed: false,
						binding: fresh.data.binding,
						bindingFileHash: fresh.data.bindingFileHash,
						previewDigest: fresh.data.previewDigest,
						baseStateHash: fresh.data.baseStateHash,
						summary: fresh.data.summary,
					});
				}
				const previousState = readBindingState(paths);
				const nextBinding = fresh.data.nextBinding;
				const previousBinding = previousState.binding;
				const targetChanged =
					previousBinding === null ||
					previousBinding.projectId !== nextBinding.projectId ||
					previousBinding.localRoot !== nextBinding.localRoot;
				const event: OverleafGrantInvalidation = {
					reason: targetChanged ? (previousBinding ? "rebind" : "bind") : "refresh",
					projectId: nextBinding.projectId,
					localRoot: nextBinding.localRoot,
					...(previousBinding?.projectId !== undefined ? { previousProjectId: previousBinding.projectId } : {}),
					...(previousBinding?.localRoot !== undefined ? { previousLocalRoot: previousBinding.localRoot } : {}),
					previousBaselineHash: previousState.summary.baselineHash,
				};
				let grantInvalidated = false;
				if (targetChanged && input.invalidateGrant) {
					try {
						await input.invalidateGrant(event);
						grantInvalidated = true;
					} catch (error) {
						return fail(
							"IO_FAILED",
							`overleaf grant invalidation failed; binding was not written: ${error instanceof Error ? error.message : String(error)}`,
							{
								reason: "grant_invalidation_failed",
								grantInvalidated: false,
								bindingUnchanged: true,
							},
							"not_committed",
						);
					}
				}
				if (fresh.data.createFolder)
					mkdirSync(join(paths.projectRoot, OVERLEAF_DEFAULT_LOCAL_ROOT), { mode: 0o700 });
				const written = writeBindingAtomic(paths, clock, nextBinding, fresh.data.bindingFileHash);
				return okCommitted({
					connector: "overleaf",
					action: "bind",
					changed: true,
					projectId: nextBinding.projectId,
					localRoot: nextBinding.localRoot,
					binding: written.summary,
					baseline: nextBinding.baseline,
					previewDigest: fresh.data.previewDigest,
					baseStateHash: fresh.data.bindingFileHash,
					bindingFileHash: written.fileHash,
					...(written.backupRelativePath !== null ? { backup: { relativePath: written.backupRelativePath } } : {}),
					local: fresh.data.local,
					localOnly: true,
					remoteVerified: false,
					remoteStatus: "not_checked",

					grantInvalidated,
					readback: { bindingFileHash: written.fileHash, verified: true },
				});
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Unbind
// ---------------------------------------------------------------------------

export async function previewUnbind(input: OverleafUnbindInput): Promise<WorkflowResult<OverleafPreview>> {
	try {
		const paths = resolveInputPaths(input);
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf unbind payload");
		const requestedProjectId = requestedProjectIdOf(input, payload);
		const bindingState = readBindingState(paths);
		if (
			bindingState.exists &&
			bindingState.binding &&
			requestedProjectId !== undefined &&
			requestedProjectId !== bindingState.binding.projectId
		) {
			throw new WorkflowOperationError("CONFLICT", "requested projectId does not match overleaf binding", {
				reason: "project_mismatch",
				boundProjectId: bindingState.binding.projectId,
				requestedProjectId,
			});
		}
		const changed = bindingState.exists;
		const previewDigest = computeDigest({
			op: "connectors.overleaf.unbind",
			bindingFileHash: bindingState.fileHash,
			binding: bindingDigestFields(bindingState.binding),
			requestedProjectId: requestedProjectId ?? null,
		});
		const preview: OverleafPreview = {
			connector: "overleaf",
			action: "unbind",
			previewDigest,
			baseStateHash: bindingState.fileHash,
			bindingFileHash: bindingState.fileHash,
			binding: bindingState.summary,
			summary: changed
				? `overleaf unbind preview: remove local binding for project ${bindingState.binding?.projectId} (local binding only; no remote effect, files preserved)`
				: "overleaf unbind preview: no local binding exists (idempotent no-op)",
			changed,
			applyable: changed,
			...(requestedProjectId !== undefined ? { projectId: requestedProjectId } : {}),
			warnings: [],
		};
		return okRead(preview);
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyUnbind(
	input: OverleafUnbindInput & { readonly confirm: OverleafConfirmBinding },
): Promise<WorkflowResult<unknown>> {
	try {
		const paths = resolveInputPaths(input);
		const clock = input.clock ?? createDefaultClock();
		const confirm = validateConfirm(input.confirm);
		const pre = await previewUnbind(input);
		if (!pre.ok) return pre;
		checkConfirmMatches(confirm, pre.data);
		if (!pre.data.changed) {
			return okRead({
				connector: "overleaf",
				action: "unbind",
				changed: false,
				binding: pre.data.binding,
				bindingFileHash: pre.data.bindingFileHash,
				previewDigest: pre.data.previewDigest,
				baseStateHash: pre.data.baseStateHash,
				summary: pre.data.summary,
			});
		}
		return await withProjectLock(
			paths,
			"connectors.overleaf.unbind",
			async () => {
				const previousState = readBindingState(paths);
				const fresh = await previewUnbind(input);
				if (!fresh.ok) return fresh;
				checkConfirmMatches(confirm, fresh.data);
				if (!fresh.data.changed || !previousState.exists || !previousState.binding) {
					return okRead({
						connector: "overleaf",
						action: "unbind",
						changed: false,
						binding: previousState.summary,
						previewDigest: fresh.data.previewDigest,
						baseStateHash: fresh.data.baseStateHash,
						summary: fresh.data.summary,
					});
				}
				let grantInvalidated = false;
				if (input.invalidateGrant) {
					try {
						await input.invalidateGrant({
							reason: "unbind",
							projectId: previousState.binding.projectId,
							localRoot: previousState.binding.localRoot,
							previousProjectId: previousState.binding.projectId,
							previousLocalRoot: previousState.binding.localRoot,
							previousBaselineHash: previousState.summary.baselineHash,
						});
						grantInvalidated = true;
					} catch (error) {
						return fail(
							"IO_FAILED",
							`overleaf grant invalidation failed; local binding was preserved: ${error instanceof Error ? error.message : String(error)}`,
							{
								reason: "grant_invalidation_failed",
								grantInvalidated: false,
								bindingPreserved: true,
							},
							"not_committed",
						);
					}
				}
				let backupRelativePath: string | null = null;
				if (previousState.rawText !== null) {
					backupRelativePath = createStateBindingBackup(paths, clock, previousState.rawText);
				}
				const bindingAbs = join(projectRootReal(paths.projectRoot), ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
				if (existsSync(bindingAbs)) {
					unlinkSync(bindingAbs);
				}
				const after = readBindingState(paths);
				if (after.exists) {
					return fail("IO_FAILED", "overleaf unbind readback still reports a binding file", undefined, "unknown");
				}
				return okCommitted({
					connector: "overleaf",
					action: "unbind",
					changed: true,
					projectId: previousState.binding.projectId,
					localRoot: previousState.binding.localRoot,
					binding: after.summary,
					previewDigest: fresh.data.previewDigest,
					baseStateHash: fresh.data.baseStateHash,
					bindingFileHash: after.fileHash,
					...(backupRelativePath !== null ? { backup: { relativePath: backupRelativePath } } : {}),
					grantInvalidated,
					readback: { bindingMissing: true },
				});
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

interface PushPlan {
	readonly binding: OverleafBindingV1;
	readonly local: LocalSnapshot;
	readonly remote: NormalizedRemoteSnapshot;
	readonly baseline: OverleafBaselineV1;
	readonly diff: OverleafDiffResult;
	readonly conflicts: readonly OverleafDiffEntry[];
	readonly targetFiles: readonly LocalFile[];
	readonly selection: ReadonlySet<string> | null;
	readonly warnings: readonly string[];
}

async function computePushPlan(
	paths: StoragePaths,
	bindingState: BindingState,
	input: OverleafPushInput,
	payload: Record<string, unknown>,
	port: OverleafTransportPort,
): Promise<WorkflowResult<PushPlan>> {
	if (!bindingState.exists || !bindingState.binding) {
		return fail("CONFLICT", "overleaf local binding is missing; run bind first", { reason: "overleaf_not_bound" });
	}
	const binding = bindingState.binding;
	const requested = requestedProjectIdOf(input, payload);
	projectIdMismatchCheck(requested, input.config, binding);
	const localRoot = localRootOfBinding(binding);
	const local = scanLocalRoot(paths, localRoot);
	const remoteResult = await fetchRemoteSnapshot(port, binding.projectId);
	if (!remoteResult.ok) return remoteResult;
	const remote = remoteResult.data;
	const baseline = resolveBindingBaseline(binding);
	const selection = parseSelectionPaths(input);
	const diff = computeDiff(local.files, remote.files, baseline, {
		ignored: {
			isIgnored: (path) => local.ignoreMatcher.isIgnored(path, false),
			paths: local.ignoredPaths,
		},
	});
	const relevant = selection === null ? diff.entries : diff.entries.filter((entry) => selection.has(entry.path));
	const conflicts = relevant.filter(
		(entry) =>
			entry.state === "both_changed_conflict" ||
			entry.state === "missing_baseline_conflict" ||
			(selection !== null && entry.state === "remote_changed"),
	);
	const warnings: string[] = [];
	const targetEntries = relevant.filter((entry) => entry.state === "local_changed" || entry.state === "local_only");
	for (const entry of targetEntries) {
		if (entry.localSha256 === null) {
			warnings.push(`${entry.path}: local deletion is not pushed (zero remote deletion)`);
		}
	}
	const targetFiles: LocalFile[] = [];
	for (const entry of targetEntries) {
		const file = local.byPath.get(entry.path);
		if (file) targetFiles.push(file);
	}
	return okRead({
		binding,
		local,
		remote,
		baseline,
		diff,
		conflicts,
		targetFiles,
		selection,
		warnings,
	});
}

function pushDigestOf(plan: PushPlan, bindingFileHash: string | null, binding: OverleafBindingV1): string {
	return computeDigest({
		op: "connectors.overleaf.push",
		bindingFileHash,
		binding: bindingDigestFields(binding),
		localHash: plan.local.hash,
		localFiles: plan.local.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
		remoteRevision: plan.remote.revision,
		remoteHash: plan.remote.hash,
		targets: plan.targetFiles.map((file) => ({ path: file.path, sha256: file.sha256 })),
		selection: plan.selection === null ? null : [...plan.selection].sort(),
		diff: plan.diff.entries.map((entry) => ({
			path: entry.path,
			state: entry.state,
			localSha256: entry.localSha256,
			remoteSha256: entry.remoteSha256,
			baselineSha256: entry.baselineSha256,
		})),
	});
}

function conflictsDetailsPayload(
	plan: Pick<PushPlan, "conflicts" | "local" | "remote" | "baseline">,
): Record<string, unknown> {
	return {
		reason: "overleaf_push_conflict",
		remoteRevision: plan.remote.revision,
		localRevision: plan.baseline.revision ?? null,
		conflicts: plan.conflicts.map((entry) => ({
			path: entry.path,
			state: entry.state,
			localSha256: entry.localSha256,
			remoteSha256: entry.remoteSha256,
			baselineSha256: entry.baselineSha256,
		})),
		localVersion: plan.local.files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.size })),
		remoteVersion: plan.remote.files.map((file) => ({
			path: file.path,
			sha256: file.sha256,
			encoding: file.encoding,
			bytes: file.bytes.length,
		})),
	};
}

export function previewPush(input: OverleafPushInput) {
	return previewPushOrDiff(input, "push");
}
export function previewDiff(input: OverleafPushInput) {
	return previewPushOrDiff(input, "diff");
}
async function previewPushOrDiff(
	input: OverleafPushInput,
	action: "push" | "diff",
): Promise<WorkflowResult<OverleafPreview>> {
	try {
		const paths = resolveInputPaths(input);
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf push payload");
		const bindingState = readBindingState(paths);
		const port = requireOverleafRuntime(input.config, input.port, action);
		const planResult = await computePushPlan(paths, bindingState, input, payload, port);
		if (!planResult.ok) return planResult;
		const plan = planResult.data;
		if (action === "push" && plan.conflicts.length > 0) {
			return fail(
				"CONFLICT",
				"overleaf push conflict: remote/local changes cannot be safely pushed (zero writes)",
				conflictsDetailsPayload(plan),
			);
		}
		const bindingFileHash = bindingState.fileHash;
		const previewDigest =
			action === "diff"
				? computeDigest({ op: "overleaf.diff", bindingFileHash, remote: plan.remote.hash, local: plan.local.hash })
				: pushDigestOf(plan, bindingFileHash, plan.binding);
		const changed = action === "diff" ? plan.diff.changed.length > 0 : plan.targetFiles.length > 0;
		const preview: OverleafPreview = {
			connector: "overleaf",
			action,
			previewDigest,
			baseStateHash: bindingFileHash,
			bindingFileHash,
			binding: bindingState.summary,
			summary:
				action === "diff"
					? "Overleaf diff: " +
						plan.diff.changed.length +
						" changed, " +
						plan.diff.conflicts.length +
						" conflicts. No writes."
					: changed
						? `overleaf push preview: ${plan.targetFiles.length} local file(s) to push (base revision ${plan.remote.revision}); backup + readback required on apply`
						: "overleaf push preview: no local changes to push (no-op)",
			changed,
			applyable: action === "push" && changed,
			projectId: plan.binding.projectId,
			localRoot: plan.binding.localRoot,
			diff: plan.diff,
			conflicts: plan.conflicts,
			targetFiles: plan.targetFiles.map((file) => file.path),
			local: localSnapshotToPublic(plan.local),
			remote: {
				projectId: plan.remote.projectId,
				revision: plan.remote.revision,
				hash: plan.remote.hash,
				fileCount: plan.remote.files.length,
			},
			warnings: plan.warnings,
		};
		return okRead(preview, plan.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

function mergeBaselineFiles(
	baseline: OverleafBaselineV1,
	updates: Readonly<Record<string, string>>,
	revision: string | undefined,
): OverleafBaselineV1 {
	const files: Record<string, string> = {};
	for (const [path, hash] of Object.entries(baseline.files)) {
		const normalized = normalizeSha256(hash);
		if (normalized !== null) files[path] = normalized;
	}
	for (const [path, hash] of Object.entries(updates)) {
		const normalized = normalizeSha256(hash);
		if (normalized !== null) files[path] = normalized;
	}
	return {
		files,
		...(revision !== undefined ? { revision } : {}),
	};
}

export async function applyPush(
	input: OverleafPushInput & { readonly confirm: OverleafConfirmBinding },
): Promise<WorkflowResult<unknown>> {
	try {
		const paths = resolveInputPaths(input);
		const clock = input.clock ?? createDefaultClock();
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf push payload");
		const confirm = validateConfirm(input.confirm);
		const bindingState = readBindingState(paths);
		const port = requireOverleafRuntime(input.config, input.port, "push");

		const prePlanResult = await computePushPlan(paths, bindingState, input, payload, port);
		if (!prePlanResult.ok) {
			return prePlanResult.error.code === "IO_FAILED"
				? failResult(prePlanResult.error, "unknown", prePlanResult.warnings)
				: prePlanResult;
		}
		const prePlan = prePlanResult.data;
		if (prePlan.conflicts.length > 0) {
			return fail(
				"CONFLICT",
				"overleaf push conflict: remote/local changes cannot be safely pushed (zero writes)",
				conflictsDetailsPayload(prePlan),
			);
		}
		const preDigest = pushDigestOf(prePlan, bindingState.fileHash, prePlan.binding);
		const prePreview = { previewDigest: preDigest, bindingFileHash: bindingState.fileHash };
		// Explicit drift check against the confirmed preview digest (also covers
		// remote revision/target changes after preview).
		if (confirm.previewDigest !== preDigest) {
			return fail(
				"CONFLICT",
				"confirmation previewDigest does not match current overleaf push preview",
				{
					reason: "preview_digest_mismatch",
					expected: confirm.previewDigest,
					actual: preDigest,
					remoteRevision: prePlan.remote.revision,
				},
				"not_committed",
			);
		}
		if (confirm.bindingFileHash !== undefined && confirm.bindingFileHash !== prePreview.bindingFileHash) {
			return fail("CONFLICT", "overleaf binding changed after confirmation", {
				reason: "binding_file_hash_mismatch",
			});
		}
		if (prePlan.targetFiles.length === 0) {
			return okRead({
				connector: "overleaf",
				action: "push",
				remoteStatus: "verified",
				remoteVerified: true,
				changed: false,
				projectId: prePlan.binding.projectId,
				localRoot: prePlan.binding.localRoot,
				binding: bindingState.summary,
				previewDigest: preDigest,
				baseStateHash: bindingState.fileHash,
				summary: "overleaf push: no local changes to push (no-op)",
			});
		}
		return await withProjectLock(
			paths,
			"connectors.overleaf.push",
			async () => {
				const freshState = readBindingState(paths);
				const freshPlanResult = await computePushPlan(paths, freshState, input, payload, port);
				if (!freshPlanResult.ok) {
					return freshPlanResult.error.code === "IO_FAILED"
						? failResult(freshPlanResult.error, "unknown", freshPlanResult.warnings)
						: freshPlanResult;
				}
				const freshPlan = freshPlanResult.data;
				if (freshPlan.conflicts.length > 0) {
					return fail(
						"CONFLICT",
						"overleaf push conflict: remote/local changes cannot be safely pushed (zero writes)",
						conflictsDetailsPayload(freshPlan),
					);
				}
				const freshDigest = pushDigestOf(freshPlan, freshState.fileHash, freshPlan.binding);
				if (confirm.previewDigest !== freshDigest) {
					return fail(
						"CONFLICT",
						"overleaf push preview is stale: remote revision or target files changed before apply (zero writes)",
						{
							reason: "preview_digest_mismatch",
							expected: confirm.previewDigest,
							actual: freshDigest,
							remoteRevision: freshPlan.remote.revision,
							baseRevision: freshPlan.remote.revision,
						},
					);
				}
				if (confirm.bindingFileHash !== undefined && confirm.bindingFileHash !== freshState.fileHash) {
					return fail("CONFLICT", "overleaf binding changed after confirmation", {
						reason: "binding_file_hash_mismatch",
					});
				}
				const targetFiles = freshPlan.targetFiles;
				if (targetFiles.length === 0) {
					return okRead({
						connector: "overleaf",
						action: "push",
						remoteStatus: "verified",
						remoteVerified: true,
						changed: false,
						projectId: freshPlan.binding.projectId,
						localRoot: freshPlan.binding.localRoot,
						binding: freshState.summary,
						previewDigest: freshDigest,
						baseStateHash: freshState.fileHash,
						summary: "overleaf push: no local changes to push (no-op)",
					});
				}
				const priorRemote = targetFiles.flatMap((file) => {
					const oldRemote = freshPlan.remote.byPath.get(file.path);
					if (!oldRemote) return [];
					return [
						{
							path: file.path,
							sha256: oldRemote.sha256,
							bytes: oldRemote.bytes,
							state: "overwritten_remote",
						},
					];
				});
				const backup = createOverleafBackup(freshPlan.local, freshPlan.binding.localRoot, clock, {
					operation: "push",
					projectId: freshPlan.binding.projectId,
					baseRevision: freshPlan.remote.revision,
					files: targetFiles,
					priorRemote,
				});
				if (readBindingState(paths).fileHash !== freshState.fileHash)
					return fail("CONFLICT", "Overleaf binding changed before the push. No remote write.", {
						reason: "binding_file_hash_mismatch",
					});
				const filesToPush = targetFiles.map(encodeRemoteFile);
				let pushResult: WorkflowResult<{
					readonly revision: string;
					readonly requestId: string;
					readonly files: readonly OverleafRemoteFile[];
				}>;
				try {
					pushResult = await port.pushFiles({
						projectId: freshPlan.binding.projectId,
						baseRevision: freshPlan.remote.revision,
						files: filesToPush,
					});
				} catch {
					return fail(
						"IO_FAILED",
						"Overleaf push failed. Remote effects are unknown.",
						{
							reason: "transport_error",
							backupRelativePath: backup.relativePath,
							baseRevision: freshPlan.remote.revision,
							remoteVerified: false,
						},
						"unknown",
					);
				}
				if (!isRecord(pushResult) || typeof pushResult.ok !== "boolean") {
					return fail(
						"IO_FAILED",
						"overleaf pushFiles returned an invalid result; remote effect is unknown",
						{ reason: "invalid_port_result", backupRelativePath: backup.relativePath },
						"unknown",
					);
				}
				if (pushResult.ok === false) {
					const error = transportError(pushResult.error);
					const outcome =
						pushResult.outcome !== "unknown" &&
						(error.code === "CONFLICT" || error.code === "DISABLED" || error.code === "UNAUTHORIZED")
							? "not_committed"
							: "unknown";
					return failResult(
						{
							...error,
							message: "Overleaf push: " + error.message,
							details: {
								...(error.details ?? {}),
								backupRelativePath: backup.relativePath,
								baseRevision: freshPlan.remote.revision,
							},
						},
						outcome,
					);
				}
				const pushData = pushResult.data;
				if (
					!isRecord(pushData) ||
					typeof pushData.revision !== "string" ||
					pushData.revision.length === 0 ||
					typeof pushData.requestId !== "string" ||
					pushData.requestId.length === 0
				) {
					return fail(
						"IO_FAILED",
						"overleaf pushFiles returned an invalid result; remote effect is unknown",
						{ reason: "invalid_push_result", backupRelativePath: backup.relativePath },
						"unknown",
					);
				}
				const readbackResult = await fetchRemoteSnapshot(port, freshPlan.binding.projectId);
				if (!readbackResult.ok) {
					return fail(
						"IO_FAILED",
						"overleaf push readback fetch failed; remote effect is unknown and baseline was not updated",
						{
							reason: "overleaf_push_readback_failed",
							remoteVerified: false,
							cause: readbackResult.error.details?.reason,
							backupRelativePath: backup.relativePath,
							requestId: pushData.requestId,
						},
						"unknown",
					);
				}
				const readback = readbackResult.data;
				if (readback.revision !== pushData.revision)
					return fail(
						"CONFLICT",
						"Overleaf changed before readback. No baseline updated.",
						{ reason: "revision_conflict", backupRelativePath: backup.relativePath, remoteVerified: false },
						"unknown",
					);
				const verifiedUpdates: Record<string, string> = {};
				const mismatches: Record<string, unknown>[] = [];
				for (const file of targetFiles) {
					const remoteFile = readback.byPath.get(file.path);
					if (!remoteFile || remoteFile.sha256 !== file.sha256) {
						mismatches.push({
							path: file.path,
							expected: file.sha256,
							actual: remoteFile?.sha256 ?? null,
						});
					} else {
						verifiedUpdates[file.path] = file.sha256;
					}
				}
				if (mismatches.length > 0) {
					return fail(
						"CONFLICT",
						"overleaf push readback mismatch; baseline was not updated for unverified files",
						{
							reason: "overleaf_push_readback_mismatch",
							mismatches,
							backupRelativePath: backup.relativePath,
							verifiedFiles: Object.keys(verifiedUpdates).sort(),
						},
						"unknown",
					);
				}
				const nextBaseline = mergeBaselineFiles(freshPlan.baseline, verifiedUpdates, readback.revision);
				const nextBinding = makeBindingRecord({
					projectId: freshPlan.binding.projectId,
					...(freshPlan.binding.label !== undefined ? { label: freshPlan.binding.label } : {}),
					localRoot: freshPlan.binding.localRoot,
					baseline: nextBaseline,
					boundAt: freshPlan.binding.boundAt,
				});
				let written: ReturnType<typeof writeBindingAtomic>;
				try {
					written = writeBindingAtomic(paths, clock, nextBinding, freshState.fileHash);
				} catch (error) {
					return fail(
						"IO_FAILED",
						`overleaf push succeeded but baseline binding update failed: ${error instanceof Error ? error.message : String(error)}`,
						{
							reason: "overleaf_binding_update_failed",
							backupRelativePath: backup.relativePath,
							requestId: pushData.requestId,
						},
						"unknown",
					);
				}
				return okCommitted({
					connector: "overleaf",
					action: "push",
					remoteStatus: "verified",
					remoteVerified: true,
					changed: true,
					projectId: freshPlan.binding.projectId,
					localRoot: freshPlan.binding.localRoot,
					previewDigest: freshDigest,
					baseStateHash: freshState.fileHash,
					bindingFileHash: written.fileHash,
					backup,
					diff: freshPlan.diff,
					targetFiles: targetFiles.map((file) => file.path),
					push: {
						revision: pushData.revision,
						requestId: pushData.requestId,
						fileCount: filesToPush.length,
						baseRevision: freshPlan.remote.revision,
					},
					readback: {
						revision: readback.revision,
						hash: readback.hash,
						fileCount: readback.files.length,
						verified: true,
						verifiedFiles: Object.keys(verifiedUpdates).sort(),
					},
					binding: written.summary,
					baseline: nextBinding.baseline,
				});
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------

interface PullPlan {
	readonly binding: OverleafBindingV1;
	readonly local: LocalSnapshot;
	readonly remote: NormalizedRemoteSnapshot;
	readonly baseline: OverleafBaselineV1;
	readonly diff: OverleafDiffResult;
	readonly conflicts: readonly OverleafDiffEntry[];
	readonly writes: readonly OverleafDiffEntry[];
	readonly matching: readonly OverleafDiffEntry[];
	readonly selection: ReadonlySet<string> | null;
	readonly warnings: readonly string[];
}

async function computePullPlan(
	paths: StoragePaths,
	bindingState: BindingState,
	input: OverleafPullInput,
	payload: Record<string, unknown>,
	port: OverleafTransportPort,
): Promise<WorkflowResult<PullPlan>> {
	if (!bindingState.exists || !bindingState.binding) {
		return fail("CONFLICT", "overleaf local binding is missing; run bind first", { reason: "overleaf_not_bound" });
	}
	const binding = bindingState.binding;
	const requested = requestedProjectIdOf(input, payload);
	projectIdMismatchCheck(requested, input.config, binding);
	const localRoot = localRootOfBinding(binding);
	const local = scanLocalRoot(paths, localRoot);
	const remoteResult = await fetchRemoteSnapshot(port, binding.projectId);
	if (!remoteResult.ok) return remoteResult;
	const remote = remoteResult.data;
	const baseline = resolveBindingBaseline(binding);
	const selection = parseSelectionPaths(input);
	const diff = computeDiff(local.files, remote.files, baseline, {
		ignored: {
			isIgnored: (path) => local.ignoreMatcher.isIgnored(path, false),
			paths: local.ignoredPaths,
		},
	});
	const relevant = selection === null ? diff.entries : diff.entries.filter((entry) => selection.has(entry.path));
	const conflicts = relevant.filter(
		(entry) => entry.state === "both_changed_conflict" || entry.state === "missing_baseline_conflict",
	);
	const warnings: string[] = [];
	const writes: OverleafDiffEntry[] = [];
	for (const entry of relevant) {
		if (entry.state === "local_only") {
			warnings.push(`${entry.path}: local-only file preserved (pull never deletes local-only files)`);
			continue;
		}
		if (entry.state === "local_changed") {
			warnings.push(`${entry.path}: local unpushed change preserved (pull skips local-modified files)`);
			continue;
		}
		if (entry.state === "remote_changed" && entry.remoteSha256 === null) {
			warnings.push(`${entry.path}: remote deletion is not applied automatically (local file preserved)`);
			continue;
		}
		if (entry.state === "remote_changed" || entry.state === "remote_only") {
			if (entry.remoteSha256 !== null) writes.push(entry);
		}
	}
	return okRead({
		binding,
		local,
		remote,
		baseline,
		diff,
		conflicts,
		writes,
		matching: relevant.filter(
			(entry) => entry.state === "same" && entry.localSha256 !== null && entry.baselineSha256 !== entry.localSha256,
		),
		selection,
		warnings,
	});
}

function pullDigestOf(plan: PullPlan, bindingFileHash: string | null, binding: OverleafBindingV1): string {
	return computeDigest({
		op: "connectors.overleaf.pull",
		bindingFileHash,
		binding: bindingDigestFields(binding),
		localHash: plan.local.hash,
		localFiles: plan.local.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
		remoteRevision: plan.remote.revision,
		remoteHash: plan.remote.hash,
		selection: plan.selection === null ? null : [...plan.selection].sort(),
		diff: plan.diff.entries.map((entry) => ({
			path: entry.path,
			state: entry.state,
			localSha256: entry.localSha256,
			remoteSha256: entry.remoteSha256,
			baselineSha256: entry.baselineSha256,
		})),
	});
}

export async function previewPull(input: OverleafPullInput): Promise<WorkflowResult<OverleafPreview>> {
	try {
		const paths = resolveInputPaths(input);
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf pull payload");
		const bindingState = readBindingState(paths);
		const port = requireOverleafRuntime(input.config, input.port, "pull");
		const planResult = await computePullPlan(paths, bindingState, input, payload, port);
		if (!planResult.ok) return planResult;
		const plan = planResult.data;
		const bindingFileHash = bindingState.fileHash;
		const previewDigest = pullDigestOf(plan, bindingFileHash, plan.binding);
		const changed = plan.conflicts.length === 0 && (plan.writes.length > 0 || plan.matching.length > 0);
		const summary =
			plan.conflicts.length > 0
				? `overleaf pull conflict: ${plan.conflicts.length} file(s) need manual resolution (zero manuscript writes; apply may save remote conflict copies to backup)`
				: changed
					? `overleaf pull preview: ${plan.writes.length} remote file(s) to pull, ${plan.matching.length} matching file(s) to record as baseline (revision ${plan.remote.revision}); backup + readback required on apply`
					: "overleaf pull preview: no remote changes to pull (no-op)";
		const preview: OverleafPreview = {
			connector: "overleaf",
			action: "pull",
			previewDigest,
			baseStateHash: bindingFileHash,
			bindingFileHash,
			binding: bindingState.summary,
			summary,
			changed,
			applyable: changed,
			projectId: plan.binding.projectId,
			localRoot: plan.binding.localRoot,
			diff: plan.diff,
			conflicts: plan.conflicts,
			targetFiles: [...plan.writes, ...plan.matching].map((entry) => entry.path),
			local: localSnapshotToPublic(plan.local),
			remote: {
				projectId: plan.remote.projectId,
				revision: plan.remote.revision,
				hash: plan.remote.hash,
				fileCount: plan.remote.files.length,
			},
			warnings: plan.warnings,
		};
		return okRead(preview, plan.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

function savePullConflictBackup(
	plan: PullPlan,
	clock: ClockPort,
): { readonly backup: OverleafBackupInfo; readonly conflicts: readonly OverleafDiffEntry[] } {
	const remoteConflicts: {
		path: string;
		sha256: string;
		bytes: Buffer;
		state: string;
	}[] = [];
	for (const entry of plan.conflicts) {
		if (entry.remoteSha256 === null) continue;
		const remoteFile = plan.remote.byPath.get(entry.path);
		if (!remoteFile) continue;
		remoteConflicts.push({
			path: entry.path,
			sha256: remoteFile.sha256,
			bytes: remoteFile.bytes,
			state: entry.state,
		});
	}
	const localBackups: LocalFile[] = [];
	for (const entry of plan.conflicts) {
		const localFile = plan.local.byPath.get(entry.path);
		if (localFile) localBackups.push(localFile);
	}
	const backup = createOverleafBackup(plan.local, plan.binding.localRoot, clock, {
		operation: "pull",
		projectId: plan.binding.projectId,
		files: localBackups,
		remoteConflicts,
	});
	return { backup, conflicts: plan.conflicts };
}

export async function applyPull(
	input: OverleafPullInput & { readonly confirm: OverleafConfirmBinding },
): Promise<WorkflowResult<unknown>> {
	try {
		const paths = resolveInputPaths(input);
		const clock = input.clock ?? createDefaultClock();
		const payload = isRecord(input.payload) ? (input.payload as Record<string, unknown>) : {};
		rejectSecretPayloadFields(payload, "overleaf pull payload");
		const confirm = validateConfirm(input.confirm);
		const bindingState = readBindingState(paths);
		const port = requireOverleafRuntime(input.config, input.port, "pull");

		const prePlanResult = await computePullPlan(paths, bindingState, input, payload, port);
		if (!prePlanResult.ok) {
			return prePlanResult.error.code === "IO_FAILED"
				? failResult(prePlanResult.error, "unknown", prePlanResult.warnings)
				: prePlanResult;
		}
		const prePlan = prePlanResult.data;
		const preDigest = pullDigestOf(prePlan, bindingState.fileHash, prePlan.binding);
		if (confirm.previewDigest !== preDigest) {
			return fail("CONFLICT", "confirmation previewDigest does not match current overleaf pull preview", {
				reason: "preview_digest_mismatch",
				expected: confirm.previewDigest,
				actual: preDigest,
				remoteRevision: prePlan.remote.revision,
			});
		}
		if (confirm.bindingFileHash !== undefined && confirm.bindingFileHash !== bindingState.fileHash) {
			return fail("CONFLICT", "overleaf binding changed after confirmation", {
				reason: "binding_file_hash_mismatch",
			});
		}
		if (prePlan.conflicts.length > 0) {
			const { backup, conflicts } = savePullConflictBackup(prePlan, clock);
			return fail(
				"CONFLICT",
				"overleaf pull conflict: local edits would be overwritten; zero manuscript writes; remote conflict copies saved to backup",
				{
					reason: "overleaf_pull_conflict",
					conflicts: conflicts.map((entry) => ({
						path: entry.path,
						state: entry.state,
						localSha256: entry.localSha256,
						remoteSha256: entry.remoteSha256,
						baselineSha256: entry.baselineSha256,
					})),
					backup,
					remoteRevision: prePlan.remote.revision,
				},
			);
		}
		if (prePlan.writes.length === 0 && prePlan.matching.length === 0) {
			return okRead({
				connector: "overleaf",
				action: "pull",
				remoteStatus: "verified",
				remoteVerified: true,
				changed: false,
				projectId: prePlan.binding.projectId,
				localRoot: prePlan.binding.localRoot,
				binding: bindingState.summary,
				previewDigest: preDigest,
				baseStateHash: bindingState.fileHash,
				summary: "overleaf pull: no remote changes to pull (no-op)",
			});
		}
		return await withProjectLock(
			paths,
			"connectors.overleaf.pull",
			async () => {
				const freshState = readBindingState(paths);
				const freshPlanResult = await computePullPlan(paths, freshState, input, payload, port);
				if (!freshPlanResult.ok) {
					return freshPlanResult.error.code === "IO_FAILED"
						? failResult(freshPlanResult.error, "unknown", freshPlanResult.warnings)
						: freshPlanResult;
				}
				const freshPlan = freshPlanResult.data;
				const freshDigest = pullDigestOf(freshPlan, freshState.fileHash, freshPlan.binding);
				if (confirm.previewDigest !== freshDigest) {
					return fail(
						"CONFLICT",
						"overleaf pull preview is stale: remote revision or files changed before apply (zero writes)",
						{
							reason: "preview_digest_mismatch",
							expected: confirm.previewDigest,
							actual: freshDigest,
							remoteRevision: freshPlan.remote.revision,
						},
					);
				}
				if (confirm.bindingFileHash !== undefined && confirm.bindingFileHash !== freshState.fileHash) {
					return fail("CONFLICT", "overleaf binding changed after confirmation", {
						reason: "binding_file_hash_mismatch",
					});
				}
				if (freshPlan.conflicts.length > 0) {
					const { backup, conflicts } = savePullConflictBackup(freshPlan, clock);
					return fail(
						"CONFLICT",
						"overleaf pull conflict: local edits would be overwritten; zero manuscript writes; remote conflict copies saved to backup",
						{
							reason: "overleaf_pull_conflict",
							conflicts: conflicts.map((entry) => ({
								path: entry.path,
								state: entry.state,
								localSha256: entry.localSha256,
								remoteSha256: entry.remoteSha256,
								baselineSha256: entry.baselineSha256,
							})),
							backup,
							remoteRevision: freshPlan.remote.revision,
						},
					);
				}
				if (freshPlan.writes.length === 0 && freshPlan.matching.length === 0) {
					return okRead({
						connector: "overleaf",
						action: "pull",
						remoteStatus: "verified",
						remoteVerified: true,
						changed: false,
						projectId: freshPlan.binding.projectId,
						localRoot: freshPlan.binding.localRoot,
						binding: freshState.summary,
						previewDigest: freshDigest,
						baseStateHash: freshState.fileHash,
						summary: "overleaf pull: no remote changes to pull (no-op)",
					});
				}
				const oldLocalFiles: LocalFile[] = [];
				for (const entry of freshPlan.writes) {
					const existing = freshPlan.local.byPath.get(entry.path);
					if (existing) oldLocalFiles.push(existing);
				}
				const backup = freshPlan.writes.length
					? createOverleafBackup(freshPlan.local, freshPlan.binding.localRoot, clock, {
							operation: "pull",
							projectId: freshPlan.binding.projectId,
							files: oldLocalFiles,
						})
					: undefined;
				const written: string[] = [];
				const created: string[] = [];
				const writeErrors: string[] = [];
				const previousBytes = new Map<string, Buffer | null>();
				for (const entry of freshPlan.writes) {
					const remoteFile = freshPlan.remote.byPath.get(entry.path);
					if (!remoteFile) continue;
					const previous = freshPlan.local.byPath.get(entry.path)?.bytes ?? null;
					previousBytes.set(entry.path, previous);
					try {
						const target = join(freshPlan.local.localRootAbs, ...entry.path.split("/"));
						ensurePrivateDir(dirname(target));
						writeFileAtomic(target, remoteFile.bytes, { mode: 0o644 });
						written.push(entry.path);
						if (previous === null) created.push(entry.path);
					} catch (error) {
						writeErrors.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
						break;
					}
				}
				const restoreLocal = (): boolean => {
					let ok = true;
					for (const [path, previous] of previousBytes) {
						try {
							const target = join(freshPlan.local.localRootAbs, ...path.split("/"));
							if (previous === null) {
								if (existsSync(target)) unlinkSync(target);
							} else {
								ensurePrivateDir(dirname(target));
								writeFileAtomic(target, previous, { mode: 0o644 });
							}
						} catch {
							ok = false;
						}
					}
					return ok;
				};
				if (writeErrors.length > 0) {
					const restored = restoreLocal();
					return fail(
						"IO_FAILED",
						`overleaf pull write failed${restored ? "; local files restored" : "; rollback incomplete"}: ${writeErrors.join("; ")}`,
						{ reason: "overleaf_pull_write_failed", backupRelativePath: backup?.relativePath },
						restored ? "not_committed" : "unknown",
					);
				}
				const verifiedUpdates: Record<string, string> = {};
				const mismatches: Record<string, unknown>[] = [];
				for (const entry of [...freshPlan.writes, ...freshPlan.matching]) {
					const remoteFile = freshPlan.remote.byPath.get(entry.path);
					if (!remoteFile) continue;
					try {
						const target = join(freshPlan.local.localRootAbs, ...entry.path.split("/"));
						const readback = Buffer.from(readFileSync(target));
						const actual = sha256Prefixed(readback);
						if (actual === remoteFile.sha256 && readback.equals(remoteFile.bytes)) {
							verifiedUpdates[entry.path] = remoteFile.sha256;
						} else {
							mismatches.push({ path: entry.path, expected: remoteFile.sha256, actual });
						}
					} catch (error) {
						mismatches.push({
							path: entry.path,
							expected: remoteFile.sha256,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				if (mismatches.length > 0) {
					const restored = restoreLocal();
					return fail(
						"CONFLICT",
						`overleaf pull readback mismatch${restored ? "; local files restored" : "; rollback incomplete"}`,
						{
							reason: "overleaf_pull_readback_mismatch",
							mismatches,
							backupRelativePath: backup?.relativePath,
						},
						restored ? "not_committed" : "unknown",
					);
				}
				const nextBaseline = mergeBaselineFiles(freshPlan.baseline, verifiedUpdates, freshPlan.remote.revision);
				const nextBinding = makeBindingRecord({
					projectId: freshPlan.binding.projectId,
					...(freshPlan.binding.label !== undefined ? { label: freshPlan.binding.label } : {}),
					localRoot: freshPlan.binding.localRoot,
					baseline: nextBaseline,
					boundAt: freshPlan.binding.boundAt,
				});
				let writtenBinding: ReturnType<typeof writeBindingAtomic>;
				try {
					writtenBinding = writeBindingAtomic(paths, clock, nextBinding, freshState.fileHash);
				} catch (error) {
					const restored = restoreLocal();
					return fail(
						"IO_FAILED",
						`overleaf pull binding update failed${restored ? "; local files restored" : "; rollback incomplete"}: ${error instanceof Error ? error.message : String(error)}`,
						{
							reason: "overleaf_binding_update_failed",
							backupRelativePath: backup?.relativePath,
						},
						restored ? "not_committed" : "unknown",
					);
				}
				return okCommitted({
					connector: "overleaf",
					action: "pull",
					remoteStatus: "verified",
					remoteVerified: true,
					changed: true,
					projectId: freshPlan.binding.projectId,
					localRoot: freshPlan.binding.localRoot,
					previewDigest: freshDigest,
					baseStateHash: freshState.fileHash,
					bindingFileHash: writtenBinding.fileHash,
					backup,
					diff: freshPlan.diff,
					pull: {
						revision: freshPlan.remote.revision,
						written,
						created,
						skipped: freshPlan.warnings,
					},
					readback: {
						verified: true,
						verifiedFiles: Object.keys(verifiedUpdates).sort(),
					},
					binding: writtenBinding.summary,
					baseline: nextBinding.baseline,
				});
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}
