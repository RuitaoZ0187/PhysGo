import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HostConnectorPorts } from "@physgo/workflow";
import { OverleafAPI, type OverleafApiOptions, type OverleafProfile } from "./overleaf/api.ts";
import { OverleafApiError, OverleafAuthError } from "./overleaf/errors.ts";
import { applyPull, applyPush, planPull, planPush } from "./overleaf/sync.ts";

type Transport = NonNullable<HostConnectorPorts["overleaf"]>;
type RemoteFile = Parameters<Transport["pushFiles"]>[0]["files"][number];
const digest = (bytes: Buffer | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const validId = /^[a-f0-9]{24}$/i;
const sessionProfile = "overleaf-session";

type ProfileStatus = "missing" | "invalid" | "unverified";

// Only the validation status and the parsed cookie profile of the private
// client-managed file may leave this function. Nothing is logged or returned
// to the model.
function readProfile(path: string): { status: ProfileStatus; profile?: OverleafProfile } {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 65536)
			return { status: "invalid" };
		if (!st.size) return { status: "missing" };
		const raw = JSON.parse(readFileSync(fd, "utf8")) as Record<string, unknown>;
		const cookie = raw?.cookie as Record<string, unknown> | undefined;
		if (!cookie || typeof cookie.overleaf_session2 !== "string" || !cookie.overleaf_session2.trim())
			return { status: "invalid" };
		if (Object.values(cookie).some((value) => typeof value !== "string")) return { status: "invalid" };
		if (
			Object.entries(cookie).some(
				([name, value]) =>
					typeof value !== "string" ||
					!/^[\x21-\x7e]+$/.test(name) ||
					name.includes(";") ||
					!/^[\x21-\x7e]+$/.test(value) ||
					value.includes(";"),
			)
		)
			return { status: "invalid" };
		if (raw.csrf != null && typeof raw.csrf !== "string") return { status: "invalid" };
		return {
			status: "unverified",
			profile: {
				cookie: { ...(cookie as Record<string, string>) },
				csrf: typeof raw.csrf === "string" ? raw.csrf : "",
			},
		};
	} catch (error) {
		return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

// Only a single overleaf_session2 cookie value is accepted from the user. It is
// stored in the profile's private client file and never returned or echoed.
export function normalizeOverleafSession(raw: string): string | undefined {
	const value = raw.trim().replace(/^overleaf_session2=/, "");
	if (!value || value.length > 8192 || !/^[\x21-\x7e]+$/.test(value)) return undefined;
	return value;
}

export function writeOverleafSession(agentDir: string, raw: string): boolean {
	const session = normalizeOverleafSession(raw);
	if (!session) return false;
	const store = join(agentDir, sessionProfile);
	const temporary = join(agentDir, `.overleaf-session-${randomUUID()}`);
	let fd: number | undefined;
	try {
		fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		writeFileSync(fd, JSON.stringify({ cookie: { overleaf_session2: session }, csrf: "" }));
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temporary, store);
		return true;
	} catch {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* best effort */
			}
		}
		try {
			unlinkSync(temporary);
		} catch {
			/* best effort */
		}
		return false;
	}
}

type Failure =
	| "auth_invalid"
	| "auth_missing"
	| "auth_expired"
	| "permission_denied"
	| "network_error"
	| "project_id_mismatch"
	| "unsupported"
	| "conflict"
	| "incomplete";
