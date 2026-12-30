// Recovery for the local Workflow transaction. The caller owns the project
// lock. Only hashes and old file bytes survive an interruption, never a command
// to run or a second copy of candidate state. state.json is replaced last.
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { currentWrite, type WriteContext } from "./files.ts";

const STATE = "state/state.json";
const PENDING = "state/.workflow/pending.json";
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const FILE =
	/^(?:state\/state\.json|records\/R[1-9]\d*\.json|(?:ROADMAP|CONTEXT|PROJECT|STATE)\.md|guides\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md)$/;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_FILES = 512;
const MAX_METADATA = 1024 * 1024;
const PHASE_DIR = /^phases\/(\d{2}(?:\.[1-9]\d*)?)-[a-z0-9][a-z0-9-]{0,63}$/;
const APPROVAL = /^state\/\.workflow\/plan-approvals\/\d{2}(?:\.[1-9]\d*)?\.json$/;
const PACKAGE =
	/^archived\/(phases|records|history)\/\d{8}T\d{9}Z-([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:-(?:[2-9]|[1-9]\d{1,2}|1000))?$/;
const HEAD = "archived/HEAD.json";
const LOG = "archived/ARCHIVE-LOG.jsonl";

const CLAIM = /^records\/claim-sources\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}\.json$/;
const REFERENCE = /^references\/(?:index\.md|ref\.bib|[A-Za-z0-9][A-Za-z0-9._:-]{0,79}\/(?:main|notes)\.md)$/;
function ordinary(path: string) {
	return (
		FILE.test(path) || APPROVAL.test(path) || CLAIM.test(path) || REFERENCE.test(path) || phaseTarget(path, false)
	);
}
function phaseTarget(path: string, archive: boolean) {
	const [base, dir, ...tail] = path.split("/");
	const id = PHASE_DIR.exec(`${base}/${dir}`)?.[1];
	if (!id) return false;
	const [file] = tail;
	if (tail.length === 1) {
		if (
			file === "REVIEW.json" ||
			file === "CLOSE.json" ||
			(archive && (file === "ARCHIVED.json" || file === "ARCHIVED.md"))
		)
			return true;
		return (
			file.startsWith(`${id}-`) &&
			/^(?:SUMMARY|DISCUSSION|(?:0[1-9]|[1-9]\d)-(?:PLAN|DISCUSS))\.md$/.test(file.slice(id.length + 1))
		);
	}
	if (tail.length === 2 && file === "work" && tail[1] === "CHECKPOINTS.md") return true;
	return (
		archive &&
		file === "work" &&
		tail.length >= 2 &&
		tail.every((part) => /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,254}$/u.test(part))
	);
}

