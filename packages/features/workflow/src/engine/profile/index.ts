// User research profile (W05): cross-project collaboration preferences and
// method experience. The profile is a user sidecar stored at
// <agentDir>/research-profile.json (schema pg-research-profile-1), outside the
// project directory, project state, Git and Save Work snapshots.
//
// Reads are strictly zero-write. Writes are planned (previewDigest +
// baseStateHash), applied only through the host workflow_apply confirmation
// gate, guarded by optional expectedRevision CAS, backed up before replacement,
// written atomically with 0600 and verified by readback. Corrupt or linked
// profile files fail closed without being overwritten.

import { randomBytes } from "node:crypto";
import {
	chmodSync as chmodSyncRaw,
	closeSync,
	existsSync as existsSyncRaw,
	fstatSync,
	fsyncSync,
	lstatSync as lstatSyncRaw,
	openSync as openSyncRaw,
	readFileSync as readFileSyncRaw,
	readSync,
	realpathSync as realpathSyncRaw,
	renameSync as renameSyncRaw,
	unlinkSync as unlinkSyncRaw,
	writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { ISO_DATE_TIME_PATTERN } from "../contracts/state.ts";
import { failFromError, okCommitted, okRead } from "../result.ts";
import { canonicalJson, formatJson, sha256Hex } from "../storage/index.ts";

export const PROFILE_SCHEMA_VERSION = "pg-research-profile-1" as const;

export const PROFILE_FILENAME = "research-profile.json" as const;

export const PROFILE_BACKUP_FILENAME = "research-profile.backup.json" as const;

export const PROFILE_ACTIONS = [
	"profile_add",
	"profile_update",
	"profile_pause",
	"profile_resume",
	"profile_delete",
	"profile_mark_reviewed",
] as const;

export type ProfileAction = (typeof PROFILE_ACTIONS)[number];

export const PROFILE_ENTRY_KINDS = ["collaboration_preference", "method_experience"] as const;

export type ProfileEntryKind = (typeof PROFILE_ENTRY_KINDS)[number];

export const PROFILE_ORIGINS = ["user_explicit", "verified_experience", "observed_inference"] as const;

export type ProfileOrigin = (typeof PROFILE_ORIGINS)[number];

export const PROFILE_STATUSES = ["active", "paused", "deleted", "superseded", "moved"] as const;

export type ProfileStatus = (typeof PROFILE_STATUSES)[number];

export interface ProfileEntry {
	readonly id: string;
	readonly kind: ProfileEntryKind;
	readonly text: string;
	readonly directions: readonly string[];
	readonly methods?: readonly string[];
	readonly applicability?: string;
	readonly conditions?: string;
	readonly limits?: string;
	readonly origin: ProfileOrigin;
	readonly status: ProfileStatus;
	readonly reason?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly supersedes?: string;
	readonly supersededBy?: string;
}

export interface ProfileChangeRecord {
	readonly at: string;
	readonly action: "add" | "update" | "pause" | "resume" | "delete" | "move" | "supersede";
	readonly id: string;
	readonly kind: ProfileEntryKind;
	readonly origin: ProfileOrigin;
	readonly reason?: string;
	readonly hash: string;
	readonly previousHash?: string;
	readonly revision: number;
}

export interface ProfileTombstone {
	readonly fingerprint: string;
	readonly id: string;
	readonly kind: ProfileEntryKind;
	readonly origin: ProfileOrigin;
	readonly action: string;
	readonly at: string;
}

export interface ProfileDocument {
	readonly schemaVersion: typeof PROFILE_SCHEMA_VERSION;
	readonly revision: number;
	readonly reviewedAt: string | null;
	readonly updatedAt: string | null;
	readonly entries: readonly ProfileEntry[];
	readonly changes: readonly ProfileChangeRecord[];
	readonly tombstones: readonly ProfileTombstone[];
}

export interface ProfilePreview {
	readonly action: ProfileAction;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly revision: number;
	readonly nextRevision: number;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly data: Record<string, unknown>;
}

const MAX_PROFILE_BYTES = 1024 * 1024;

const ENTRY_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const DIRECTION_TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const PLACEHOLDER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|n\/a|none|待补|待定|占位|未填写|\.{3,}|…+)$/i;

const ENTRY_FIELDS = new Set([
	"id",
	"kind",
	"text",
	"directions",
	"methods",
	"applicability",
	"conditions",
	"limits",
	"origin",
	"status",
	"reason",
	"createdAt",
	"updatedAt",
	"supersedes",
	"supersededBy",
]);

const DOCUMENT_FIELDS = new Set([
	"schemaVersion",
	"revision",
	"reviewedAt",
	"updatedAt",
	"entries",
	"changes",
	"tombstones",
]);

const CHANGE_FIELDS = new Set(["at", "action", "id", "kind", "origin", "reason", "hash", "previousHash", "revision"]);

const TOMBSTONE_FIELDS = new Set(["fingerprint", "id", "kind", "origin", "action", "at"]);

const FORBIDDEN_KEY_PATTERN =
	/secret|permission|approval|authorization|authorisation|acceptance|credential|password|passwd|tok(?:en|ens)/i;

const FORBIDDEN_TERM_PATTERN =
	/permission|approval|authorization|authorisation|acceptance|secret|credential|password|passwd|api[_ -]?key|access[_ -]?token|\btoken\b|权限|审批|授权|验收|密钥|密码|凭据|口令/i;

const ABSOLUTE_PATH_PATTERN =
	/(?:^|[^A-Za-z0-9_.-])~[\\/]|(?:^|[^A-Za-z0-9_.-])[\\/](?:[A-Za-z0-9_.-]+\/)+|(?:^|[^A-Za-z0-9_.-])[A-Za-z]:[\\/]|file:\/\/|\\\\/i;

const TRAVERSAL_PATTERN = /\.\.[\\/]|(?:^|[\\/])\.\.(?:$|[\\/])/;

const PROJECT_PRIVATE_PATH_PATTERN = /(?:PhysGo|phases|records|state)[\\/]/i;

const PROFILE_PAYLOAD_KEYS = new Set([
	"action",
	"profile",
	"entry",
	"profileId",
	"id",
	"kind",
	"text",
	"directions",
	"methods",
	"applicability",
	"conditions",
	"limits",
	"origin",
	"status",
	"disposition",
	"reason",
	"supersedes",
	"supersededBy",
	"expectedRevision",
	"reviewedAt",
	"since",
	"includeInactive",
]);

type PlainRecord = Record<string, unknown>;

function defaultClock(): ClockPort {
	return { now: () => new Date().toISOString() };
}

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function digestPayload(payload: unknown): string {
	return `sha256:${sha256Hex(canonicalJson(payload))}`;
}

function nowIso(clock: ClockPort): string {
	const value = clock.now();
	if (typeof value !== "string" || !ISO_DATE_TIME_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid ISO timestamp");
	}
	return value;
}

function requireProfileActor(actor: unknown): WorkflowActor {
	if (!isWorkflowActor(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", "profile writes require a valid workflow actor");
	}
	if (actor.kind === "ai") {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"profile writes require a host user/owner actor; ai cannot write the user research profile",
		);
	}
	if (actor.kind === "owner" && actor.operation.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "profile owner actor requires an operation");
	}
	return actor;
}

function parseAction(raw: unknown): ProfileAction {
	if (typeof raw !== "string" || !(PROFILE_ACTIONS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `profile action must be one of ${PROFILE_ACTIONS.join("|")}`);
	}
	return raw as ProfileAction;
}

// ---------------------------------------------------------------------------
// containment / secure file primitives (agentDir sidecar, never project state)
// ---------------------------------------------------------------------------

interface ProfileLocation {
	readonly agentDir: string;
	readonly profilePath: string;
	readonly backupPath: string;
}

function assertSafeAgentDir(agentDir: string): string {
	if (typeof agentDir !== "string" || agentDir.length === 0 || agentDir.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir must be a non-empty path without NUL");
	}
	if (!isAbsolute(agentDir)) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir must be an absolute path");
	}
	const abs = resolve(agentDir);
	let stat: ReturnType<typeof lstatSyncRaw>;
	try {
		stat = lstatSyncRaw(abs);
	} catch {
		throw new WorkflowOperationError("NOT_FOUND", "agentDir does not exist", { agentDir: abs });
	}
	if (stat.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir must not be a symlink");
	}
	if (!stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir must be a real directory");
	}
	const real = realpathSyncRaw(abs);
	if (resolve(real) !== abs) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir path contains a symlink or non-canonical segment");
	}
	return abs;
}

function resolveProfileLocation(agentDir: string): ProfileLocation {
	const abs = assertSafeAgentDir(agentDir);
	return {
		agentDir: abs,
		profilePath: join(abs, PROFILE_FILENAME),
		backupPath: join(abs, PROFILE_BACKUP_FILENAME),
	};
}

function assertProfileFileSafe(path: string, label: string, options: { readonly allowMissing: boolean }): boolean {
	let stat: ReturnType<typeof lstatSyncRaw>;
	try {
		stat = lstatSyncRaw(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") {
			if (options.allowMissing) return false;
			throw new WorkflowOperationError("NOT_FOUND", `${label} does not exist`);
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`${label} could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stat.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not be a symlink`, { path: label });
	}
	if (!stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a regular file`, { path: label });
	}
	if (stat.nlink !== 1) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not be a hard link`, { path: label });
	}
	return true;
}

