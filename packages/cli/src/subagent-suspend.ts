// A checkpoint is a private anonymous Linux file. The parent only owns its
// descriptor. The worker reads and writes kernel entries locally on fd 3.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PromptImage } from "@physgo/contracts";
import type {
	SubagentChildHandle,
	SubagentHostStartRequest,
	SubagentHostStatus,
	SubagentSendMode,
} from "@physgo/subagents";

const maxBytes = 8 * 1024 * 1024;

export function openPrivateCheckpoint(dir: string) {
	if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) return;
	// Linux O_TMPFILE (not exposed in Node fs.constants). O_EXCL disallows linkat.
	try {
		return openSync(dir, 0o20200000 | constants.O_RDWR | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	} catch {
		return;
	}
}
function checkPrivate(fd: number) {
	const st = fstatSync(fd);
	if (!st.isFile() || st.nlink !== 0 || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())
		throw Error("Unsafe descriptor");
	return st.size;
}
function owner(r: SubagentHostStartRequest) {
	return [r.parentSessionId, r.parentGeneration, r.alias, r.role, r.taskMode, r.task, r.route, r.contextMode];
}
export function saveCheckpoint(
	fd: number,
	r: SubagentHostStartRequest,
	manager: Pick<SessionManager, "getHeader" | "getBranch">,
) {
	try {
		checkPrivate(fd);
		const header = manager.getHeader();
		if (!header) return false;
		const data = Buffer.from(JSON.stringify({ owner: owner(r), entries: [header, ...manager.getBranch()] }));
		if (data.length > maxBytes) return false;
		ftruncateSync(fd, 0);
		return writeSync(fd, data, 0, data.length, 0) === data.length;
	} catch {
		return false;
	}
}
export function restoreCheckpoint(
	fd: number,
	r: SubagentHostStartRequest,
	cwd: string,
): NonNullable<Parameters<typeof SessionManager.inMemory>[2]> {
	try {
		const length = checkPrivate(fd);
		if (length > 0 && length <= maxBytes) {
			const data = Buffer.alloc(length);
			if (readSync(fd, data, 0, length, 0) === length) {
				const { owner: stored, entries } = JSON.parse(data.toString());
				if (
					JSON.stringify(stored) === JSON.stringify(owner(r)) &&
					Array.isArray(entries) &&
					entries[0]?.type === "session" &&
					entries[0].cwd === cwd &&
					entries.length > 1
				)
					return entries;
			}
		}
	} catch {
		/* Never disclose corrupted data through errors. */
	}
	throw Error("Worker checkpoint unavailable");
}

export interface CheckpointChild extends SubagentChildHandle {
	checkpoint?(): Promise<boolean>;
}

export function createIdleHandle(
	alias: string,
	wait: number,
	start: (resume: boolean) => Promise<CheckpointChild>,
	onSuspend: () => void,
	initiallySuspended = false,
) {
	let child: CheckpointChild | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let asleep = initiallySuspended;
	let generation = 0;
	let stopping: Promise<void> | undefined;
	let pending = Promise.resolve();
	function exclusive(fn: () => Promise<void>) {
		const next = pending.then(fn);
		pending = next.catch(() => {});
		return next;
	}
	function cancel() {
		generation++;
		clearTimeout(timer);
		timer = undefined;
	}
	function status(current: SubagentHostStatus) {
		cancel();
		if (closed || wait <= 0 || current !== "idle") return;
		const epoch = generation;
		timer = setTimeout(() => {
			void exclusive(async () => {
				if (closed || !child || generation !== epoch) return;
				if (!(await child.checkpoint?.()) || closed || generation !== epoch) return;
				await child.stop?.();
				child = undefined;
				asleep = true;
				// A follow-up arriving during stop has already switched the owner to running.
				if (!closed && generation === epoch) onSuspend();
			});
		}, wait);
		timer.unref?.();
	}
	return {
		alias,
		status,
		get suspended() {
			return asleep && !closed;
		},
		start: () =>
			exclusive(async () => {
				if (closed || child) throw Error("Worker unavailable");
				child = await start(false);
			}),
		async trySteer(text: string, signal: AbortSignal) {
			// A steer can join a running prompt only. It never wakes a suspended child.
			return !closed && !!child?.trySteer && child.trySteer(text, signal);
		},
		send(message: string, mode: SubagentSendMode, images?: PromptImage[]) {
			cancel();
			return exclusive(async () => {
				if (closed) throw Error("Worker closed");
				if (!child && asleep) {
					if (mode !== "followup") throw Error("Only followup can resume a suspended worker");
					child = await start(true);
					asleep = false;
				}
				if (!child || closed) throw Error("Worker unavailable");
				await child.send(message, mode, images);
			});
		},
		stop() {
			if (stopping) return stopping;
			closed = true;
			cancel();
			stopping = exclusive(async () => {
				await child?.stop?.();
				child = undefined;
			});
			return stopping;
		},
	};
}