// File-only operations keep state.json immutable. Only the documented domain
// artifacts can participate, never the approval, lock or receipt namespace.
function artifact(path: string): boolean {
	if (
		/^(?:state\/(?:conventions|contract|reminders)|records\/(?:deficiencies|citation-audit|claim-report))\.json$/.test(
			path,
		)
	)
		return true;
	if (
		/^project\/(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,127}\/)*[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,127}\.(?:tex|bib|json|md|txt|csv|yaml|yml)$/u.test(
			path,
		)
	)
		return !/^project\/(?:backup|build)\//.test(path);
	const [base, dir, ...rest] = path.split("/");
	if (!PHASE_DIR.test([base, dir].join("/"))) return false;
	const suffix = rest.join("/");
	if (
		rest[0] === "work" &&
		rest[1]?.startsWith(`${dir.split("-")[0]}-`) &&
		/^\d{2}(?:\.[1-9]\d*)?-(?:0[1-9]|[1-9]\d)(?:-[a-zA-Z0-9][a-zA-Z0-9_-]{0,79})?$/.test(rest[1])
	) {
		return /^(?:(?:work\/)?(?:PHYSICS-BRIEF\.(?:md|json)|DERIVATION-CHECKPOINT\.json|CODE-PLAN\.md|CODE-LOG\.jsonl|CODE-REVIEW\.json)|reviews\/(?:CODE-REVIEW|DERIVATION-PROOF|DERIVATION-REVIEW(?:-[A-Za-z_-]+)?)\.json)$/.test(
			rest.slice(2).join("/"),
		);
	}
	return /^(?:STALE\.json|(?:work\/)?(?:PHYSICS-BRIEF\.(?:md|json)|DERIVATION-CHECKPOINT\.json|CODE-PLAN\.md|CODE-LOG\.jsonl|CODE-REVIEW\.json)|(?:reviews|work|records)\/[a-zA-Z0-9_-]+\.json|work\/candidates\/survey-candidate\.json|runs\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\/(?:RUN\.json|CHECKPOINTS\.md|RUN-REPORT\.md))$/.test(
		suffix,
	);
}
function fileOnly(files: FileImage[]) {
	const state = files.find((f) => f.path === STATE);
	return (
		!!state?.before &&
		state.before === state.after &&
		files.length > 1 &&
		files.every((f) => f.path === STATE || (artifact(f.path) && f.after !== null))
	);
}
function targetPath(path: string) {
	if (typeof path !== "string" || Buffer.byteLength(path) > 1024) return false;
	if (artifact(path) || ordinary(path) || phaseTarget(path, true) || path === HEAD || path === LOG) return true;
	const parts = path.split("/");
	if (!PACKAGE.test(parts.slice(0, 3).join("/"))) return false;
	if (parts.length === 4 && parts[3] === "MANIFEST.json") return true;
	if (parts[3] !== "files") return false;
	const active = parts.slice(4).join("/");
	return (
		phaseTarget(active, false) ||
		(phaseTarget(active, true) && !active.endsWith("/ARCHIVED.md") && !active.endsWith("/ARCHIVED.json")) ||
		/^records\/R[1-9]\d*\.json$/.test(active) ||
		CLAIM.test(active) ||
		active === "CONTEXT.md" ||
		(memoryPackage(parts.slice(0, 3).join("/")) && [STATE, "STATE.md", "memory-index.json"].includes(active))
	);
}

// Package payloads may only remove a corresponding active file of the same
// hash. Restore is the reverse, with a verified, read-only package as source.
function memoryPackage(pkg: string) {
	return /^archived\/records\/\d{8}T\d{9}Z-memory(?:-\d+)?$/.test(pkg);
}
function validOperation(root: string, files: FileImage[], restoreFrom?: string) {
	if (fileOnly(files)) return restoreFrom === undefined;
	const entries = new Map(files.map((file) => [file.path, file]));
	const manifest = files.find(
		(file) =>
			file.path.startsWith("archived/") && file.path.endsWith("/MANIFEST.json") && file.path.split("/").length === 4,
	);
	const pkg = restoreFrom ?? (manifest && dirname(manifest.path));
	if (pkg === undefined) return files.every(({ path }) => ordinary(path));
	if (typeof pkg !== "string" || !PACKAGE.test(pkg) || !entries.get(HEAD)?.after || !entries.get(LOG)?.after)
		return false;
	const type = pkg.split("/")[1];
	const memory = memoryPackage(pkg) && entries.has("STATE.md");
	if (memory) {
		for (const name of [STATE, "STATE.md", "CONTEXT.md", "memory-index.json"]) {
			const path = pkg + "/files/" + name;
			if (restoreFrom ? !fingerprint(root, path) : !entries.get(path)?.after) return false;
			if (
				name !== "memory-index.json" &&
				(!entries.get(name)?.after ||
					(!restoreFrom && entries.get(name)?.before && entries.get(name)?.before !== entries.get(path)?.after))
			)
				return false;
		}
	}
	const stubs = files.filter(
		(f) => f.path.startsWith("phases/") && /^phases\/[^/]+\/ARCHIVED\.(?:md|json)$/.test(f.path),
	);
	const phase = stubs[0] && dirname(stubs[0].path);
	if (type === "phases") {
		if (!phase || stubs.length !== 2 || !stubs.every((f) => dirname(f.path) === phase)) return false;
		const id = PHASE_DIR.exec(phase)?.[1];
		const scope = pkg.split("Z-").at(-1);
		if (
			!id ||
			!scope ||
			!(
				scope === id ||
				(scope.startsWith(`${id}-`) && /^(?:[2-9]|[1-9]\d{1,2}|1000)$/.test(scope.slice(id.length + 1)))
			)
		)
			return false;
	} else if (phase) return false;
	for (const file of files) {
		const { path, before, after } = file;
		if (
			path === STATE ||
			(memory && path === "STATE.md") ||
			path === HEAD ||
			path === LOG ||
			path === "ROADMAP.md" ||
			path === "CONTEXT.md" ||
			path === "PROJECT.md"
		) {
			if (!after) return false;
			continue;
		}
		if (stubs.includes(file)) {
			if (restoreFrom ? !before || after !== null : before !== null || !after) return false;
			continue;
		}
		if (path.startsWith("archived/")) {
			if (restoreFrom || !after || before !== null) return false;
			if (path === `${pkg}/MANIFEST.json`) continue;
			if (!path.startsWith(`${pkg}/files/`)) return false;
			const active = path.slice(pkg.length + 7);
			if (memory && [STATE, "STATE.md", "CONTEXT.md", "memory-index.json"].includes(active)) continue;
			if (type === "history" ? active !== "CONTEXT.md" : entries.get(active)?.after !== null) return false;
			continue;
		}
		if (type === "history" || !(path.startsWith("records/") || (phase && path.startsWith(`${phase}/`)))) return false;
		const payload = `${pkg}/files/${path}`;
		if (restoreFrom) {
			if (before !== null || !after || fingerprint(root, payload) !== after) return false;
		} else if (!before || after !== null || entries.get(payload)?.after !== before) return false;
	}
	return true;
}