function readRawProfileFile(location: ProfileLocation): string | null {
	const exists = assertProfileFileSafe(location.profilePath, PROFILE_FILENAME, { allowMissing: true });
	if (!exists) return null;
	const before = lstatSyncRaw(location.profilePath, { bigint: true });
	if (before.size > BigInt(MAX_PROFILE_BYTES)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} exceeds ${MAX_PROFILE_BYTES} bytes`, {
			path: PROFILE_FILENAME,
			reason: "too_large",
		});
	}
	let fd: number | undefined;
	try {
		fd = openSyncRaw(location.profilePath, "r");
		const opened = fstatSync(fd, { bigint: true });
		const pathStat = lstatSyncRaw(location.profilePath, { bigint: true });
		if (!opened.isFile() || opened.nlink !== 1n || pathStat.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `${PROFILE_FILENAME} changed to a link or non-file`);
		}
		if (opened.dev !== before.dev || opened.ino !== before.ino) {
			throw new WorkflowOperationError("CONFLICT", `${PROFILE_FILENAME} changed while reading`);
		}
		const size = Number(opened.size);
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const read = readSync(fd, buffer, offset, size - offset, offset);
			if (read <= 0) break;
			offset += read;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`${PROFILE_FILENAME} could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

function fsyncDirectoryBestEffort(dirPath: string): void {
	try {
		const fd = openSyncRaw(dirPath, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync is best effort; atomic rename already completed.
	}
}

function writeProfileFileAtomic(targetPath: string, content: string, label: string): void {
	const dir = dirname(targetPath);
	const tempPath = join(dir, `.${label}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	const bytes = Buffer.from(content, "utf8");
	let fd: number | undefined;
	try {
		fd = openSyncRaw(tempPath, "wx", 0o600);
		let offset = 0;
		while (offset < bytes.length) {
			const written = writeSync(fd, bytes, offset, bytes.length - offset);
			if (written <= 0) throw new Error("Failed to write all staged profile bytes");
			offset += written;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSyncRaw(tempPath, targetPath);
		fsyncDirectoryBestEffort(dir);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error while handling failure
			}
		}
		try {
			if (existsSyncRaw(tempPath)) unlinkSyncRaw(tempPath);
		} catch {
			// best effort temp cleanup
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`atomic write failed for ${label}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	// Read back and verify mode/size/content; the target must remain a plain file.
	const stat = lstatSyncRaw(targetPath, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n) {
		throw new WorkflowOperationError("IO_FAILED", `${label} readback found a link or non-file`);
	}
	if ((Number(stat.mode) & 0o077) !== 0) {
		// Tighten permissions fail-closed without ever widening access.
		try {
			chmodSyncRaw(targetPath, 0o600);
		} catch {
			throw new WorkflowOperationError("IO_FAILED", `${label} could not be restricted to 0600`);
		}
	}
	const readBack = readFileSyncRaw(targetPath, "utf8");
	if (readBack !== content) {
		throw new WorkflowOperationError("IO_FAILED", `${label} readback verification failed`);
	}
}

function ensureAgentDirPrivate(location: ProfileLocation): void {
	const stat = lstatSyncRaw(location.agentDir);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "agentDir must be a real directory");
	}
	if ((stat.mode & 0o077) === 0) return;
	try {
		chmodSyncRaw(location.agentDir, 0o700);
	} catch {
		throw new WorkflowOperationError("IO_FAILED", "agentDir could not be restricted to 0700 for the user profile");
	}
}

function readBackupExists(location: ProfileLocation): boolean {
	try {
		const stat = lstatSyncRaw(location.backupPath);
		return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
	} catch {
		return false;
	}
}

function backupProfileContent(location: ProfileLocation, previousRaw: string): void {
	assertProfileFileSafe(location.backupPath, PROFILE_BACKUP_FILENAME, { allowMissing: true });
	writeProfileFileAtomic(location.backupPath, previousRaw, PROFILE_BACKUP_FILENAME);
}

// ---------------------------------------------------------------------------
// validation / schema
// ---------------------------------------------------------------------------

function assertNoForbiddenKeys(value: unknown, path: string): void {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) assertNoForbiddenKeys(item, `${path}[${index}]`);
		return;
	}
	if (!isPlainRecord(value)) return;
	for (const key of Object.keys(value)) {
		if (FORBIDDEN_KEY_PATTERN.test(key)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`profile ${path}.${key} is a forbidden secret/permission/approval/authorization/acceptance field`,
			);
		}
		assertNoForbiddenKeys(value[key], `${path}.${key}`);
	}
}

function assertSafeTextContent(value: string, label: string): void {
	if (CONTROL_CHARS.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} contains control characters`);
	}
	let normalized = value.normalize("NFKC");
	try {
		normalized = decodeURIComponent(normalized);
	} catch {
		// Keep the NFKC-normalized text when percent escapes are malformed.
	}
	const candidates = [value, normalized];
	if (candidates.some((item) => TRAVERSAL_PATTERN.test(item) || ABSOLUTE_PATH_PATTERN.test(item))) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain absolute or traversal paths`);
	}
	if (candidates.some((item) => PROJECT_PRIVATE_PATH_PATTERN.test(item))) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`${label} must not reference project-private paths (PhysGo/, phases/, records/, state/)`,
		);
	}
	if (candidates.some((item) => FORBIDDEN_TERM_PATTERN.test(item))) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`${label} must not reference secret or permission/approval/authorization/acceptance authority`,
		);
	}
}

function assertNonPlaceholder(value: string, label: string): void {
	const cleaned = value
		.trim()
		.replace(/^(?:[-*+]\s+)/, "")
		.trim();
	if (cleaned.length === 0 || PLACEHOLDER_PATTERN.test(cleaned.replace(/[。.!！?？:：]+$/g, ""))) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be non-empty and non-placeholder`);
	}
}

function requireSafeText(raw: unknown, label: string, options: { readonly max: number }): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be non-empty`);
	}
	if (trimmed.length > options.max) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${options.max} chars`);
	}
	assertNonPlaceholder(trimmed, label);
	assertSafeTextContent(trimmed, label);
	return trimmed;
}

function optionalSafeText(
	raw: unknown,
	label: string,
	options: { readonly max: number; readonly allowEmpty?: boolean },
): string | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return undefined;
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string or null`);
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		if (options.allowEmpty) return undefined;
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be non-empty`);
	}
	if (trimmed.length > options.max) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${options.max} chars`);
	}
	assertNonPlaceholder(trimmed, label);
	assertSafeTextContent(trimmed, label);
	return trimmed;
}

function requireReason(raw: unknown, label: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	if (trimmed.length > 500) throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds 500 chars`);
	assertNonPlaceholder(trimmed, label);
	assertSafeTextContent(trimmed, label);
	return trimmed;
}

function normalizeTokens(raw: unknown, label: string, options: { readonly required: boolean }): string[] | undefined {
	if (raw === undefined || raw === null) {
		if (options.required) throw new WorkflowOperationError("INVALID_INPUT", `${label} is required`);
		return undefined;
	}
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array of strings`);
	}
	if (raw.length > 32) throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds 32 items`);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} entries must be strings`);
		}
		const token = item.trim().toLowerCase();
		if (!DIRECTION_TOKEN.test(token) || token.includes("..")) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`${label} entry must be a safe lowercase token (letters/digits/._-): ${item}`,
			);
		}
		if (FORBIDDEN_TERM_PATTERN.test(token) || /(?:PhysGo|phases|records|state)/i.test(token)) {
			throw new WorkflowOperationError("PATH_DENIED", `${label} entry is not allowed: ${item}`);
		}
		if (!seen.has(token)) {
			seen.add(token);
			out.push(token);
		}
	}
	if (options.required && out.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must contain at least one direction`);
	}
	return out.length > 0 ? out : undefined;
}

function normalizeKind(raw: unknown, label = "profile entry kind"): ProfileEntryKind {
	if (typeof raw !== "string" || !(PROFILE_ENTRY_KINDS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be one of ${PROFILE_ENTRY_KINDS.join("|")}`);
	}
	return raw as ProfileEntryKind;
}