// Unlike an idle descriptor, a completed private session can survive a host
// restart. Only the worker interprets the saved Pi branch. Recovery does not
// replay any task, ambient grant, parent generation or Workflow reservation.
type Tree = Pick<
	typeof import("@physgo/subagents"),
	"isValidAlias" | "assertNoSymlinkPath" | "resolveSubagentsPath" | "atomicWriteSecure"
>;
function scope(tree: Tree, r: SubagentHostStartRequest, workspace: string) {
	if (
		r.persistSession !== true ||
		!tree.isValidAlias(r.alias) ||
		!r.alias.startsWith(`${r.role}-`) ||
		!r.parentSessionId ||
		r.label?.startsWith("run-plan:")
	)
		throw Error("Invalid checkpoint scope");
	const key = createHash("sha256")
		.update(JSON.stringify([resolve(workspace), r.parentSessionId, r.alias]))
		.digest("hex");
	const binding = JSON.stringify([
		"v1",
		key,
		r.role,
		r.taskMode,
		r.contextMode,
		r.task,
		r.route.provider,
		r.route.model,
		r.route.thinking,
	]);
	return { segments: ["checkpoints", `${key}.session`], binding };
}
function checksum(binding: string, data: Buffer) {
	return createHash("sha256").update(binding).update(data).digest("hex");
}
export function saveCompletedSession(
	tree: Tree,
	agentDir: string,
	workspace: string,
	r: SubagentHostStartRequest,
	manager: Pick<SessionManager, "getHeader" | "getBranch">,
) {
	try {
		const { segments, binding } = scope(tree, r, workspace);
		const header = manager.getHeader();
		if (!header || header.cwd !== workspace) return false;
		const branch = manager.getBranch();
		if (!branch.length) return false;
		const data = Buffer.from(JSON.stringify([header, ...branch]));
		const oversized = data.length > maxBytes;
		const archive = [...segments.slice(0, -1), segments.at(-1) + ".original"];
		const saved = oversized || existsSync(tree.resolveSubagentsPath(agentDir, archive)) ? archive : segments;
		tree.atomicWriteSecure(agentDir, saved, Buffer.concat([Buffer.from(checksum(binding, data)), data]));
		if (saved === archive)
			tree.atomicWriteSecure(
				agentDir,
				segments,
				oversized ? Buffer.alloc(0) : Buffer.concat([Buffer.from(checksum(binding, data)), data]),
			);
		if (oversized) return false;
		return true;
	} catch {
		return false;
	}
}

function readCompleted(tree: Tree, agentDir: string, workspace: string, r: SubagentHostStartRequest) {
	const { segments, binding } = scope(tree, r, workspace);
	const file = tree.resolveSubagentsPath(agentDir, segments);
	tree.assertNoSymlinkPath(agentDir, file);
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (
			!st.isFile() ||
			st.nlink !== 1 ||
			st.uid !== process.getuid?.() ||
			(st.mode & 0o077) !== 0 ||
			st.size <= 64 ||
			st.size > maxBytes + 64
		)
			return;
		const bytes = Buffer.alloc(st.size);
		if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return;
		const data = bytes.subarray(64);
		const version = checksum(binding, data);
		if (version !== bytes.toString("utf8", 0, 64)) return;
		return { version, data };
	} finally {
		closeSync(fd);
	}
}
export function completedVersion(tree: Tree, agentDir: string, workspace: string, r: SubagentHostStartRequest) {
	try {
		return readCompleted(tree, agentDir, workspace, r)?.version;
	} catch {
		return;
	}
}
export function recoverCompletedSession(
	tree: Tree,
	agentDir: string,
	workspace: string,
	r: SubagentHostStartRequest,
	version: string,
): NonNullable<Parameters<typeof SessionManager.inMemory>[2]> {
	try {
		const saved = readCompleted(tree, agentDir, workspace, r);
		if (saved && saved.version === version) {
			const entries = JSON.parse(saved.data.toString("utf8"));
			if (
				Array.isArray(entries) &&
				entries.length > 1 &&
				entries[0]?.type === "session" &&
				entries[0].cwd === workspace
			)
				return entries;
		}
	} catch {
		/* Do not expose private details on the event stream. */
	}
	throw Error("Worker checkpoint unavailable");
}