function parentDirs(paths: readonly string[], createDirs: readonly string[]) {
	const result = new Set<string>();
	for (const path of [...paths, ...createDirs.map((dir) => `${dir}/_`)]) {
		for (let dir = dirname(path); dir !== "." && dir !== "state" && dir !== "state/.workflow"; dir = dirname(dir))
			result.add(dir);
	}
	return result;
}
function phaseDir(dir: string) {
	if (typeof dir !== "string") return false;
	if (dir === "records/claim-sources" || /^references(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,79})?$/.test(dir)) return true;
	return dir.length < 256 && PHASE_DIR.test(dir.endsWith("/work") ? dir.slice(0, -5) : dir);
}
function directoryExists(root: string, dir: string) {
	checked(root, `${dir}/.probe`);
	return !!lstatSync(join(root, dir), { throwIfNoEntry: false });
}
function availableInitRoot(root: string, existing: boolean) {
	for (const [path, allowed] of [
		["", ["state", ".git"]],
		["state", [".workflow"]],
		["state/.workflow", ["lock.json", "receipts"]],
	] as const) {
		if (
			(path ? directoryExists(root, path) : !existing) &&
			readdirSync(join(root, path)).some((entry) => !(allowed as readonly string[]).includes(entry))
		)
			return false;
	}
	return true;
}

interface Call {
	readonly projectRoot: string;
	readonly sessionId: string;
	readonly toolCallId: string;
	readonly digest: string;
}
export interface RecoveryOptions extends Call {
	readonly onFileWrite?: WriteContext["onFileWrite"];
	readonly targets: Readonly<Record<string, string | Buffer | null>>;
	readonly createDirs?: readonly string[];
	readonly restoreFrom?: string;
	readonly paths?: readonly string[];
	/** Only explicit null authorizes init without a previous state. */
	readonly baseStateHash?: string | null;
	/** The explicit project-init operation already rechecked the existing root under lock. */
	readonly existingProjectFiles?: boolean;
	readonly assertActive?: () => void;
}
export interface RecoveryInspection {
	readonly markerHash?: string;
	readonly status: "clean" | "rolled_back_old" | "restored_old" | "kept_committed_new" | "unknown";
	readonly canWrite: boolean;
	readonly paths: readonly string[];
}
export interface RecoveryReceipt {
	readonly outcome: "committed" | "not_committed";
	readonly digest: string;
	readonly stateHash: string | null;
	readonly paths: readonly string[];
	readonly backupRef: string;
}
interface FileImage {
	path: string;
	before: string | null;
	after: string | null;
}
interface Backup {
	batch: string;
	key: string;
	digest: string;
	files: FileImage[];
	createDirs?: readonly string[];
	newDirs?: readonly string[];
	restoreFrom?: string;
}
export class RecoveryError extends Error {
	readonly code: "CONFLICT" | "UNKNOWN" | "REPLAY";
	constructor(code: RecoveryError["code"], message: string) {
		super(message);
		this.name = "RecoveryError";
		this.code = code;
	}
}
function unknown(): never {
	throw new RecoveryError(
		"UNKNOWN",
		"Cannot establish a consistent Workflow outcome. Keep writes disabled and inspect the protected backup and receipts.",
	);
}
function conflict(): never {
	throw new RecoveryError("CONFLICT", "Workflow transaction identity or file set changed. Preview again.");
}
function hash(content: string | Buffer): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}
function identity(call: Call): string {
	if (!call.sessionId || !call.toolCallId || !call.digest || call.digest.length > 512) conflict();
	return hash(JSON.stringify([call.sessionId, call.toolCallId])).slice(7);
}
function receiptPath(key: string): string {
	return `state/.workflow/receipts/${key}.json`;
}
function backupPath(key: string, index: number): string {
	return `state/backups/recovery/${key}/${index}.bak`;
}