function normalizeOrigin(raw: unknown, label = "profile entry origin"): ProfileOrigin {
	if (typeof raw !== "string" || !(PROFILE_ORIGINS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be one of ${PROFILE_ORIGINS.join("|")}`);
	}
	return raw as ProfileOrigin;
}

function contentFingerprint(entry: {
	readonly kind: ProfileEntryKind;
	readonly text: string;
	readonly directions: readonly string[];
	readonly methods?: readonly string[];
	readonly applicability?: string;
	readonly conditions?: string;
	readonly limits?: string;
}): string {
	const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
	return sha256Hex(
		canonicalJson({
			kind: entry.kind,
			text: normalize(entry.text),
			directions: [...entry.directions].sort(),
			methods: entry.methods ? [...entry.methods].sort() : [],
			applicability: entry.applicability ? normalize(entry.applicability) : null,
			conditions: entry.conditions ? normalize(entry.conditions) : null,
			limits: entry.limits ? normalize(entry.limits) : null,
		}),
	);
}

function validateEntryRecord(raw: unknown, label: string): ProfileEntry {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label} must be an object`);
	}
	for (const key of Object.keys(raw)) {
		if (!ENTRY_FIELDS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label} contains unsupported field: ${key}`);
		}
	}
	if (typeof raw.id !== "string" || !ENTRY_ID_SAFE.test(raw.id)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.id is invalid`);
	}
	const kind = raw.kind;
	if (typeof kind !== "string" || !(PROFILE_ENTRY_KINDS as readonly string[]).includes(kind)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.kind is invalid`);
	}
	if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.text is invalid`);
	}
	const directions = raw.directions;
	if (
		!Array.isArray(directions) ||
		directions.some((item) => typeof item !== "string" || !DIRECTION_TOKEN.test(item))
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.directions is invalid`);
	}
	if (raw.methods !== undefined) {
		if (
			!Array.isArray(raw.methods) ||
			raw.methods.some((item) => typeof item !== "string" || !DIRECTION_TOKEN.test(item))
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label}.methods is invalid`);
		}
	}
	for (const key of ["applicability", "conditions", "limits", "reason", "supersedes", "supersededBy"] as const) {
		if (raw[key] !== undefined && typeof raw[key] !== "string") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label}.${key} must be a string`);
		}
	}
	if (raw.kind === "method_experience" && (typeof raw.applicability !== "string" || raw.applicability.length === 0)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.applicability is required for method_experience`);
	}
	if (typeof raw.origin !== "string" || !(PROFILE_ORIGINS as readonly string[]).includes(raw.origin)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.origin is invalid`);
	}
	if (typeof raw.status !== "string" || !(PROFILE_STATUSES as readonly string[]).includes(raw.status)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.status is invalid`);
	}
	for (const key of ["createdAt", "updatedAt"] as const) {
		if (typeof raw[key] !== "string" || !ISO_DATE_TIME_PATTERN.test(raw[key] as string)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label}.${key} must be an ISO date-time`);
		}
	}
	return {
		id: raw.id as string,
		kind: raw.kind as ProfileEntryKind,
		text: raw.text as string,
		directions: [...(raw.directions as string[])],
		...(raw.methods !== undefined ? { methods: [...(raw.methods as string[])] } : {}),
		...(raw.applicability !== undefined ? { applicability: raw.applicability as string } : {}),
		...(raw.conditions !== undefined ? { conditions: raw.conditions as string } : {}),
		...(raw.limits !== undefined ? { limits: raw.limits as string } : {}),
		origin: raw.origin as ProfileOrigin,
		status: raw.status as ProfileStatus,
		...(raw.reason !== undefined ? { reason: raw.reason as string } : {}),
		createdAt: raw.createdAt as string,
		updatedAt: raw.updatedAt as string,
		...(raw.supersedes !== undefined ? { supersedes: raw.supersedes as string } : {}),
		...(raw.supersededBy !== undefined ? { supersededBy: raw.supersededBy as string } : {}),
	};
}

function validateChangeRecord(raw: unknown, label: string): ProfileChangeRecord {
	if (!isPlainRecord(raw)) throw new WorkflowOperationError("STATE_CORRUPT", `${label} must be an object`);
	for (const key of Object.keys(raw)) {
		if (!CHANGE_FIELDS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label} contains unsupported field: ${key}`);
		}
	}
	const actions = ["add", "update", "pause", "resume", "delete", "move", "supersede"] as const;
	if (typeof raw.at !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.at)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.at is invalid`);
	}
	if (typeof raw.action !== "string" || !(actions as readonly string[]).includes(raw.action)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.action is invalid`);
	}
	if (typeof raw.id !== "string" || !ENTRY_ID_SAFE.test(raw.id)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.id is invalid`);
	}
	if (typeof raw.kind !== "string" || !(PROFILE_ENTRY_KINDS as readonly string[]).includes(raw.kind)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.kind is invalid`);
	}
	if (typeof raw.origin !== "string" || !(PROFILE_ORIGINS as readonly string[]).includes(raw.origin)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.origin is invalid`);
	}
	if (typeof raw.hash !== "string" || !/^[0-9a-f]{64}$/.test(raw.hash)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.hash is invalid`);
	}
	if (
		raw.previousHash !== undefined &&
		(typeof raw.previousHash !== "string" || !/^[0-9a-f]{64}$/.test(raw.previousHash))
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.previousHash is invalid`);
	}
	if (raw.reason !== undefined && typeof raw.reason !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.reason must be a string`);
	}
	if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 0) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.revision is invalid`);
	}
	return {
		at: raw.at as string,
		action: raw.action as ProfileChangeRecord["action"],
		id: raw.id as string,
		kind: raw.kind as ProfileEntryKind,
		origin: raw.origin as ProfileOrigin,
		...(raw.reason !== undefined ? { reason: raw.reason as string } : {}),
		hash: raw.hash as string,
		...(raw.previousHash !== undefined ? { previousHash: raw.previousHash as string } : {}),
		revision: raw.revision as number,
	};
}

function validateTombstone(raw: unknown, label: string): ProfileTombstone {
	if (!isPlainRecord(raw)) throw new WorkflowOperationError("STATE_CORRUPT", `${label} must be an object`);
	for (const key of Object.keys(raw)) {
		if (!TOMBSTONE_FIELDS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label} contains unsupported field: ${key}`);
		}
	}
	if (typeof raw.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(raw.fingerprint)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label}.fingerprint is invalid`);
	}
	if (typeof raw.id !== "string" || typeof raw.kind !== "string" || typeof raw.origin !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label} entry fields are invalid`);
	}
	if (typeof raw.action !== "string" || typeof raw.at !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.at)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${label} action/at is invalid`);
	}
	return {
		fingerprint: raw.fingerprint as string,
		id: raw.id as string,
		kind: raw.kind as ProfileEntryKind,
		origin: raw.origin as ProfileOrigin,
		action: raw.action as string,
		at: raw.at as string,
	};
}

function parseProfileDocument(rawText: string, location: ProfileLocation): ProfileDocument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${PROFILE_FILENAME} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{
				path: PROFILE_FILENAME,
				reason: "invalid_json",
				backupAvailable: readBackupExists(location),
				recovery: `restore ${PROFILE_BACKUP_FILENAME} or repair ${PROFILE_FILENAME}; corrupt file was left untouched`,
			},
		);
	}
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} must contain a JSON object`);
	}
	for (const key of Object.keys(parsed)) {
		if (!DOCUMENT_FIELDS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} contains unsupported field: ${key}`);
		}
	}
	if (parsed.schemaVersion !== PROFILE_SCHEMA_VERSION) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${PROFILE_FILENAME} schemaVersion must be "${PROFILE_SCHEMA_VERSION}"`,
		);
	}
	if (typeof parsed.revision !== "number" || !Number.isInteger(parsed.revision) || parsed.revision < 0) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} revision is invalid`);
	}
	if (parsed.reviewedAt !== null && parsed.reviewedAt !== undefined) {
		if (typeof parsed.reviewedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(parsed.reviewedAt)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} reviewedAt is invalid`);
		}
	}
	if (parsed.updatedAt !== null && parsed.updatedAt !== undefined) {
		if (typeof parsed.updatedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(parsed.updatedAt)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} updatedAt is invalid`);
		}
	}
	if (!Array.isArray(parsed.entries)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} entries must be an array`);
	}
	if (!Array.isArray(parsed.changes)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} changes must be an array`);
	}
	if (!Array.isArray(parsed.tombstones)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${PROFILE_FILENAME} tombstones must be an array`);
	}
	const entries = parsed.entries.map((entry, index) => validateEntryRecord(entry, `entries[${index}]`));
	const ids = new Set<string>();
	for (const entry of entries) {
		if (ids.has(entry.id)) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`${PROFILE_FILENAME} contains duplicate entry id: ${entry.id}`,
			);
		}
		ids.add(entry.id);
	}
	const changes = parsed.changes.map((item, index) => validateChangeRecord(item, `changes[${index}]`));
	const tombstones = parsed.tombstones.map((item, index) => validateTombstone(item, `tombstones[${index}]`));
	return {
		schemaVersion: PROFILE_SCHEMA_VERSION,
		revision: parsed.revision as number,
		reviewedAt: (parsed.reviewedAt as string | undefined) ?? null,
		updatedAt: (parsed.updatedAt as string | undefined) ?? null,
		entries,
		changes,
		tombstones,
	};
}

function blankDocument(): ProfileDocument {
	return {
		schemaVersion: PROFILE_SCHEMA_VERSION,
		revision: 0,
		reviewedAt: null,
		updatedAt: null,
		entries: [],
		changes: [],
		tombstones: [],
	};
}

interface LoadedProfile {
	readonly exists: boolean;
	readonly raw: string | null;
	readonly rawHash: string | null;
	readonly document: ProfileDocument;
}

function loadProfile(location: ProfileLocation): LoadedProfile {
	const raw = readRawProfileFile(location);
	if (raw === null) {
		return { exists: false, raw: null, rawHash: null, document: blankDocument() };
	}
	const document = parseProfileDocument(raw, location);
	return { exists: true, raw, rawHash: `sha256:${sha256Hex(raw)}`, document };
}

