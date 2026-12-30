// Atomic persistence shared by the UI and model state files. Their schemas remain independent.
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, parse } from "node:path";

type StateKind = "ui" | "context" | "feedback";
export function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
		return (error as { code: string }).code;
	}
	return undefined;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "unknown error");
}

function ensureDirectoryChain(kind: StateKind, resolvedDir: string): void {
	const root = parse(resolvedDir).root;
	const segments = resolvedDir
		.slice(root.length)
		.split(/[\\/]+/)
		.filter((part) => part.length > 0);
	let current = root;
	for (const segment of segments) {
		current = join(current, segment);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(current);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw new Error(`cannot inspect directory ${current}: ${errorMessage(error)}`);
			}
			mkdirSync(current, { mode: 0o700 });
			try {
				chmodSync(current, 0o700);
			} catch {
				// best-effort tightening; creation mode was already 0700
			}
			stats = lstatSync(current);
		}
		if (stats.isSymbolicLink()) {
			throw new Error(`refusing symbolic link directory in session ${kind} state path: ${current}`);
		}
		if (!stats.isDirectory()) {
			throw new Error(`session ${kind} state path component is not a directory: ${current}`);
		}
	}
}

function ensureStateDirectory(kind: StateKind, statePath: string): void {
	const stateDir = dirname(statePath);
	const agentDir = dirname(dirname(stateDir));
	ensureDirectoryChain(kind, stateDir);
	// Managed subdirectories are always private to the user.
	for (const managed of [join(agentDir, "physgo"), stateDir]) {
		try {
			const stats = lstatSync(managed);
			if (!stats.isSymbolicLink() && stats.isDirectory()) chmodSync(managed, 0o700);
		} catch {
			// ensureDirectoryChain above already failed if the directory is unusable
		}
	}
}

function inspectStatePathForWrite(kind: StateKind, statePath: string): { exists: boolean } {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(statePath);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { exists: false };
		throw new Error(`cannot inspect session ${kind} state path: ${errorMessage(error)}`);
	}
	if (stats.isSymbolicLink()) {
		throw new Error(`refusing to write session ${kind} state through a symbolic link: ${statePath}`);
	}
	if (!stats.isFile()) {
		throw new Error(`session ${kind} state path is not a regular file: ${statePath}`);
	}
	return { exists: true };
}

function chooseCorruptBackupPath(statePath: string): string {
	const stamp = Date.now();
	let candidate = `${statePath}.corrupt-${stamp}`;
	let counter = 1;
	while (true) {
		try {
			lstatSync(candidate);
			candidate = `${statePath}.corrupt-${stamp}-${counter++}`;
		} catch (error) {
			if (errorCode(error) === "ENOENT") return candidate;
			throw new Error(`cannot inspect corrupt backup path: ${errorMessage(error)}`);
		}
	}
}

export function atomicWriteState(kind: StateKind, statePath: string, serialized: string, backupCorrupt: boolean): void {
	ensureStateDirectory(kind, statePath);
	const tempPath = join(dirname(statePath), `.${basename(statePath)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	let tempCreated = false;
	try {
		const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
		fd = openSync(tempPath, flags, 0o600);
		tempCreated = true;
		fchmodSync(fd, 0o600);
		const data = Buffer.from(serialized, "utf8");
		let written = 0;
		while (written < data.length) {
			written += writeSync(fd, data, written, data.length - written);
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;

		const target = inspectStatePathForWrite(kind, statePath);
		if (backupCorrupt && target.exists) {
			const backupPath = chooseCorruptBackupPath(statePath);
			renameSync(statePath, backupPath);
		}
		// Re-check after backup: never replace a symlink or directory.
		inspectStatePathForWrite(kind, statePath);
		renameSync(tempPath, statePath);
		tempCreated = false;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error during cleanup
			}
		}
		if (tempCreated) {
			try {
				unlinkSync(tempPath);
			} catch {
				// best-effort cleanup of our own temp file
			}
		}
		throw new Error(`cannot persist session ${kind} state: ${errorMessage(error)}`);
	}
}