// All paths passed here are either fixed metadata paths or validated operation targets.
// Reject links on *all* components, including metadata and backup directories.
function checked(root: string, path: string, createParents = false): string {
	if (resolve(root) !== root || realpathSync(root) !== root) unknown();
	const parts = path.split("/");
	let name = root;
	for (const [i, part] of parts.entries()) {
		name = join(name, part);
		const last = i === parts.length - 1;
		const info = lstatSync(name, { throwIfNoEntry: false });
		if (!info) {
			if (!last && createParents) {
				mkdirSync(name, { mode: 0o700 });
				syncParent(name);
			}
		} else if (last ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) unknown();
	}
	return name;
}
function syncParent(name: string) {
	const fd = openSync(dirname(name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
function read(root: string, path: string, limit = MAX_FILE): Buffer | null {
	const name = checked(root, path);
	if (!lstatSync(name, { throwIfNoEntry: false })) return null;
	const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1 || st.size > limit || realpathSync(name) !== name) unknown();
		const data = readFileSync(fd);
		const disk = lstatSync(name);
		if (
			st.dev !== disk.dev ||
			st.ino !== disk.ino ||
			st.size !== data.length ||
			disk.size !== st.size ||
			disk.mtimeMs !== st.mtimeMs
		)
			unknown();
		return data;
	} finally {
		closeSync(fd);
	}
}
function fingerprint(root: string, path: string): string | null {
	const bytes = read(root, path);
	return bytes === null ? null : hash(bytes);
}
function replace(root: string, path: string, bytes: Buffer | string, expected: string | null) {
	const name = checked(root, path, true);
	const tmp = `${name}.tmp-${randomUUID()}`;
	const fd = openSync(tmp, "wx", 0o600);
	let published = false;
	try {
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (fingerprint(root, path) !== expected) unknown();
		renameSync(tmp, name);
		published = true;
		syncParent(name);
		if (fingerprint(root, path) !== hash(bytes)) unknown();
	} finally {
		if (!published) unlinkSync(tmp);
	}
}
function removeOwned(root: string, path: string, expected: string) {
	if (fingerprint(root, path) !== expected) unknown();
	const name = checked(root, path);
	unlinkSync(name);
	syncParent(name);
	if (fingerprint(root, path) !== null) unknown();
}

// The integrity check detects torn or corrupted metadata. No payload, secret,
// user text, or raw call identifier is needed in either metadata file.
function encode(value: Backup | RecoveryReceipt, key: string): string {
	const body = JSON.stringify({ version: 1, key, value });
	return JSON.stringify({ body, checksum: hash(body) });
}
function decode(bytes: Buffer, expectedKey?: string): unknown {
	const { body, checksum } = JSON.parse(bytes.toString("utf8"));
	if (typeof body !== "string" || hash(body) !== checksum) unknown();
	const { version, key, value } = JSON.parse(body);
	if (version !== 1 || key !== (expectedKey ?? value.key)) unknown();
	return value;
}
function validPaths(paths: readonly string[]): boolean {
	return (
		Array.isArray(paths) &&
		paths.length <= MAX_FILES &&
		paths.includes(STATE) &&
		new Set(paths).size === paths.length &&
		paths.every(targetPath)
	);
}
function validHash(value: unknown): value is string {
	return typeof value === "string" && DIGEST.test(value);
}
function loadReceipt(root: string, key: string): RecoveryReceipt | null {
	const raw = read(root, receiptPath(key), MAX_METADATA);
	if (raw === null) return null;
	const receipt = decode(raw, key) as RecoveryReceipt;
	if (
		(!validHash(receipt.stateHash) &&
			!(receipt.stateHash === null && receipt.outcome === "not_committed" && receipt.paths?.length === 1)) ||
		typeof receipt.backupRef !== "string" ||
		!/^state\/backups\/recovery\/[a-f0-9-]{36}$/.test(receipt.backupRef) ||
		!validPaths(receipt.paths) ||
		typeof receipt.digest !== "string" ||
		!receipt.digest ||
		receipt.digest.length > 512 ||
		!["committed", "not_committed"].includes(receipt.outcome)
	)
		unknown();
	return receipt;
}
export function activeReceiptKey() {
	return identity(currentWrite());
}

/** An editable CONTEXT marker alone cannot establish that a save committed. */
export function verifiedSaveReceipt(root: string, key: string) {
	if (!/^[a-f0-9]{64}$/.test(key) || inspectRecovery(root).status !== "clean") return false;
	const receipt = loadReceipt(root, key);
	return (
		receipt?.outcome === "committed" &&
		receipt.paths.includes("CONTEXT.md") &&
		receipt.stateHash === fingerprint(root, STATE)
	);
}

export function lookupReceipt(call: Call): RecoveryReceipt | null {
	const key = identity(call);
	let receipt: RecoveryReceipt | null;
	try {
		receipt = loadReceipt(call.projectRoot, key);
	} catch {
		unknown();
	}
	if (receipt && receipt.digest !== call.digest) conflict();
	return receipt;
}
interface Pending {
	backup: Backup;
	checksum: string;
	receipt: RecoveryReceipt;
	inspection: RecoveryInspection;
	finalized: boolean;
}

function pending(root: string): Pending | null {
	const raw = read(root, PENDING, MAX_METADATA);
	if (raw === null) return null;
	const backup = decode(raw) as Backup;
	const { key, batch, digest, files } = backup;
	if (
		typeof key !== "string" ||
		!/^[a-f0-9]{64}$/.test(key) ||
		typeof batch !== "string" ||
		!/^[a-f0-9-]{36}$/.test(batch) ||
		typeof digest !== "string" ||
		!digest ||
		digest.length > 512 ||
		!Array.isArray(files)
	)
		unknown();
	const paths = files.map((file) => file.path);
	if (!validPaths(paths) || !validOperation(root, files, backup.restoreFrom)) unknown();
	const { createDirs = [], newDirs = [] } = backup;
	if (
		!Array.isArray(createDirs) ||
		createDirs.length > MAX_FILES ||
		!createDirs.every(phaseDir) ||
		!Array.isArray(newDirs)
	)
		unknown();
	const allowed = parentDirs(paths, createDirs);
	if (newDirs.length > allowed.size || !newDirs.every((d) => allowed.has(d))) unknown();
	const state = files.find((file) => file.path === STATE);
	if (
		!state ||
		(!validHash(state.before) && !(state.before === null && paths.length === 1 && !createDirs.length)) ||
		!validHash(state.after) ||
		(state.before === state.after && !fileOnly(files))
	)
		unknown();
	const stateHash = fingerprint(root, STATE);
	if (stateHash !== state.before && stateHash !== state.after) unknown();
	const committed =
		stateHash === state.after && (!fileOnly(files) || files.every((f) => fingerprint(root, f.path) === f.after));
	let partial = false;
	for (const dir of newDirs) {
		if (directoryExists(root, dir)) partial = true;
		else if (committed) unknown();
	}
	// Classify the complete set before restoring anything. A foreign edit is
	// neither an old nor a planned value, so never guess which one should win.
	for (const [i, file] of files.entries()) {
		if ((file.before !== null && !validHash(file.before)) || (file.after !== null && !validHash(file.after)))
			unknown();
		const now = fingerprint(root, file.path);
		if (now !== file.after && (committed || now !== file.before)) unknown();
		if (now !== file.before) partial = true;
		if (
			!committed &&
			file.before !== null &&
			now !== file.before &&
			fingerprint(root, backupPath(batch, i)) !== file.before
		)
			unknown();
	}
	const receipt: RecoveryReceipt = {
		outcome: committed ? "committed" : "not_committed",
		stateHash,
		digest,
		paths,
		backupRef: `state/backups/recovery/${batch}`,
	};
	const existing = loadReceipt(root, key);
	if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) unknown();
	if (existing && !committed && partial) unknown();
	return {
		backup,
		checksum: hash(raw),
		receipt,
		finalized: !!existing,
		inspection: {
			markerHash: hash(raw),
			status: committed ? "kept_committed_new" : partial ? "restored_old" : "rolled_back_old",
			paths,
			canWrite: false,
		},
	};
}