// ---------------------------------------------------------------------------
// entry construction / mutation planning
// ---------------------------------------------------------------------------

function profileSource(payload: PlainRecord): PlainRecord {
	const nested = isPlainRecord(payload.profile) ? payload.profile : isPlainRecord(payload.entry) ? payload.entry : {};
	const merged: PlainRecord = { ...nested, ...payload };
	delete merged.profile;
	delete merged.entry;
	return merged;
}

function nextEntryId(entries: readonly ProfileEntry[]): string {
	let max = 0;
	for (const entry of entries) {
		const match = /^P-([0-9]+)$/.exec(entry.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `P-${String(max + 1).padStart(3, "0")}`;
}

function parseExpectedRevision(payload: PlainRecord): number | undefined {
	const raw = payload.expectedRevision;
	const value = raw === undefined && isPlainRecord(payload.profile) ? payload.profile.expectedRevision : raw;
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "profile expectedRevision must be a non-negative integer");
	}
	return value;
}

function resolveEntryId(payload: PlainRecord): string {
	const raw = payload.id ?? payload.profileId;
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "profile action requires entry id");
	}
	const id = raw.trim();
	if (!ENTRY_ID_SAFE.test(id)) {
		throw new WorkflowOperationError("INVALID_INPUT", "profile entry id has invalid format");
	}
	return id;
}

function buildNewEntryFields(source: PlainRecord): {
	readonly kind: ProfileEntryKind;
	readonly text: string;
	readonly directions: string[];
	readonly methods?: string[];
	readonly applicability?: string;
	readonly conditions?: string;
	readonly limits?: string;
	readonly origin: ProfileOrigin;
	readonly reason?: string;
	readonly supersedes?: string;
	readonly status?: unknown;
} {
	const kind = normalizeKind(source.kind);
	const text = requireSafeText(source.text, "profile entry text", { max: 2000 });
	const directions = normalizeTokens(source.directions, "profile entry directions", { required: true }) as string[];
	const methods = normalizeTokens(source.methods, "profile entry methods", { required: false });
	const applicability =
		source.applicability === undefined || source.applicability === null
			? undefined
			: optionalSafeText(source.applicability, "profile entry applicability", { max: 1000 });
	if (kind === "method_experience" && applicability === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"method_experience profile entries require applicability (when/where the method applies)",
		);
	}
	const conditions = optionalSafeText(source.conditions, "profile entry conditions", { max: 1000 });
	const limits = optionalSafeText(source.limits, "profile entry limits", { max: 1000 });
	const origin = normalizeOrigin(source.origin);
	const reason = requireReason(source.reason, "profile entry reason");
	let supersedes: string | undefined;
	if (source.supersedes !== undefined && source.supersedes !== null) {
		if (typeof source.supersedes !== "string" || !ENTRY_ID_SAFE.test(source.supersedes)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry supersedes must be a valid entry id");
		}
		supersedes = source.supersedes;
	}
	if (source.status !== undefined && source.status !== null && source.status !== "active") {
		throw new WorkflowOperationError("INVALID_INPUT", "profile_add creates active entries; use pause/delete actions");
	}
	return {
		kind,
		text,
		directions,
		...(methods !== undefined ? { methods } : {}),
		...(applicability !== undefined ? { applicability } : {}),
		...(conditions !== undefined ? { conditions } : {}),
		...(limits !== undefined ? { limits } : {}),
		origin,
		...(reason !== undefined ? { reason } : {}),
		...(supersedes !== undefined ? { supersedes } : {}),
		...(source.status !== undefined ? { status: source.status } : {}),
	};
}

function applyUpdateFields(existing: ProfileEntry, source: PlainRecord): ProfileEntry {
	const kind = hasOwn(source, "kind") ? normalizeKind(source.kind) : existing.kind;
	const text = hasOwn(source, "text")
		? requireSafeText(source.text, "profile entry text", { max: 2000 })
		: existing.text;
	const directions = hasOwn(source, "directions")
		? (normalizeTokens(source.directions, "profile entry directions", { required: true }) as string[])
		: [...existing.directions];
	let methods: string[] | undefined = existing.methods ? [...existing.methods] : undefined;
	if (hasOwn(source, "methods")) {
		methods = normalizeTokens(source.methods, "profile entry methods", { required: false });
		if (source.methods === null || (Array.isArray(source.methods) && source.methods.length === 0))
			methods = undefined;
	}
	let applicability: string | undefined = existing.applicability;
	if (hasOwn(source, "applicability")) {
		if (source.applicability === null || source.applicability === "") applicability = undefined;
		else applicability = optionalSafeText(source.applicability, "profile entry applicability", { max: 1000 });
	}
	let conditions: string | undefined = existing.conditions;
	if (hasOwn(source, "conditions")) {
		if (source.conditions === null || source.conditions === "") conditions = undefined;
		else conditions = optionalSafeText(source.conditions, "profile entry conditions", { max: 1000 });
	}
	let limits: string | undefined = existing.limits;
	if (hasOwn(source, "limits")) {
		if (source.limits === null || source.limits === "") limits = undefined;
		else limits = optionalSafeText(source.limits, "profile entry limits", { max: 1000 });
	}
	const origin = hasOwn(source, "origin") ? normalizeOrigin(source.origin) : existing.origin;
	if (existing.origin === "user_explicit" && origin === "observed_inference") {
		throw new WorkflowOperationError("CONFLICT", "observed_inference cannot override a user_explicit profile entry");
	}
	if (kind === "method_experience" && (applicability === undefined || applicability.length === 0)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"method_experience profile entries require applicability (when/where the method applies)",
		);
	}
	const reason = hasOwn(source, "reason") ? requireReason(source.reason, "profile entry reason") : existing.reason;
	let supersedes = existing.supersedes;
	if (hasOwn(source, "supersedes")) {
		if (source.supersedes === null) supersedes = undefined;
		else if (typeof source.supersedes !== "string" || !ENTRY_ID_SAFE.test(source.supersedes)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry supersedes must be a valid entry id");
		} else supersedes = source.supersedes;
	}
	if (hasOwn(source, "status") && source.status !== undefined && source.status !== null) {
		if (source.status !== existing.status) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"profile_update changes content only; use pause/resume/delete for status transitions",
			);
		}
	}
	return {
		id: existing.id,
		kind,
		text,
		directions,
		...(methods !== undefined ? { methods } : {}),
		...(applicability !== undefined ? { applicability } : {}),
		...(conditions !== undefined ? { conditions } : {}),
		...(limits !== undefined ? { limits } : {}),
		origin,
		status: existing.status,
		...(reason !== undefined ? { reason } : {}),
		createdAt: existing.createdAt,
		updatedAt: existing.updatedAt,
		...(supersedes !== undefined ? { supersedes } : {}),
		...(existing.supersededBy !== undefined ? { supersededBy: existing.supersededBy } : {}),
	};
}

interface PlanContext {
	readonly location: ProfileLocation;
	readonly loaded: LoadedProfile;
	readonly clock: ClockPort;
	readonly now: string;
}

interface MutationResult {
	readonly document: ProfileDocument;
	readonly changed: boolean;
	readonly entry?: ProfileEntry;
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly previewData: Record<string, unknown>;
}

function documentWith(
	base: ProfileDocument,
	now: string,
	updates: {
		readonly entries?: readonly ProfileEntry[];
		readonly changes?: readonly ProfileChangeRecord[];
		readonly tombstones?: readonly ProfileTombstone[];
		readonly reviewedAt?: string | null;
	},
): ProfileDocument {
	return {
		schemaVersion: PROFILE_SCHEMA_VERSION,
		revision: base.revision + 1,
		reviewedAt: updates.reviewedAt !== undefined ? updates.reviewedAt : base.reviewedAt,
		updatedAt: now,
		entries: updates.entries ?? base.entries,
		changes: updates.changes ?? base.changes,
		tombstones: updates.tombstones ?? base.tombstones,
	};
}

function tombstoneFor(entry: ProfileEntry, action: string, at: string): ProfileTombstone {
	return {
		fingerprint: contentFingerprint(entry),
		id: entry.id,
		kind: entry.kind,
		origin: entry.origin,
		action,
		at,
	};
}

function hasTombstone(document: ProfileDocument, fingerprint: string): boolean {
	return document.tombstones.some((item) => item.fingerprint === fingerprint);
}