class SyncFailure extends Error {
	readonly reason: Failure;
	constructor(reason: Failure) {
		super(reason);
		this.reason = reason;
	}
}
function transportReason(error: unknown): Failure {
	if (error instanceof SyncFailure) return error.reason;
	if (error instanceof OverleafAuthError) {
		if (error.errorCode === "forbidden") return "permission_denied";
		return "auth_expired";
	}
	if (error instanceof OverleafApiError) {
		if (error.errorCode === "conflict") return "conflict";
		if (error.errorCode === "not_found" || error.errorCode === "forbidden") return "permission_denied";
		if (error.errorCode === "auth_expired") return "auth_expired";
		if (
			error.errorCode === "timeout" ||
			error.errorCode === "network" ||
			error.errorCode === "ws_unreachable" ||
			error.errorCode === "server_error" ||
			error.errorCode === "rate_limited"
		)
			return "network_error";
	}
	return "incomplete";
}
function failed(error: unknown, sent = false) {
	const reason = transportReason(error);
	const code: "IO_FAILED" | "CONFLICT" | "UNAUTHORIZED" | "DISABLED" = sent
		? "IO_FAILED"
		: reason === "conflict" || reason === "project_id_mismatch"
			? "CONFLICT"
			: reason === "auth_missing" ||
					reason === "auth_invalid" ||
					reason === "auth_expired" ||
					reason === "permission_denied"
				? "UNAUTHORIZED"
				: reason === "unsupported"
					? "DISABLED"
					: "IO_FAILED";
	return {
		ok: false as const,
		outcome: sent ? ("unknown" as const) : ("not_committed" as const),
		error: {
			code,
			message: sent
				? "Overleaf write unconfirmed. Check diff before retrying."
				: "Overleaf request could not be completed.",
			details: { reason },
		},
	} as const;
}
function checkedPath(path: string) {
	if (
		!path ||
		path.length > 500 ||
		/[\\\p{Cc}\p{Cf}]/u.test(path) ||
		path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")
	)
		throw new SyncFailure("incomplete");
	return path;
}
function snapshot(dir: string) {
	const files: RemoteFile[] = [];
	let total = 0;
	function visit(relative: string) {
		for (const item of readdirSync(join(dir, relative), { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		)) {
			const path = checkedPath(relative ? `${relative}/${item.name}` : item.name);
			if (item.isDirectory()) {
				visit(path);
				continue;
			}
			const full = join(dir, path);
			const st = lstatSync(full);
			total += st.size;
			if (
				!st.isFile() ||
				st.nlink !== 1 ||
				files.length >= 1024 ||
				st.size > 16 * 1024 * 1024 ||
				total > 64 * 1024 * 1024
			)
				throw new SyncFailure("incomplete");
			const bytes = readFileSync(full);
			files.push({ path, encoding: "base64", content: bytes.toString("base64"), sha256: digest(bytes) });
		}
	}
	visit("");
	return files;
}
function revisionOf(files: readonly RemoteFile[]) {
	return digest(
		JSON.stringify(files.map((f) => [f.path, f.sha256] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
	);
}

// The built-in TypeScript engine owns authentication and remote operations.
export function overleafClient(agentDir: string, tmp: string, options: OverleafApiOptions = {}): Transport {
	const store = join(agentDir, sessionProfile);
	function profileOrFail(): OverleafProfile {
		const { status, profile } = readProfile(store);
		if (status === "unverified" && profile) return profile;
		throw new SyncFailure(status === "missing" ? "auth_missing" : "auth_invalid");
	}
	async function fetchRemote(projectId: string, dir: string) {
		const api = new OverleafAPI(profileOrFail(), options);
		const zip = await api.downloadZip(projectId);
		const plan = planPull(zip, dir, null, []);
		if (plan.skipped.length) throw new SyncFailure("conflict");
		applyPull(zip, plan, dir);
		return plan;
	}
	async function fetch(projectId: string) {
		const stage = mkdtempSync(join(tmp, "overleaf-read-"));
		try {
			const dir = join(stage, "source");
			mkdirSync(dir);
			const plan = await fetchRemote(projectId, dir);
			const files = snapshot(dir);
			if (plan.new.length !== files.length || plan.updated.length || plan.deleted.length)
				throw new SyncFailure("incomplete");
			return { projectId, revision: revisionOf(files), files };
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	}
	return {
		kind: "overleaf",
		get authStatus() {
			return readProfile(store).status;
		},
		async fetchSnapshot({ projectId }) {
			try {
				if (!validId.test(projectId)) throw new SyncFailure("project_id_mismatch");
				return { ok: true, outcome: "read_only", data: await fetch(projectId) };
			} catch (error) {
				return failed(error);
			}
		},
		async pushFiles({ projectId, baseRevision, files }) {
			let sent = false;
			try {
				if (!validId.test(projectId)) throw new SyncFailure("project_id_mismatch");
				const stage = mkdtempSync(join(tmp, "overleaf-send-"));
				try {
					const dir = join(stage, "approved");
					mkdirSync(dir);
					for (const file of files) {
						const bytes = Buffer.from(file.content, file.encoding ?? "utf8");
						if (digest(bytes) !== file.sha256) throw new SyncFailure("incomplete");
						const path = join(dir, checkedPath(file.path));
						mkdirSync(dirname(path), { recursive: true });
						writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
					}
					// Stage only the approved files. Re-read the complete remote manifest
					// immediately before publishing. Never retry an uncertain write.
					const before = await fetch(projectId);
					if (before.revision !== baseRevision) throw new SyncFailure("conflict");
					const expected = new Map(before.files.map((f) => [f.path, f]));
					for (const f of files) expected.set(f.path, f);
					const revision = revisionOf([...expected.values()]);
					if (revision !== baseRevision) {
						const api = new OverleafAPI(profileOrFail(), options);
						const zip = await api.downloadZip(projectId);
						const plan = planPush(dir, zip, [], null);
						const rootFolderId = await api.getRootFolderId(projectId);
						const report = await applyPush(api, projectId, plan, dir, rootFolderId, () => {
							sent = true;
						});
						const approved = new Set(files.map((f) => f.path));
						if (report.uploaded.some((path) => !approved.has(path))) throw new SyncFailure("incomplete");
						if (report.aborted || report.failed.length || report.remaining.length) {
							if (report.aborted === "auth_expired") throw new SyncFailure("auth_expired");
							if (report.aborted === "forbidden") throw new SyncFailure("permission_denied");
							throw new SyncFailure("incomplete");
						}
						if ((await fetch(projectId)).revision !== revision) throw new SyncFailure("incomplete");
					}
					return { ok: true, outcome: "committed", data: { revision, requestId: randomUUID(), files } };
				} finally {
					rmSync(stage, { recursive: true, force: true });
				}
			} catch (error) {
				return failed(error, sent);
			}
		},
	};
}