// Does not acquire a lock, mutate the tree, or infer a receipt from the state
// alone. "restored_old" denotes the available recovery, not a write here.
export function inspectRecovery(projectRoot: string): RecoveryInspection {
	try {
		return pending(projectRoot)?.inspection ?? { status: "clean", paths: [], canWrite: true };
	} catch {
		return { status: "unknown", paths: [], canWrite: false };
	}
}

// Only called by the confirmed writer under the existing project lock.
export function recoverPending(projectRoot: string): RecoveryInspection {
	try {
		const item = pending(projectRoot);
		if (!item) return { status: "clean", paths: [], canWrite: true };
		const { inspection, backup, checksum, receipt } = item;
		if (inspection.status === "restored_old") {
			for (const [i, file] of backup.files.entries()) {
				const now = fingerprint(projectRoot, file.path);
				if (now === file.before) continue;
				if (now !== file.after || file.path === STATE || fingerprint(projectRoot, STATE) !== receipt.stateHash)
					unknown();
				if (file.before === null) {
					if (now === null) unknown();
					removeOwned(projectRoot, file.path, now);
				} else {
					const bytes = read(projectRoot, backupPath(backup.batch, i));
					if (!bytes || hash(bytes) !== file.before) unknown();
					replace(projectRoot, file.path, bytes, now);
				}
			}
		}
		if (receipt.outcome === "not_committed") {
			// Remove only absent-at-preview, still-empty directories. A foreign
			// entry prevents rmdir and keeps pending evidence for inspection.
			for (const dir of [...(backup.newDirs ?? [])].sort((a, b) => b.length - a.length)) {
				if (!directoryExists(projectRoot, dir)) continue;
				if (fingerprint(projectRoot, STATE) !== receipt.stateHash) unknown();
				const name = join(projectRoot, dir);
				rmdirSync(name);
				syncParent(name);
			}
		}
		for (const file of backup.files) {
			const expected = receipt.outcome === "committed" ? file.after : file.before;
			if (fingerprint(projectRoot, file.path) !== expected) unknown();
		}
		// A second interruption here is safe. The pending metadata and final
		// receipt must agree before the former may be removed.
		if (!item.finalized) replace(projectRoot, receiptPath(backup.key), encode(receipt, backup.key), null);
		removeOwned(projectRoot, PENDING, checksum);
		return { ...inspection, canWrite: true };
	} catch {
		unknown();
	}
}