function planAdd(ctx: PlanContext, source: PlainRecord): MutationResult {
	const fields = buildNewEntryFields(source);
	if (fields.status !== undefined && fields.status !== "active") {
		throw new WorkflowOperationError("INVALID_INPUT", "profile_add creates active entries only");
	}
	const providedId = source.id ?? source.profileId;
	let id: string;
	if (providedId !== undefined && providedId !== null) {
		if (typeof providedId !== "string" || !ENTRY_ID_SAFE.test(providedId)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry id has invalid format");
		}
		id = providedId;
		if (ctx.loaded.document.entries.some((entry) => entry.id === id)) {
			throw new WorkflowOperationError("CONFLICT", `profile entry id already exists: ${id}`);
		}
	} else {
		id = nextEntryId(ctx.loaded.document.entries);
	}
	const draft: ProfileEntry = {
		id,
		kind: fields.kind,
		text: fields.text,
		directions: fields.directions,
		...(fields.methods !== undefined ? { methods: fields.methods } : {}),
		...(fields.applicability !== undefined ? { applicability: fields.applicability } : {}),
		...(fields.conditions !== undefined ? { conditions: fields.conditions } : {}),
		...(fields.limits !== undefined ? { limits: fields.limits } : {}),
		origin: fields.origin,
		status: "active",
		...(fields.reason !== undefined ? { reason: fields.reason } : {}),
		createdAt: ctx.now,
		updatedAt: ctx.now,
	};
	const fingerprint = contentFingerprint(draft);
	const active = ctx.loaded.document.entries.filter((entry) => entry.status === "active");
	const activeExplicitSame = active.filter(
		(entry) => entry.origin !== "observed_inference" && contentFingerprint(entry) === fingerprint,
	);
	const activeObservedSame = active.filter(
		(entry) => entry.origin === "observed_inference" && contentFingerprint(entry) === fingerprint,
	);
	if (draft.origin === "observed_inference") {
		if (activeExplicitSame.length > 0 || activeObservedSame.length > 0) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot override or duplicate an active profile entry with the same content",
				{ existingId: (activeExplicitSame[0] ?? activeObservedSame[0]).id },
			);
		}
		if (hasTombstone(ctx.loaded.document, fingerprint)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot resurrect a tombstoned profile content fingerprint; add it explicitly as user_explicit",
				{ reason: "tombstoned_content", fingerprint },
			);
		}
	} else if (activeExplicitSame.length > 0) {
		throw new WorkflowOperationError("CONFLICT", "an active profile entry already has the same content", {
			existingId: activeExplicitSame[0].id,
		});
	}

	let entries = [...ctx.loaded.document.entries];
	const changes = [...ctx.loaded.document.changes];
	const tombstones = [...ctx.loaded.document.tombstones];
	const warnings: string[] = [];
	if (draft.origin === "observed_inference") {
		warnings.push("observed_inference entries are advisory suggestions; they never override user_explicit entries");
	}
	const supersedesId = fields.supersedes;
	if (supersedesId !== undefined) {
		if (supersedesId === id) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry cannot supersede itself");
		}
		const target = entries.find((entry) => entry.id === supersedesId);
		if (!target) {
			throw new WorkflowOperationError("NOT_FOUND", `profile supersedes target not found: ${supersedesId}`);
		}
		if (target.status !== "active" && target.status !== "paused") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`profile entry ${supersedesId} cannot be superseded from status ${target.status}`,
			);
		}
		if (draft.origin === "observed_inference" && target.origin !== "observed_inference") {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot supersede an explicit or verified profile entry",
				{ existingId: target.id, origin: target.origin },
			);
		}
		tombstones.push(tombstoneFor(target, "supersede", ctx.now));
		entries = entries.map((entry) =>
			entry.id === target.id
				? { ...entry, status: "superseded" as const, supersededBy: id, updatedAt: ctx.now }
				: entry,
		);
		changes.push({
			at: ctx.now,
			action: "supersede",
			id: target.id,
			kind: target.kind,
			origin: target.origin,
			reason: `superseded by ${id}`,
			hash: contentFingerprint(target),
			revision: ctx.loaded.document.revision + 1,
		});
	}
	// Explicit entries supersede matching active observed_inference suggestions.
	if (draft.origin !== "observed_inference" && activeObservedSame.length > 0) {
		for (const suggestion of activeObservedSame) {
			tombstones.push(tombstoneFor(suggestion, "supersede", ctx.now));
			entries = entries.map((entry) =>
				entry.id === suggestion.id
					? { ...entry, status: "superseded" as const, supersededBy: id, updatedAt: ctx.now }
					: entry,
			);
			changes.push({
				at: ctx.now,
				action: "supersede",
				id: suggestion.id,
				kind: suggestion.kind,
				origin: suggestion.origin,
				reason: `superseded by explicit entry ${id}`,
				hash: contentFingerprint(suggestion),
				revision: ctx.loaded.document.revision + 1,
			});
		}
	}
	entries = [...entries, draft];
	changes.push({
		at: ctx.now,
		action: "add",
		id,
		kind: draft.kind,
		origin: draft.origin,
		...(draft.reason !== undefined ? { reason: draft.reason } : {}),
		hash: fingerprint,
		revision: ctx.loaded.document.revision + 1,
	});
	const document = documentWith(ctx.loaded.document, ctx.now, { entries, changes, tombstones });
	return {
		document,
		changed: true,
		entry: draft,
		summary: `add ${draft.kind} profile entry ${id} (${draft.origin})`,
		warnings,
		previewData: {
			action: "profile_add",
			id,
			entry: draft,
			revision: document.revision,
		},
	};
}

function planUpdate(ctx: PlanContext, source: PlainRecord): MutationResult {
	const id = resolveEntryId(source);
	const current = ctx.loaded.document.entries.find((entry) => entry.id === id);
	if (!current) throw new WorkflowOperationError("NOT_FOUND", `profile entry not found: ${id}`);
	if (current.status === "deleted" || current.status === "moved" || current.status === "superseded") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`profile entry ${id} cannot be updated from status ${current.status}`,
		);
	}
	const candidate = applyUpdateFields(current, source);
	let supersedesId: string | undefined;
	if (hasOwn(source, "supersedes") && typeof source.supersedes === "string") supersedesId = source.supersedes;
	const oldFingerprint = contentFingerprint(current);
	const newFingerprint = contentFingerprint(candidate);
	if (oldFingerprint === newFingerprint && supersedesId === undefined) {
		return {
			document: ctx.loaded.document,
			changed: false,
			entry: current,
			summary: `profile entry ${id} content is unchanged`,
			warnings: [],
			previewData: { action: "profile_update", id, entry: current, revision: ctx.loaded.document.revision },
		};
	}
	if (candidate.origin === "observed_inference" && oldFingerprint !== newFingerprint) {
		const explicitActive = ctx.loaded.document.entries.filter(
			(entry) =>
				entry.id !== id &&
				entry.status === "active" &&
				entry.origin !== "observed_inference" &&
				contentFingerprint(entry) === newFingerprint,
		);
		if (explicitActive.length > 0) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot override an active user_explicit profile entry with the same content",
				{ existingId: explicitActive[0].id },
			);
		}
		if (hasTombstone(ctx.loaded.document, newFingerprint)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot resurrect a tombstoned profile content fingerprint",
				{ reason: "tombstoned_content" },
			);
		}
	}
	let entries = [...ctx.loaded.document.entries];
	const changes = [...ctx.loaded.document.changes];
	const tombstones = [...ctx.loaded.document.tombstones];
	const updated: ProfileEntry = {
		...candidate,
		updatedAt: ctx.now,
		...(supersedesId !== undefined ? { supersedes: supersedesId } : {}),
	};
	if (supersedesId !== undefined) {
		if (supersedesId === id || supersedesId === "") {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry cannot supersede itself");
		}
		if (!ENTRY_ID_SAFE.test(supersedesId)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile entry supersedes must be a valid entry id");
		}
		const target = entries.find((entry) => entry.id === supersedesId);
		if (!target) {
			throw new WorkflowOperationError("NOT_FOUND", `profile supersedes target not found: ${supersedesId}`);
		}
		if (target.status !== "active" && target.status !== "paused") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`profile entry ${supersedesId} cannot be superseded from status ${target.status}`,
			);
		}
		if (candidate.origin === "observed_inference" && target.origin !== "observed_inference") {
			throw new WorkflowOperationError(
				"CONFLICT",
				"observed_inference cannot supersede an explicit or verified profile entry",
				{ existingId: target.id, origin: target.origin },
			);
		}
		tombstones.push(tombstoneFor(target, "supersede", ctx.now));
		entries = entries.map((entry) =>
			entry.id === target.id
				? { ...entry, status: "superseded" as const, supersededBy: id, updatedAt: ctx.now }
				: entry,
		);
		changes.push({
			at: ctx.now,
			action: "supersede",
			id: target.id,
			kind: target.kind,
			origin: target.origin,
			reason: `superseded by ${id}`,
			hash: contentFingerprint(target),
			revision: ctx.loaded.document.revision + 1,
		});
	}
	if (oldFingerprint !== newFingerprint) {
		tombstones.push(tombstoneFor(current, "update", ctx.now));
	}
	entries = entries.map((entry) => (entry.id === id ? updated : entry));
	changes.push({
		at: ctx.now,
		action: "update",
		id,
		kind: updated.kind,
		origin: updated.origin,
		...(updated.reason !== undefined ? { reason: updated.reason } : {}),
		hash: newFingerprint,
		...(oldFingerprint !== newFingerprint ? { previousHash: oldFingerprint } : {}),
		revision: ctx.loaded.document.revision + 1,
	});
	const document = documentWith(ctx.loaded.document, ctx.now, { entries, changes, tombstones });
	return {
		document,
		changed: true,
		entry: updated,
		summary: `update profile entry ${id}`,
		warnings: [],
		previewData: { action: "profile_update", id, entry: updated, revision: document.revision },
	};
}

function planStatusChange(
	ctx: PlanContext,
	source: PlainRecord,
	action: "profile_pause" | "profile_resume" | "profile_delete",
): MutationResult {
	const id = resolveEntryId(source);
	const current = ctx.loaded.document.entries.find((entry) => entry.id === id);
	if (!current) throw new WorkflowOperationError("NOT_FOUND", `profile entry not found: ${id}`);
	const reason = requireReason(source.reason, "profile entry reason");
	if (action === "profile_pause") {
		if (current.status === "paused") {
			return {
				document: ctx.loaded.document,
				changed: false,
				entry: current,
				summary: `profile entry ${id} is already paused`,
				warnings: [],
				previewData: { action, id, entry: current, revision: ctx.loaded.document.revision },
			};
		}
		if (current.status !== "active") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`profile entry ${id} cannot be paused from status ${current.status}`,
			);
		}
		const updated: ProfileEntry = {
			...current,
			status: "paused",
			...(reason !== undefined ? { reason } : {}),
			updatedAt: ctx.now,
		};
		const fingerprint = contentFingerprint(current);
		const entries = ctx.loaded.document.entries.map((entry) => (entry.id === id ? updated : entry));
		const changes = [
			...ctx.loaded.document.changes,
			{
				at: ctx.now,
				action: "pause" as const,
				id,
				kind: current.kind,
				origin: current.origin,
				...(reason !== undefined ? { reason } : {}),
				hash: fingerprint,
				revision: ctx.loaded.document.revision + 1,
			},
		];
		const tombstones = [...ctx.loaded.document.tombstones, tombstoneFor(current, "pause", ctx.now)];
		const document = documentWith(ctx.loaded.document, ctx.now, { entries, changes, tombstones });
		return {
			document,
			changed: true,
			entry: updated,
			summary: `pause profile entry ${id}`,
			warnings: [],
			previewData: { action, id, entry: updated, revision: document.revision },
		};
	}
	if (action === "profile_resume") {
		if (current.status === "active") {
			return {
				document: ctx.loaded.document,
				changed: false,
				entry: current,
				summary: `profile entry ${id} is already active`,
				warnings: [],
				previewData: { action, id, entry: current, revision: ctx.loaded.document.revision },
			};
		}
		if (current.status !== "paused") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`profile entry ${id} cannot be resumed from status ${current.status}`,
			);
		}
		const { reason: _resumedReason, ...withoutReason } = current;
		const updated: ProfileEntry = { ...withoutReason, status: "active", updatedAt: ctx.now };
		void _resumedReason;
		const entries = ctx.loaded.document.entries.map((entry) => (entry.id === id ? updated : entry));
		const changes = [
			...ctx.loaded.document.changes,
			{
				at: ctx.now,
				action: "resume" as const,
				id,
				kind: current.kind,
				origin: current.origin,
				hash: contentFingerprint(current),
				revision: ctx.loaded.document.revision + 1,
			},
		];
		const document = documentWith(ctx.loaded.document, ctx.now, { entries, changes });
		return {
			document,
			changed: true,
			entry: updated,
			summary: `resume profile entry ${id}`,
			warnings: [],
			previewData: { action, id, entry: updated, revision: document.revision },
		};
	}
	// profile_delete (default deleted; explicit disposition/status "moved" or a
	// moved-to-project reason keeps move semantics)
	const dispositionRaw = source.status ?? source.disposition;
	let nextStatus: "deleted" | "moved" = "deleted";
	if (dispositionRaw !== undefined && dispositionRaw !== null) {
		if (dispositionRaw === "moved" || dispositionRaw === "move") nextStatus = "moved";
		else if (dispositionRaw === "deleted" || dispositionRaw === "delete") nextStatus = "deleted";
		else {
			throw new WorkflowOperationError("INVALID_INPUT", "profile_delete disposition must be deleted or moved");
		}
	} else if (
		typeof reason === "string" &&
		/(?:moved?\s+(?:back\s+)?to\s+(?:the\s+)?project\b|移回项目|迁回项目)/i.test(reason)
	) {
		nextStatus = "moved";
	}
	if (current.status === "deleted" || current.status === "moved") {
		return {
			document: ctx.loaded.document,
			changed: false,
			entry: current,
			summary: `profile entry ${id} is already ${current.status}`,
			warnings: [],
			previewData: { action, id, entry: current, revision: ctx.loaded.document.revision },
		};
	}
	if (current.status === "superseded") {
		throw new WorkflowOperationError("CONFLICT", `profile entry ${id} is already superseded`);
	}
	const updated: ProfileEntry = {
		...current,
		status: nextStatus,
		...(reason !== undefined ? { reason } : {}),
		updatedAt: ctx.now,
	};
	const fingerprint = contentFingerprint(current);
	const entries = ctx.loaded.document.entries.map((entry) => (entry.id === id ? updated : entry));
	const changes = [
		...ctx.loaded.document.changes,
		{
			at: ctx.now,
			action: (nextStatus === "moved" ? "move" : "delete") as "move" | "delete",
			id,
			kind: current.kind,
			origin: current.origin,
			...(reason !== undefined ? { reason } : {}),
			hash: fingerprint,
			revision: ctx.loaded.document.revision + 1,
		},
	];
	const tombstones = [...ctx.loaded.document.tombstones, tombstoneFor(current, nextStatus, ctx.now)];
	const document = documentWith(ctx.loaded.document, ctx.now, { entries, changes, tombstones });
	return {
		document,
		changed: true,
		entry: updated,
		summary: `${nextStatus === "moved" ? "move" : "delete"} profile entry ${id}`,
		warnings: [],
		previewData: { action, id, entry: updated, revision: document.revision },
	};
}

function planMarkReviewed(ctx: PlanContext, source: PlainRecord): MutationResult {
	let reviewedAt = ctx.now;
	if (source.reviewedAt !== undefined && source.reviewedAt !== null) {
		if (typeof source.reviewedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(source.reviewedAt)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile reviewedAt must be an ISO date-time");
		}
		if (Date.parse(source.reviewedAt) > Date.parse(ctx.now)) {
			throw new WorkflowOperationError("INVALID_INPUT", "profile reviewedAt must not be in the future");
		}
		reviewedAt = source.reviewedAt;
	}
	if (ctx.loaded.document.reviewedAt === reviewedAt) {
		return {
			document: ctx.loaded.document,
			changed: false,
			summary: `profile reviewedAt is already ${reviewedAt}`,
			warnings: [],
			previewData: {
				action: "profile_mark_reviewed",
				reviewedAt,
				revision: ctx.loaded.document.revision,
			},
		};
	}
	const document = documentWith(ctx.loaded.document, ctx.now, { reviewedAt });
	return {
		document,
		changed: true,
		summary: `mark profile reviewed at ${reviewedAt}`,
		warnings: [],
		previewData: {
			action: "profile_mark_reviewed",
			reviewedAt,
			revision: document.revision,
		},
	};
}