function begin(options: RecoveryOptions, artifacts = false) {
	const { projectRoot: root, targets, digest } = options;
	const key = identity(options);
	if (!inspectRecovery(root).canWrite) unknown();
	if (lookupReceipt(options))
		throw new RecoveryError("REPLAY", "Workflow invocation already settled. Read its receipt.");
	const paths = Object.keys(targets);
	if (
		!validPaths(paths) ||
		(options.paths &&
			(!validPaths(options.paths) ||
				options.paths.length !== paths.length ||
				options.paths.some((p) => !paths.includes(p))))
	)
		conflict();
	const batch = randomUUID();
	const files: FileImage[] = paths.map((path) => {
		const planned = targets[path];
		if (
			planned !== null &&
			((typeof planned !== "string" && !Buffer.isBuffer(planned)) || Buffer.byteLength(planned) > MAX_FILE)
		)
			conflict();
		return { path, before: fingerprint(root, path), after: planned === null ? null : hash(planned) };
	});
	const state = files.find((f) => f.path === STATE);
	if (
		!state?.after ||
		(artifacts ? !fileOnly(files) : state.before === state.after) ||
		!validOperation(root, files, options.restoreFrom)
	)
		conflict();
	const createDirs = options.createDirs ?? [];
	if (!Array.isArray(createDirs) || createDirs.length > MAX_FILES || !createDirs.every(phaseDir)) conflict();
	if (
		state.before === null &&
		(options.baseStateHash !== null ||
			paths.length !== 1 ||
			createDirs.length ||
			!availableInitRoot(root, options.existingProjectFiles === true))
	)
		conflict();
	const newDirs = [...parentDirs(paths, createDirs)].filter((dir) => !directoryExists(root, dir));
	if (options.baseStateHash !== undefined && state.before !== options.baseStateHash) conflict();
	options.assertActive?.();
	const backup: Backup = { key, batch, digest, files, createDirs, newDirs, restoreFrom: options.restoreFrom };
	const metadata = encode(backup, key);
	if (Buffer.byteLength(metadata) > MAX_METADATA) conflict();
	// Retain only small verified before-images from the existing backup pass, until commit readback.
	const snapshots = new Map<string, string>();
	let remaining = 4 * 1024 * 1024;
	for (const [i, file] of files.entries()) {
		if (file.before === null) continue;
		const bytes = read(root, file.path);
		if (!bytes || hash(bytes) !== file.before) conflict();
		replace(root, backupPath(batch, i), bytes, null);
		if (options.onFileWrite && file.before !== file.after && file.path !== STATE && bytes.length <= remaining) {
			const text = bytes.toString("utf8");
			if (!text.includes("�")) snapshots.set(file.path, text);
			remaining -= bytes.length;
		}
	}
	options.assertActive?.();
	for (const file of files) if (fingerprint(root, file.path) !== file.before) conflict();
	try {
		replace(root, PENDING, metadata, null);
	} catch {
		unknown();
	}
	return () => {
		if (!options.onFileWrite) return;
		for (const file of files) {
			if (file.before === file.after || file.path === STATE) continue;
			const content = targets[file.path];
			options.onFileWrite(
				join(root, file.path),
				file.before === null ? null : snapshots.get(file.path),
				Buffer.isBuffer(content) ? undefined : content,
			);
		}
	};
}
export function withArtifacts<T>(
	root: string,
	writes: readonly { relativePath: string; content: string }[],
	commit: () => T,
): T {
	const action = currentWrite();
	if (root !== action.projectRoot || !action.unchanged()) conflict();
	const state = read(root, STATE);
	if (!state || writes.length === 0) conflict();
	const targets: Record<string, string | Buffer> = Object.create(null);
	targets[STATE] = state;
	for (const item of writes) {
		if (item.relativePath in targets || !artifact(item.relativePath)) conflict();
		targets[item.relativePath] = item.content;
	}
	const reportWrites = begin({ ...action, baseStateHash: hash(state), targets }, true);
	let result: T;
	try {
		action.assertActive();
		result = commit();
	} catch (error) {
		if (recoverPending(root).status === "kept_committed_new")
			throw new RecoveryError("REPLAY", "Artifact commit verified despite missing acknowledgement.");
		throw error;
	}
	if (recoverPending(root).status !== "kept_committed_new") conflict();
	reportWrites();
	return result;
}
export async function withRecovery<T>(options: RecoveryOptions, commit: () => Promise<T>): Promise<T> {
	const reportWrites = begin(options);
	const root = options.projectRoot;
	let result: T;
	try {
		options.assertActive?.();
		result = await commit();
	} catch (error) {
		const outcome = recoverPending(root);
		if (outcome.status === "kept_committed_new")
			throw new RecoveryError("REPLAY", "Workflow commit verified after interruption. Read its receipt.");
		if (outcome.status === "clean") unknown();
		throw error;
	}
	const outcome = recoverPending(root);
	if (outcome.status === "clean") unknown();
	const failed = result && typeof result === "object" && "ok" in result && result.ok === false;
	if (outcome.status === "kept_committed_new") {
		if (failed)
			throw new RecoveryError(
				"REPLAY",
				"Readback established a commit despite the callback failure. Read its receipt.",
			);
		reportWrites();
	} else if (!failed) conflict();
	return result;
}