function planMutation(
	action: ProfileAction,
	payload: PlainRecord,
	location: ProfileLocation,
	clock: ClockPort,
): { readonly loaded: LoadedProfile; readonly result: MutationResult; readonly now: string } {
	const now = nowIso(clock);
	const loaded = loadProfile(location);
	const ctx: PlanContext = { location, loaded, clock, now };
	const source = profileSource(payload);
	assertNoForbiddenKeys(payload, "$.payload");
	for (const key of Object.keys(source)) {
		if (!PROFILE_PAYLOAD_KEYS.has(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported profile payload field: ${key}`);
		}
	}
	const expected = parseExpectedRevision(source);
	if (expected !== undefined && expected !== loaded.document.revision) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`profile revision mismatch: expectedRevision ${expected} but current revision is ${loaded.document.revision}`,
			{ expectedRevision: expected, actualRevision: loaded.document.revision },
		);
	}
	switch (action) {
		case "profile_add":
			return { loaded, result: planAdd(ctx, source), now };
		case "profile_update": {
			const contentKeys = [
				"kind",
				"text",
				"directions",
				"methods",
				"applicability",
				"conditions",
				"limits",
				"origin",
				"supersedes",
			] as const;
			const statusRaw = source.status;
			if (
				(statusRaw === "active" || statusRaw === "paused" || statusRaw === "deleted" || statusRaw === "moved") &&
				!contentKeys.some((key) => hasOwn(source, key))
			) {
				if (statusRaw === "paused") return { loaded, result: planStatusChange(ctx, source, "profile_pause"), now };
				if (statusRaw === "active") return { loaded, result: planStatusChange(ctx, source, "profile_resume"), now };
				return { loaded, result: planStatusChange(ctx, source, "profile_delete"), now };
			}
			return { loaded, result: planUpdate(ctx, source), now };
		}
		case "profile_pause":
			return { loaded, result: planStatusChange(ctx, source, action), now };
		case "profile_resume":
			return { loaded, result: planStatusChange(ctx, source, action), now };
		case "profile_delete":
			return { loaded, result: planStatusChange(ctx, source, action), now };
		case "profile_mark_reviewed":
			return { loaded, result: planMarkReviewed(ctx, source), now };
	}
}

function buildPreview(
	actionRaw: string,
	agentDir: string,
	payload: PlainRecord,
	clock: ClockPort,
): {
	readonly preview: ProfilePreview;
	readonly location: ProfileLocation;
	readonly loaded: LoadedProfile;
	readonly nextContent: string | null;
	readonly changed: boolean;
} {
	const action = parseAction(actionRaw);
	const location = resolveProfileLocation(agentDir);
	const { loaded, result } = planMutation(action, payload, location, clock);
	const baseStateHash = loaded.rawHash;
	const nextContent = result.changed ? formatJson(result.document) : null;
	const nextRawHash = nextContent === null ? null : `sha256:${sha256Hex(nextContent)}`;
	const previewDigest = digestPayload({
		op: "maintain.profile",
		action,
		baseStateHash,
		existingRevision: loaded.document.revision,
		nextRevision: result.document.revision,
		nextHash: nextRawHash,
		changed: result.changed,
	});
	const preview: ProfilePreview = {
		action,
		previewDigest,
		baseStateHash,
		revision: loaded.document.revision,
		nextRevision: result.document.revision,
		summary: result.summary,
		changed: result.changed,
		warnings: result.warnings,
		data: {
			...result.previewData,
			store: PROFILE_FILENAME,
			revision: result.document.revision,
			nextRevision: result.document.revision,
			changed: result.changed,
		},
	};
	return { preview, location, loaded, nextContent, changed: result.changed };
}

export function previewProfileAction(input: {
	readonly agentDir: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly clock?: ClockPort;
}): WorkflowResult<ProfilePreview> {
	try {
		const clock = input.clock ?? defaultClock();
		const built = buildPreview(input.action, input.agentDir, input.payload, clock);
		return okRead(built.preview, built.preview.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyProfileAction(input: {
	readonly agentDir: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
}): Promise<WorkflowResult<unknown>> {
	try {
		requireProfileActor(input.actor);
		const clock = input.clock ?? defaultClock();
		if (!isPlainRecord(input.confirm)) {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "profile write requires a confirmation binding");
		}
		if (typeof input.confirm.previewDigest !== "string" || input.confirm.previewDigest.length === 0) {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "profile confirmation requires previewDigest");
		}
		if (!Object.hasOwn(input.confirm, "baseStateHash")) {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "profile confirmation requires baseStateHash");
		}
		const baseStateHash = (input.confirm as { readonly baseStateHash?: unknown }).baseStateHash;
		if (baseStateHash !== null && typeof baseStateHash !== "string") {
			throw new WorkflowOperationError(
				"CONFIRM_REQUIRED",
				"profile confirmation baseStateHash must be string or null",
			);
		}
		const built = buildPreview(input.action, input.agentDir, input.payload, clock);
		if (input.confirm.baseStateHash !== built.preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "profile baseStateHash does not match current profile", {
				expected: built.preview.baseStateHash,
				actual: input.confirm.baseStateHash,
			});
		}
		if (input.confirm.previewDigest !== built.preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "profile previewDigest does not match current profile preview", {
				expected: built.preview.previewDigest,
				actual: input.confirm.previewDigest,
			});
		}
		if (!built.changed || built.nextContent === null) {
			return okRead({ ...built.preview.data, changed: false }, built.preview.warnings);
		}
		// Recheck immediately before writing; concurrent edits fail closed with zero writes.
		const recheckRaw = readRawProfileFile(built.location);
		if (recheckRaw !== built.loaded.raw) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"profile changed after confirmation; preview requires a new confirmation (zero writes)",
			);
		}
		ensureAgentDirPrivate(built.location);
		const backupRef = built.loaded.exists
			? (() => {
					backupProfileContent(built.location, built.loaded.raw as string);
					return PROFILE_BACKUP_FILENAME;
				})()
			: undefined;
		writeProfileFileAtomic(built.location.profilePath, built.nextContent, PROFILE_FILENAME);
		// Final revision guard: verify the readback document matches what was planned.
		const readBack = loadProfile(built.location);
		if (readBack.rawHash === null || readBack.document.revision !== built.preview.nextRevision) {
			throw new WorkflowOperationError("IO_FAILED", "profile readback revision mismatch after write", {
				expectedRevision: built.preview.nextRevision,
				actualRevision: readBack.document.revision,
			});
		}
		const data: Record<string, unknown> = {
			...built.preview.data,
			changed: true,
			revision: built.preview.nextRevision,
			...(backupRef !== undefined ? { backupRef } : {}),
		};
		if (built.preview.action === "profile_mark_reviewed") {
			delete data.entry;
		}
		return okCommitted(data, built.preview.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

// ---------------------------------------------------------------------------
// read-only inspect: search / review / history
// ---------------------------------------------------------------------------

function tokenIntersects(entryTokens: readonly string[] | undefined, queryTokens: readonly string[]): boolean {
	if (!entryTokens || entryTokens.length === 0) return false;
	const set = new Set(queryTokens);
	return entryTokens.some((token) => set.has(token));
}

function entryMatchesQuery(
	entry: ProfileEntry,
	query: {
		readonly directions?: readonly string[];
		readonly methods?: readonly string[];
		readonly text?: string;
	},
): boolean {
	const directionsQuery = query.directions;
	const methodsQuery = query.methods;
	const hasDirectionQuery = directionsQuery !== undefined && directionsQuery.length > 0;
	const hasMethodQuery = methodsQuery !== undefined && methodsQuery.length > 0;
	if (entry.kind === "method_experience") {
		if (!hasDirectionQuery && !hasMethodQuery) return false;
		if (hasDirectionQuery && !tokenIntersects(entry.directions, directionsQuery as readonly string[])) return false;
		if (hasMethodQuery && !tokenIntersects(entry.methods, methodsQuery as readonly string[])) {
			// Directions may also name a method; keep strict methods match when methods are listed.
			if (!tokenIntersects(entry.directions, methodsQuery as readonly string[])) return false;
		}
	} else {
		const general =
			entry.directions.includes("general") ||
			entry.directions.includes("all") ||
			entry.methods?.includes("general") === true;
		if (!hasDirectionQuery && !hasMethodQuery) {
			if (!general) return false;
		} else {
			if (hasDirectionQuery) {
				if (!general && !tokenIntersects(entry.directions, directionsQuery as readonly string[])) {
					return false;
				}
			}
			if (hasMethodQuery) {
				const matches =
					tokenIntersects(entry.methods, methodsQuery as readonly string[]) ||
					tokenIntersects(entry.directions, methodsQuery as readonly string[]);
				if (!general && !matches) return false;
			}
		}
	}
	if (query.text !== undefined && query.text.length > 0) {
		const haystack = [
			entry.text,
			entry.applicability ?? "",
			entry.conditions ?? "",
			entry.limits ?? "",
			entry.directions.join(" "),
			(entry.methods ?? []).join(" "),
		]
			.join(" ")
			.toLowerCase();
		if (!haystack.includes(query.text.toLowerCase())) return false;
	}
	return true;
}

function explicitFingerprintSet(entries: readonly ProfileEntry[]): Set<string> {
	const set = new Set<string>();
	for (const entry of entries) {
		if (entry.status === "active" && entry.origin !== "observed_inference") {
			set.add(contentFingerprint(entry));
		}
	}
	return set;
}

interface InspectQuery {
	readonly directions?: readonly string[];
	readonly methods?: readonly string[];
	readonly text?: string;
	readonly limit: number;
	readonly includeInactive: boolean;
	readonly id?: string;
	readonly since?: string;
}

function parseInspectQuery(payload: PlainRecord, action: "search" | "review" | "history"): InspectQuery {
	const directions = normalizeTokens(payload.directions, "inspect.directions", { required: false });
	const methods = normalizeTokens(payload.methods, "inspect.methods", { required: false });
	let text: string | undefined;
	if (payload.query !== undefined && payload.query !== null) {
		if (typeof payload.query !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.query must be a string");
		}
		const trimmed = payload.query.trim();
		if (trimmed.length > 300) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.query exceeds 300 chars");
		}
		if (CONTROL_CHARS.test(trimmed)) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.query contains control characters");
		}
		text = trimmed.length > 0 ? trimmed : undefined;
	}
	let limit = 50;
	if (payload.limit !== undefined && payload.limit !== null) {
		if (
			typeof payload.limit !== "number" ||
			!Number.isInteger(payload.limit) ||
			payload.limit < 1 ||
			payload.limit > 100
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.limit must be an integer 1..100");
		}
		limit = payload.limit;
	}
	let includeInactive = action === "history";
	if (payload.includeInactive !== undefined && payload.includeInactive !== null) {
		if (typeof payload.includeInactive !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.includeInactive must be a boolean");
		}
		includeInactive = payload.includeInactive;
	}
	let id: string | undefined;
	const idRaw = payload.id ?? payload.profileId;
	if (idRaw !== undefined && idRaw !== null) {
		if (typeof idRaw !== "string" || !ENTRY_ID_SAFE.test(idRaw)) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.id must be a valid profile entry id");
		}
		id = idRaw;
	}
	let since: string | undefined;
	if (payload.since !== undefined && payload.since !== null) {
		if (typeof payload.since !== "string" || !ISO_DATE_TIME_PATTERN.test(payload.since)) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect.since must be an ISO date-time");
		}
		since = payload.since;
	}
	return {
		...(directions !== undefined ? { directions } : {}),
		...(methods !== undefined ? { methods } : {}),
		...(text !== undefined ? { text } : {}),
		limit,
		includeInactive,
		...(id !== undefined ? { id } : {}),
		...(since !== undefined ? { since } : {}),
	};
}

function matchesTextQuery(entry: ProfileEntry, text: string | undefined): boolean {
	if (text === undefined) return true;
	const haystack = [
		entry.id,
		entry.kind,
		entry.text,
		entry.applicability ?? "",
		entry.conditions ?? "",
		entry.limits ?? "",
		entry.directions.join(" "),
		(entry.methods ?? []).join(" "),
		entry.origin,
		entry.status,
		entry.reason ?? "",
	]
		.join(" ")
		.toLowerCase();
	return haystack.includes(text.toLowerCase());
}

function activeEntryGroups(document: ProfileDocument): {
	readonly explicit: ProfileEntry[];
	readonly suggestions: ProfileEntry[];
} {
	const active = document.entries.filter((entry) => entry.status === "active");
	const explicitFingerprints = explicitFingerprintSet(active);
	return {
		explicit: active.filter((entry) => entry.origin !== "observed_inference"),
		suggestions: active.filter(
			(entry) => entry.origin === "observed_inference" && !explicitFingerprints.has(contentFingerprint(entry)),
		),
	};
}

function suggestionOutput(entry: ProfileEntry): Record<string, unknown> {
	return { ...entry, advisory: true };
}

function inspectSearch(loaded: LoadedProfile, query: InspectQuery): Record<string, unknown> {
	const document = loaded.document;
	const active = document.entries.filter((entry) => entry.status === "active");
	const matchedActive = active.filter((entry) => entryMatchesQuery(entry, query));
	const explicitMatched = matchedActive.filter((entry) => entry.origin !== "observed_inference");
	const explicitFingerprints = explicitFingerprintSet(active);
	const suggestionsAll = matchedActive.filter(
		(entry) => entry.origin === "observed_inference" && !explicitFingerprints.has(contentFingerprint(entry)),
	);
	const suggestionsSuppressed = matchedActive.filter(
		(entry) => entry.origin === "observed_inference" && explicitFingerprints.has(contentFingerprint(entry)),
	);
	const entries = explicitMatched.slice(0, query.limit);
	const suggestions = suggestionsAll.slice(0, query.limit).map(suggestionOutput);
	const result: Record<string, unknown> = {
		target: "profile",
		action: "search",
		schemaVersion: PROFILE_SCHEMA_VERSION,
		store: PROFILE_FILENAME,
		exists: loaded.exists,
		revision: document.revision,
		reviewedAt: document.reviewedAt,
		query: {
			directions: query.directions ?? [],
			methods: query.methods ?? [],
			...(query.text !== undefined ? { query: query.text } : {}),
			limit: query.limit,
		},
		entries,
		suggestions,
		advisory: true,
		acceptance: false,
		limit: query.limit,
		counts: {
			active: active.length,
			entries: explicitMatched.length,
			suggestions: suggestionsAll.length,
			returnedEntries: entries.length,
			returnedSuggestions: suggestions.length,
			...(suggestionsSuppressed.length > 0 ? { suppressedSuggestions: suggestionsSuppressed.length } : {}),
		},
		warnings: [
			...(suggestionsSuppressed.length > 0
				? ["observed_inference suggestions shadowed by user_explicit entries were suppressed"]
				: []),
			...(query.directions === undefined && query.methods === undefined
				? ["no directions/methods query supplied; method_experience entries are withheld"]
				: []),
		],
	};
	if (query.includeInactive) {
		const inactive = document.entries
			.filter((entry) => entry.status !== "active")
			.filter((entry) => query.id === undefined || entry.id === query.id)
			.filter((entry) => matchesTextQuery(entry, query.text));
		result.inactive = {
			entries: inactive.slice(0, query.limit),
			total: inactive.length,
		};
	}
	return result;
}

function inspectReview(loaded: LoadedProfile, query: InspectQuery): Record<string, unknown> {
	const document = loaded.document;
	const since = query.since ?? document.reviewedAt;
	const pendingChanges =
		since === null
			? [...document.changes]
			: document.changes.filter((change) => Date.parse(change.at) > Date.parse(since as string));
	const groups: Record<string, Record<string, unknown>[]> = {
		added: [],
		modified: [],
		paused: [],
		resumed: [],
		deleted: [],
		moved: [],
		superseded: [],
	};
	const actionToGroup: Record<ProfileChangeRecord["action"], string> = {
		add: "added",
		update: "modified",
		pause: "paused",
		resume: "resumed",
		delete: "deleted",
		move: "moved",
		supersede: "superseded",
	};
	for (const change of pendingChanges) {
		const snapshotEntry = document.entries.find((entry) => entry.id === change.id);
		groups[actionToGroup[change.action]].push({
			id: change.id,
			action: change.action,
			at: change.at,
			kind: change.kind,
			origin: change.origin,
			...(change.reason !== undefined ? { reason: change.reason } : {}),
			hash: change.hash,
			...(change.previousHash !== undefined ? { previousHash: change.previousHash } : {}),
			...(snapshotEntry !== undefined ? { entry: snapshotEntry } : {}),
		});
	}
	const { explicit, suggestions } = activeEntryGroups(document);
	const statusCounts: Record<string, number> = {
		active: 0,
		paused: 0,
		deleted: 0,
		moved: 0,
		superseded: 0,
	};
	for (const entry of document.entries) statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
	const limitedEntries = explicit.slice(0, query.limit);
	const limitedSuggestions = suggestions.slice(0, query.limit).map(suggestionOutput);
	return {
		target: "profile",
		action: "review",
		schemaVersion: PROFILE_SCHEMA_VERSION,
		store: PROFILE_FILENAME,
		exists: loaded.exists,
		revision: document.revision,
		reviewedAt: since,
		since,
		entries: limitedEntries,
		suggestions: limitedSuggestions,
		active: {
			entries: limitedEntries,
			suggestions: limitedSuggestions,
			counts: { entries: explicit.length, suggestions: suggestions.length },
		},
		pending: {
			since,
			changes: pendingChanges,
			total: pendingChanges.length,
			added: groups.added,
			modified: groups.modified,
			paused: groups.paused,
			resumed: groups.resumed,
			deleted: groups.deleted,
			moved: groups.moved,
			superseded: groups.superseded,
		},
		changesSinceReview: pendingChanges,
		summary: {
			total: document.entries.length,
			active: statusCounts.active,
			activeExplicit: explicit.length,
			suggestions: suggestions.length,
			paused: statusCounts.paused,
			deleted: statusCounts.deleted,
			moved: statusCounts.moved,
			superseded: statusCounts.superseded,
			changesSinceReview: pendingChanges.length,
		},
		advisory: true,
		acceptance: false,
		limit: query.limit,
	};
}

function inspectHistory(loaded: LoadedProfile, query: InspectQuery): Record<string, unknown> {
	const document = loaded.document;
	let entries = [...document.entries];
	if (!query.includeInactive) entries = entries.filter((entry) => entry.status === "active");
	if (query.id !== undefined) entries = entries.filter((entry) => entry.id === query.id);
	if (query.text !== undefined) entries = entries.filter((entry) => matchesTextQuery(entry, query.text));
	const changes = [...document.changes]
		.reverse()
		.filter((change) => query.id === undefined || change.id === query.id)
		.filter(
			(change) =>
				query.text === undefined ||
				[change.id, change.action, change.kind, change.origin, change.reason ?? ""]
					.join(" ")
					.toLowerCase()
					.includes(query.text.toLowerCase()),
		);
	return {
		target: "profile",
		action: "history",
		schemaVersion: PROFILE_SCHEMA_VERSION,
		store: PROFILE_FILENAME,
		exists: loaded.exists,
		revision: document.revision,
		reviewedAt: document.reviewedAt,
		updatedAt: document.updatedAt,
		entries: entries.slice(0, query.limit),
		entriesTotal: entries.length,
		changes: changes.slice(0, query.limit),
		changesTotal: changes.length,
		tombstones: document.tombstones,
		tombstoneCount: document.tombstones.length,
		includeInactive: query.includeInactive,
		advisory: true,
		acceptance: false,
		limit: query.limit,
	};
}

export function inspectProfile(input: {
	readonly agentDir: string;
	readonly payload: Record<string, unknown>;
}): WorkflowResult<unknown> {
	try {
		const payload = isPlainRecord(input.payload) ? input.payload : {};
		assertNoForbiddenKeys(payload, "$.payload");
		const actionRaw = payload.action === undefined || payload.action === null ? "search" : payload.action;
		if (actionRaw !== "search" && actionRaw !== "review" && actionRaw !== "history") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				'profile inspect action must be "search" | "review" | "history"',
			);
		}
		const action = actionRaw as "search" | "review" | "history";
		const query = parseInspectQuery(payload, action);
		const location = resolveProfileLocation(input.agentDir);
		const loaded = loadProfile(location);
		if (action === "search") return okRead(inspectSearch(loaded, query));
		if (action === "review") return okRead(inspectReview(loaded, query));
		return okRead(inspectHistory(loaded, query));
	} catch (error) {
		return failFromError(error);
	}
}
